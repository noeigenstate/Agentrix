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

test('writeLeadRuns keeps durable conversation runs.json when bootstrap rotates right after rename, while still cleaning ephemeral manifests', async t => {
  const fx = fixture(t), artifacts1 = await createRoleArtifacts(fx.linked), artifacts2 = await createRoleArtifacts(fx.linked);
  const id1 = randomUUID(), id2 = randomUUID();
  const makeEntry = (id, artifacts, title) => ({ id, seat: 'backend', title, cwd: fx.projectPath, out: path.join(artifacts.folder, 'answer.md'),
    artifacts, agent: 'claude', allow: [], readOnly: false, calledAt: 100, observedStartAt: 100 });
  const channel = bindRoleConversation(fx.bootstrap, 'claude', 'thread-1');
  const runsFile = path.join(channel.root, 'runs.json');
  const registry = leadRunRegistry(fx.bootstrap, fx.linked, new Map(), () => 100);
  await registry.load();
  await registry.save([makeEntry(id1, artifacts1, 'First')]);

  const realRename = fs.renameSync.bind(fs);
  const renameMock = t.mock.method(fs, 'renameSync', (from, to) => {
    realRename(from, to);
    if (to === runsFile) fs.rmSync(fx.bootstrap, { force: true });
  });
  await registry.save([makeEntry(id2, artifacts2, 'Second')]);
  renameMock.mock.restore();
  assert.equal(fs.existsSync(runsFile), true, 'durable runs.json must survive a bootstrap change right after rename');

  const nextKey = randomUUID();
  fs.writeFileSync(fx.bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane',
    projectPath: fx.projectPath, sessionKey: nextKey, pipeName: 'x' }), { mode: 0o600 });
  bindRoleConversation(fx.bootstrap, 'claude', 'thread-1');
  const recovered = await readLeadRoles(fx.bootstrap, { terminalId: 'pane', sessionKey: nextKey, projectPath: fx.projectPath });
  assert.deepEqual(recovered.map(run => run.id).sort(), [id1, id2].sort());

  // Ephemeral lead-runs-<pane>.json (no durable role conversation) is still removed if bootstrap vanishes right after rename.
  const ephFx = fixture(t), ephArtifacts = await createRoleArtifacts(ephFx.linked), ephId = randomUUID();
  const ephFile = path.join(path.dirname(ephFx.bootstrap), 'lead-runs-pane.json');
  const ephRegistry = leadRunRegistry(ephFx.bootstrap, ephFx.linked, new Map(), () => 100);
  await ephRegistry.load();
  const ephRename = t.mock.method(fs, 'renameSync', (from, to) => {
    realRename(from, to);
    if (to === ephFile) fs.rmSync(ephFx.bootstrap, { force: true });
  });
  await ephRegistry.save([makeEntry(ephId, ephArtifacts, 'Ephemeral')]);
  ephRename.mock.restore();
  assert.equal(fs.existsSync(ephFile), false);
});

test('concurrent rename and transient I/O errors during runs.json reads retry instead of returning empty or wiping peers', async t => {
  const fx = fixture(t), artifacts1 = await createRoleArtifacts(fx.linked), artifacts2 = await createRoleArtifacts(fx.linked);
  const id1 = randomUUID(), id2 = randomUUID(), batchId = randomUUID();
  const makeEntry = (id, artifacts, title) => ({ id, seat: 'backend', title, cwd: fx.projectPath, out: path.join(artifacts.folder, 'answer.md'),
    artifacts, agent: 'claude', allow: [], readOnly: false, calledAt: 100, observedStartAt: 100, batch: { id: batchId, members: [id1] } });
  const channel = bindRoleConversation(fx.bootstrap, 'claude', 'thread-1');
  const runsFile = path.join(channel.root, 'runs.json');
  const registry = leadRunRegistry(fx.bootstrap, fx.linked, new Map(), () => 100);
  await registry.load();
  await registry.save([makeEntry(id1, artifacts1, 'First')]);
  const binding = { terminalId: 'pane', sessionKey: fx.sessionKey, projectPath: fx.projectPath };

  // Async readers (readLeadRoles, leadBatch, load) retry when lstat and open observe different inodes.
  let asyncSwaps = 1;
  const realOpenAsync = fs.promises.open.bind(fs.promises);
  const asyncOpenMock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await realOpenAsync(file, ...args);
    if (String(file) === runsFile && asyncSwaps > 0) {
      asyncSwaps--;
      const realStat = handle.stat.bind(handle);
      handle.stat = async () => Object.assign(await realStat(), { ino: -1 });
    }
    return handle;
  });
  assert.equal((await readLeadRoles(fx.bootstrap, binding)).length, 1);
  await registry.save([makeEntry(id1, artifacts1, 'First v2')]);
  asyncSwaps = 1;
  assert.equal((await leadBatch(fx.bootstrap, id1))?.id, batchId);
  await registry.save([makeEntry(id1, artifacts1, 'First v3')]);
  asyncSwaps = 1;
  const loaded = new Map();
  await leadRunRegistry(fx.bootstrap, fx.linked, loaded, () => 100).load();
  assert.equal(loaded.has(id1), true);
  asyncOpenMock.mock.restore();

  // Sync readLeadRolesSync retries a concurrent atomic rename inode mismatch instead of returning [].
  await registry.save([makeEntry(id1, artifacts1, 'First v4')]);
  let syncSwaps = 1, runsFd = -1;
  const realOpenSync = fs.openSync.bind(fs);
  const trackOpen = t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = realOpenSync(file, ...args);
    if (String(file) === runsFile) runsFd = fd;
    return fd;
  });
  const realFstat = fs.fstatSync.bind(fs);
  const fstatMock = t.mock.method(fs, 'fstatSync', fd => {
    const stat = realFstat(fd);
    if (fd === runsFd && syncSwaps > 0) { syncSwaps--; return Object.assign(stat, { ino: -1 }); }
    return stat;
  });
  assert.equal(readLeadRolesSync(fx.bootstrap, binding).length, 1);
  assert.equal(syncSwaps, 0);
  fstatMock.mock.restore();
  trackOpen.mock.restore();

  // Persistent EMFILE during save never wipes existing runs; a single transient EMFILE retries and saves both.
  await registry.save([makeEntry(id1, artifacts1, 'First v5')]);
  const alwaysFail = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (String(file) === runsFile) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    return realOpenSync(file, ...args);
  });
  await registry.save([makeEntry(id2, artifacts2, 'Second')]);
  alwaysFail.mock.restore();
  assert.deepEqual((await readLeadRoles(fx.bootstrap, binding)).map(run => run.id), [id1]);

  let transientFail = 1;
  const onceFail = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (String(file) === runsFile && transientFail > 0) {
      transientFail--;
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    }
    return realOpenSync(file, ...args);
  });
  await registry.save([makeEntry(id2, artifacts2, 'Second')]);
  onceFail.mock.restore();
  assert.deepEqual((await readLeadRoles(fx.bootstrap, binding)).map(run => run.id).sort(), [id1, id2].sort());
});

test('transient I/O errors while checking artifact stamps do not expire unread ended runs', async t => {
  const fx = fixture(t), artifacts = await createRoleArtifacts(fx.linked), id = randomUUID();
  bindRoleConversation(fx.bootstrap, 'claude', 'thread-1');
  let clock = 100;
  const registry = leadRunRegistry(fx.bootstrap, fx.linked, new Map(), () => clock);
  await registry.load();
  const entry = { id, seat: 'backend', title: 'Unread ended', cwd: fx.projectPath, out: path.join(artifacts.folder, 'answer.md'),
    artifacts, agent: 'claude', allow: [], readOnly: false, calledAt: 100, observedStartAt: 100, end: 'exit', endedAt: 100, observedEndAt: 100 };
  await registry.save([entry]);

  clock = 100 + 31 * 60 * 1000;
  const realLstat = fs.lstatSync.bind(fs);
  const lstatMock = t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (String(target) === artifacts.folder) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    return realLstat(target, ...args);
  });
  await registry.save([]);
  lstatMock.mock.restore();
  const binding = { terminalId: 'pane', sessionKey: fx.sessionKey, projectPath: fx.projectPath };
  assert.deepEqual((await readLeadRoles(fx.bootstrap, binding)).map(run => run.id), [id], 'EMFILE must not evict an unread ended run');

  // Once the artifact folder is genuinely absent (ENOENT), retention expires it.
  fs.rmSync(artifacts.folder, { recursive: true, force: true });
  await registry.save([]);
  assert.deepEqual(await readLeadRoles(fx.bootstrap, binding), []);
});
