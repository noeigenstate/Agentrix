// What a save cut off by a crash leaves beside the file is cleared once it is old, but never the only copy of a text; and a save whose answer was lost is
// still known as the owner's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { createKeptFiles, localDisk, remoteDisk } = require('../electron/features/files/kept-files.cjs');
const { saveProjectFile, readProjectFile } = require('../electron/project-files.cjs');

const DAY = 24 * 60 * 60_000, OLD_NAME = '.agentrix-edit-0f8fad5b-d9cb-469f-a165-70867728950e.tmp', NOT_OURS = '.agentrix-edit-notes.txt';
const temp = t => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-leftover-'))), root = path.join(folder, 'project');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true })); fs.mkdirSync(root);
  return { folder, root, file: path.join(root, 'a.txt'), hidden: () => fs.readdirSync(root).filter(name => name.startsWith('.agentrix-edit-')).sort() };
};
// Hidden files of all three name forms, each with one of a cut-off save of its own beside it that holds the same text.
function hiddenOnes(root) {
  const text = 'only copy\n', tail = `${text.length}-0f8fad5b-d9cb-469f-a165-70867728950e.tmp`;
  const names = [`.agentrix-edit-0123456789abcdef-${tail}`, OLD_NAME, '.agentrix-edit-0123456789abcdef', '.agentrix-edit-ab_12xyz'];
  const left = names.map(name => `.agentrix-edit-${createHash('sha256').update(name).digest('hex').slice(0, 16)}-${tail}`);
  for (const name of [...names, ...left]) fs.writeFileSync(path.join(root, name), text);
  return names;
}
// A save that ends just before its text takes the place of the file, its hidden file left there as by a crash.
async function crash(t, root, text) {
  const project = { path: root }, { page, revision } = await readProjectFile(project, 'a.txt');
  const stop = async () => { throw new Error('killed'); };
  const mocks = [t.mock.method(fs.promises, 'rename', stop), t.mock.method(fs.promises, 'unlink', async () => {})];
  await assert.rejects(saveProjectFile(project, 'a.txt', page.index, revision, text), /killed/);
  for (const mock of mocks) mock.mock.restore();
}

test('here: a day later the finished text of a cut-off save is offered as the owner\'s and its hidden file goes; others stay', async t => {
  const { folder, root, file, hidden } = temp(t), handles = new Map(), today = Date.now; let later = 0;
  t.mock.method(Date, 'now', () => today() + later); fs.writeFileSync(file, 'one\n');
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => ({ id: 'p', kind: 'local', path: root }), fileOperations: {},
    previewResources: { open: () => ({}), close() {} }, app: { getPath: () => path.join(folder, 'data') } });
  const kept = () => handles.get('project:file-kept')('p', 'a.txt');
  await crash(t, root, 'typed before the crash\n');
  const [finished] = hidden(); assert.ok(finished);
  const half = finished.replace(/-\d+-/, '-999-'), another = finished.replace(/edit-[0-9a-f]{16}/, 'edit-0123456789abcdef');
  for (const name of [half, another, NOT_OURS]) fs.writeFileSync(path.join(root, name), 'half');
  // Of an earlier version, which does not tell whose it is: one holds what the file has, the other a text that is nowhere else.
  const only = '.agentrix-edit-0123456789abcdef'; fs.writeFileSync(path.join(root, OLD_NAME), 'one\n'); fs.writeFileSync(path.join(root, only), 'only here');
  const all = hidden(); assert.deepEqual([await kept(), hidden()], [[], all], 'a new one may belong to a save under way');
  later = DAY + 60_000;
  assert.deepEqual((await kept()).map(({ mine }) => mine), [true]);
  assert.deepEqual(hidden(), [half, another, only, OLD_NAME, NOT_OURS].sort());
  const [version] = fs.readdirSync(path.join(folder, 'data/kept-files')); assert.equal(fs.readFileSync(path.join(folder, 'data/kept-files', version), 'utf8'), 'typed before the crash\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\n');
});

test('here: looking at a hidden file itself takes none away', async t => {
  const { folder, root, hidden } = temp(t), names = hiddenOnes(root), all = hidden(), today = Date.now;
  t.mock.method(Date, 'now', () => today() + DAY + 60_000);
  const kept = createKeptFiles({ folder: () => path.join(folder, 'kept') });
  for (const name of names) await kept.takeLeftovers(name, localDisk({ path: root }, name));
  assert.deepEqual(hidden(), all); assert.equal(fs.existsSync(path.join(folder, 'kept')), false);
});

test('a hidden file stays when its text cannot be kept', async () => {
  const kept = createKeptFiles({ folder: () => path.join(__filename, 'no-folder') }), dropped = [];
  await kept.takeLeftovers('k', { leftovers: async () => [{ copy: async () => {}, drop: async () => dropped.push(1) }] }).catch(() => {});
  assert.deepEqual(dropped, []);
});

const pythonWorker = String.raw`
import json, os, runpy, sys
worker = runpy.run_path(sys.argv[1])["Worker"](lambda _: None)
worker.root = os.path.realpath(sys.argv[2])
def crash(m):
    unlink, replace = os.unlink, os.replace
    def stop(*_): raise ValueError("killed")
    os.unlink, os.replace = (lambda _: None), stop
    try: worker.save_file(m["path"], 0, worker.preview(m["path"], 0)["revision"], m["data"])
    except ValueError: pass
    finally: os.unlink, os.replace = unlink, replace
def later(_): worker.edit_leftovers.__func__.__globals__["EDIT_LEFTOVER_SECONDS"] = -60
run = {"stat": lambda m: worker.metadata(m["path"]), "read": lambda m: worker.read(m["path"], m["offset"], m["length"], m["revision"]), "crash": crash, "later": later,
       "save": lambda m: worker.save_file(m["path"], 0, m["revision"], m["data"]), "preview": lambda m: worker.preview(m["path"], 0),
       "edit-leftovers": lambda m: worker.edit_leftovers(m["path"]), "edit-leftover-drop": lambda m: worker.drop_leftover(m["path"], m["revision"])}
for line in sys.stdin:
    message = json.loads(line)
    try: answer = {"value": run[message["op"]](message)}
    except Exception as error: answer = {"error": str(error)}
    print(json.dumps(answer), flush=True)
`;
async function server(t, root) {
  const python = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-u', '-c', pythonWorker, path.join(__dirname, '../integration/remote-worker.py'), root],
    { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }), closed = new Promise(resolve => python.once('close', resolve));
  t.after(async () => { python.stdin.end(); await closed; });
  if (await new Promise(resolve => { python.once('spawn', () => resolve(false)); python.once('error', () => resolve(true)); })) return null;
  const lines = createInterface({ input: python.stdout })[Symbol.asyncIterator]();
  return { request: async (op, message) => {
    python.stdin.write(`${JSON.stringify({ op, ...message })}\n`);
    const { value, error } = JSON.parse((await lines.next()).value); if (error) throw new Error(error); return value; } };
}

test('on a server: the same, with the text brought to this computer first', async t => {
  const { folder, root, file, hidden } = temp(t), remote = await server(t, root); if (!remote) return t.skip('Python missing');
  const kept = createKeptFiles({ folder: () => path.join(folder, 'kept') }), disk = remoteDisk(remote, 'a.txt'), look = () => kept.takeLeftovers('k', disk).then(() => kept.offered('k', disk));
  fs.writeFileSync(file, 'one\n'); await remote.request('crash', { path: 'a.txt', data: Buffer.from('typed\n').toString('base64') });
  const [finished] = hidden(); assert.ok(finished);
  const half = finished.replace(/-\d+-/, '-999-'); for (const name of [half, NOT_OURS]) fs.writeFileSync(path.join(root, name), 'half');
  fs.writeFileSync(path.join(root, OLD_NAME), 'one\n');
  assert.deepEqual(await remote.request('edit-leftovers', { path: 'a.txt' }), []); assert.equal(hidden().length, 4, 'none is old yet');
  await remote.request('later', {}); assert.deepEqual((await look()).map(({ mine }) => mine), [true]);
  assert.deepEqual(hidden(), [half, OLD_NAME, NOT_OURS].sort());
  const [version] = fs.readdirSync(path.join(folder, 'kept')); assert.equal(fs.readFileSync(path.join(folder, 'kept', version), 'utf8'), 'typed\n');
});

test('on a server: looking at a hidden file itself takes none away, nor is one dropped that does not tell whose it is', async t => {
  const { root, hidden } = temp(t), remote = await server(t, root); if (!remote) return t.skip('Python missing');
  const names = hiddenOnes(root), all = hidden(); await remote.request('later', {});
  for (const name of names) assert.deepEqual(await remote.request('edit-leftovers', { path: name }), []);
  for (const name of names.slice(1)) await remote.request('edit-leftover-drop', { path: name, revision: (await remote.request('stat', { path: name })).revision });
  assert.deepEqual(hidden(), all);
});

test('on a server: text sent with its own mixed breaks is written as sent, and keeps being', async t => {
  const { root, file } = temp(t), remote = await server(t, root); if (!remote) return t.skip('Python missing');
  const { exactRevision } = await import('../src/features/files/line-endings.ts'), mixed = 'one\r\ntwo\nthree\r\n';
  fs.writeFileSync(file, mixed);
  let { revision } = await remote.request('preview', { path: 'a.txt' });
  for (const text of [`${mixed}four\n`, `${mixed}four\nfive\r\n`]) {
    ({ revision } = await remote.request('save', { path: 'a.txt', revision: exactRevision(revision), data: Buffer.from(text).toString('base64') }));
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

// answer(): what becomes of the save's answer once the server has written.
async function unanswered(t, { before = 'one\ntwo\n', landed = true }) {
  const { folder, root, file } = temp(t), far = { path: root }, handles = new Map(), link = { cut: false };
  fs.writeFileSync(file, before);
  const stat = () => { const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file); return { file: true, size, revision: [dev, ino, size, mtimeMs, ctimeMs].join(':') }; };
  let parts;
  const ops = { stat, preview: ({ page }) => readProjectFile(far, 'a.txt', page), read: ({ offset, length }) => fs.readFileSync(file).subarray(offset, offset + length).toString('base64'),
    'save-file': async ({ page, revision, data }) => {
      if (landed) await saveProjectFile(far, 'a.txt', page, revision, Buffer.from(data, 'base64').toString());
      throw new Error('SSH 连接已断开，请重新连接。'); },
    'replace-start': () => { parts = []; return { id: 'x' }; }, 'upload-chunk': ({ data }) => { parts.push(Buffer.from(data, 'base64')); },
    'upload-finish': () => fs.writeFileSync(file, Buffer.concat(parts)) };
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => ({ id: 'p', kind: 'ssh', path: root }), fileOperations: {},
    remoteFor: () => ({ info: { root }, request: async (op, message) => ops[op](message) }), previewResources: { open: () => ({}), close() {} }, app: { getPath: () => path.join(folder, 'data') } });
  const call = (name, ...args) => handles.get(`project:${name}`)('p', 'a.txt', ...args);
  return { call, file, async whose(write) {
    write?.(); const { revision } = await call('file');
    await call('file-overwrite', revision, { content: 'later\n', encoding: 'utf-8', bom: 0, crlf: false });
    return (await call('file-kept')).map(({ mine }) => mine); } };
}

test('a save whose answer was lost is the owner\'s version when something else takes its place', async t => {
  const { call, whose } = await unanswered(t, { before: 'one\r\ntwo\r\n' });
  const { revision, page } = await call('file'); await assert.rejects(call('save-file', page.index, revision, 'one\nmine\n'), /已断开/);
  assert.deepEqual(await whose(), [true]);
});

test('also when it wrote one part of a longer file', async t => {
  const { call, whose } = await unanswered(t, { before: 'long line\n'.repeat(60_000) });
  const { revision, page } = await call('file', 1); await assert.rejects(call('save-file', page.index, revision, 'mine\n'), /已断开/);
  assert.deepEqual(await whose(), [true]);
});

test('but a version another program wrote stays the one from the disk, as does the old one when the save never landed', async t => {
  for (const write of [undefined, file => fs.writeFileSync(file, 'one\nmin€')]) {
    const { call, whose, file } = await unanswered(t, { landed: false });
    const { revision, page } = await call('file'); await assert.rejects(call('save-file', page.index, revision, 'one\nmine!\n'), /已断开/);
    assert.deepEqual(await whose(write && (() => write(file))), [false]);
  }
});
