/* Offline: an item already written to Jira is re-written in place (PUT on the same ticket / comment),
   never created twice; a failed re-write leaves the item as it was. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cfg = require('../src/config');
const FILE = path.join(cfg.DATA_DIR, 'store.json');
const had = fs.existsSync(FILE) ? fs.readFileSync(FILE) : null;
const jira = require('../src/jira');
const store = require('../src/store');
const agent = require('../src/agent');
const me = { name: 'selena' };
const mt = { title: 'Weekly', date: '2026-12-02T10:00:00Z' };
(async () => {
  try {
    // jira.reapply, dry run (no credentials): which request would be sent
    let r = await jira.reapply({ kind: 'new_ticket', title: 'T2', detail: 'd', jira: { createdKey: 'BA-9' } }, mt, me);
    assert.equal(r.steps.length, 1); assert.equal(r.steps[0].method, 'PUT'); assert.equal(r.steps[0].path, '/rest/api/3/issue/BA-9');
    assert.equal(r.steps[0].body.fields.summary, 'T2');
    r = await jira.reapply({ kind: 'comment', jiraKey: 'BA-2696', detail: 'x', jira: { commentId: '77' } }, mt, me);
    assert.equal(r.steps[0].method, 'PUT'); assert.equal(r.steps[0].path, '/rest/api/3/issue/BA-2696/comment/77');
    r = await jira.reapply({ kind: 'comment', jiraKey: 'BA-2696', detail: 'x', jira: {} }, mt, me);
    assert.equal(r.steps[0].method, 'POST');
    await assert.rejects(jira.reapply({ kind: 'comment', detail: 'x' }, mt, me), /no Jira ticket/);

    // agent.rewrite
    const db = store.load();
    db.suggestions.push({ id: 'rw1', status: 'approved', kind: 'new_ticket', title: 'old', detail: 'd', meetingId: 'none', jira: { createdKey: 'BA-9' } },
      { id: 'rw2', status: 'pending', kind: 'comment', title: 't', meetingId: 'none' });
    let seen; const real = jira.reapply;
    jira.reapply = async (s) => { seen = { title: s.title, status: s.status }; return { dryRun: false, url: 'u' }; };
    const s = await agent.rewrite('rw1', { title: 'new', owner: 'Ann' }, me);
    assert.deepEqual(seen, { title: 'new', status: 'applying' });
    assert.equal(s.status, 'approved'); assert.equal(s.title, 'new'); assert.equal(s.jira.createdKey, 'BA-9');
    jira.reapply = async () => { throw new Error('Jira down'); };
    await assert.rejects(agent.rewrite('rw1', { title: 'zzz' }, me), /Jira down/);
    assert.equal(s.title, 'new'); assert.equal(s.status, 'approved');
    await assert.rejects(agent.rewrite('rw2', { title: 'x' }, me), e => e.status === 409);
    jira.reapply = real;
    console.log('rewrite ok');
  } finally { if (had) fs.writeFileSync(FILE, had); else fs.rmSync(FILE, { force: true }); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
