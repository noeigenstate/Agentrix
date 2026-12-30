// A file that mixes line breaks: a save changes the breaks of no line the owner left alone, whichever way the text gets into the file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { readProjectFile, saveProjectFile } = require('../electron/project-files.cjs');

const running = new Set(), later = setTimeout;
async function settle(done) {
  for (;;) {
    for (let turn = 0; turn < 60; turn++) { if (done()) return; await null; }
    assert.ok(running.size, 'nothing is under way and it still does not hold');
    await Promise.race(running);
  }
}

// The real view over the real main-process handlers, the file on this computer or behind a server's requests.
async function open(t, { ssh, content }) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-breaks-'))), root = path.join(folder, 'project'), file = path.join(root, 'a.txt');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true })); fs.mkdirSync(root); fs.writeFileSync(file, content);
  const far = { path: root }, handles = new Map();
  const stat = () => { const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file); return { file: true, size, revision: [dev, ino, size, mtimeMs, ctimeMs].join(':') }; };
  let parts;
  const ops = { stat, preview: ({ page }) => readProjectFile(far, 'a.txt', page), read: ({ offset, length }) => fs.readFileSync(file).subarray(offset, offset + length).toString('base64'),
    'save-file': ({ page, revision, data }) => saveProjectFile(far, 'a.txt', page, revision, Buffer.from(data, 'base64').toString()),
    'replace-start': () => { parts = []; return { id: 'x' }; }, 'upload-chunk': ({ data }) => { parts.push(Buffer.from(data, 'base64')); },
    'upload-finish': () => fs.writeFileSync(file, Buffer.concat(parts)) };
  const project = { id: 'p', kind: ssh ? 'ssh' : 'local', path: root }, remote = { info: { root }, request: async (op, message) => ops[op](message) };
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => project, remoteFor: () => remote, fileOperations: {},
    previewResources: { open: () => ({}), close() {} }, app: { getPath: () => path.join(folder, 'data') } });
  const answer = name => (...args) => {
    const run = (async () => { try { return { ok: true, value: await handles.get(`project:${name}`)(...args) }; } catch (error) { return { ok: false, error: error.message }; } })();
    running.add(run); return run.finally(() => running.delete(run)); };
  const bridge = { editorDirty() {}, gitStatus: async () => ({ ok: false }), closePreview: async () => {}, copy: async () => ({ ok: true }), readFile: answer('file'),
    fileState: answer('file-state'), saveFile: answer('save-file'), keepFileText: answer('file-keep'), keptFile: answer('file-kept'), restoreFile: answer('file-restore'),
    overwriteFile: answer('file-overwrite') };
  stubGlobals(t, { setTimeout: (run, ms) => ms < 1000 ? later(run, ms) : 0, requestAnimationFrame() {}, document: { visibilityState: 'visible', hasFocus: () => true, activeElement: null, body: {} },
    window: { agentrix: bridge, addEventListener() {}, removeEventListener() {} } }, () => ui.dispose());
  const ui = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './platform': { commandShortcut: key => key },
    './i18n': { t: text => text }, './CodeEditor': { CodeEditor() {}, findConflicts: () => [] }, './editor-commands': {}, 'react-dom': { flushSync(run) { run(); draw(); } } });
  const props = { projectId: 'p', filePath: 'a.txt', autoSave: false, onClose() {}, onError() {}, onOpenLink() {}, registerGuard() {} };
  const draw = () => elements(ui.render('FilePreview', props).result);
  const box = () => draw().find(item => item.type === 'textarea')?.props, prop = name => draw().find(item => item.props[name])?.props;
  const note = () => [draw().find(item => item.props.className?.startsWith('editor-message'))?.props.children].flat()[0];
  const type = value => { box().onChange({ target: { value } }); draw(); }, key = () => box().onKeyDown({ ctrlKey: true, key: 's', preventDefault() {}, stopPropagation() {} });
  await settle(box);
  return { box, prop, note, type, key, read: () => fs.readFileSync(file, 'utf8'), write: text => fs.writeFileSync(file, text),
    async save(value) { type(value); key(); await settle(() => note() === '已保存' && !box().disabled); return fs.readFileSync(file, 'utf8'); } };
}

const MIXED = 'one\r\ntwo\nthree\r\n\nfive\nsix\r\nend';
for (const ssh of [false, true]) {
  const where = ssh ? 'on a server' : 'here';
  test(`${where}: a save keeps the break of every line left alone, and undo after it brings the old bytes back`, async t => {
    const { box, save } = await open(t, { ssh, content: MIXED });
    assert.equal(box().value, 'one\ntwo\nthree\n\nfive\nsix\nend', 'as the text box holds it');
    assert.equal(await save('ONE\ntwo\nnew\nthree\n\nfive\nsix\nend!'), 'ONE\r\ntwo\nnew\r\nthree\r\n\nfive\nsix\r\nend!', 'two places in one save');
    assert.equal(await save('one\nthree\nsix\nend'), 'one\r\nthree\r\nsix\r\nend', 'only one kind is left');
    assert.equal(await save('one\ntwo\nthree\n\nfive\nsix\nend'), MIXED);
  });

  test(`${where}: the text that wins a conflict, and the one kept, have the breaks of the file`, async t => {
    const { box, prop, type, key, read, write } = await open(t, { ssh, content: MIXED }), mine = 'one!\ntwo\nthree\n\nfive\nsix\nend', bytes = MIXED.replace('one', 'one!');
    const conflict = async choice => { write('theirs\n'); key(); await settle(() => prop('question')); prop('question').onAnswer(choice); };
    type(mine); await conflict('mine'); await settle(() => read() === bytes && !box()?.disabled);
    type(`${mine}!`); await conflict('disk'); await settle(() => box()?.value === 'theirs\n' && prop('versions')?.versions[0].mine);
    prop('versions').onRestore(prop('versions').versions[0].id); await settle(() => box()?.value === `${mine}!`);
    assert.equal(read(), `${bytes}!`);
  });
}

test('a later save keeps the breaks the one before wrote, for a line edited or matched then too', async t => {
  const same = await open(t, { content: 'a\r\n}\r\n}\nb\r\n' });
  assert.equal(await same.save('a\n}\nb\n'), 'a\r\n}\r\nb\r\n');
  assert.equal(await same.save('n\na\n}\nb\n'), 'n\r\na\r\n}\r\nb\r\n');
  assert.equal(await same.save('a\n}\n}\nb\n'), 'a\r\n}\r\n}\nb\r\n', 'undone back to the text as read');
  const edited = await open(t, { content: 'a\r\nb\nc\r\n' });
  assert.equal(await edited.save('a\nB\nc\n'), 'a\r\nB\nc\r\n');
  assert.equal(await edited.save('a\nB\nnew\nc\n'), 'a\r\nB\nnew\r\nc\r\n');
  assert.equal(await edited.save('a\nc\n'), 'a\r\nc\r\n');
  assert.equal(await edited.save('a\nB\nc\n'), 'a\r\nB\nc\r\n', 'a line typed, saved, taken out and put back');
  assert.equal(await edited.save('b\nc\nd\n'), 'b\nc\r\nd\r\n', 'a line only the text as read has');
});

test('a lone \\r, which the text box shows as a line break too, stays one', async t => {
  const { box, save } = await open(t, { content: 'one\rtwo\nthree' });
  assert.equal(box().value, 'one\ntwo\nthree');
  assert.equal(await save('one\ntwo!\nthree'), 'one\rtwo!\nthree');
});

test('a file with one kind of break is sent and saved as before', async () => {
  const { writtenText } = await import('../src/features/files/line-endings.ts');
  for (const text of ['a\r\nb\r\n', 'a\nb\n', 'a', '']) assert.deepEqual(writtenText(text, 'a\nc\n'), { content: 'a\nc\n', exact: false });
});

test('no break is lost where a lone \\r comes before an empty line, and more changes than are compared line by line keep the others too', async () => {
  const { editorBreaks, writtenText } = await import('../src/features/files/line-endings.ts');
  assert.equal(editorBreaks(writtenText('a\rb\nc\n', 'a\n\nc\n').content), 'a\n\nc\n');
  const lines = Array.from({ length: 6000 }, (_, at) => `line ${at}`), breaks = lines.map((_, at) => at % 3 ? '\r\n' : '\n');
  const join = list => list.map((line, at) => line + breaks[at]).join('');
  const next = lines.map((line, at) => at % 2 ? line : `${line}!`);
  assert.equal(writtenText(join(lines), next.map(line => `${line}\n`).join('')).content, join(next));
});

test('a hundred thousand lines with changes all over them each keep their break', async () => {
  const { writtenText } = await import('../src/features/files/line-endings.ts');
  const lines = Array.from({ length: 100_000 }, (_, at) => `${at % 7000}`), text = lines.map((line, at) => line + (at % 5 ? '\n' : '\r\n')).join('');
  const draft = lines.map((line, at) => at % 900 ? line : `${line}x`).join('\n') + '\n';
  assert.equal(writtenText(text, draft).content.replaceAll('x', ''), text);
});
