/* Jira Cloud REST v3. Reads open tickets for context; writes approved suggestions.
   With JIRA_DRY_RUN=true (default) or no credentials, writes are logged but not sent. */
const fs = require('fs');
const path = require('path');
const cfgAll = require('./config');
const cfg = cfgAll.jira;
const projects = require('./projects');

const hasCreds = () => !!(cfg.email && cfg.token);
const auth = () => 'Basic ' + Buffer.from(`${cfg.email}:${cfg.token}`).toString('base64');
const browse = (key) => `${cfg.baseUrl}/browse/${key}`;

async function call(method, pathname, body) {
  const res = await fetch(cfg.baseUrl + pathname, {
    method, headers: { Authorization: auth(), Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Jira ${method} ${pathname} → HTTP ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

/* Plain text → Atlassian Document Format, one paragraph per line. `mention` ({accountId, name})
   puts an @mention of that person at the start, which Jira turns into a notification. */
const adf = (text, mention) => {
  const content = String(text).split(/\n/).map(line =>
    line.trim() ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph', content: [] });
  if (mention && mention.accountId) {
    const at = { type: 'mention', attrs: { id: mention.accountId, text: `@${mention.name || ''}` } };
    content[0] = { type: 'paragraph', content: [at, { type: 'text', text: ' ' }, ...(content[0].content || [])] };
  }
  return { type: 'doc', version: 1, content };
};

/* Who a ticket is assigned to, for the @mention on a comment. null when unassigned or unreadable. */
async function assigneeOf(key) {
  if (!key || !hasCreds()) return null;
  try {
    const i = await call('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=assignee`);
    const a = i.fields && i.fields.assignee;
    return a && a.accountId ? { accountId: a.accountId, name: a.displayName } : null;
  } catch (e) { console.warn('[jira] assignee lookup failed:', e.message); return null; }
}

/* Jira users who can be assigned in the project, by a name or an email. Only an unambiguous hit is used:
   an exact display-name / email match, or the single result. A guess at a person is worse than blank. */
async function assignable(query) {
  const q = new URLSearchParams({ project: cfg.projectKey, query: String(query).trim(), maxResults: '10' });
  const r = await call('GET', `/rest/api/3/user/assignable/search?${q}`);
  return (Array.isArray(r) ? r : []).filter(u => u.accountId && u.active !== false && (!u.accountType || u.accountType === 'atlassian'));
}
const pickUser = (list, query) => {
  const n = String(query).trim().toLowerCase();
  const exact = list.filter(u => String(u.displayName || '').toLowerCase() === n || String(u.emailAddress || '').toLowerCase() === n);
  if (exact.length === 1) return exact[0];
  return list.length === 1 ? list[0] : null;
};
/* The assignee for a new ticket: the person the meeting named, else whoever approved it. null = leave blank. */
async function assigneeFor(s, approver) {
  if (!hasCreds()) return null;
  const tries = [];
  if (s.owner) tries.push(['owner', s.owner]);
  if (approver && typeof approver === 'object') { if (approver.email) tries.push(['approver', approver.email]); const nm = approver.displayName || approver.name; if (nm) tries.push(['approver', nm]); }
  for (const [how, q] of tries) {
    try { const u = pickUser(await assignable(q), q); if (u) return { accountId: u.accountId, name: u.displayName, how }; }
    catch (e) { console.warn('[jira] assignee lookup failed:', e.message); }
  }
  return null;
}

/* Open tickets the model may map suggestions onto. Live when credentials exist, else the snapshot. */
async function openTickets() {
  if (hasCreds()) {
    try {
      const q = new URLSearchParams({ jql: cfg.jql, maxResults: '100', fields: `summary,status,assignee,duedate,updated,${cfg.clientField}` });
      const r = await call('GET', `/rest/api/3/search/jql?${q}`);
      return { live: true, tickets: (r.issues || []).map(i => ({
        key: i.key, summary: i.fields.summary, status: i.fields.status && i.fields.status.name,
        assignee: i.fields.assignee ? i.fields.assignee.displayName : null, due: i.fields.duedate || null,
        client: i.fields[cfg.clientField] ? i.fields[cfg.clientField].value : null, updated: i.fields.updated })) };
    } catch (e) { console.warn('[jira] live read failed, using snapshot:', e.message); }
  }
  const snap = JSON.parse(fs.readFileSync(path.join(cfgAll.DATA_DIR, 'jira.snapshot.json'), 'utf8'));
  return { live: false, takenAt: snap.takenAt, tickets: snap.tickets };
}

/* Every write is sent with the shared JIRA_EMAIL account, which is therefore the author, creator
   and reporter. Who approved is named in the footer of every description and comment. */
const approverLabel = (u) => typeof u === 'string' ? u : `${u.displayName || u.name || u.username}${u.email ? ` (${u.email})` : ''}`;

/* Build the exact requests an approval sends, so dry-run shows what live mode would do.
   `approver` is the signed-in user (or a plain name, for older callers). */
function plan(s, meeting, approver, mention, assignee) {
  const footer = `\n— PM Copilot · from "${meeting.title}" (${String(meeting.date).slice(0, 10)}) · approved by ${approverLabel(approver)}`;
  const quote = s.evidence ? `\nMeeting note: "${s.evidence}"` : '';
  // Existing ticket: a comment that @mentions its assignee. New work: a new task, the content in its description.
  if (s.kind === 'comment') return [{ method: 'POST', path: `/rest/api/3/issue/${s.jiraKey}/comment`, body: { body: adf(s.detail + quote + footer, mention) } }];
  if (s.kind === 'due_date') return [
    { method: 'PUT', path: `/rest/api/3/issue/${s.jiraKey}`, body: { fields: { duedate: s.newDueDate } } },
    { method: 'POST', path: `/rest/api/3/issue/${s.jiraKey}/comment`, body: { body: adf(`Due date set to ${s.newDueDate}. ${s.detail || ''}${quote}${footer}`, mention) } },
  ];
  if (s.kind === 'new_ticket') {
    const fields = { project: { key: cfg.projectKey }, issuetype: { id: cfg.issueTypeId }, summary: s.title,
      description: adf(`${s.detail || ''}${s.owner ? `\nOwner named in meeting: ${s.owner}` : ''}${quote}${footer}`) };
    if (s.newDueDate) fields.duedate = s.newDueDate;
    if (assignee && assignee.accountId) fields.assignee = { accountId: assignee.accountId };
    // BA rejects a create without one ("修复版本 是必需的"). Quarter taken in Singapore time.
    const sg = new Date(Date.now() + 8 * 3600000);
    fields.fixVersions = [{ name: cfg.fixVersion || `Q${Math.floor(sg.getUTCMonth() / 3) + 1} ${sg.getUTCFullYear()}` }];
    // The client value is what the project's Jira filter selects on, so the new task lands in it.
    const p = projects.byId(s.project);
    if (p) fields[cfg.clientField] = p.optionId ? { id: p.optionId } : { value: p.client || p.label };
    if (cfg.projectEpics[s.project]) fields.parent = { key: cfg.projectEpics[s.project] };
    return [{ method: 'POST', path: '/rest/api/3/issue', body: { fields } }];
  }
  throw new Error(`Unknown suggestion kind: ${s.kind}`);
}

async function apply(s, meeting, approver) {
  const mention = s.kind === 'new_ticket' ? null : await assigneeOf(s.jiraKey);
  const assignee = s.kind === 'new_ticket' ? await assigneeFor(s, approver) : null;
  const steps = plan(s, meeting, approver, mention, assignee);
  const live = !cfg.dryRun && hasCreds();
  if (!live) return { dryRun: true, steps, url: s.jiraKey ? browse(s.jiraKey) : null, assignee: assignee ? assignee.name : undefined,
    note: cfg.dryRun ? 'JIRA_DRY_RUN=true: nothing was written to Jira' : 'No Jira credentials: nothing was written to Jira' };
  const results = []; let note;
  for (const st of steps) {
    try { results.push(await call(st.method, st.path, st.body)); }
    catch (e) {
      // An epic link Jira refuses (wrong hierarchy, epic closed) is dropped; the task is still created. Same for
      // an assignee the project's screens refuse: better an unassigned ticket than none.
      const f = st.body && st.body.fields;
      if (f && f.parent && /parent/i.test(e.message)) { delete f.parent; note = 'Not filed under the project epic: Jira refused the parent'; }
      else if (f && f.assignee && /assignee/i.test(e.message)) { delete f.assignee; assignee.refused = true; note = 'Created without an assignee: Jira refused it'; }
      else throw e;
      results.push(await call(st.method, st.path, st.body));
    }
  }
  const createdKey = s.kind === 'new_ticket' ? results[0].key : null;
  const last = results[results.length - 1] || {};
  return { dryRun: false, steps: steps.map(x => ({ method: x.method, path: x.path })), createdKey, url: browse(createdKey || s.jiraKey),
    commentId: s.kind === 'new_ticket' ? undefined : last.id,
    assignee: assignee && !assignee.refused ? assignee.name : undefined, assignedBy: assignee && !assignee.refused ? assignee.how : undefined,
    mentioned: mention ? mention.name : undefined,
    note };
}

/* Write an edit to something already written. A ticket this tool created is updated in place (title,
   description, due date, assignee); a comment is edited where Jira allows it, otherwise a new, marked
   comment is added. Nothing is created twice. */
async function reapply(s, meeting, approver) {
  const key = (s.jira && s.jira.createdKey) || s.jiraKey;
  if (!key) throw new Error('This item has no Jira ticket to update');
  const stamp = `\n— PM Copilot · edited by ${approverLabel(approver)} · from "${meeting.title}" (${String(meeting.date).slice(0, 10)})`;
  const quote = s.evidence ? `\nMeeting note: "${s.evidence}"` : '';
  const steps = [];
  let assignee = null;
  if (s.kind === 'new_ticket' && s.jira && s.jira.createdKey) {
    const fields = { summary: s.title, description: adf(`${s.detail || ''}${s.owner ? `\nOwner named in meeting: ${s.owner}` : ''}${quote}${stamp}`) };
    if (s.newDueDate) fields.duedate = s.newDueDate;
    assignee = await assigneeFor(s, approver);
    if (assignee) fields.assignee = { accountId: assignee.accountId };
    steps.push({ method: 'PUT', path: `/rest/api/3/issue/${key}`, body: { fields } });
  } else {
    if (s.kind === 'due_date' && s.newDueDate) steps.push({ method: 'PUT', path: `/rest/api/3/issue/${key}`, body: { fields: { duedate: s.newDueDate } } });
    const text = (s.kind === 'due_date' ? `Due date set to ${s.newDueDate}. ${s.detail || ''}` : s.detail) + quote + stamp;
    const cid = s.jira && s.jira.commentId;
    steps.push(cid ? { method: 'PUT', path: `/rest/api/3/issue/${key}/comment/${cid}`, body: { body: adf(text) } }
                   : { method: 'POST', path: `/rest/api/3/issue/${key}/comment`, body: { body: adf(`(Updated) ${text}`) } });
  }
  const live = !cfg.dryRun && hasCreds();
  if (!live) return { dryRun: true, steps, url: browse(key), assignee: assignee ? assignee.name : undefined,
    note: cfg.dryRun ? 'JIRA_DRY_RUN=true: nothing was written to Jira' : 'No Jira credentials: nothing was written to Jira' };
  let commentId; let note;
  for (const st of steps) {
    try { const r = await call(st.method, st.path, st.body); if (st.method === 'POST' && r && r.id) commentId = r.id; }
    catch (e) {
      const f = st.body && st.body.fields;
      if (f && f.assignee && /assignee/i.test(e.message)) { delete f.assignee; assignee = null; note = 'Updated without changing the assignee: Jira refused it'; await call(st.method, st.path, st.body); }
      else throw e;
    }
  }
  return { dryRun: false, steps: steps.map(x => ({ method: x.method, path: x.path })), url: browse(key), commentId,
    assignee: assignee ? assignee.name : undefined, note };
}

/* ---------- read helpers for the nightly sync ---------- */
async function searchAll(jql, fields) {
  const out = []; let token = null;
  do {
    const q = new URLSearchParams({ jql, maxResults: '100', fields: fields.join(',') });
    if (token) q.set('nextPageToken', token);
    const r = await call('GET', `/rest/api/3/search/jql?${q}`);
    out.push(...(r.issues || []));
    token = r.isLast === false ? r.nextPageToken : null;
  } while (token);
  return out;
}
/* ADF → plain text, enough for a one-line "latest update". */
function adfText(n) {
  if (!n) return '';
  if (typeof n === 'string') return n;
  if (n.type === 'text') return n.text || '';
  if (n.type === 'mention') return (n.attrs && n.attrs.text) || '';
  if (n.type === 'hardBreak') return '\n';
  const inner = (n.content || []).map(adfText).join(n.type === 'doc' || n.type === 'bulletList' || n.type === 'orderedList' ? '\n' : '');
  return ['paragraph', 'listItem', 'heading'].includes(n.type) ? inner + '\n' : inner;
}
async function issue(key, fields) {
  return call('GET', `/rest/api/3/issue/${key}?fields=${encodeURIComponent(fields.join(','))}`);
}
async function lastComment(key) {
  const r = await call('GET', `/rest/api/3/issue/${key}/comment?orderBy=-created&maxResults=1`);
  const c = (r.comments || [])[0];
  if (!c) return null;
  const text = adfText(c.body).replace(/\n{2,}/g, '\n').trim();
  return { at: c.created, by: c.author ? c.author.displayName : null, text: text.slice(0, 600) };
}

const refreshProjects = () => projects.refresh(call);
module.exports = { refreshProjects, assigneeOf, assigneeFor, reapply, searchAll, issue, lastComment, adfText, openTickets, apply, plan, hasCreds, browse, dryRun: () => cfg.dryRun || !hasCreds() };
