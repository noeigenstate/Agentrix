const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');

const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

// The app with a file open. `drawn` holds what each flushSync put on the screen; nothing else draws here, as no frame passes between two microtasks.
async function openFile(t, bridge = {}) {
  const drawn = [], focused = [];
  let app;
  app = appView(t, { bridge: { acknowledge: async () => ({ ok: true }), ...bridge },
    'react-dom': { flushSync(run) { run(); drawn.push(app.render().find(node => node.props?.registerGuard)?.props.filePath); } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: 'p', focus: id => focused.push(id) }) },
  });
  const explorer = () => app.render().find(node => node.type === app.AgentSidebar).props.children({}).props;
  await explorer().onSelectFile('a.txt');
  const preview = () => app.render().find(node => node.props?.registerGuard);
  return { app, drawn, focused, explorer, preview };
}

const routes = {
  'another file': ({ explorer }) => explorer().onSelectFile('b.txt'),
  'the changes of a file': ({ explorer }) => explorer().onOpenChange('b.txt', 'worktree'),
  'closing the file': ({ preview }) => preview().props.onClose(),
  'another project': ({ app }) => app.render().find(node => node.props?.onRevealProject).props.onFocus('q'),
  'the group chat': ({ app }) => app.render().find(node => node.type === app.AgentSidebar).props.onShowRoom(),
};
for (const [name, leave] of Object.entries(routes)) {
  test(`${name}: the old editor is gone in the step that allows leaving, and a refusal leaves it alone`, async t => {
    const view = await openFile(t), answers = [];
    view.preview().props.registerGuard(() => new Promise(resolve => answers.push(resolve)));
    const refused = leave(view); answers[0](false); await refused;
    assert.deepEqual([view.drawn, view.focused, view.preview().props.filePath], [[], [], 'a.txt']);
    const left = leave(view); answers[1](true); await left; await settle();
    assert.deepEqual(view.drawn, [name === 'another file' ? 'b.txt' : undefined], 'no later draw is waited for');
    assert.deepEqual(view.focused, name === 'another project' ? ['q'] : []);
  });
}

test('a link to the file already open never takes its editor away', async t => {
  const view = await openFile(t, { openLink: async (_id, path) => ({ ok: true, value: { kind: 'file', path } }) });
  view.preview().props.registerGuard(async () => true);
  await view.preview().props.onOpenLink('a.txt');
  assert.deepEqual(view.drawn, ['a.txt']);
});

const preview = (content, revision = 'r1') => ({ ok: true, value: { kind: 'text', content, revision, name: 'a.txt', path: 'a.txt', size: content.length, modifiedAt: 1,
  page: { index: 0, count: 1, byteStart: 0, byteEnd: content.length, pageBytes: 65536, bom: 0, encoding: 'utf8' } } });

// The real editor in the real app, asked to close by main's real guard. `node` stands for the text box as the browser holds it.
async function closing(t, { autoSave = true, answer = 'cancel' } = {}) {
  const saves = [], dirties = [], asked = [], main = new Map();
  let request, ui, tree;
  const guard = createEditorGuard({ getWindow: () => ({ isDestroyed: () => false }), showWindow() {}, send: (_channel, id) => request(id), randomUUID: () => 'id', dialog: {}, t: text => text });
  guard.registerEditorIpc({ handle() {}, listen: (channel, listener) => main.set(channel, listener) });
  const draw = () => { tree = elements(ui.render('FilePreview', props).result); };
  const box = () => tree.find(node => node.type === 'textarea').props;
  const node = { readOnly: false, selectionStart: 3, selectionEnd: 3, focused: 0, get value() { return box().value; }, setSelectionRange() { assert.fail('the caret is left where it is'); },
    focus() { this.focused++; document.activeElement = this; box().onFocus(); } };
  const body = {}, view = await openFile(t, {
    onEditorClose(listener) { request = listener; return () => {}; },
    editorCloseResult: (...args) => main.get('editor:close-result')(...args),
    editorDirty(...args) { dirties.push(args[0]); main.get('editor:dirty')(...args); },
    confirmEditorClose: async () => { asked.push(true); await ui.onAsk?.(); return { ok: true, value: answer }; },
    readFile: async () => preview('text'), fileState: async () => ({ ok: true, value: { state: 'same' } }),
    saveFile: (...args) => new Promise(resolve => saves.push({ text: args.at(-1), resolve })),
    gitStatus: async () => ({ ok: false }), closePreview: async () => {}, terminalFocus() {}, fileTreeFocus() {},
  });
  document.body = document.activeElement = body;
  document.hasFocus = () => true; // The owner closes the window they work in.
  ui = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './platform': { commandShortcut: key => key },
    './i18n': { t: text => text }, './CodeEditor': { CodeEditor() {}, findConflicts: () => [] }, './editor-commands': {}, 'react-dom': { flushSync(run) { run(); draw(); } } });
  stubGlobals(t, {}, () => ui.dispose());
  const props = { projectId: 'p', filePath: 'a.txt', autoSave, onClose() {}, onError() {}, onOpenLink() {}, registerGuard: view.preview().props.registerGuard };
  draw(); await settle(); draw();
  box().ref.current = node; document.activeElement = node;
  // A key: the browser refuses it in a read-only box, and React puts back a text the editor did not take.
  const type = value => { if (!node.readOnly) box().onChange({ target: { value } }); draw(); return box().value === value; };
  const saved = async (text, revision) => { saves.at(-1).resolve(preview(text, revision)); await settle(); draw(); };
  return { ui, view, guard, saves, dirties, asked, node, body, box, type, saved, draw };
}
const unload = view => { let kept = false; view.app.listeners.get('beforeunload')({ preventDefault() { kept = true; } }); return kept; };

test('closing the window: what is typed while it saves is saved too, and the owner types on after a later question is cancelled', async t => {
  const { view, guard, saves, dirties, node, box, type, saved } = await closing(t);
  type('textA'); const answer = guard.allowEditorClose(); await settle();
  assert.equal(type('textAB'), true); await saved('textA', 'r2');
  assert.deepEqual(saves.map(save => save.text), ['textA', 'textAB']);
  await saved('textAB', 'r3'); assert.equal(await answer, true);
  // Main asks about the running terminals next. It is cancelled there, and the box may never tell of a focus: it had it all along.
  assert.deepEqual([node.readOnly, node.selectionStart, type('textABC'), box().value, dirties.at(-1)], [false, 3, true, 'textABC', true]);
  assert.equal(unload(view), true, 'what was typed after the answer keeps the window open');
});

test('closing the window: after cancel at the question the owner types on at once, at the same caret', async t => {
  const kept = await closing(t, { autoSave: false });
  kept.type('mine'); assert.equal(await kept.guard.allowEditorClose(), false);
  assert.deepEqual([kept.node.readOnly, kept.node.selectionStart, kept.type('mine!'), kept.saves.length], [false, 3, true, 0]);
});

test('closing the window with "don\'t save" puts the saved text back, writes nothing and lets the owner type on', async t => {
  const { guard, saves, node, box, type } = await closing(t, { autoSave: false, answer: 'discard' });
  node.setSelectionRange = () => {}; type('mine'); assert.equal(await guard.allowEditorClose(), true);
  assert.deepEqual([node.readOnly, box().value, type('text!'), saves.length], [false, 'text', true, 0]);
});

test('closing the window with "save" gives the box its focus back, open to type, whether or not the save fails', async t => {
  for (const fails of [false, true]) await t.test(fails ? 'fails' : 'saves', async t => {
    const { guard, saves, node, body, box, type, saved, draw } = await closing(t, { autoSave: false, answer: 'save' });
    type('mine'); const answer = guard.allowEditorClose(); await settle(); draw();
    assert.equal(box().disabled, true); document.activeElement = body; // The browser takes the focus from a disabled box.
    if (fails) { saves[0].resolve({ ok: false, error: 'disk full' }); await settle(); draw(); } else await saved('mine', 'r2');
    assert.equal(await answer, !fails); draw();
    assert.deepEqual([box().disabled, node.focused, node.readOnly, type('mine!')], [false, 1, false, true]);
  });
});

test('a word being composed is never cut off: "don\'t save" leaves its box open, and the word then counts as unsaved', async t => {
  const { ui, view, guard, node, box, type } = await closing(t, { autoSave: false, answer: 'discard' });
  ui.onAsk = () => { box().onCompositionStart(); type('mineni'); };
  type('mine'); assert.equal(await guard.allowEditorClose(), true); assert.equal(node.readOnly, false);
  type('mine你'); box().onCompositionEnd({ currentTarget: { value: 'mine你' } });
  assert.equal(unload(view), true);
});

test('a window that goes with nothing unsaved takes no key after its last look at the text', async t => {
  const { view, node, type } = await closing(t);
  assert.deepEqual([unload(view), node.readOnly, type('late')], [false, true, false]);
  const open = await closing(t); open.type('mine');
  assert.deepEqual([unload(open.view), open.node.readOnly], [true, false]);
});
