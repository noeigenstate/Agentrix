// "Keep mine" for more text than one read shows: the write lands and the reading after it fails. The save counts, for exactly the bytes written.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
// The file another program holds: it cannot be hashed either. The modules take createReadStream when they load, so it is wrapped before that.
let heldFile = null;
const { createReadStream } = fs;
fs.createReadStream = (name, ...rest) => name === heldFile ? new Readable({ read() { this.destroy(busy()); } }) : createReadStream(name, ...rest);
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { readProjectFile, saveProjectFile, TEXT_PAGE_BYTES } = require('../electron/project-files.cjs');

// LONG is more than one save takes, SHORT fits on one page.
const LONG = 'mine 中文\n'.repeat(100_000), SHORT = LONG.slice(0, 80_000), DROPPED = 'SSH 连接已断开，请重新连接。';

// a.txt was read, then changed elsewhere. link.after(op): what happens once the server has done op; link.down: nothing is answered any more.
async function setup(t, { ssh, before = 'one\n', theirs = 'theirs\n' }) {
  // The long name, as the program reads it: a runner's temp folder has a short one too.
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-receipt-'))), root = path.join(folder, 'project'), file = path.join(root, 'a.txt');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true })); fs.mkdirSync(root); fs.writeFileSync(file, before);
  const far = { id: 'far', path: root }, handles = new Map(), link = { down: false, sent: [], after() {} };
  const stat = () => { const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file); return { file: true, size, revision: [dev, ino, size, mtimeMs, ctimeMs].join(':') }; };
  let parts;
  const ops = {
    stat, preview: ({ page }) => readProjectFile(far, 'a.txt', page), read: ({ offset, length }) => fs.readFileSync(file).subarray(offset, offset + length).toString('base64'),
    'replace-start': () => { parts = []; return { id: 'x' }; }, 'upload-chunk': ({ data }) => { parts.push(Buffer.from(data, 'base64')); },
    'upload-finish': () => fs.writeFileSync(file, Buffer.concat(parts)),
    'save-file': ({ page, revision, data }) => saveProjectFile(far, 'a.txt', page, revision, Buffer.from(data, 'base64').toString()),
  };
  const remote = { info: { root }, request: async (op, message) => {
    if (link.down) throw new Error(DROPPED);
    link.sent.push(op); const value = await ops[op](message); link.after(op);
    if (link.down) throw new Error(DROPPED);
    return value;
  } };
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => ({ id: 'p', kind: ssh ? 'ssh' : 'local', path: root }), remoteFor: () => remote,
    fileOperations: {}, previewResources: { open: () => ({}), close() {} }, app: { getPath: () => path.join(folder, 'data') } });
  const call = (name, ...args) => handles.get(`project:${name}`)('p', 'a.txt', ...args);
  const answer = name => async (_id, _path, ...args) => { try { return { ok: true, value: await call(name, ...args) }; } catch (error) { return { ok: false, error: error.message }; } };
  const bridge = { readFile: answer('file'), fileState: answer('file-state'), overwriteFile: answer('file-overwrite'), keepFileText: answer('file-keep') };
  stubGlobals(t, { window: { agentrix: bridge } });
  const { settleConflict } = await import('../src/features/files/save-conflict.ts'), base = await call('file');
  fs.writeFileSync(file, theirs);
  // One settling of the conflict; what the view is told of it.
  const settle = async (draft, choice = 'mine', from = base) => {
    const seen = { asked: 0, shown: [], errors: [] };
    const text = typeof draft === 'function' ? draft : () => draft;
    seen.result = await settleConflict('p', 'a.txt', { base: () => from, draft: text, ask: async () => { seen.asked++; return choice; }, tell() {},
      show: read => seen.shown.push(read.value), failed: error => seen.errors.push(error) });
    return seen;
  };
  // Every open for reading of the project's file fails from the moment the new one is in place, as when another program holds it.
  const hold = () => {
    const open = fs.promises.open, rename = fs.promises.rename;
    const renamed = t.mock.method(fs.promises, 'rename', async (...args) => { await rename(...args); heldFile = file; });
    const opened = t.mock.method(fs.promises, 'open', async (name, ...rest) => {
      if (name === heldFile) throw busy();
      return open(name, ...rest); });
    return () => { heldFile = null; renamed.mock.restore(); opened.mock.restore(); };
  };
  // Fails the reading that follows the write; answers what makes the file readable again.
  const fail = ssh ? () => { link.after = op => { if (op === 'upload-finish') link.after = next => { link.down = next === 'preview'; }; };
    return () => { link.down = false; link.after = () => {}; }; } : hold;
  return { call, settle, fail, link, bridge, base, disk: (encoding = 'utf8') => fs.readFileSync(file, encoding), write: text => fs.writeFileSync(file, text) };
}

for (const ssh of [false, true]) {
  const where = ssh ? 'on a server' : 'here';
  test(`${where}: the reading after the write fails, the save counts, and text typed on is saved part by part without a question`, async t => {
    const { call, settle, fail, disk, link } = await setup(t, { ssh }), again = fail();
    const { result, errors, shown: [saved] } = await settle(LONG);
    assert.deepEqual([result, errors, disk() === LONG], ['done', [], true]);
    assert.match(saved.revision, /^sha256:/, 'the file could not be looked at');
    assert.equal((await call('file-state', saved.revision)).state, 'unknown');
    await assert.rejects(call('save-file', saved.page.index, saved.revision, 'lost\n')); assert.ok(disk() === LONG);
    again();
    assert.equal((await call('file-state', saved.revision)).state, 'same');
    link.sent.length = 0; await call('file-state', saved.revision); assert.ok(!link.sent.includes('read'), 'the bytes are compared once');
    const next = await call('save-file', saved.page.index, saved.revision, `${saved.content}more\n`);
    assert.deepEqual([disk() === `${saved.content}more\n${LONG.slice(saved.content.length)}`, (await call('file-state', next.revision)).state], [true, 'same']);
    const second = await call('file', { byteStart: next.page.byteEnd });
    await call('save-file', second.page.index, second.revision, `more\n${second.content}`);
    assert.ok(disk() === `${saved.content}more\nmore\n${LONG.slice(saved.content.length)}`);
  });

  // The first page ends inside a line end or a character.
  for (const [name, encoding, bom, end] of [['UTF-8 with a mark', 'utf8', 3, '\r\n'], ['UTF-16 LE', 'utf16le', 2, '\r\n'], ['UTF-16 BE', 'utf16be', 2, '\r\n'], ['UTF-8', 'utf8', 0, '😀\n']]) {
    test(`${where}: ${name} text left unread is shown in the parts a reading shows, and its first part is saved`, async t => {
      const bytes = text => { const all = Buffer.from((bom ? '\ufeff' : '') + text, encoding === 'utf8' ? 'utf8' : 'utf16le'); return encoding === 'utf16be' ? all.swap16() : all; };
      const { call, settle, fail, disk } = await setup(t, { ssh, before: bytes(`one${end}`), theirs: bytes(`theirs${end}`) }), again = fail();
      const text = `${'x'.repeat(TEXT_PAGE_BYTES / (encoding === 'utf8' ? 1 : 2) - 1)}${end}`.repeat(5);
      const { result, shown: [saved] } = await settle(text.replaceAll('\r\n', '\n')); again();
      const plain = ({ modifiedAt, revision, ...rest }) => ({ ...rest, range: revision.split('#')[1] });
      assert.equal(result, 'done'); assert.match(saved.revision, /^sha256:/); assert.deepEqual(plain(saved), plain(await call('file')));
      await call('save-file', 0, saved.revision, `first\n${saved.content.replaceAll('\r\n', '\n')}`);
      assert.ok(disk(null).equals(bytes(`first${bom ? '\r\n' : '\n'}${text}`)));
    });
  }

  test(`${where}: what another program writes after that is never taken for the owner's`, async t => {
    const { call, settle, fail, disk, write } = await setup(t, { ssh }), again = fail();
    const { shown: [saved] } = await settle(SHORT); again(); assert.match(saved.revision, /^sha256:/);
    // The same length and the same first part: only the bytes tell.
    const other = `${SHORT.slice(0, -2)}X\n`.replace('X', '字'); write(other); assert.equal(Buffer.byteLength(other), Buffer.byteLength(SHORT));
    assert.equal((await call('file-state', saved.revision)).state, 'changed');
    await assert.rejects(call('save-file', 0, saved.revision, `${SHORT}more\n`), /已被其他程序修改/);
    const [{ id }] = await call('file-kept'); assert.deepEqual(await call('file-restore', saved.revision, id), { changed: true });
    const { asked, result } = await settle(`${SHORT}more\n`, 'cancel', saved);
    assert.deepEqual([asked, result, disk() === other], [1, 'cancel', true]);
    await settle(`${SHORT}more\n`, 'mine', saved);
    assert.deepEqual((await call('file-kept')).map(({ mine }) => mine), [false, false], 'the other text is kept as the one from the disk');
  });

  test(`${where}: a longer file that holds the text already asks nothing, one that differs at its end asks`, async t => {
    const crlf = LONG.replaceAll('\n', '\r\n'), { settle, write, bridge } = await setup(t, { ssh, before: 'one\r\n', theirs: crlf });
    const held = await settle(LONG); assert.deepEqual([held.result, held.asked, held.shown.length], ['done', 0, 1]);
    write(`${crlf.slice(0, -3)}字\r\n`.replace(/文字\r\n$/, '字字\r\n')); assert.equal((await settle(LONG, 'cancel')).asked, 1);
    write(crlf); const read = bridge.readFile;
    bridge.readFile = (id, name, page) => page ? { ok: false, error: DROPPED } : read(id, name, page);
    const cut = await settle(LONG); assert.deepEqual([cut.result, cut.asked, cut.errors], ['cancel', 0, [DROPPED]], 'not known is not changed');
    let draft = LONG; bridge.readFile = (id, name, page) => { if (page) draft = `${LONG}typed`; return read(id, name, page); };
    const typed = await settle(() => draft, 'cancel'); assert.deepEqual([typed.asked, typed.shown], [1, []], 'text typed meanwhile is not dropped');
  });
}

test('a write that landed keeps the owner’s name on the text, and another program’s text read right after it does not get it', async t => {
  const { call, link, settle, write } = await setup(t, { ssh: true });
  link.after = op => { if (op === 'upload-finish') { link.after = () => {}; write('OTHER\n'); } };
  await settle('MINE\n'); const { revision } = await call('file');
  await call('file-overwrite', revision, { content: 'MINE 2\n', encoding: 'utf-8', bom: 0, crlf: false });
  await call('file-overwrite', (await call('file')).revision, { content: 'MINE 3\n', encoding: 'utf-8', bom: 0, crlf: false });
  assert.deepEqual((await call('file-kept')).map(({ mine }) => mine), [true, false, false]);
});

for (const lost of ['upload-finish', 'read']) test(`a write that landed while the connection dropped (${lost}) keeps the owner’s name on the text`, async t => {
  const { call, link, settle, disk } = await setup(t, { ssh: true }), text = content => ({ content, encoding: 'utf-8', bom: 0, crlf: false });
  let landed = false; link.after = op => { landed ||= op === 'upload-finish'; link.down = landed && op === lost; if (op === 'upload-finish') throw new Error(DROPPED); };
  const result = await call('file-overwrite', (await call('file')).revision, text('MINE 1\n')).catch(error => error.message);
  if (lost === 'read') assert.deepEqual(result, { changed: true, unsure: true }); else assert.match(result, /不能确定/);
  assert.equal(disk(), 'MINE 1\n'); link.after = () => {}; link.down = false;
  assert.deepEqual((({ asked, result }) => [asked, result])(await settle('MINE 1\n')), [0, 'done']);
  await call('file-overwrite', (await call('file')).revision, text('MINE 2\n'));
  assert.deepEqual((await call('file-kept')).map(({ mine }) => mine), [true, false]);
});
