/* PM Copilot agent HTTP API + dashboard host. No framework; every route below is the whole surface.

   Identity is the AI-factory Product Center's (productcenter.js): its JWT is the bearer token
   here, and passwords are never seen by this server. Roles & Access maps its roles onto this
   dashboard's own permissions.

   Public
   GET  /                                   the dashboard (docs/DayOne_NTPE_Program_Kanban_EN.html)
   GET  /api/health                         config status (no secrets)
   POST /api/login {username,password}      → {token, user}   (proxied to Product Center)
   Signed in
   POST /api/logout
   GET  /api/me                             user + effective permissions
   GET  /api/portfolio                      portfolio data, filtered to the role's projects
   GET  /api/suggestions?status=            page: todo      (only projects the user may see)
   GET  /api/meetings, /api/meetings/:id    page: history
   GET  /api/audit                          page: history
   POST /api/suggestions/:id/approve|reject|edit|rewrite     action: approve (rewrite = update what was already written to Jira)
   GET  /api/teams/members                  people in the registered Teams chat  action: approve
   POST /api/teams/nudge {to,id,item,reason} Luna @mentions them in that chat     action: approve
   GET  /api/insight                        delivery health + meeting-vs-Jira gaps   approve + every project
   POST /api/insight/remind {key}           a finding → pending comment to-do        approve + every project
   POST /api/insight/gap {project, id}      a gap → pending new-ticket to-do         approve + every project
   POST /api/sync, /api/meetings/import, /api/meetings/:id/reanalyse   action: ingest
   GET  /api/program/:project               the project's plan data (phases, tasks, dependencies)
   GET  /api/plan/:project                  plan edits (Gantt) for a project the user may see
   POST /api/plan/:project/tasks/:id        {fields, before}   action: edit_plan
   POST /api/plan/:project/tasks/:id/reset                     action: edit_plan
   POST /api/plan/:project/milestone        {date, name}       action: edit_plan
   POST /api/plan/:project/proposals/decide {sig, decision, proposal, taskId, field, value}  action: edit_plan
   POST /api/plan/:project/proposals/withdraw {sig}            action: edit_plan
   POST /api/jira/sync                      run the Jira read sync now                    action: edit_plan
   Roles & Access (page: users)
   GET  /api/admin/catalog                  pages, actions, projects that roles can grant
   GET  /api/admin/roles  | POST /api/admin/roles   {roles:[...]} replaces the matrix
   GET  /api/admin/access | POST /api/admin/access  {byRole,byUser} Product Center -> these roles
   Accounts themselves are added, disabled and reset in the Product Center, not here. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const cfg = require('./config');
const store = require('./store');
const agent = require('./agent');
const granola = require('./granola');
const jira = require('./jira');
const auth = require('./auth');
const P = require('./permissions');
const plan = require('./plan');
const jirasync = require('./jirasync');
const projects = require('./projects');
const feed = require('./programfeed');
const teams = require('./teams');
const insight = require('./insight');

const DASHBOARD = path.join(cfg.ROOT, '..', 'docs', 'DayOne_NTPE_Program_Kanban_EN.html');
const nudgeLog = new Map();   // user name -> timestamps of recent Luna reminders
const err = (status, message) => Object.assign(new Error(message), { status });

function cors(req, res) {
  const origin = req.headers.origin;
  const any = cfg.allowedOrigins.includes('*');
  if (any || (origin && cfg.allowedOrigins.includes(origin))) res.setHeader('Access-Control-Allow-Origin', any ? '*' : origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
const send = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let b = ''; req.on('data', c => { b += c; if (b.length > 5e6) reject(err(413, 'Body too large')); });
  req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(err(400, 'Body must be JSON')); } });
});
const signedIn = (u) => { if (!u) throw err(401, 'Please sign in'); };
const page = (u, id) => { signedIn(u); if (!u.perms.pages.includes(id)) throw err(403, 'Your role does not include this page'); };
const action = (u, id) => { signedIn(u); if (!u.perms.actions.includes(id)) throw err(403, 'Your role does not allow this'); };
/* Delivery health names people and their load and spans every client: approvers who see every
   project only. A client role never has 'approve'. */
const insightUser = (u) => { signedIn(u); if (!(u.perms.actions.includes('approve') && u.perms.projects.includes('*'))) throw err(403, 'Delivery health is for approvers who see every project'); };
const INSIGHT_MEETING = (s) => ({ id: null, title: 'Delivery health check', date: s.createdAt, url: null });
const seesMeeting = (u, m) => u.perms.projects.includes('*') || (m.projects || []).some(p => P.canSeeProject(u.perms, p));

/* Simple login throttle: 8 failures per username+IP per 15 minutes. */
const fails = new Map();
function throttle(key) {
  const now = Date.now(), f = (fails.get(key) || []).filter(t => now - t < 15 * 60000);
  fails.set(key, f);
  if (f.length >= 8) throw err(429, 'Too many failed sign-ins. Try again in 15 minutes.');
  return () => { f.push(now); fails.set(key, f); };
}

const meetingCard = (m, db, u) => {
  const s = db.suggestions.filter(x => x.meetingId === m.id && P.canSeeProject(u.perms, x.project));
  return { id: m.id, source: m.source, title: m.title, date: m.date, url: m.url, attendees: m.attendees, summary: m.summary || [],
    projects: (m.projects || []).filter(p => P.canSeeProject(u.perms, p)), status: m.status, error: m.error, ingestedAt: m.ingestedAt, jiraContext: m.jiraContext,
    counts: { pending: s.filter(x => x.status === 'pending').length, approved: s.filter(x => x.status === 'approved').length, rejected: s.filter(x => x.status === 'rejected').length } };
};

async function route(req, res, user) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  let m;

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(DASHBOARD).pipe(res);
  }
  if (req.method === 'GET' && p === '/api/health') {
    const db = store.load();
    return send(res, 200, { ok: true, model: cfg.anthropic.model, claude: !!cfg.anthropic.apiKey, granola: granola.configured(),
      signIn: { provider: cfg.productCenter.label, url: cfg.productCenter.url },
      jiraCredentials: jira.hasCreds(), jiraDryRun: jira.dryRun(), teams: { configured: teams.configured(), registered: teams.registered() },
      // The sign-in screen reads this before anyone has signed in, so it stays public — but only
      // for operational status. The client roster is not status: on a public URL it is a list of
      // who we work for, readable by anyone who knows the path. whoIs() gives null without a token.
      ...(user ? {
        jiraProjects: projects.list().map(p => ({ id: p.id, client: p.client || p.label, filter: p.filterName || null })),
        jiraFiltersRefreshedAt: projects.refreshedAt(),
        dayonePlanFeed: (feed.merged('dayone') || {}).feed || null,
      } : {}),
      lastGranolaSync: db.sync.lastGranolaSync,
      lastJiraSync: db.sync.lastJiraSync ? { at: db.sync.lastJiraSync.at, ok: db.sync.lastJiraSync.ok, error: db.sync.lastJiraSync.error || null } : null,
      nextJiraSync: db.sync.nextJiraSync || null });
  }
  if (req.method === 'POST' && p === '/api/login') {
    const body = await readBody(req);
    const fail = throttle(`${String(body.username || '').toLowerCase()}|${req.socket.remoteAddress}`);
    try { const r = await auth.login(body.username, body.password); store.audit(r.user.displayName, 'login', r.user.id); store.save(); return send(res, 200, r); }
    catch (e) {
      // Only a rejected credential counts against the throttle. A Product Center outage (503) or
      // a person with no access yet (403) is not a guess, and locking them out would hide the
      // real problem behind a second, wrong one.
      if (e.status === 401) fail();
      throw e;
    }
  }

  signedIn(user);
  const db = store.load();
  if (req.method === 'POST' && p === '/api/logout') { auth.logout(user.token); return send(res, 200, { ok: true }); }
  if (req.method === 'GET' && p === '/api/me') { const { token, ...u } = user; return send(res, 200, u); }

  if (req.method === 'GET' && p === '/api/portfolio') {
    // Each role receives only its projects. Without the Portfolio page you get the project list
    // (for the project switcher) and nothing else; portfolio-wide narrative needs every project.
    const all = jirasync.readPortfolio();
    const sees = (id) => P.canSeeProject(user.perms, id);
    const projects = all.projects.filter(x => sees(x.id));
    if (!user.perms.pages.includes('portfolio')) {
      return send(res, 200, { asOf: all.asOf, projects: projects.map(x => ({ id: x.id, name: x.name, client: x.client, kind: x.kind, health: x.health, drill: x.drill,
        phase: x.phase, headline: x.headline, stages: x.stages, tickets: [], risks: [], next: [] })), tickets: [], asks: [], events: [], text: {} });
    }
    const wide = user.perms.projects.includes('*');
    return send(res, 200, { asOf: all.asOf, syncedAt: all.syncedAt || null, projects, tickets: all.tickets.filter(t => sees(t.proj)),
      asks: all.asks.filter(a => wide || sees(a.proj)), events: all.events.filter(e => wide || sees(e.proj)), text: wide ? all.text : {} });
  }

  if (req.method === 'GET' && p === '/api/teams/members') {
    action(user, 'approve');
    const ready = teams.configured() && teams.registered();
    return send(res, 200, { ready, members: ready ? (await teams.members()).map(({ id, name, email }) => ({ id, name, email })) : [] });
  }
  if (req.method === 'GET' && p === '/api/insight') {
    insightUser(user);
    const h = insight.compute(jirasync.readOpen());
    const pending = db.suggestions.filter(s => s.source === 'insight' && ['pending', 'applying'].includes(s.status));
    for (const f of h.findings) { const q = pending.find(s => s.jiraKey === f.key); if (q) f.queued = q.id; }
    const g = insight.gaps();
    const gaps = Object.entries(g).map(([proj, v]) => ({ proj, project: (projects.byId(proj) || {}).label || proj, meeting: v.meeting, at: v.at,
      items: v.items.map(it => ({ ...it, queued: it.sugId && (db.suggestions.find(s => s.id === it.sugId) || {}).status || null })) }))
      .sort((a, b) => String(b.meeting.date).localeCompare(String(a.meeting.date)));
    return send(res, 200, { ...h, gaps });
  }

  if (req.method === 'GET' && p === '/api/suggestions') {
    page(user, 'todo');
    const st = url.searchParams.get('status');
    const list = db.suggestions.filter(s => (!st || s.status === st) && P.canSeeProject(user.perms, s.project)).map(s => {
      const mt = db.meetings.find(x => x.id === s.meetingId) || (s.source === 'insight' ? INSIGHT_MEETING(s) : {});
      return { ...s, meeting: { id: mt.id, title: mt.title, date: mt.date, url: mt.url } };
    }).sort((a, b) => String(b.meeting.date).localeCompare(String(a.meeting.date)));
    return send(res, 200, { suggestions: list, jiraDryRun: jira.dryRun() });
  }
  if (req.method === 'GET' && p === '/api/meetings') { page(user, 'history'); return send(res, 200, { meetings: db.meetings.filter(x => seesMeeting(user, x)).map(x => meetingCard(x, db, user)) }); }
  if (req.method === 'GET' && (m = p.match(/^\/api\/meetings\/([\w-]+)$/))) {
    page(user, 'history');
    const mt = db.meetings.find(x => x.id === m[1]); if (!mt || !seesMeeting(user, mt)) throw err(404, 'Meeting not found');
    // Full notes cover every project discussed, so only users who see all projects get them.
    const full = user.perms.projects.includes('*');
    return send(res, 200, { ...meetingCard(mt, db, user), notesText: full ? mt.notesText : null,
      suggestions: db.suggestions.filter(s => s.meetingId === mt.id && P.canSeeProject(user.perms, s.project)) });
  }
  if (req.method === 'GET' && p === '/api/audit') {
    page(user, 'history');
    const visible = new Set(db.suggestions.filter(s => P.canSeeProject(user.perms, s.project)).map(s => s.id));
    const all = user.perms.projects.includes('*');
    return send(res, 200, { audit: db.audit.filter(a => all || visible.has(a.target)).slice(0, 200) });
  }

  /* The program data the DayOne pages draw from. It used to be baked into the dashboard HTML,
     where anyone who could load the page could read it; served here it sits behind the same role
     check as everything else, so an unauthenticated visitor gets the sign-in screen and nothing
     else. 404 rather than 403 for a project they may not see, matching /api/plan: telling someone
     a project exists is itself something to decide, not a default. */
  if (req.method === 'GET' && (m = p.match(/^\/api\/program\/([a-z0-9-]+)$/))) {
    if (!P.canSeeProject(user.perms, m[1])) throw err(404, 'Project not found');
    const file = path.join(cfg.DATA_DIR, `${m[1]}-program.json`);
    if (!fs.existsSync(file)) throw err(404, 'Project not found');
    return send(res, 200, feed.merged(m[1]));   // baseline + what Granola meetings added since
  }

  if (req.method === 'GET' && (m = p.match(/^\/api\/plan\/([a-z0-9-]+)$/))) {
    if (!P.canSeeProject(user.perms, m[1])) throw err(404, 'Project not found');
    const out = plan.get(m[1]);
    if (m[1] === 'dayone') out.jira = jirasync.readDayone();
    return send(res, 200, out);
  }
  if (req.method === 'GET' && p === '/api/admin/catalog') { page(user, 'users'); return send(res, 200, { pages: P.PAGES, actions: P.ACTIONS, projects: P.projectCatalog() }); }
  if (req.method === 'GET' && p === '/api/admin/roles') { page(user, 'users'); return send(res, 200, { roles: auth.roles() }); }
  if (req.method === 'GET' && p === '/api/admin/access') {
    page(user, 'users');
    // Every Product Center role we know of: its own dictionary, plus anything already mapped (so a
    // role it has since renamed or dropped still shows, rather than vanishing with its mapping).
    const a = auth.access();
    const names = Object.assign({}, user.pcRoleNames || {});
    for (const k of Object.keys(a.byRole)) if (!(k in names)) names[k] = k;
    return send(res, 200, { access: a, pcRoles: names, signIn: { provider: cfg.productCenter.label, url: cfg.productCenter.url } });
  }

  if (req.method !== 'POST') throw err(404, 'Not found');
  const body = await readBody(req);

  if (p === '/api/teams/nudge') {
    action(user, 'approve');
    // Luna speaks in a chat the client may be in, so nothing here is taken on trust: the project is
    // required and must be visible to the caller, the item must be one that exists in that project,
    // and the free text is cleaned and capped before it is put in a message.
    const project = String(body.project || '');
    if (!project || !P.canSeeProject(user.perms, project)) throw err(404, 'Project not found');
    const id = String(body.id || '').trim();
    const known = new Set(['New', '新建']);
    for (const t of feed.currentTasks(project)) { known.add(String(t.id)); if (t.jira) known.add(String(t.jira)); }
    for (const x of db.suggestions) if (x.status === 'pending' && (x.project === project || (x.projects || []).includes(project)) && x.jiraKey) known.add(String(x.jiraKey));
    if (!known.has(id)) throw err(404, 'No such item in that project');
    const now = Date.now(), recent = (nudgeLog.get(user.name) || []).filter(t => now - t < 60000);
    if (recent.length >= 10) throw err(429, 'Too many reminders in a minute: wait a little');
    nudgeLog.set(user.name, [...recent, now]);
    const clean = (v, n) => String(v || '').replace(/https?:\/\/\S+/gi, '').replace(/[<>\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
    const item = clean(body.item, 160), reason = clean(body.reason, 120);
    const r = await teams.nudge({ to: String(body.to || ''), id, item, reason, by: user.name });
    store.audit(user.name, 'teams-nudge', id, `@${r.to}: ${item.slice(0, 120)}`); store.save();
    return send(res, 200, r);
  }
  if (p === '/api/insight/remind') {
    insightUser(user);
    const f = insight.compute(jirasync.readOpen()).findings.find(x => x.key === body.key);
    if (!f) throw err(404, 'No such finding: the ticket is not open, or nothing is wrong with it');
    const dup = db.suggestions.find(s => s.source === 'insight' && s.jiraKey === f.key && ['pending', 'applying'].includes(s.status));
    if (dup) return send(res, 200, { suggestion: dup, existing: true });
    const s = { id: store.id('sug'), meetingId: null, status: 'pending', createdAt: new Date().toISOString(), createdBy: user.name, ...insight.reminder(f) };
    db.suggestions.push(s); store.audit(user.name, 'insight-remind', s.id, `${f.key}: ${f.flags.join(', ')}`); store.save();
    return send(res, 200, { suggestion: s });
  }
  if (p === '/api/insight/gap') {
    insightUser(user);
    const g = insight.gapSuggestion(String(body.project || ''), String(body.id || ''));
    if (!g) throw err(404, 'No such gap');
    if (g.gap.sugId) { const prev = db.suggestions.find(s => s.id === g.gap.sugId); if (prev && prev.status !== 'rejected') return send(res, 200, { suggestion: prev, existing: true }); }
    const s = { id: store.id('sug'), meetingId: g.meeting.id, status: 'pending', createdAt: new Date().toISOString(), createdBy: user.name, ...g.suggestion };
    db.suggestions.push(s); insight.markQueued(body.project, body.id, s.id); store.audit(user.name, 'insight-gap', s.id, `${body.project}: ${s.title}`); store.save();
    return send(res, 200, { suggestion: s });
  }

  if (p.startsWith('/api/admin/')) {
    page(user, 'users');
    const log = (a, t, d) => { store.audit(user.name, a, t, d); store.save(); };
    if (p === '/api/admin/roles') { const r = auth.saveRoles(body.roles || []); log('roles-save', 'roles', r.map(x => x.name).join(', ')); return send(res, 200, { roles: r }); }
    if (p === '/api/admin/access') {
      const a = auth.saveAccess(body);
      const n = Object.keys(a.byUser).length;
      log('access-save', 'access', Object.entries(a.byRole).map(([k, v]) => `${k}→${v.join('/') || '—'}`).join(', ') + (n ? ` · ${n} named` : ''));
      return send(res, 200, { access: a });
    }
    throw err(404, 'Not found');
  }

  if ((m = p.match(/^\/api\/plan\/([a-z0-9-]+)\/(tasks\/([\w-]+)(\/reset)?|milestone)$/))) {
    action(user, 'edit_plan');
    const project = m[1];
    if (!P.canSeeProject(user.perms, project)) throw err(404, 'Project not found');
    const log = (target, detail) => { store.audit(user.name, 'plan-edit', `${project}:${target}`, detail); store.save(); };
    if (m[2] === 'milestone') { const ms = plan.editMilestone(project, body, user.name); log('milestone', JSON.stringify(ms)); return send(res, 200, { milestone: ms }); }
    if (m[4]) { plan.resetTask(project, m[3], user.name); log(m[3], 'reset to original'); return send(res, 200, plan.get(project)); }
    // Status, owner and target date of a task fed by Jira are owned by Jira; change them there.
    const jd = project === 'dayone' ? jirasync.readDayone() : null;
    const linked = jd && (jd.tasks[m[3]] || (jd.extra || []).find(x => x.key === m[3]));
    if (linked) { const owned = ['status', 'owner', 'due'].filter(k => k in (body.fields || {})); if (owned.length) throw err(400, `${owned.join(', ')} come from Jira ${linked.key}; change them in Jira`); }
    const r = plan.editTask(project, m[3], body.fields, body.before, user.name);
    log(m[3], Object.keys(body.fields || {}).join(', '));
    return send(res, 200, r);
  }
  if ((m = p.match(/^\/api\/plan\/([a-z0-9-]+)\/proposals\/(decide|withdraw)$/))) {
    action(user, 'edit_plan');
    const project = m[1];
    if (!P.canSeeProject(user.perms, project)) throw err(404, 'Project not found');
    if (m[2] === 'withdraw') { const r = plan.withdraw(project, body.sig, user.name); store.audit(user.name, 'meeting-withdraw', `${project}:proposal`, String(body.sig || '').slice(0, 120)); store.save(); return send(res, 200, r); }
    if (body.decision === 'approved' && body.taskId && body.field && project === 'dayone' && ['status', 'owner', 'due'].includes(body.field)) {
      const jd = jirasync.readDayone(); const linked = jd && (jd.tasks[body.taskId] || (jd.extra || []).find(x => x.key === body.taskId));
      if (linked) throw err(400, `${body.field} of ${body.taskId} comes from Jira ${linked.key}; change it in Jira`);
    }
    const d = plan.decide(project, body, user.name);
    store.audit(user.name, 'meeting-' + d.status, `${project}:${body.taskId || 'action'}`, `${(d.proposal.meetingTitle || '')} ${d.proposal.meetingDate || ''} · ${body.field || (d.proposal.newValue && d.proposal.newValue.title) || ''}`); store.save();
    return send(res, 200, { decision: d, plan: plan.get(project) });
  }
  if (p === '/api/jira/sync') { action(user, 'edit_plan'); return send(res, 200, await jirasync.runAll(user.name)); }
  if (p === '/api/sync') { action(user, 'ingest'); return send(res, 200, await agent.syncGranola(user.name)); }
  if (p === '/api/meetings/import') {
    action(user, 'ingest');
    if (!body.text || body.text.trim().length < 40) throw err(400, 'Paste the meeting notes in "text"');
    const r = await agent.ingest({ source: 'manual', sourceId: null, title: body.title || 'Imported meeting', date: body.date || new Date().toISOString(),
      attendees: body.attendees || [], notesText: body.text, url: null }, user.name);
    return send(res, 200, meetingCard(r.meeting, store.load(), user));
  }
  if ((m = p.match(/^\/api\/meetings\/([\w-]+)\/reanalyse$/))) {
    action(user, 'ingest');
    const mt = db.meetings.find(x => x.id === m[1]); if (!mt) throw err(404, 'Meeting not found');
    const r = await agent.ingest({ ...mt, updatedAt: `re-${Date.now()}` }, user.name);
    return send(res, 200, meetingCard(r.meeting, store.load(), user));
  }
  if ((m = p.match(/^\/api\/suggestions\/([\w-]+)\/(approve|reject|edit|rewrite)$/))) {
    action(user, 'approve');
    const s = db.suggestions.find(x => x.id === m[1]);
    if (!s || !P.canSeeProject(user.perms, s.project)) throw err(404, 'Suggestion not found');
    if (m[2] === 'edit') { if (body.project && !P.canSeeProject(user.perms, body.project)) throw err(403, 'You cannot move a to-do to a project you cannot see'); return send(res, 200, agent.edit(m[1], body, user)); }
    if (m[2] === 'rewrite') return send(res, 200, await agent.rewrite(m[1], body, user));
    return send(res, 200, await agent.decide(m[1], m[2], user, body));
  }
  throw err(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  // Teams (Bot Framework) calls in with its own signed token, not a dashboard session: handled
  // before whoIs() so that token is never sent to Product Center. Unknown or unverified → 401.
  if (req.method === 'POST' && /\/api\/teams\/messages\/?$/.test(new URL(req.url, 'http://x').pathname)) {
    try {
      const activity = await readBody(req);
      await teams.verify(req.headers.authorization, activity);
      console.log('[teams] activity:', activity.type, (activity.conversation || {}).conversationType || '-');
      await teams.handle(activity, { decide: agent.decide, store, permsFor: auth.permsForEmail, canSee: P.canSeeProject });
      res.writeHead(200); return res.end();
    } catch (e) {
      // 401s used to leave no trace, which made "Teams never reached us" and "we rejected it" look identical.
      // The reasons are fixed strings from teams.verify (never token or message content).
      if (e.status === 401) console.warn('[teams] rejected:', e.message); else console.error('[teams]', e);
      return send(res, e.status === 401 ? 401 : 500, { error: e.status === 401 ? 'Unauthorized' : 'Teams handler failed' });
    }
  }
  try { await route(req, res, await auth.whoIs(req)); }
  catch (e) { if (!e.status) console.error(e); if (!res.headersSent) send(res, e.status || 500, { error: e.message }); }
});

if (require.main === module) {
  auth.roles(); auth.access();   // write the default matrix and mapping on first start
  server.listen(cfg.port, () => {
    console.log(`PM Copilot agent on :${cfg.port} · dashboard at / · model ${cfg.anthropic.model} · Granola ${granola.configured() ? 'on' : 'off'} · Jira ${jira.dryRun() ? 'dry-run' : 'LIVE writes'}`);
    console.log(`Sign-in: ${cfg.productCenter.label} at ${cfg.productCenter.url} — accounts and passwords live there`);
    if (jira.hasCreds()) jira.refreshProjects().then(r => console.log('[jira] project filters:', r)).catch(e => console.warn('[jira] project filters:', e.message));
    const nj = jirasync.schedule();
    console.log(nj ? `Jira sync: next run ${nj.toISOString()} (Mon–Fri 24:00 SGT)${jira.hasCreds() ? '' : ' — needs JIRA_EMAIL and JIRA_API_TOKEN'}` : 'Jira sync: off');
    if (cfg.anthropic.apiKey) setTimeout(() => agent.backfillPlanFeed().then(r => r.meetings && console.log('[plan-feed] backfilled', r)).catch(e => console.warn('[plan-feed]', e.message)), 10000);
    if (granola.configured() && cfg.granola.syncMinutes > 0) {
      const tick = () => agent.syncGranola('scheduler').then(r => r.notes && console.log('[sync]', r)).catch(e => console.warn('[sync]', e.message));
      setTimeout(tick, 3000); setInterval(tick, cfg.granola.syncMinutes * 60000);
    }
  });
}
module.exports = { server };
