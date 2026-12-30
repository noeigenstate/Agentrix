// Kept versions follow a rename, a save takes up to 4 MB, a refusal speaks in the app's words, and a colon is refused in names on Windows disks only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { FileOperations } = require('../electron/file-operations.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { readProjectFile, listDirectory } = require('../electron/project-files.cjs');

const MB = 1024 * 1024, text = content => ({ content, encoding: 'utf-8', bom: 0, crlf: false }), noop = () => {};
// The worker the app sends to servers, answering as it does there: one line a request, none longer than it takes.
const pythonWorker = String.raw`
import json, os, runpy, sys
module = runpy.run_path(sys.argv[1])
channel = module["Channel"](1, lambda message: print(json.dumps(message), flush=True))
channel.worker.root = os.path.realpath(sys.argv[2])
if os.name == "nt":
    link = os.link
    os.link = lambda source, target, follow_symlinks=True: link(source, target)
for line in sys.stdin:
    assert len(line.encode("utf-8")) <= module["MAX_MESSAGE"]
    channel.dispatch(json.loads(line))
`;

async function server(t, root) {
  const args = ['-B', '-u', '-c', pythonWorker, path.join(__dirname, '../integration/remote-worker.py'), root];
  const python = spawn(process.platform === 'win32' ? 'python' : 'python3', args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } });
  const closed = new Promise(resolve => python.once('close', resolve));
  t.after(async () => { python.stdin.end(); await closed; });
  if (await new Promise(resolve => { python.once('spawn', () => resolve(false)); python.once('error', () => resolve(true)); })) return null;
  const waiting = new Map(); let last = 0;
  createInterface({ input: python.stdout }).on('line', line => { const answer = JSON.parse(line); waiting.get(answer.id)?.(answer); });
  return { info: { root, saveMetadata: true }, request: async (op, data) => {
    const id = ++last, { ok, value, error } = await new Promise(resolve => { waiting.set(id, resolve); python.stdin.write(`${JSON.stringify({ channel: 1, ...data, op, id })}\n`); });
    if (!ok) throw Object.assign(new Error(error), { remoteError: true });
    return value;
  } };
}

async function host(t, ssh = false) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'files-hunt-'))), root = path.join(folder, 'project'), handles = new Map();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true })); fs.mkdirSync(root);
  const project = { id: 'p', kind: ssh ? 'ssh' : 'local', path: root }, remote = ssh ? await server(t, root) : null, data = { folder: () => path.join(folder, 'data') };
  if (ssh && !remote) { t.skip('Python missing'); return null; }
  const service = new FileOperations({ integrationDir: path.resolve(__dirname, '../integration'), remote: () => remote, confirmDelete: async () => true });
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen: noop, send: noop, findProject: () => project, remoteFor: () => remote, fileOperations: service,
    affectsEditor: () => false, previewResources: { open: () => ({}), close: noop }, app: { getPath: () => data.folder() } });
  const call = (name, ...args) => handles.get(`project:${name}`)('p', ...args), at = name => path.join(root, name);
  return { call, at, data, root, project, service, remote, read: name => fs.readFileSync(at(name), 'utf8'),
    // Another program's text replaced by the owner's, so that it is kept.
    async replaced(name, theirs) {
      fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), theirs);
      assert.ok((await call('file-overwrite', name, (await call('file', name)).revision, text('MINE'))).preview);
    },
    // The texts offered for a file, the newest first, each put back as the owner would.
    async offered(name) {
      const found = [];
      for (const { id } of await call('file-kept', name)) { await call('file-restore', name, (await call('file', name)).revision, id); found.push(fs.readFileSync(at(name), 'utf8')); }
      return found;
    } };
}

for (const ssh of [false, true]) {
  const where = ssh ? 'on a server' : 'here';
  test(`${where}: the kept versions follow a renamed file and every file under a renamed folder`, async t => {
    const files = await host(t, ssh); if (!files) return;
    await files.replaced('old.txt', 'THEIRS');
    await files.call('rename-entry', 'old.txt', 'new.txt');
    assert.deepEqual(await files.offered('new.txt'), ['THEIRS']);
    await files.replaced('dir/a.txt', 'A'); await files.replaced('dir/sub/中 b.txt', 'B'); await files.replaced('dirt/a.txt', 'OTHER');
    await files.call('rename-entry', 'dir', 'moved'); await files.call('rename-entry', 'moved', 'again');
    assert.deepEqual([await files.offered('again/a.txt'), await files.offered('again/sub/中 b.txt'), await files.offered('dirt/a.txt')], [['A'], ['B'], ['OTHER']]);
  });

  test(`${where}: versions the new name has stay beside those that come, and a failure there leaves the rename done`, async t => {
    const files = await host(t, ssh); if (!files) return;
    await files.replaced('b.txt', 'OF B'); fs.rmSync(files.at('b.txt')); await files.replaced('a.txt', 'OF A');
    await files.call('rename-entry', 'a.txt', 'b.txt');
    assert.equal((await files.call('file-kept', 'b.txt')).length, 2);
    files.data.folder = () => { throw new Error('the disk is gone'); };
    assert.deepEqual(await files.call('rename-entry', 'b.txt', 'c.txt'), { path: 'c.txt' });
    assert.deepEqual(fs.readdirSync(files.root), ['c.txt']);
  });

  test(`${where}: up to 4 MB is saved at once; past that the limit is named and nothing is written`, async t => {
    const files = await host(t, ssh); if (!files) return;
    const save = async (name, content) => files.call('save-file', name, 0, (await files.call('file', name)).revision, content);
    fs.writeFileSync(files.at('a.txt'), 'a\n');
    const saved = await save('a.txt', 'y'.repeat(4 * MB));
    assert.deepEqual([fs.statSync(files.at('a.txt')).size, saved.content.length], [4 * MB, 4 * MB]);
    const again = await files.call('save-file', 'a.txt', 0, saved.revision, 'short');
    assert.equal(again.content, 'short');
    await assert.rejects(save('a.txt', 'y'.repeat(4 * MB + 1)), /超过 4 MB.*没有保存.*还在编辑器里/);
    fs.writeFileSync(files.at('crlf.txt'), 'a\r\nb\r\n');
    await assert.rejects(save('crlf.txt', '\n'.repeat(3 * MB)), /超过 4 MB/, 'the bytes the file gets count, so that they can be saved again');
    assert.deepEqual([files.read('a.txt'), files.read('crlf.txt')], ['short', 'a\r\nb\r\n']);
  });
}

test('what a server refuses is told in the app\'s words, without the path there', async t => {
  const files = await host(t, true); if (!files) return;
  fs.mkdirSync(files.at('taken')); fs.writeFileSync(files.at('a.txt'), 'a');
  for (const [name, kind] of [['a.txt', 'file'], ['taken', 'directory']]) await assert.rejects(files.call('create-entry', '', name, kind), { message: '已存在同名文件。', code: 'EEXIST' });
  await assert.rejects(files.call('directory', 'gone'), { message: '未找到此路径。' });
  await assert.rejects(files.remote.request('stat', { path: 'gone' }), error => /^\[Errno 2\]/.test(error.message) && !error.message.includes('gone'));
  files.remote.request = async () => { throw new Error('[Errno 13] Permission denied'); };
  await assert.rejects(files.call('rename-entry', 'a.txt', 'b.txt'), /服务器.*没有权限/);
  await assert.rejects(files.service.remove(files.project, ['a.txt']), /服务器.*没有权限/);
});

test('a folder in use is refused in the app\'s words on Windows', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const files = await host(t); fs.mkdirSync(files.at('dir')); fs.writeFileSync(files.at('dir/a.txt'), 'a');
  const held = await fs.promises.open(files.at('dir/a.txt'));
  try { await assert.rejects(files.call('rename-entry', 'dir', 'other'), { message: /被其他程序占用.*没有权限/, code: 'EPERM' }); } finally { await held.close(); }
  assert.deepEqual(await files.call('rename-entry', 'dir', 'other'), { path: 'other' });
});

test('a name with a colon is taken on a server and refused on a Windows disk, where it names a hidden stream', async t => {
  const sent = [], project = { id: 'p', kind: 'ssh' }, local = await host(t);
  const remote = { request: async (op, data) => { sent.push([op, data.path, data.name]); return { path: data.name }; } };
  const service = new FileOperations({ integrationDir: '', remote: () => remote, confirmDelete: async () => true });
  await service.create(project, 'a:b', '10:30.txt', 'file'); await service.rename(project, 'a:b/10:30.txt', '10:45.txt'); await service.remove(project, ['a:b/10:45.txt']);
  assert.deepEqual(sent, [['create', 'a:b', '10:30.txt'], ['rename', 'a:b/10:30.txt', '10:45.txt'], ['remove', 'a:b/10:45.txt', undefined]]);
  for (const bad of ['C:/x', '../a:b', '/a:b', 'a\\b:c']) await assert.rejects(service.create(project, bad, 'x', 'file'), /路径/);
  for (const platform of ['win32', 'linux', 'darwin']) {
    const mocked = t.mock.property(process, 'platform', platform), stream = 'gone.md:stream', refused = platform === 'win32';
    for (const run of [() => listDirectory(local.project, stream), () => readProjectFile(local.project, stream), () => service.rename(local.project, stream, 'x')]) {
      await assert.rejects(run(), error => (error.message === '无效的项目文件路径。') === refused);
    }
    for (const bad of ['C:/x', 'C:\\x', '../a:b', '/a:b']) await assert.rejects(readProjectFile(local.project, bad), /无效的项目文件路径/);
    if (refused) await assert.rejects(service.create(local.project, '', 'README.md:stream', 'file'), /文件名/);
    mocked.mock.restore();
  }
});

test('a file with a colon opens, saves and is renamed on this computer', { skip: process.platform === 'win32' && 'not on Windows' }, async t => {
  const files = await host(t);
  await files.call('create-entry', '', '10:30.txt', 'file');
  await files.call('save-file', '10:30.txt', 0, (await files.call('file', '10:30.txt')).revision, 'noted');
  assert.deepEqual(await files.call('rename-entry', '10:30.txt', '10:45.txt'), { path: '10:45.txt' });
  assert.equal(files.read('10:45.txt'), 'noted');
});
