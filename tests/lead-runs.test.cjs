const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { leadRunRegistry, readLeadRoles, readLeadRolesSync, leadBatch, bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');

// A pane's bootstrap beside a project, and a temp root reached through a junction (Windows) or symlink to the real folder.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-lead-runs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, 'project'), runtime = path.join(root, 'runtime-a1'), temp = path.join(root, 'temp'), linked = path.join(root, 'linked');
  for (const dir of [projectPath, runtime, temp]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.symlinkSync(temp, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const sessionKey = randomUUID();
  const bootstrap = path.join(runtime, 'pane.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath, sessionKey, pipeName: 'x' }),
    { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode.env', 'format=agentrix.session-mode\nversion=1\nmode=conductor\n', { mode: 0o600 });
  return { projectPath, linked, bootstrap, sessionKey };
}

test('a run whose folder lies under the real path of a linked temp root stays valid and is read back', async t => {
  const fx = fixture(t), artifacts = await createRoleArtifacts(fx.linked), id = randomUUID();
  const entry = { id, seat: 'backend', title: 'Synthetic run', cwd: fx.projectPath, out: path.join(artifacts.folder, 'answer.md'), artifacts,
    agent: 'claude', allow: [], readOnly: false, calledAt: Date.now(), observedStartAt: Date.now() };
  const registry = leadRunRegistry(fx.bootstrap, fx.linked, new Map(), Date.now);
  assert.equal(registry.validate(entry), true);
  await registry.save([entry]);
  const runs = new Map();
  await leadRunRegistry(fx.bootstrap, fx.linked, runs, Date.now).load();
  assert.equal(runs.get(id)?.out, entry.out);
});

test('runs.json caches verified parses by (mtimeMs, size), reuses the bootstrap read, and polls asynchronously', async t => {
  const fx = fixture(t), artifacts = await createRoleArtifacts(fx.linked), id = randomUUID(), batchId = randomUUID();
  bindRoleConversation(fx.bootstrap, 'claude', 'thread-1');
  const entry = { id, seat: 'backend', title: 'Cached run', cwd: fx.projectPath, out: path.join(artifacts.folder, 'answer.md'), artifacts,
    agent: 'claude', allow: [], readOnly: false, calledAt: 100, observedStartAt: 100, batch: { id: batchId, members: [id] } };
  const registry = leadRunRegistry(fx.bootstrap, fx.linked, new Map(), () => 100);
  await registry.load();
  await registry.save([entry]);

  const openSync = t.mock.method(fs, 'openSync');
  const openAsync = t.mock.method(fs.promises, 'open');
  const syncFiles = () => openSync.mock.calls.map(call => String(call.arguments[0]));
  const asyncFiles = () => openAsync.mock.calls.map(call => String(call.arguments[0]));

  const binding = { terminalId: 'pane', sessionKey: fx.sessionKey, projectPath: fx.projectPath };
  const firstSync = readLeadRolesSync(fx.bootstrap, binding);
  assert.equal(firstSync.length, 1);
  assert.equal(syncFiles().filter(file => file === fx.bootstrap).length, 1, 'manifestSession reads bootstrap once instead of twice');
  assert.equal(syncFiles().filter(file => file.endsWith('runs.json')).length, 1);

  openSync.mock.resetCalls();
  const secondSync = readLeadRolesSync(fx.bootstrap, binding);
  assert.equal(secondSync.length, 1);
  assert.equal(syncFiles().filter(file => file.endsWith('runs.json')).length, 0, 'unchanged runs.json is served from cache');
  firstSync[0].title = 'mutated';
  assert.equal(secondSync[0].title, 'Cached run', 'cached runs return isolated clones');

  // High-frequency async exports avoid synchronous file opens and reuse the shared cache.
  openSync.mock.resetCalls();
  openAsync.mock.resetCalls();
  const asyncRoles = await readLeadRoles(fx.bootstrap, binding);
  const batch = await leadBatch(fx.bootstrap, id);
  assert.equal(asyncRoles.length, 1);
  assert.equal(batch?.id, batchId);
  assert.equal(syncFiles().length, 0, 'async polling performs zero synchronous file opens');
  assert.equal(asyncFiles().filter(file => file.endsWith('runs.json')).length, 0, 'async path shares the verified runs.json cache');

  // Updating runs.json invalidates the cache immediately.
  await registry.save([{ ...entry, title: 'Updated run' }]);
  openAsync.mock.resetCalls();
  const updated = await readLeadRoles(fx.bootstrap, binding);
  assert.equal(updated[0].title, 'Updated run');
  assert.equal(asyncFiles().filter(file => file.endsWith('runs.json')).length, 1);
});
