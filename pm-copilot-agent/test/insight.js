/* Offline: delivery health is computed from the open-ticket file, a finding becomes a reminder,
   and the meeting-vs-Jira pass keeps only the latest meeting per project. Claude is stubbed. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmc-insight-'));
Object.assign(process.env, { DATA_DIR: dir, ANTHROPIC_API_KEY: 'x', JIRA_EMAIL: '', JIRA_API_TOKEN: '' });
// Filters as the Jira refresh writes them: DayOne NTP-E and BDC MY2 are projects, "DayOne" (old value) is not.
fs.writeFileSync(path.join(dir, 'jira-filters.json'), JSON.stringify({ filters: [
  { id: '1', name: 'DayOne', client: 'DayOne NTP-E', owner: 'Sherry' }, { id: '2', name: 'BDC', client: 'BDC MY2', owner: 'Sherry' }] }));

let answer;
global.fetch = async (url) => {
  assert.match(url, /api\.anthropic\.com/);
  return { ok: true, status: 200, json: async () => ({ model: 'stub', content: [{ type: 'tool_use', name: 'record_untracked_commitments', input: answer }] }) };
};
const insight = require('../src/insight');

const T = (key, o) => ({ key, url: `https://x/browse/${key}`, title: key, statusName: 'Backlog', status: 'planned', owner: 'Mingchen', due: null, updated: '2026-11-30', client: 'DayOne NTP-E', proj: 'dayone', ...o });
const open = { syncedAt: '2026-12-02T00:00:00Z', tickets: [
  T('BA-1', { due: '2026-11-27' }),                                            // overdue 5 days
  T('BA-2', { updated: '2026-07-31' }),                                        // stale 124 days, no due date
  T('BA-3', { status: 'blocked', statusName: 'Blocked', updated: '2026-09-14', client: 'BDC MY2', proj: 'bdc', owner: 'Lin' }),
  T('BA-4', { owner: null, due: '2026-12-20' }),                               // unassigned, on track
  T('BA-5', { client: 'DayOne', proj: null, updated: '2026-11-25' }),          // client no filter selects
] };

(async () => {
  const h = insight.compute(open, '2026-12-02');
  assert.deepEqual(h.totals, { open: 5, dated: 2, overdue: 1, nodue: 3, stale: 2, blocked: 1, unassigned: 1, orphan: 1 });
  const d = h.projects.find(p => p.id === 'dayone');
  assert.equal(d.label, 'DayOne NTP-E'); assert.deepEqual([d.open, d.overdue, d.nodue, d.ontrack], [3, 1, 1, 1]); assert.deepEqual(d.idle, [2, 0, 0, 1]);
  assert.ok(h.projects.find(p => p.id === 'client:DayOne'));
  const top = h.owners[0];
  assert.equal(top.name, 'Mingchen'); assert.equal(top.count, 3); assert.ok(top.heavy);
  assert.equal(h.findings[0].key, 'BA-3');                                      // blocked first
  assert.ok(!h.findings.some(f => f.key === 'BA-4' && !f.flags.includes('unassigned')));

  const r = insight.reminder(h.findings.find(f => f.key === 'BA-1'));
  assert.equal(r.kind, 'comment'); assert.equal(r.jiraKey, 'BA-1'); assert.equal(r.project, 'dayone'); assert.equal(r.source, 'insight');
  assert.match(r.detail, /5 days past its due date \(2026-11-27\)/);
  assert.match(insight.reminderText(h.findings.find(f => f.key === 'BA-5')), /no project filter selects/);

  // Meeting vs Jira.
  answer = { items: [{ title: 'Complete NTPE southbound BMS integration', detail: 'VM and point list ready.', owner: null, due: null, evidence: 'NTPE Edge integration: not yet done', why: 'Client said it is late.' }] };
  const m = { id: 'mtg_1', title: 'DayOne NTP-E Weekly', date: '2026-11-27T09:30:00+08:00', notesText: 'n' };
  assert.equal((await insight.analyseGaps('dayone', m, open, [])).items, 1);
  const g = insight.gapSuggestion('dayone', 'mtg_1-1');
  assert.equal(g.suggestion.kind, 'new_ticket'); assert.equal(g.suggestion.project, 'dayone'); assert.equal(g.meeting.id, 'mtg_1');
  insight.markQueued('dayone', 'mtg_1-1', 'sug_9');
  assert.equal(insight.gaps().dayone.items[0].sugId, 'sug_9');
  // An older meeting does not replace a newer one.
  answer = { items: [] };
  assert.equal((await insight.analyseGaps('dayone', { ...m, id: 'mtg_0', date: '2026-11-20' }, open, [])).skipped, 'older meeting');
  assert.equal(insight.gaps().dayone.meeting.id, 'mtg_1');
  console.log('insight ok');
})().catch((e) => { console.error(e); process.exitCode = 1; });
