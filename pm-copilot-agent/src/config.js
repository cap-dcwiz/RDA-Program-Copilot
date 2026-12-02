/* Loads .env (no dependency) and exposes typed config. */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
const env = (k, d = '') => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const bool = (k, d) => { const v = env(k, ''); return v === '' ? d : /^(1|true|yes)$/i.test(v); };

/* Jira "Client" dropdown (customfield_10034) option ids per portfolio project, so tickets the
   agent creates carry the right client and show up in the portfolio JQL. */
const CLIENT_OPTIONS = {
  dayone: { id: '10152', label: 'DayOne NTP-E' },
  bdc:    { id: '10029', label: 'BDC MY2' },
  bdx:    { id: '10028', label: 'BDx SIN1' },
  cmide:  { id: '10083', label: 'CMI-DE1-Germany' },
  cmisg:  { id: '10031', label: 'CMI-SGDC' },
  imdc:   { id: '10085', label: 'Iron Mountain SIN1' },
};

module.exports = {
  ROOT,
  DATA_DIR: process.env.DATA_DIR || path.join(ROOT, 'data'),   // tests point this at a temp copy
  anthropic: { apiKey: env('ANTHROPIC_API_KEY'), model: env('ANTHROPIC_MODEL', 'claude-sonnet-5-5') },
  // Approving meeting to-dos from a Teams chat (teams.js). Off until TEAMS_APP_ID/PASSWORD are set.
  teams: {
    appId: env('TEAMS_APP_ID'), password: env('TEAMS_APP_PASSWORD'), tenantId: env('TEAMS_TENANT_ID'),
    appType: env('TEAMS_APP_TYPE', 'SingleTenant'),
    // Who may approve or reject from Teams: their Teams sign-in email / UPN, comma-separated.
    approvers: env('TEAMS_APPROVERS').split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    // Only these projects' to-dos are posted to the chat; empty = all.
    projects: env('TEAMS_PROJECTS').split(',').map(x => x.trim()).filter(Boolean),
    backlogLimit: Number(env('TEAMS_BACKLOG_LIMIT', '10')),
    dashboardUrl: env('DASHBOARD_URL', 'https://ai-factory.demo.rda.ai/DeliveryCopilot/'),
  },
  granola: {
    apiKey: env('GRANOLA_API_KEY'),
    baseUrl: env('GRANOLA_BASE_URL', 'https://public-api.granola.ai'),
    folderId: env('GRANOLA_FOLDER_ID'),
    titleFilter: env('GRANOLA_TITLE_FILTER').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    lookbackDays: Number(env('GRANOLA_LOOKBACK_DAYS', '14')),
    syncMinutes: Number(env('GRANOLA_SYNC_MINUTES', '15')),
  },
  jira: {
    baseUrl: env('JIRA_BASE_URL', 'https://projects-teams.atlassian.net').replace(/\/$/, ''),
    email: env('JIRA_EMAIL'),
    token: env('JIRA_API_TOKEN'),
    projectKey: env('JIRA_PROJECT_KEY', 'BA'),
    jql: env('JIRA_JQL', 'project = BA AND "client[dropdown]" != RDA AND status NOT IN (Done, Backlog) ORDER BY cf[10019] ASC'),
    issueTypeId: env('JIRA_ISSUE_TYPE_ID', '10006'),
    // Project BA requires a fix version on every new issue. Blank = the current quarter's
    // "Q<n> <yyyy>" version (e.g. "Q4 2026"); set a version name to pin one instead.
    fixVersion: env('JIRA_FIX_VERSION'),
    // Writes go out under the one JIRA_EMAIL account, which is also the creator and reporter of new
    // tickets. Who approved is named at the end of every description and comment ("approved by …").
    // Project filters (see projects.js): only filters owned by these people count, by Jira display
    // name or accountId. Empty = every visible filter of the form "client[dropdown]" = "X".
    // New tasks for these projects go under the epic, so they also show in the project view
    // (the DayOne sync reads the epic's children). "dayone=BA-2380,other=BA-1".
    projectEpics: Object.fromEntries(env('JIRA_PROJECT_EPICS', 'dayone=BA-2380').split(',').map(p => p.split('=').map(x => x.trim())).filter(([k, v]) => k && v)),
    filterOwners: env('JIRA_FILTER_OWNERS').split(',').map(x => x.trim()).filter(Boolean),
    clientField: env('JIRA_CLIENT_FIELD', 'customfield_10034'),
    dryRun: bool('JIRA_DRY_RUN', true),
    // Nightly read sync. Default: the end of every working day, Mon–Fri 24:00 Singapore time
    // (= 00:00 Tue–Sat). JIRA_SYNC=off disables it; the "Sync now" button still works.
    sync: env('JIRA_SYNC', 'on') !== 'off',
    syncTz: env('JIRA_SYNC_TZ_OFFSET', '+08:00'),
    // Delivery health (insight.js): every open client ticket, Backlog included, so overdue and
    // forgotten tickets show. The Portfolio query above leaves Backlog out on purpose.
    openJql: env('JIRA_OPEN_JQL', 'project = BA AND "client[dropdown]" is not EMPTY AND "client[dropdown]" != RDA AND statusCategory != Done ORDER BY key ASC'),
    dayoneJql: env('DAYONE_JQL', 'project = BA AND (parent = BA-2380 OR summary ~ "DayOne-NTPE") ORDER BY key ASC'),
  },
  CLIENT_OPTIONS,
  /* Sign-in is delegated to the AI-factory Product Center; this agent never stores a password.
     Default is the Product Center's own nginx on this VM's port 80, which proxies /api/ to it —
     reachable from a host process without joining ai-factory-net. Note it is the ORIGIN only:
     /api/login and /api/me are appended. */
  productCenter: {
    url: env('PRODUCT_CENTER_URL', 'http://127.0.0.1').replace(/\/$/, ''),
    // How long a verified token is trusted before Product Center is asked again. Short, because
    // it is also how long someone stays signed in here after being disabled there.
    cacheSeconds: Number(env('PRODUCT_CENTER_CACHE_SECONDS', '60')),
    // Shown on the sign-in screen so people know which account to use.
    label: env('PRODUCT_CENTER_LABEL', 'AI-factory Product Center'),
  },
  port: Number(env('PORT', '8790')),
  allowedOrigins: env('ALLOWED_ORIGINS', '*').split(',').map(s => s.trim()).filter(Boolean),
};
