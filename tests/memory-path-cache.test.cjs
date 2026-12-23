const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dbMod = require('../electron/features/memory/db.cjs');
const writeMod = require('../electron/features/memory/write.cjs');
const queryMod = require('../electron/features/memory/query.cjs');
const backupMod = require('../electron/features/memory/backup.cjs');
const importMod = require('../electron/features/memory/import-legacy.cjs');
const legacyFilesMod = require('../electron/features/memory/legacy-files.cjs');
const legacyCleanupMod = require('../electron/features/memory/legacy-cleanup.cjs');
const { createMainMemory, createMemoryOperations } = require('../electron/features/memory/ipc.cjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'ignore' });
const makeDeps = (storage = dbMod) => ({
  storage, ...writeMod, ...queryMod, ...backupMod, ...importMod, ...legacyFilesMod, ...legacyCleanupMod,
  importLegacyProject: async () => ({ skipped: true }),
  cleanupLegacyFiles: () => {},
});
const fact = id => ({ type: 'stop', id: 'run-' + id, messageId: 'm-' + id, at: 100, origin: 'owner', reason: 'owner_requested' });
const seg = { segment: { providerSessionId: 's1', agent: 'claude', runIds: [], startedAt: 0, endedAt: null }, terminalId: 't1', limit: 10 };

function pendingContains(dir, needle) {
  const pending = path.join(dir, 'pending-writes');
  return fs.existsSync(pending) && fs.readdirSync(pending).some(file => fs.readFileSync(path.join(pending, file), 'utf8').includes(needle));
}

function fakeMainMemory(userData, storage) {
  let onMessage;
  const worker = {
    on(event, fn) { if (event === 'message') onMessage = fn; },
    ref() {},
    unref() {},
    terminate() { return Promise.resolve(); },
    postMessage(msg) { queueMicrotask(() => onMessage?.({ id: msg.id, result: { available: true } })); },
  };
  return createMainMemory({ userData, startWorker: () => worker, storage });
}

function tempDirs(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), prefix + 'ud-'));
  t.after(async () => {
    for (const dir of [root, userData]) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, userData };
}

test('replacing a linked worktree with a new Git repo invalidates main and worker caches without leaking writes or reads', async t => {
  const { root, userData } = tempDirs(t, 'agx-pc-wt-');
  const mainRepo = path.join(root, 'main');
  const wtPath = path.join(root, 'slot');
  const movedWt = path.join(root, 'slot-moved');
  fs.mkdirSync(mainRepo);
  git(mainRepo, 'init', '-q');
  git(mainRepo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'wt', wtPath);

  const memory = fakeMainMemory(userData);
  const project = { id: 'p-wt', kind: 'local', path: wtPath };
  assert.equal(memory.recordControlFact(project, wtPath, fact('before')), true);

  const operate = createMemoryOperations(userData, makeDeps(), () => {}, { idleMs: 0 });
  const scope = { projectId: 'p-wt', cwd: wtPath, folder: wtPath, remote: false };
  try {
    await operate('write', { entries: [{
      id: 'e-old', kind: 'owner_ask', speaker_kind: 'owner', speaker_agent: 'claude',
      provider_session_id: 's1', metadata: { terminalId: 't1' }, provenance: 'hook_user_prompt', body: 'old-main',
    }] }, scope);

    fs.renameSync(wtPath, movedWt);
    fs.mkdirSync(wtPath);
    git(wtPath, 'init', '-q');

    assert.equal(memory.recordControlFact(project, wtPath, fact('new-repo-leak')), true);
    assert.equal(pendingContains(path.join(mainRepo, '.git', 'agentrix'), 'new-repo-leak'), false, 'control fact must not spool into old main repo');
    assert.equal(pendingContains(path.join(wtPath, '.git', 'agentrix'), 'new-repo-leak'), true, 'control fact spools into new repo');

    await operate('write', { entries: [{ id: 'e-new', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'new-repo' }] }, scope);
    const read = await operate('room-timeline', seg, scope);
    assert.equal(Boolean(read?.rows?.some(row => row.body === 'old-main')), false, 'directRead must not read old main repo');
  } finally {
    await operate('release', null, scope);
    await operate('flush', 1000, scope);
  }

  const mainDb = dbMod.openMemoryDb(path.join(mainRepo, '.git', 'agentrix', 'memory.db'), { readOnly: true });
  try {
    const mainIds = mainDb.prepare("SELECT id FROM timeline WHERE kind='owner_ask'").all().map(row => row.id);
    assert.equal(mainIds.includes('e-new'), false, 'new repo write must not land in old main DB');
    assert.equal(queryMod.listRunFacts(mainDb, { runId: 'run-new-repo-leak' }).length, 0);
  } finally { mainDb.close(); }
});

test('git init inside a cached subdirectory invalidates main and worker caches and prevents split-brain control facts', async t => {
  const { root, userData } = tempDirs(t, 'agx-pc-sub-');
  const parent = path.join(root, 'parent');
  const sub = path.join(parent, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  git(parent, 'init', '-q');

  const memory = fakeMainMemory(userData);
  const subProj = { id: 'p-sub', kind: 'local', path: sub };
  memory.recordControlFact(subProj, sub, fact('sub-before'));

  const operate = createMemoryOperations(userData, makeDeps(), () => {}, { idleMs: 0 });
  const parentScope = { projectId: 'p-parent', cwd: parent, folder: parent, remote: false };
  const subScope = { projectId: 'p-sub', cwd: sub, folder: sub, remote: false };
  try {
    await operate('write', { entries: [{
      id: 'parent-msg', kind: 'owner_ask', speaker_kind: 'owner', speaker_agent: 'claude',
      provider_session_id: 's1', metadata: { terminalId: 't1' }, provenance: 'hook_user_prompt', body: 'parent',
    }] }, parentScope);
    await operate('write', { entries: [{ id: 'sub-old', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'sub-old' }] }, subScope);

    git(sub, 'init', '-q');

    assert.equal(memory.recordControlFact(subProj, sub, fact('sub-after-git-init')), true);
    assert.equal(pendingContains(path.join(parent, '.git', 'agentrix'), 'sub-after-git-init'), false, 'control fact must not leak to parent');
    assert.equal(pendingContains(path.join(sub, '.git', 'agentrix'), 'sub-after-git-init'), true, 'control fact spools to new sub repo');

    await operate('control-fact', null, subScope);
    await operate('release', null, subScope);
    await operate('write', { entries: [{ id: 'sub-new', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'sub-new' }] }, subScope);
    const subRead = await operate('room-timeline', seg, subScope);
    assert.equal(Boolean(subRead?.rows?.some(row => row.body === 'parent')), false);
  } finally {
    await operate('release', null, subScope);
    await operate('release', null, parentScope);
    await operate('flush', 1000, parentScope);
  }

  const parentDb = dbMod.openMemoryDb(path.join(parent, '.git', 'agentrix', 'memory.db'), { readOnly: true });
  const subDb = dbMod.openMemoryDb(path.join(sub, '.git', 'agentrix', 'memory.db'), { readOnly: true });
  try {
    assert.equal(parentDb.prepare("SELECT id FROM timeline WHERE id='sub-new'").get(), undefined);
    assert.equal(queryMod.listRunFacts(subDb, { runId: 'run-sub-after-git-init' }).length, 1, 'sub DB received the control fact');
  } finally { parentDb.close(); subDb.close(); }
});

test('removing .git or deleting .git/HEAD invalidates cached Git locations and falls back to standalone memory', async t => {
  const { root, userData } = tempDirs(t, 'agx-pc-rm-');
  const mainRepo = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(mainRepo);
  git(mainRepo, 'init', '-q');
  git(mainRepo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'wt-b', wt);

  const operate = createMemoryOperations(userData, makeDeps(), () => {}, { idleMs: 0 });
  const wtScope = { projectId: 'p-wt', cwd: wt, folder: wt, remote: false };
  try {
    await operate('write', { entries: [{
      id: 'wt-1', kind: 'owner_ask', speaker_kind: 'owner', speaker_agent: 'claude',
      provider_session_id: 's1', metadata: { terminalId: 't1' }, provenance: 'hook_user_prompt', body: 'wt-before-detach',
    }] }, wtScope);
    fs.rmSync(path.join(wt, '.git'), { force: true });
    await operate('write', { entries: [{ id: 'wt-after', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'plain-dir' }] }, wtScope);
    const read = await operate('room-timeline', seg, wtScope);
    assert.equal(Boolean(read?.rows?.some(row => row.body === 'wt-before-detach')), false);
    assert.equal(fs.existsSync(path.join(wt, '.agentrix', 'memory.db')), true, 'detached worktree uses standalone .agentrix');
  } finally {
    await operate('release', null, wtScope);
    await operate('flush', 1000, wtScope);
  }
  const mainDb = dbMod.openMemoryDb(path.join(mainRepo, '.git', 'agentrix', 'memory.db'), { readOnly: true });
  try { assert.equal(mainDb.prepare("SELECT id FROM timeline WHERE id='wt-after'").get(), undefined); } finally { mainDb.close(); }

  // Broken .git without HEAD must not keep writing into .git/agentrix.
  const broken = path.join(root, 'broken');
  fs.mkdirSync(broken);
  git(broken, 'init', '-q');
  const memory = fakeMainMemory(userData);
  const brokenProj = { id: 'pb', kind: 'local', path: broken };
  memory.recordControlFact(brokenProj, broken, fact('broken-1'));
  fs.rmSync(path.join(broken, '.git', 'HEAD'), { force: true });
  memory.recordControlFact(brokenProj, broken, fact('broken-after-no-head'));
  assert.equal(pendingContains(path.join(broken, '.git', 'agentrix'), 'broken-after-no-head'), false);
  assert.equal(pendingContains(path.join(broken, '.agentrix'), 'broken-after-no-head'), true);

  // directRead after removing .git reads standalone .agentrix/memory.db.
  const ng = path.join(root, 'ng');
  fs.mkdirSync(ng);
  git(ng, 'init', '-q');
  const opG = createMemoryOperations(userData, makeDeps(), () => {}, { idleMs: 0 });
  const gScope = { projectId: 'pg', cwd: ng, folder: ng, remote: false };
  try {
    await opG('room-timeline', seg, gScope);
    fs.rmSync(path.join(ng, '.git'), { recursive: true, force: true });
    const saDir = path.join(ng, '.agentrix');
    const saDb = dbMod.openMemoryDb(path.join(saDir, 'memory.db'));
    try {
      writeMod.createMemoryWriter(saDb, { spoolDir: saDir }).appendTimeline({
        id: 'sa-1', kind: 'owner_ask', speaker_kind: 'owner', speaker_agent: 'claude',
        provider_session_id: 's1', metadata: { terminalId: 't1' }, provenance: 'hook_user_prompt', body: 'standalone-row',
      });
    } finally { saDb.close(); }
    const gRead = await opG('room-timeline', seg, gScope);
    assert.equal(Boolean(gRead?.rows?.some(row => row.body === 'standalone-row')), true);
  } finally {
    await opG('release', null, gScope);
    await opG('flush', 1000, gScope);
  }
});

test('releasing a project clears cached subdirectories, external worktrees, and trailing-slash SSH paths', async t => {
  const { root, userData } = tempDirs(t, 'agx-pc-rel-');
  const parent = path.join(root, 'parent');
  const sub = path.join(parent, 'sub');
  const extWt = path.join(root, 'ext-wt');
  fs.mkdirSync(sub, { recursive: true });
  git(parent, 'init', '-q');
  git(parent, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c');
  git(parent, 'worktree', 'add', '-q', '-b', 'ext', extWt);

  // Worker cache: directRead on subdir (no DB yet) is cleared when parent project is released.
  let workerResolves = 0;
  const workerStorage = { ...dbMod, resolveDbPath(cwd, opts) { workerResolves++; return dbMod.resolveDbPath(cwd, opts); } };
  const operate = createMemoryOperations(userData, makeDeps(workerStorage), () => {}, { idleMs: 0 });
  try {
    await operate('room-timeline', seg, { projectId: 'p2', cwd: sub, folder: sub, remote: false });
    await operate('room-timeline', seg, { projectId: 'p2', cwd: extWt, folder: extWt, remote: false });
    assert.equal(workerResolves, 2);
    await operate('release', null, { projectId: 'p2', cwd: parent, folder: parent, remote: false });
    await operate('room-timeline', seg, { projectId: 'p2', cwd: sub, folder: sub, remote: false });
    await operate('room-timeline', seg, { projectId: 'p2', cwd: extWt, folder: extWt, remote: false });
    assert.equal(workerResolves, 4, 'release cleared both subdir and external worktree cache entries');
  } finally {
    await operate('release', null, { projectId: 'p2', cwd: parent, folder: parent, remote: false });
    await operate('flush', 1000, { projectId: 'p2', cwd: parent, folder: parent, remote: false });
  }

  // Main cache: releaseProject clears external worktrees (both named and unnamed project) and trailing-slash SSH paths.
  let mainResolves = 0;
  const mainStorage = { ...dbMod, resolveDbPath(cwd, opts) { mainResolves++; return dbMod.resolveDbPath(cwd, opts); } };
  const memory = fakeMainMemory(userData, mainStorage);
  const unnamedParent = { kind: 'local', path: parent };
  memory.recordControlFact(unnamedParent, extWt, fact('ext-unnamed-1'));
  assert.equal(mainResolves, 1);
  await memory.releaseProject(unnamedParent);
  memory.recordControlFact(unnamedParent, extWt, fact('ext-unnamed-2'));
  assert.equal(mainResolves, 2, 'releaseProject cleared external worktree cache even without project id');
  // The project may be open under another spelling of its folder (a link, a Windows short name); git answers with the real one.
  const linked = path.join(root, 'linked');
  fs.symlinkSync(parent, linked, 'junction');
  await memory.releaseProject({ kind: 'local', path: linked });
  memory.recordControlFact(unnamedParent, extWt, fact('ext-unnamed-3'));
  assert.equal(mainResolves, 3, 'releaseProject through a link to the folder clears the external worktree too');

  let sshResolves = 0;
  const sshMemory = fakeMainMemory(userData, { ...dbMod, resolveDbPath(cwd, opts) { sshResolves++; return dbMod.resolveDbPath(cwd, opts); } });
  const sshNoSlash = { id: 'pssh', kind: 'ssh', path: '/srv/repo', ssh: { host: 'h' } };
  const sshWithSlash = { id: 'pssh', kind: 'ssh', path: '/srv/repo/', ssh: { host: 'h' } };
  sshMemory.recordControlFact(sshNoSlash, '/srv/repo', fact('ssh-1'));
  await sshMemory.releaseProject(sshWithSlash);
  sshMemory.recordControlFact(sshNoSlash, '/srv/repo', fact('ssh-2'));
  assert.equal(sshResolves, 2, 'releaseProject with trailing slash cleared cached SSH path without trailing slash');
});

test('a volume that reports no file ids never reuses a cached Git location', async t => {
  const { root, userData } = tempDirs(t, 'agx-pc-noid-');
  git(root, 'init', '-q');
  let resolves = 0;
  const storage = { ...dbMod, resolveDbPath(cwd, opts) { resolves++; return dbMod.resolveDbPath(cwd, opts); } };
  const operate = createMemoryOperations(userData, makeDeps(storage), () => {}, { idleMs: 0 });
  const scope = { projectId: 'p1', cwd: root, folder: root, remote: false };
  const lstat = fs.lstatSync;
  const stub = t.mock.method(fs, 'lstatSync', (target, options) => {
    const info = lstat.call(fs, target, options);
    if (info && options?.bigint) Object.assign(info, { dev: 0n, ino: 0n });
    return info;
  });
  try {
    await operate('room-timeline', seg, scope);
    await operate('room-timeline', seg, scope);
    assert.equal(resolves, 2, 'without ids a replaced repository would look unchanged');
    stub.mock.restore();
    await operate('room-timeline', seg, scope);
    await operate('room-timeline', seg, scope);
    assert.equal(resolves, 3, 'with ids the second read uses the cache');
  } finally {
    stub.mock.restore();
    await operate('release', null, scope);
    await operate('flush', 1000, scope);
  }
});
