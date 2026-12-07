/* The pipeline: notes in → Claude → pending suggestions → (admin approves) → Jira. */
const store = require('./store');
const granola = require('./granola');
const jira = require('./jira');
const { analyseMeeting } = require('./claude');
const cfg = require('./config');
const teams = require('./teams');
const feed = require('./programfeed');
const insight = require('./insight');
const jirasync = require('./jirasync');

let syncing = null;

async function ingest(meeting, by) {
  const db = store.load();
  let m = meeting.sourceId ? db.meetings.find(x => x.source === meeting.source && x.sourceId === meeting.sourceId) : null;
  if (m && m.updatedAt === meeting.updatedAt && m.status === 'analysed') return { meeting: m, skipped: true };
  if (!m) { m = { id: store.id('mtg'), ...meeting }; db.meetings.unshift(m); }
  else Object.assign(m, meeting);
  m.status = 'analysing'; m.error = null; m.ingestedAt = new Date().toISOString(); m.ingestedBy = by || 'system';
  store.save();
  try {
    const { tickets, live } = await jira.openTickets();
    const a = await analyseMeeting(m, tickets);
    m.summary = a.summary || []; m.projects = a.projects || []; m.model = a.model; m.usage = a.usage; m.jiraContext = live ? 'live' : 'snapshot';
    // Re-analysing a meeting replaces its still-pending suggestions; decided ones are history and stay.
    db.suggestions = db.suggestions.filter(s => !(s.meetingId === m.id && s.status === 'pending'));
    const now = new Date().toISOString();
    for (const s of a.suggestions) db.suggestions.push({ id: store.id('sug'), meetingId: m.id, status: 'pending', createdAt: now, ...s });
    m.status = 'analysed'; m.suggestionCount = a.suggestions.length;
    store.audit(by, 'analyse', m.id, `${a.suggestions.length} suggestions from "${m.title}"`);
    // Post the new to-dos to the Teams approval chat, if one is registered. Never fails the sync.
    teams.postSuggestions(db.suggestions.filter(s => s.meetingId === m.id && s.status === 'pending'), m)
      .then(r => r.posted && store.audit('luna', 'teams-post', m.id, `${r.posted} to-dos posted to Teams`)).catch(e => console.warn('[teams]', e.message));
    // A meeting about a project with a plan view also updates that view (meetings, change proposals,
    // change log, brief). A failure here leaves the Jira suggestions in place.
    const planProjects = (m.projects || []).includes('dayone') || /day\s*one/i.test(m.title || '') ? ['dayone'] : [];
    for (const project of planProjects) {
      try { const r = await feed.analyse(project, m); m.planFeed = { [project]: r }; store.audit(by, 'plan-feed', m.id, `${project}: ${r.relevant === false ? 'not relevant' : `${r.proposals} plan proposals`}`); }
      catch (e) { m.planFeed = { [project]: { error: e.message } }; store.audit(by, 'plan-feed-failed', m.id, e.message); }
    }
    // Delivery health: what this meeting committed to that Jira does not track, per client project.
    // Needs the open-ticket list from the Jira sync; skipped until it exists. Failures stay here.
    const open = jirasync.readOpen();
    if (open) for (const project of (m.projects || []).filter(x => x !== 'internal')) {
      try {
        const pending = db.suggestions.filter(s => s.project === project && s.status === 'pending');
        const r = await insight.analyseGaps(project, m, open, pending);
        store.audit(by, 'insight-gaps', m.id, `${project}: ${r.skipped || `${r.items} untracked`}`);
      } catch (e) { store.audit(by, 'insight-gaps-failed', m.id, `${project}: ${e.message}`); }
    }
  } catch (e) {
    m.status = 'failed'; m.error = e.message;
    store.audit(by, 'analyse-failed', m.id, e.message);
  }
  store.save();
  return { meeting: m };
}

async function syncGranola(by) {
  if (!granola.configured()) throw new Error('GRANOLA_API_KEY is not set');
  if (syncing) return syncing;
  syncing = (async () => {
    const db = store.load();
    // Re-list the whole lookback window every time, not just "updated since the last sync".
    // A note can become visible to the API key later than its last edit — moved into a shared
    // folder, or shared to the workspace — and keep its old updated_at, so an
    // updated_after=<last sync> cursor would never return it. Notes we already analysed at the
    // same updated_at are skipped before the per-note fetch, so the wider window only costs list calls.
    const since = new Date(Date.now() - cfg.granola.lookbackDays * 86400000).toISOString();
    const startedAt = new Date().toISOString();
    const list = (await granola.listNotes(since)).filter(n => granola.wanted(n.title));
    const known = (n) => db.meetings.some(x => x.source === 'granola' && x.sourceId === n.id && x.status === 'analysed' && n.updated_at && x.updatedAt === n.updated_at);
    const fresh = list.filter(n => !known(n));
    const results = [];
    for (const n of fresh) {
      const full = await granola.getNote(n.id);
      results.push(await ingest(granola.toMeeting(full), by));
    }
    db.sync.lastGranolaSync = startedAt;
    store.audit(by, 'sync', 'granola', `${list.length} notes visible since ${since}, ${fresh.length} new or changed`);
    store.save();
    return { since, listed: list.length, notes: fresh.length, analysed: results.filter(r => !r.skipped).length };
  })();
  try { return await syncing; } finally { syncing = null; }
}

async function decide(id, decision, user, extra = {}) {
  const db = store.load();
  const s = db.suggestions.find(x => x.id === id);
  if (!s) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
  if (s.status === 'applying') throw Object.assign(new Error(`Already being written to Jira (approved by ${s.applyingBy || 'someone'})`), { status: 409 });
  if (s.status !== 'pending') throw Object.assign(new Error(`Already ${s.status}`), { status: 409 });
  const m = db.meetings.find(x => x.id === s.meetingId) || (s.source === 'insight' ? { title: 'Delivery health check', date: s.createdAt } : { title: 'Unknown meeting', date: '' });
  if (decision === 'approve') {
    // Claim it before the first await. The status used to change only after the Jira write
    // returned, so two clicks a few hundred ms apart both passed the check above and both wrote:
    // BA-2447 got the same comment three times on 25 Nov. Node runs this synchronously up to the
    // await, so a second call now sees 'applying' and stops.
    s.status = 'applying'; s.applyingBy = user.name; s.applyingSince = new Date().toISOString();
    store.save();
    try { s.jira = await jira.apply(s, m, user); }
    catch (e) { s.status = 'pending'; delete s.applyingBy; delete s.applyingSince; store.save(); throw e; }
    s.status = 'approved'; delete s.applyingBy; delete s.applyingSince;
  } else {
    s.status = 'rejected'; s.rejectReason = extra.reason || null;
  }
  s.decidedBy = user.name; s.decidedAt = new Date().toISOString();
  store.audit(user.name, decision, s.id, `${s.kind} ${s.jiraKey || ''} ${s.title}${s.jira && s.jira.dryRun ? ' (dry run)' : ''}${user.via === 'teams' ? ' (from Teams)' : ''}`.trim());
  store.save();
  if (user.via !== 'teams') teams.cardDecided(s).catch(() => {});   // decided on the web: retire its Teams card
  return s;
}

/* Edit something already written to Jira and write it again, in place: the same ticket is updated (or the
   same comment edited), never a second one created. */
async function rewrite(id, patch, user) {
  const db = store.load();
  const s = db.suggestions.find(x => x.id === id);
  if (!s) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
  if (s.status === 'applying') throw Object.assign(new Error('Already being written to Jira'), { status: 409 });
  if (s.status !== 'approved') throw Object.assign(new Error('Only items already written to Jira can be re-written'), { status: 409 });
  const before = {}; const changed = {};
  for (const k of ['title', 'detail', 'newDueDate', 'owner']) if (k in patch && patch[k] !== s[k]) { before[k] = s[k]; changed[k] = [s[k], patch[k]]; }
  const m = db.meetings.find(x => x.id === s.meetingId) || { title: 'Delivery health check', date: s.createdAt };
  const prevStatus = s.status;
  s.status = 'applying'; s.applyingBy = user.name; s.applyingSince = new Date().toISOString();
  Object.assign(s, Object.fromEntries(Object.keys(changed).map(k => [k, patch[k]])));
  store.save();
  try {
    const r = await jira.reapply(s, m, user);
    s.jira = { ...(s.jira || {}), ...r, createdKey: (s.jira && s.jira.createdKey) || r.createdKey, commentId: r.commentId || (s.jira && s.jira.commentId) };
  } catch (e) {
    Object.assign(s, before); s.status = prevStatus; delete s.applyingBy; delete s.applyingSince; store.save(); throw e;
  }
  s.status = 'approved'; delete s.applyingBy; delete s.applyingSince;
  s.rewrittenBy = user.name; s.rewrittenAt = new Date().toISOString();
  store.audit(user.name, 'rewrite', s.id, `${s.kind} ${(s.jira && s.jira.createdKey) || s.jiraKey || ''} ${JSON.stringify(changed)}${s.jira && s.jira.dryRun ? ' (dry run)' : ''}`);
  store.save();
  return s;
}

const EDITABLE = ['title', 'detail', 'newDueDate', 'owner', 'jiraKey', 'kind', 'project'];
function edit(id, patch, user) {
  const db = store.load();
  const s = db.suggestions.find(x => x.id === id);
  if (!s) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
  if (s.status !== 'pending') throw Object.assign(new Error(`Already ${s.status}`), { status: 409 });
  const changed = {};
  for (const k of EDITABLE) if (k in patch && patch[k] !== s[k]) { changed[k] = [s[k], patch[k]]; s[k] = patch[k]; }
  s.editedBy = user.name; s.editedAt = new Date().toISOString();
  store.audit(user.name, 'edit', s.id, JSON.stringify(changed));
  store.save();
  return s;
}

/* Meetings analysed before the plan feed existed (or while it failed): give them the plan pass
   once, newest last so the latest brief wins. Only meetings after the shipped plan's asOf.
   A meeting that already has a result is skipped, so a normal restart costs nothing; one whose
   analysis keeps failing is retried at most BACKFILL_TRIES times, so a restart loop can't run up
   a Claude bill. "Re-analyse" on the meeting still works after that. */
const BACKFILL_TRIES = 3;
async function backfillPlanFeed(by = 'backfill') {
  const db = store.load();
  const asOf = (feed.baselineAsOf && feed.baselineAsOf('dayone')) || '';
  const todo = db.meetings.filter(m => m.status === 'analysed' && m.notesText && String(m.date || '').slice(0, 10) > asOf
    && ((m.projects || []).includes('dayone') || /day\s*one/i.test(m.title || '')) && !(m.planFeed && m.planFeed.dayone && !m.planFeed.dayone.error) && ((m.planFeed && m.planFeed.dayone && m.planFeed.dayone.tries) || 0) < BACKFILL_TRIES)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (const m of todo) {
    try { m.planFeed = { dayone: await feed.analyse('dayone', m) }; store.audit(by, 'plan-feed', m.id, `dayone: ${m.planFeed.dayone.proposals || 0} plan proposals`); }
    catch (e) { const tries = ((m.planFeed && m.planFeed.dayone && m.planFeed.dayone.tries) || 0) + 1; m.planFeed = { dayone: { error: e.message, tries } }; }
    store.save();
  }
  return { meetings: todo.length };
}

module.exports = { ingest, syncGranola, decide, edit, rewrite, backfillPlanFeed };
