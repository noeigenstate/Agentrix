// Unsaved text over 1 MB for a file changed elsewhere: both answers of the question work up to 4 MB, and past that nothing is written and the text stays.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { readProjectFile } = require('../electron/project-files.cjs');

const MB = 1024 * 1024, TOO_LONG = /超过 4 MB.*没有改/;

// A server that takes a whole file as integration/remote-worker.py does: at most 4 MB, in parts of at most 256 KB.
function server(root, sent) {
  const at = name => path.join(root, name), project = { id: 'p', path: root };
  const revisionOf = name => { const stat = fs.statSync(at(name)); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; };
  let part;
  const ops = {
    preview: ({ path: name, page }) => readProjectFile(project, name, page),
    stat: ({ path: name }) => ({ file: true, size: fs.statSync(at(name)).size, revision: revisionOf(name) }),
    read: ({ path: name, offset, length }) => fs.readFileSync(at(name)).subarray(offset, offset + length).toString('base64'),
    'replace-start': ({ path: name, size }) => { assert.ok(size <= 4 * MB); part = { name, data: [] }; return { id: 'x' }; },
    'upload-chunk': ({ data }) => { const bytes = Buffer.from(data, 'base64'); assert.ok(bytes.length <= MB / 4); part.data.push(bytes); },
    'upload-finish': () => fs.writeFileSync(at(part.name), Buffer.concat(part.data)),
  };
  return { info: { root }, request: async (op, message) => { sent.push(op); return ops[op](message); } };
}

// The question's own steps (save-conflict.ts) over the real handlers: a.txt was read, changed on disk, and `draft` is the unsaved text.
async function conflict(t, { ssh = false, draft, choice, before = 'one\n', theirs = 'theirs\n' }) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-conflict-large-'))), root = path.join(folder, 'project'), file = path.join(root, 'a.txt');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true })); fs.mkdirSync(root); fs.writeFileSync(file, before);
  const handles = new Map(), sent = [], remote = server(root, sent), data = path.join(folder, 'data/kept-files');
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => ({ id: 'p', kind: ssh ? 'ssh' : 'local', path: root }), remoteFor: () => remote,
    fileOperations: {}, previewResources: { open: () => ({}), close() {} }, app: { getPath: () => path.join(folder, 'data') } });
  const call = (name, ...args) => handles.get(`project:${name}`)('p', ...args);
  const answer = name => async (_id, ...args) => { try { return { ok: true, value: await call(name, ...args) }; } catch (error) { return { ok: false, error: error.message }; } };
  stubGlobals(t, { window: { agentrix: { readFile: answer('file'), fileState: answer('file-state'), overwriteFile: answer('file-overwrite'), keepFileText: answer('file-keep') } } });
  const { settleConflict } = await import('../src/features/files/save-conflict.ts');
  const base = await call('file', 'a.txt'), errors = [], shown = [];
  fs.writeFileSync(file, theirs);
  const result = await settleConflict('p', 'a.txt', { base: () => base, draft: () => draft, ask: async () => choice, tell() {}, show: read => shown.push(read), failed: error => errors.push(error) });
  const stored = () => fs.existsSync(data) ? fs.readdirSync(data).map(name => fs.readFileSync(path.join(data, name))) : [];
  return { result, errors, shown, sent, stored, call, disk: () => fs.readFileSync(file) };
}

for (const ssh of [false, true]) {
  const where = ssh ? 'on a server' : 'here', largest = 'm'.repeat(4 * MB);
  test(`${where}: 4 MB of unsaved text takes the file's place, and the other version is kept`, async t => {
    const { result, errors, disk, stored } = await conflict(t, { ssh, draft: largest, choice: 'mine' });
    assert.deepEqual([result, errors], ['done', []]);
    assert.ok(disk().equals(Buffer.from(largest))); assert.deepEqual(stored().map(String), ['theirs\n']);
  });

  test(`${where}: 4 MB of unsaved text is given up for the version on disk, and comes back whole`, async t => {
    const { result, errors, shown, disk, stored, call } = await conflict(t, { ssh, draft: largest, choice: 'disk' });
    assert.deepEqual([result, errors, shown[0].value.content, String(disk())], ['done', [], 'theirs\n', 'theirs\n']);
    assert.ok(stored()[0].equals(Buffer.from(largest)));
    const [{ id, mine }] = await call('file-kept', 'a.txt'); assert.equal(mine, true);
    assert.deepEqual(await call('file-restore', 'a.txt', (await call('file', 'a.txt')).revision, id), {}); assert.ok(disk().equals(Buffer.from(largest)));
  });

  for (const choice of ['mine', 'disk']) test(`${where}: past 4 MB the answer "${choice}" says so, and neither side is touched`, async t => {
    const { result, errors, shown, sent, disk, stored } = await conflict(t, { ssh, draft: `${largest}m`, choice });
    assert.deepEqual([result, shown, String(disk()), stored()], ['cancel', [], 'theirs\n', []]);
    assert.equal(errors.length, 1); assert.match(errors[0], TOO_LONG); assert.ok(!sent.includes('replace-start'));
  });
}

test('the limit counts the bytes the file gets: line ends written as CRLF in UTF-16 count in full', async t => {
  const utf16 = text => Buffer.from(`\ufeff${text}`, 'utf16le'), lines = '\n'.repeat(MB);
  const { errors, stored } = await conflict(t, { before: utf16('one\r\n'), theirs: utf16('theirs\r\n'), draft: lines, choice: 'mine' });
  assert.match(errors[0], TOO_LONG); assert.deepEqual(stored(), []);
  const fits = await conflict(t, { before: utf16('one\r\n'), theirs: utf16('theirs\r\n'), draft: lines.slice(1), choice: 'mine' });
  assert.deepEqual([fits.result, fits.errors, fits.disk().length], ['done', [], 4 * MB - 2]);
});
