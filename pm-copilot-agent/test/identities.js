/* Offline: a Teams approver's rights come from their Delivery Copilot account, found by email.
   A dashboard sign-in records the account; Roles & Access changes apply at once. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cfg = require('../src/config');
const files = ['identities.json', 'roles.json', 'access.json'].map(n => path.join(cfg.DATA_DIR, n));
const saved = files.map(f => fs.existsSync(f) ? fs.readFileSync(f) : null);
const pc = require('../src/productcenter');
pc.verify = async (t) => ({ 'tok-s': { username: 'zhangzhaoning', displayName: 'Selena Zhang', email: 'Selena.Zhang@rda.ai', pcRoles: ['operator'] },
  'tok-v': { username: 'viewer1', displayName: 'Viewer', email: 'viewer1@rda.ai', pcRoles: ['viewer'] } })[t] || null;
const auth = require('../src/auth');
(async () => {
  try {
    files.forEach(f => fs.rmSync(f, { force: true }));
    // Never signed in: unknown, no rights.
    let r = auth.permsForEmail('selena.zhang@rda.ai');
    assert.equal(r.known, false); assert.ok(!r.perms.actions.includes('approve'));
    // Signs in on the web (operator -> rda-manager, which may approve).
    await auth.whoIs({ headers: { authorization: 'Bearer tok-s' } });
    await auth.whoIs({ headers: { authorization: 'Bearer tok-v' } });
    r = auth.permsForEmail('SELENA.zhang@rda.ai');
    assert.equal(r.known, true); assert.ok(r.perms.actions.includes('approve'));
    assert.ok(!auth.permsForEmail('viewer1@rda.ai').perms.actions.includes('approve'));
    // Admin removes the mapping on Roles & Access -> no approve in Teams either, no restart.
    const a = auth.access(); a.byRole.operator = []; a.byUser['someone-admin@rda.ai'] = ['admin']; auth.saveAccess(a);
    assert.ok(!auth.permsForEmail('selena.zhang@rda.ai').perms.actions.includes('approve'));
    // A person mapped by name works without a recorded sign-in.
    const b = auth.access(); b.byUser['sherry.liu@rda.ai'] = ['rda-manager']; auth.saveAccess(b);
    r = auth.permsForEmail('sherry.liu@rda.ai'); assert.equal(r.known, true); assert.ok(r.perms.actions.includes('approve'));
    // Nothing sensitive stored.
    assert.ok(!/tok-/.test(fs.readFileSync(files[0], 'utf8')));
    console.log('teams identities ok');
  } finally { files.forEach((f, i) => saved[i] ? fs.writeFileSync(f, saved[i]) : fs.rmSync(f, { force: true })); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
