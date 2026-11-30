/* Offline: two approvals of the same to-do in quick succession write to Jira once. The second
   is refused while the first is still in flight (BA-2447 got the same comment three times). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cfg = require('../src/config');
const FILE = path.join(cfg.DATA_DIR, 'store.json');
const had = fs.existsSync(FILE) ? fs.readFileSync(FILE) : null;
const jira = require('../src/jira');
const store = require('../src/store');
const agent = require('../src/agent');
let calls = 0, fail = false;
jira.apply = async () => { calls++; await new Promise(r => setTimeout(r, 200)); if (fail) throw new Error('Jira down'); return { dryRun: false, url: 'u' }; };
const me = { name: 'zhangzhaoning' };
(async () => {
  try {
    const db = store.load();
    db.suggestions.push({ id: 'race1', status: 'pending', kind: 'comment', jiraKey: 'BA-1', title: 't', meetingId: 'none' },
      { id: 'race2', status: 'pending', kind: 'comment', jiraKey: 'BA-2', title: 't', meetingId: 'none' });
    // Three clicks, none awaited before the next.
    const r = await Promise.allSettled([agent.decide('race1', 'approve', me), agent.decide('race1', 'approve', me), agent.decide('race1', 'approve', me)]);
    assert.equal(calls, 1, 'Jira written once');
    assert.deepEqual(r.map(x => x.status), ['fulfilled', 'rejected', 'rejected']);
    assert.equal(r[1].reason.status, 409);
    assert.equal(db.suggestions.find(s => s.id === 'race1').status, 'approved');
    // A failed write puts it back to pending so it can be tried again.
    fail = true;
    await assert.rejects(agent.decide('race2', 'approve', me), /Jira down/);
    assert.equal(db.suggestions.find(s => s.id === 'race2').status, 'pending');
    console.log('decide race ok');
  } finally { if (had) fs.writeFileSync(FILE, had); else fs.rmSync(FILE, { force: true }); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
