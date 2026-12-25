require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const storage = require('../electron/features/memory/db.cjs');
const { createMainMemory, createMemoryOperations } = require('../electron/features/memory/ipc.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');
const { createGitRuntime, gitRefsSignature } = require('../electron/features/git/runtime.cjs');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
  { cwd, env: gitEnvironment(), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// The stand-ins answer in promise steps alone, so their work is done after a few of them.
const turn = async () => { for (let step = 0; step < 20; step++) await null; };

function repoWithCommit(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-shared-reads-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'init');
  return { root, cwd, scope: { projectId: 'p', cwd, folder: cwd, remote: false } };
}

// The memory thread's requests, with every connection and file watch they open.
function memoryOperations(t, root, modules = {}) {
  const opened = [], watches = [], realWatch = fs.watch;
  t.mock.method(fs, 'watch', (...args) => {
    const handle = realWatch(...args), close = handle.close.bind(handle);
    handle.close = () => { handle.released = true; close(); };
    watches.push(handle);
    return handle;
  });
  const operate = createMemoryOperations(path.join(root, 'app'), {
    storage: { ...storage, openMemoryDb: (...args) => { const db = storage.openMemoryDb(...args); opened.push(db); return db; } },
    ...require('../electron/features/memory/write.cjs'), ...require('../electron/features/memory/query.cjs'),
    ...require('../electron/features/memory/backup.cjs'), ...require('../electron/features/memory/import-legacy.cjs'),
    ...require('../electron/features/memory/legacy-files.cjs'), ...require('../electron/features/memory/legacy-cleanup.cjs'), ...modules,
  }, () => {});
  t.after(() => operate('flush', 1000));
  return { operate, open: () => [opened.filter(db => db.isOpen).length, watches.filter(handle => !handle.released).length] };
}

test('releasing a project drops its held-back sync, and opening it again at once syncs at once', async () => {
  const posted = [];
  const worker = { on(event, fn) { if (event === 'message') worker.emit = fn; }, ref() {}, unref() {}, terminate: async () => {},
    postMessage: message => { posted.push(message); } };
  const answer = async index => { worker.emit({ id: posted[index].id, result: {} }); await turn(); };
  const memory = createMainMemory({ userData: os.tmpdir(), startWorker: () => worker });
  const project = { id: 'p', kind: 'local', path: os.tmpdir() }, other = { ...project, id: 'other' };
  const ops = () => posted.map(message => `${message.op}:${message.scope.projectId}`);
  for (const item of [project, project, other, other]) memory.sync(item);
  void memory.releaseProject(project);
  await answer(0);
  await answer(1);
  assert.deepEqual(ops(), ['git:p', 'git:other', 'release:p', 'git:other'], 'only the open project gets its follow-up');
  memory.sync(project);
  memory.sync(project);
  void memory.releaseProject(project);
  memory.sync(project);
  assert.deepEqual(ops().slice(4), ['git:p', 'release:p', 'git:p']);
});

test('a release right after a sync began leaves nothing open and the folder can be renamed', async t => {
  const { root, cwd, scope } = repoWithCommit(t), memory = memoryOperations(t, root);
  const syncing = memory.operate('git', null, scope);
  await memory.operate('release', null, scope);
  await syncing;
  assert.deepEqual(memory.open(), [0, 0], 'the interrupted sync does not open the project again');
  fs.renameSync(cwd, cwd + '-moved');
});

test('a project released during a sync and opened again at once still syncs', async t => {
  const { root, cwd, scope } = repoWithCommit(t), memory = memoryOperations(t, root);
  const first = memory.operate('git', null, scope), released = memory.operate('release', null, scope);
  assert.deepEqual(await memory.operate('git', null, scope), { added: 1, head: git(cwd, 'rev-parse', 'HEAD') });
  await Promise.all([first, released]);
  assert.deepEqual(memory.open(), [1, 1]);
  await memory.operate('release', null, scope);
  assert.deepEqual(memory.open(), [0, 0]);
});

test('closing a project during its first import through the memory thread frees its folder', async t => {
  const { root, cwd } = repoWithCommit(t), memory = createMainMemory({ userData: path.join(root, 'app') });
  const project = { id: 'p', kind: 'local', path: cwd }, bystander = path.join(root, 'other');
  fs.mkdirSync(bystander);
  try {
    const importing = memory.openProjectMemory(project, 'handoff', {});
    memory.sync(project);
    memory.sync(project);
    await memory.releaseProject(project);
    await importing;
    await memory.openProjectMemory({ id: 'other', kind: 'local', path: bystander }, 'rules', {});
    fs.renameSync(cwd, cwd + '-moved');
  } finally { await memory.flush(); }
});

function gitHandlers(read, setBranch = () => {}) {
  const handlers = new Map();
  registerGitIpc({ handle: (name, fn) => handlers.set(name, fn), setBranch, affectsEditor: () => false, allowEditorClose: async () => true,
    findProject: id => ({ id: 'p', kind: 'local', path: id }), projectGit: { read: (project, action, value) => read(action, project, value) } });
  return (name, ...args) => handlers.get('project:git-' + name)(...args);
}

test('every status read sets the branch label, so one a terminal start changed is right again', async () => {
  const runtime = createGitRuntime({ getProjects: () => [{ id: 'p' }], broadcast() {} });
  const request = gitHandlers(async () => ({ repository: true, branch: 'main', head: 'a'.repeat(40) }), (_id, branch) => runtime.setBranch('p', branch));
  await request('status', os.tmpdir());
  runtime.setBranch('p', 'other');
  await request('status', os.tmpdir());
  assert.equal(runtime.getBranch('p'), 'main');
});

test('a status request during a read gets one shared read that starts after it, and nothing is read later', async () => {
  const gate = Promise.withResolvers();
  let reads = 0, branch = 'before';
  const request = gitHandlers(async () => {
    const seen = branch;
    if (++reads === 1) await gate.promise;
    return { repository: true, branch: seen, head: '' };
  });
  const status = () => request('status', os.tmpdir());
  const early = [status(), status()];
  await turn();
  branch = 'after';
  const late = [status(), status(), status()];
  await turn();
  gate.resolve();
  assert.deepEqual((await Promise.all([...early, ...late])).map(value => value.branch), ['before', 'before', 'after', 'after', 'after']);
  await turn();
  assert.equal(reads, 2);
});

test('a failed status read does not fail the request waiting behind it', async () => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const request = gitHandlers(async () => { if (++reads === 1) await gate.promise; return { repository: false }; });
  const first = request('status', os.tmpdir());
  await turn();
  const second = request('status', os.tmpdir());
  gate.reject(new Error('git failed'));
  await assert.rejects(first, /git failed/);
  assert.deepEqual(await second, { repository: false });
});

test('applying a change makes a running status read answer with the state after it', async () => {
  const gate = Promise.withResolvers(), labels = [];
  let reads = 0, branch = 'before';
  const request = gitHandlers(async action => {
    if (action === 'apply') { branch = 'after'; return { applied: true }; }
    const seen = branch;
    if (++reads === 1) await gate.promise;
    return { repository: true, branch: seen, head: '' };
  }, (_id, label) => labels.push(label));
  const running = request('status', os.tmpdir());
  await turn();
  await request('apply', path.join(os.tmpdir(), 'subfolder'), 'patch', { path: 'a.txt' });
  gate.resolve();
  assert.equal((await running).branch, 'after');
  assert.deepEqual([reads, labels], [2, ['after']]);
});

test('a history asked for after a commit is not answered by the read that began before it', async t => {
  const { cwd } = repoWithCommit(t), gate = Promise.withResolvers(), started = Promise.withResolvers();
  let reads = 0, running = null;
  // Like ProjectGit.read, the stand-in lets a request join a history read that is still running.
  const request = gitHandlers(() => running ??= (async () => {
    const head = git(cwd, 'rev-parse', 'HEAD');
    if (++reads === 1) { started.resolve(); await gate.promise; }
    return { commits: [{ hash: head }], nextOffset: null };
  })().finally(() => { running = null; }));
  const early = request('history', cwd);
  await started.promise;
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'second');
  const late = request('history', cwd), head = git(cwd, 'rev-parse', 'HEAD');
  // It reads its signature from files first; reading that several times over lets it reach the running read before the gate opens.
  for (let round = 0; round < 5; round++) await gitRefsSignature(cwd);
  gate.resolve();
  assert.notEqual((await early).commits[0].hash, head);
  assert.equal((await late).commits[0].hash, head);
  assert.equal((await request('history', cwd)).commits[0].hash, head);
  assert.equal(reads, 2);
});

test('a role-records folder that cannot be listed does not stop the commit sync', async t => {
  const { root, cwd, scope } = repoWithCommit(t);
  const refused = () => Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
  const memory = memoryOperations(t, root, { listDetachedFiles: refused });
  assert.equal((await memory.operate('git', null, scope)).head, git(cwd, 'rev-parse', 'HEAD'));
  await memory.operate('release', null, scope);
});

test('history and commit files are read again once a shallow clone gets its older commits, also from a worktree', async t => {
  const { root, cwd } = repoWithCommit(t), clone = path.join(root, 'clone'), worktree = path.join(root, 'worktree');
  for (const name of ['a.txt', 'b.txt']) {
    fs.writeFileSync(path.join(cwd, name), name);
    git(cwd, 'add', name);
    git(cwd, 'commit', '-q', '-m', name);
  }
  git(root, 'clone', '-q', '--depth=1', pathToFileURL(cwd).href, clone);
  git(clone, 'worktree', 'add', '-q', '--detach', worktree);
  const projectGit = new ProjectGit(), head = git(clone, 'rev-parse', 'HEAD');
  let reads = 0;
  const request = gitHandlers((action, project, value) => { reads++; return projectGit.read(project, action, value); });
  const seen = () => Promise.all([clone, worktree].map(async folder => [
    (await request('history', folder)).commits.length, (await request('files', folder, head)).files.map(file => file.path)]));
  assert.deepEqual(await seen(), Array(2).fill([1, ['a.txt', 'b.txt']]));
  await seen();
  assert.equal(reads, 4, 'an unchanged repository is read once');
  git(clone, 'fetch', '-q', '--unshallow');
  assert.deepEqual(await seen(), Array(2).fill([3, ['b.txt']]));
});
