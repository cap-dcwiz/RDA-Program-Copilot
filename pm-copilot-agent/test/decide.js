/* Offline: one decision per suggestion, even when the clicks arrive together.

   The regression this pins is not hypothetical. BA-2447 carries three identical comments from
   2026-11-25 at 17:44:10.267, .484 and .725 — one approval clicked three times 217ms apart, each
   posting its own comment and each @-mentioning the assignee, because decide() checked
   `status !== 'pending'` and then awaited the Jira write before writing the status back.

   The store is stubbed, so this test neither reaches the network nor reads or writes data/. */
const assert = require('assert');
Object.assign(process.env, { ANTHROPIC_API_KEY: '', GRANOLA_API_KEY: '', JIRA_EMAIL: '', JIRA_API_TOKEN: '' });

const store = require('../src/store');
const jira = require('../src/jira');

const fixture = () => ({
  v: 1, audit: [], sync: {},
  meetings: [{ id: 'm1', title: 'DayOne NTP-E Weekly Meeting', date: '2026-11-20T09:30:00+08:00' }],
  suggestions: [{ id: 's1', status: 'pending', kind: 'comment', jiraKey: 'BA-2447', project: 'dayone',
    title: 'Update on ground floor model validation', detail: 'd', meetingId: 'm1' }],
});
let db = fixture();
store.load = () => db;
store.save = () => {};          // nothing here may touch data/store.json
/* audit() is stubbed as well, not for convenience: inside store.js it calls its own `load`, not the
   exported one, so leaving it alone would read the real data/store.json and append there instead of
   to the fixture — the assertion below would pass against the wrong object. */
store.audit = (by, action, target, detail) => { db.audit.unshift({ at: new Date().toISOString(), by, action, target, detail }); };

let calls = 0, fail = false;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
jira.apply = async () => {       // the window the old code decided inside
  calls++;
  await sleep(50);
  if (fail) throw new Error('Jira said no');
  return { dryRun: false, steps: [{ method: 'POST', path: '/rest/api/3/issue/BA-2447/comment' }],
    createdKey: null, url: 'https://projects-teams.atlassian.net/browse/BA-2447' };
};

const agent = require('../src/agent');
const user = { name: 'Selena Zhang', displayName: 'Selena Zhang', email: 'selena.zhang@rda.ai' };
const approvals = () => db.audit.filter(e => e.action === 'approve').length;

(async () => {
  // 1. Three clicks in the same tick: one Jira write, one audit entry, two 409s.
  const r = await Promise.allSettled([0, 1, 2].map(() => agent.decide('s1', 'approve', user)));
  const ok = r.filter(x => x.status === 'fulfilled'), no = r.filter(x => x.status === 'rejected');
  assert.equal(calls, 1, `Jira was written ${calls} times for one approval`);
  assert.equal(ok.length, 1, `${ok.length} decisions succeeded, expected 1`);
  assert.equal(no.length, 2, `${no.length} were rejected, expected 2`);
  for (const x of no) assert.equal(x.reason.status, 409, `expected 409, got ${x.reason.status} (${x.reason.message})`);
  assert.ok(no.some(x => x.reason.inFlight), 'a click landing mid-write should be marked inFlight');
  assert.equal(db.suggestions[0].status, 'approved');
  assert.equal(approvals(), 1, `audit recorded ${approvals()} approvals, expected 1`);

  // 2. The claim is released, so a later click gets the ordinary "already decided" 409.
  await assert.rejects(agent.decide('s1', 'approve', user), (e) => e.status === 409 && !e.inFlight);

  // 3. A failed Jira write releases the claim and leaves it pending, so it can be retried.
  db = fixture(); calls = 0; fail = true;
  await assert.rejects(agent.decide('s1', 'approve', user), /Jira said no/);
  assert.equal(db.suggestions[0].status, 'pending', 'a failed write must leave it approvable');
  fail = false;
  assert.equal((await agent.decide('s1', 'approve', user)).status, 'approved');
  assert.equal(calls, 2, 'the retry should have written exactly once more');

  // 4. Reject still works and never touches Jira.
  db = fixture(); calls = 0;
  const rj = await agent.decide('s1', 'reject', user, { reason: 'Duplicate' });
  assert.equal(rj.status, 'rejected'); assert.equal(rj.rejectReason, 'Duplicate');
  assert.equal(calls, 0, 'a rejection must not write to Jira');

  console.log('decide race ok');
})().catch(e => { console.error(e.message); process.exit(1); });
