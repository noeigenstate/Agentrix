const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { readProjectFile, saveProjectFile } = require('../electron/project-files.cjs');

const settle = async () => { for (let turn = 0; turn < 40; turn++) await null; };
const MISSING = '文件已被删除或改名，这里保留的是之前的内容。', CHANGED = '文件已被其他程序修改，请刷新后重新编辑，避免覆盖新内容。';
const file = (content, revision, more = {}) => ({ ok: true, value: { kind: 'text', content, revision, name: 'a.txt', path: 'a.txt', size: content.length, modifiedAt: 1,
  page: { index: 0, count: 1, byteStart: 0, byteEnd: content.length, pageBytes: 262144, bom: 0, encoding: 'utf-8' }, ...more } });

// The real view over a `disk` that other programs write to. `look` lets the wait before the next look at it run out.
async function open(t, { content = 'one\ntwo\nthree', remote = false, autoSave = false } = {}) {
  const disk = { file: file(content, 'r1'), state: null }, reads = [], looks = [], saves = [], focuses = [], timers = new Map(), listeners = new Map();
  let id = 0, tree, focused = true, gate = null;
  const node = { scrollTop: 0, scrollLeft: 0, selectionStart: 0, selectionEnd: 0, selectionDirection: 'none', focus: () => focuses.push(true), value: '',
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } };
  const bridge = { editorDirty() {}, gitStatus: async () => ({ ok: false }), closePreview: async () => {}, terminalFocus() {}, fileTreeFocus() {},
    readFile: async (_id, name, page) => { reads.push([name, page]); const answer = disk.file; await gate; return answer; },
    fileState: async (_id, _name, revision) => { looks.push(revision); return { ok: true, value: { remote, state: disk.state ?? (disk.file.value.revision === revision ? 'same' : 'changed') } }; },
    saveFile: (...args) => new Promise(resolve => saves.push({ args, resolve })) };
  stubGlobals(t, { setTimeout: (run, ms) => { timers.set(++id, { run, ms }); return id; }, clearTimeout: at => timers.delete(at), requestAnimationFrame() {},
    document: { visibilityState: 'visible', hasFocus: () => focused, activeElement: null, body: {} },
    window: { agentrix: bridge, addEventListener: (name, run) => listeners.set(name, [...listeners.get(name) ?? [], run]), removeEventListener() {} } }, () => ui.dispose());
  const ui = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './platform': { commandShortcut: key => key },
    './i18n': { t: text => text }, // Called with the text drawn, before the effects that find it in the box.
    './CodeEditor': { CodeEditor() {}, findConflicts: drawn => { node.value = drawn; return []; } }, './editor-commands': {}, 'react-dom': { flushSync(run) { run(); draw(); } } });
  const props = { projectId: 'p', filePath: 'a.txt', autoSave, onClose() {}, onError() {}, onOpenLink() {}, registerGuard() {} };
  const draw = () => { tree = elements(ui.render('FilePreview', props).result); };
  const box = () => tree.find(item => item.type === 'textarea').props;
  const step = async () => { await settle(); draw(); await settle(); };
  const look = async () => { const due = [...timers].filter(([, timer]) => timer.ms !== 1000); for (const [at, timer] of due) { timers.delete(at); timer.run(); } await step(); };
  const note = () => tree.find(item => item.props.className?.startsWith('editor-message'))?.props.children;
  draw(); await step(); box().ref.current = node;
  return { disk, reads, looks, saves, focuses, timers, node, props, box, draw, step, look, note: () => [note()].flat()[0],
    type: value => { box().onChange({ target: { value } }); draw(); }, hold: promise => { gate = promise; },
    front: value => { focused = value; if (value) for (const run of listeners.get('focus')) void run(); } };
}

test('a file changed elsewhere is shown in place: the caret keeps its text or line, the scroll stays and no focus is taken', async t => {
  const view = await open(t);
  Object.assign(view.node, { selectionStart: 5, selectionEnd: 6, scrollTop: 40, scrollLeft: 7 });
  await view.look(); assert.equal(view.reads.length, 1, 'an unchanged file is not read again');
  view.disk.file = file('ONE1\ntwo\nTHREE', 'r2'); await view.look();
  assert.deepEqual([view.box().value, view.node.selectionStart, view.node.selectionEnd, view.node.scrollTop, view.node.scrollLeft], ['ONE1\ntwo\nTHREE', 6, 7, 40, 7]);
  assert.deepEqual([view.focuses.length, view.box().disabled, view.box().readOnly, view.note()], [0, false, false, undefined]);
  assert.deepEqual(view.reads[1], ['a.txt', { byteStart: 0 }], 'the page shown is the one read again');
});

test('unsaved text is left alone with a note, and saving it still goes through the revision it was read with', async t => {
  const view = await open(t);
  view.type('mine'); view.disk.file = file('theirs', 'r2'); await view.look();
  assert.deepEqual([view.box().value, view.note(), view.reads.length], ['mine', CHANGED, 1]);
  view.box().onKeyDown({ ctrlKey: true, key: 's', preventDefault() {}, stopPropagation() {} });
  assert.equal(view.saves[0].args[3], 'r1');
  view.saves[0].resolve({ ok: false, error: CHANGED }); await view.step();
  view.type('one\ntwo\nthree'); await view.look();
  assert.equal(view.box().value, 'theirs', 'once nothing is unsaved the new text comes in');
});

test('nothing is looked at while a save runs or a word is composed, and the owner\'s own save is no change from elsewhere', async t => {
  const view = await open(t);
  view.box().onCompositionStart(); let looks = view.looks.length; view.disk.file = file('theirs', 'r2'); await view.look();
  assert.deepEqual([view.looks.length, view.box().value], [looks, 'one\ntwo\nthree']);
  view.disk.file = file('one\ntwo\nthree', 'r1'); view.box().onCompositionEnd({ currentTarget: { value: 'mine' } }); view.draw();
  view.box().onKeyDown({ ctrlKey: true, key: 's', preventDefault() {}, stopPropagation() {} });
  looks = view.looks.length; await view.look(); assert.equal(view.looks.length, looks);
  view.disk.file = file('mine', 'r2'); view.saves[0].resolve(view.disk.file); await view.step(); await view.look();
  assert.deepEqual([view.looks.at(-1), view.reads.length, view.note()], ['r2', 1, '已保存']);
});

test('a late read changes neither text typed since nor the file opened since', async t => {
  let release;
  const view = await open(t);
  view.hold(new Promise(resolve => { release = resolve; })); view.disk.file = file('theirs', 'r2'); await view.look();
  view.type('mine'); release(); await view.step();
  assert.equal(view.box().value, 'mine');
  view.type('one\ntwo\nthree'); view.hold(new Promise(resolve => { release = resolve; })); await view.look();
  view.hold(null); view.props.filePath = 'b.txt'; view.disk.file = file('other file', 'b1'); view.draw(); await view.step();
  release(); await view.step();
  assert.equal(view.box().value, 'other file');
});

test('a deleted or renamed file keeps its text and says so, until it is back', async t => {
  const view = await open(t);
  view.disk.state = 'missing'; await view.look();
  assert.deepEqual([view.box().value, view.note()], ['one\ntwo\nthree', MISSING]);
  view.disk.state = 'unknown'; await view.look(); assert.equal(view.note(), MISSING);
  view.disk.state = null; view.disk.file = file('back', 'r2'); await view.look();
  assert.deepEqual([view.box().value, view.note()], ['back', undefined]);
});

test('a file caught empty while it is written is not shown empty, but one left empty is', async t => {
  const view = await open(t);
  view.disk.file = file('', 'r2'); await view.look(); assert.equal(view.box().value, 'one\ntwo\nthree');
  view.disk.file = file('', 'r3'); await view.look(); assert.equal(view.box().value, 'one\ntwo\nthree');
  await view.look(); assert.equal(view.box().value, '');
});

test('no look behind other windows, one at once on return, and fewer over SSH', async t => {
  const view = await open(t, { remote: true });
  await view.look(); assert.deepEqual([...view.timers.values()].map(timer => timer.ms), [10_000]);
  view.front(false); const looks = view.looks.length; await view.look();
  assert.deepEqual([view.looks.length, view.timers.size], [looks, 0]);
  view.front(true); await view.step(); assert.equal(view.looks.length, looks + 1);
});

async function states(t, project, remoteFor) {
  const handles = new Map();
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => project, remoteFor, previewResources: {} });
  return (name, revision) => handles.get('project:file-state')(project.id, name, revision);
}

test('a local file is told same, changed or missing from what a read or a save answered', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-follow-')), project = { id: 'p', kind: 'local', path: root };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = await states(t, project), seen = async (name, revision) => (await state(name, revision)).state;
  for (const name of ['a.txt', 'a.html']) {
    fs.writeFileSync(path.join(root, name), 'text');
    const read = await readProjectFile(project, name); assert.equal(await seen(name, read.revision), 'same');
    const saved = await saveProjectFile(project, name, 0, read.revision, 'mine');
    assert.deepEqual([await seen(name, saved.revision), await seen(name, read.revision)], ['same', 'changed']);
    fs.appendFileSync(path.join(root, name), '!'); assert.equal(await seen(name, saved.revision), 'changed');
    fs.renameSync(path.join(root, name), path.join(root, 'b')); assert.equal(await seen(name, saved.revision), 'missing');
  }
  assert.equal(await seen('../a.txt', 'r'), 'unknown');
});

test('an SSH file is looked at by its stat, and a lost connection is unknown rather than an error', async t => {
  let answer = { file: true, revision: '1:2' };
  const state = await states(t, { id: 'p', kind: 'ssh', path: '/srv' }, () => { if (!answer) throw new Error('请先启动终端，连接 SSH 服务器。');
    return { request: async (op, { path: name }) => { assert.deepEqual([op, name], ['stat', 'a.txt']); if (answer instanceof Error) throw answer; return answer; } }; });
  const seen = revision => state('a.txt', revision);
  assert.deepEqual([await seen('1:2#0-4-0'), await seen('1:1#0-4-0')], [{ remote: true, state: 'same' }, { remote: true, state: 'changed' }]);
  answer = new Error("[Errno 2] No such file or directory: '/srv/a.txt'"); assert.equal((await seen('1:2')).state, 'missing');
  answer = new Error('读取远程文件超时，请重试。'); assert.equal((await seen('1:2')).state, 'unknown');
  answer = null; assert.deepEqual(await seen('1:2'), { remote: true, state: 'unknown' });
});
