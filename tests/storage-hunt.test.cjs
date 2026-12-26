const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findFiles } = require('../electron/project-files.cjs');
const { FileOperations } = require('../electron/file-operations.cjs');
const { resolveTerminalLink, resolveRevealPathText } = require('../electron/terminal-links.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { adapterOf, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

function temp(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-storage-hunt-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}
function write(root, name, text = '') {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}
// The least git takes for a repository, written without running it.
function repository(root) {
  for (const folder of ['objects', 'refs']) fs.mkdirSync(path.join(root, '.git', folder), { recursive: true });
  write(root, '.git/HEAD', 'ref: refs/heads/main\n');
  write(root, '.git/config', '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
}
const operations = options => {
  const service = new FileOperations({ integrationDir: '', cacheRoot: null, ...options });
  service.move = fs.promises.rename;
  return service;
};

test('a subfolder that cannot be read hides only itself from file mentions', async t => {
  const root = temp(t), readdir = fs.promises.readdir.bind(fs.promises);
  write(root, 'a.txt'); write(root, 'src/b.txt'); write(root, 'System Volume Information/c.txt');
  t.mock.method(fs.promises, 'readdir', async (folder, options) => {
    if (path.basename(folder) === 'System Volume Information') throw Object.assign(new Error('EPERM: operation not permitted, scandir'), { code: 'EPERM' });
    return readdir(folder, options);
  });
  assert.deepEqual((await findFiles({ path: root }, '')).map(entry => entry.path), ['a.txt', 'src', 'src/b.txt']);
});

test('a repository inside the project is mentioned once, as a folder', async t => {
  const root = temp(t);
  repository(root); repository(path.join(root, 'inner'));
  write(root, 'a.txt'); write(root, 'inner/b.txt');
  assert.deepEqual(await findFiles({ path: root }, ''), [{ path: 'a.txt', kind: 'file' }, { path: 'inner', kind: 'dir' }]);
});

test('a folder holding junctions is pasted whole, its links leading where they led', { skip: process.platform !== 'win32' }, async t => {
  const root = temp(t), source = path.join(root, 'source'), target = path.join(root, 'target');
  write(source, 'store/a.txt', 'text'); fs.mkdirSync(target);
  fs.symlinkSync(path.join(source, 'store'), path.join(source, 'linked'), 'junction');
  fs.symlinkSync(path.join(root, 'gone'), path.join(source, 'broken'), 'junction');
  const service = operations({ clipboard: async () => [source] });
  assert.deepEqual(await service.paste({ id: 'p', kind: 'local', path: target }, ''), { pasted: ['source'] });
  const linked = path.join(target, 'source', 'linked');
  assert.equal(fs.realpathSync.native(linked), path.join(source, 'store'));
  assert.equal(fs.readFileSync(path.join(linked, 'a.txt'), 'utf8'), 'text');
  assert.ok(fs.lstatSync(path.join(target, 'source', 'broken')).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(target), ['source']);
});

test('creating a file or folder under a name already taken says so in words', async t => {
  const root = temp(t), project = { id: 'p', kind: 'local', path: root };
  write(root, 'taken.txt', 'kept');
  for (const kind of ['file', 'directory']) await assert.rejects(operations().create(project, '', 'taken.txt', kind), { message: '已存在同名文件。' });
  assert.equal(fs.readFileSync(path.join(root, 'taken.txt'), 'utf8'), 'kept');
});

test('a link to a range of lines opens and reveals its file, local and over SSH', async t => {
  const root = temp(t), handlers = new Map();
  write(root, 'src/a.ts');
  registerFilesIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {}, findProject: () => ({ id: 'p', kind: 'ssh' }),
    remoteFor: () => ({ ready: Promise.resolve(), info: { root: '/remote' }, request: async (_name, args) => {
      if (args.path !== 'src/a.ts') throw new Error('not found');
      return { file: true };
    } }) });
  for (const range of ['#L42-L51', '#L42-51', '#L4C2-L5C1', ':42-51', ':4:2-5:1', '#L42', ':42:3']) {
    assert.deepEqual(await resolveTerminalLink({ path: root }, 'src/a.ts' + range), { kind: 'file', path: 'src/a.ts' }, range);
    assert.equal(resolveRevealPathText('/work', 'src/a.ts' + range, '/home', 'linux'), '/work/src/a.ts', range);
    assert.deepEqual(await handlers.get('project:open-link')('p', 'src/a.ts' + range), { kind: 'file', path: 'src/a.ts' }, range);
  }
  write(root, 'notes#L1-L2');
  assert.deepEqual(await resolveTerminalLink({ path: root }, 'notes#L1-L2'), { kind: 'file', path: 'notes#L1-L2' });
});

test('a conversation keeps its own folder while the whole project folder is away, and drops one that alone is gone', async t => {
  const root = temp(t), folder = path.join(root, 'project'), own = path.join(folder, 'packages', 'app');
  fs.mkdirSync(own, { recursive: true });
  const store = new WorkspaceStore(path.join(root, 'workspace.json')), { id } = store.add(folder).project;
  const agent = legacyRestoreAgent, saved = () => new WorkspaceStore(store.filename).findTerminal(id).record.restore.cwd;
  store.setRestore(id, { terminal: true, codex: true, agent, nativeTransport: adapterOf(agent).nativePolicy.transport, threadId: '11111111-1111-4111-8111-111111111111', cwd: own });
  const lifecycle = createTerminalLifecycle({ store, fs, adapterOf, legacyRestoreAgent, restorePlans: new Map(), startupErrors: new Map(),
    broadcast() {}, report: assert.fail, nativeSessions: { start: async () => null } });
  fs.renameSync(folder, folder + '-away');
  await lifecycle.restoreTerminal(id);
  assert.equal(saved(), own);
  fs.renameSync(folder + '-away', folder);
  fs.rmSync(own, { recursive: true });
  await lifecycle.restoreTerminal(id);
  assert.equal(saved(), null);
});
