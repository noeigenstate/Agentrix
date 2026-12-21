const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { handleAppShortcut } = rendererLoader({}, /\/shortcuts$/)('src/app-commands.ts');

function fixture({ modal = false, tour = false, dialog = false } = {}) {
  const calls = [], field = { value: '', classList: { contains: () => false } };
  const body = { closest: () => null }, search = { closest: selector => selector.includes('input, textarea') ? field : null };
  const open = { 'dialog[open]': modal || dialog, 'dialog:modal': modal, '.tour-layer': tour };
  const document = { activeElement: body, querySelector: selector => selector.split(', ').some(part => open[part]) ? {} : null };
  const press = (code, element = document.activeElement, repeat = false) => {
    const event = { code, ctrlKey: true, shiftKey: true, target: element, repeat, defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
    handleAppShortcut(document, event, action => calls.push(action)); return event;
  };
  return { press, calls, document, body, search };
}

test('an open non-modal dialog cannot lock search or add-project after search is cleared and blurred', () => {
  const f = fixture({ dialog: true });
  assert.equal(f.press('KeyF').defaultPrevented, true);
  f.document.activeElement = f.search;
  assert.equal(f.press('KeyN').defaultPrevented, true, 'app shortcuts remain available in the search field');
  f.document.activeElement = f.body;
  assert.equal(f.press('KeyN').defaultPrevented, true, 'blur leaves app shortcuts available');
  assert.deepEqual(f.calls, ['search', 'addProject', 'addProject']);
});

test('modal dialogs and the tour keep app shortcuts blocked everywhere', () => {
  for (const state of [{ modal: true }, { tour: true }]) {
    const f = fixture(state);
    for (const target of [f.body, f.search]) {
      assert.equal(f.press('KeyN', target).defaultPrevented, false);
      assert.equal(f.press('KeyF', target).defaultPrevented, false);
    }
    assert.deepEqual(f.calls, []);
  }
});

test('one held add-project shortcut runs once while repeated keys are still consumed', () => {
  const f = fixture({ dialog: true });
  assert.equal(f.press('KeyN').defaultPrevented, true);
  assert.equal(f.press('KeyN', f.body, true).defaultPrevented, true);
  assert.deepEqual(f.calls, ['addProject']);
});

test('focus animation changes keep the workspace subscription and an older snapshot cannot overwrite a push', async t => {
  const { appView } = require('./helpers/app-view.cjs');
  const callbacks = [], focuses = new Map();
  let push, snapshot;
  const project = { id: 'p', name: 'Live', terminals: [] };
  const app = appView(t, { project, bridge: {
    onState(fn) { callbacks.push(fn); push = fn; return () => {}; },
    getState: () => new Promise(resolve => { snapshot = resolve; }),
    acknowledge: async () => ({ ok: true }),
  }, './useProjectFocusMotion': { useProjectFocusMotion: animation => {
    if (!focuses.has(animation)) focuses.set(animation, () => {});
    return { focusedId: project.id, focus: focuses.get(animation) };
  } } });
  push({ projects: [project], settings: { focusAnimation: 'off' } });
  assert.ok(app.render().some(node => node.type === app.AgentSidebar));
  snapshot({ ok: true, value: { projects: [], settings: {} } });
  await Promise.resolve(); await Promise.resolve();
  assert.ok(app.render().some(node => node.type === app.AgentSidebar));
  assert.equal(callbacks.length, 1);
});

// A small card with no agent running shows the conversation with its message box (the lead start). Switching to it by keyboard lands where the
// owner can type at once and does not expand it (focusing the box starts no CLI: tests/lead-start.test.cjs); only a card with no input it can
// focus takes the focus itself.
test('switching by keyboard to a card with no agent running focuses its message box, else the card', t => {
  const { appView } = require('./helpers/app-view.cjs');
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const node = (props = {}) => ({ getClientRects: () => [{}], focus() { if (!props.refuses) document.activeElement = this; }, ...props });
  const card = box => node({ id: 'card', scrollIntoView() {}, querySelectorAll: selector => selector === '.reading-composer textarea' && box ? [box] : [] });
  let keydown, page, expanded = 0;
  const dom = {
    activeElement: null, addEventListener: (type, listener) => { if (type === 'keydown') keydown = listener; },
    querySelector: selector => selector === '[data-project-id="idle"]' ? page : null,
  };
  stubGlobals(t, { CSS: { escape: text => text } });
  const project = { id: 'idle', name: 'Idle', terminals: [{ id: 'idle', sessionId: null, status: 'stopped' }] };
  appView(t, { project, dom,
    './app-commands': { handleAppShortcut: (_document, event, run) => run(event.action) },
    './grid-navigation': { gridColumns: () => 1, gridNeighbor: () => 'idle' },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: null, focus: () => { expanded++; } }) },
  });
  const press = box => { page = card(box); document.activeElement = null; keydown({ action: 'previousProject' }); return document.activeElement; };
  const box = node({ id: 'lead start box' });
  assert.equal(press(box), box, 'the message box takes the focus, ready for the first message');
  assert.equal(press(node({ refuses: true }))?.id, 'card', 'a box that refuses focus leaves it to the card');
  assert.equal(press(node({ getClientRects: () => [] }))?.id, 'card', 'a hidden box is passed over');
  assert.equal(press(null)?.id, 'card', 'a card with nothing to type in takes the focus itself');
  assert.equal(expanded, 0, 'switching never expands the small card');
});

test('a removed project with an open editor asks the navigation guard once across state pushes', async t => {
  const { appView } = require('./helpers/app-view.cjs');
  const project = { id: 'p', name: 'Live', terminals: [] };
  let push, confirms = 0;
  const app = appView(t, { project, bridge: {
    onState(fn) { push = fn; push({ projects: [project], settings: {} }); return () => {}; },
  } });
  const sidebar = app.render().find(node => node.type === app.AgentSidebar);
  await sidebar.props.children({}).props.onSelectFile('draft.txt');
  const editor = app.render().find(node => node.props?.registerGuard);
  editor.props.registerGuard(async () => { confirms++; return false; });
  for (const settings of [{}, { focusAnimation: 'off' }, {}]) {
    push({ projects: [], settings });
    app.render();
    await Promise.resolve(); await Promise.resolve();
  }
  assert.equal(confirms, 1);
  assert.equal(app.render().find(node => node.props?.registerGuard)?.props.filePath, 'draft.txt');
});

test('a folder link shows the folder in the open project\'s file tree and leaves an open file alone; on a small card it opens the popup and expands nothing', async t => {
  const { appView } = require('./helpers/app-view.cjs');
  const project = { id: 'p', name: 'Live', terminals: [] }, reveals = [], popups = [], focused = [];
  let shown = true;
  const app = appView(t, { project, bridge: { acknowledge: async () => ({ ok: true }), openLink: async (_id, target) => ({ ok: true, value: { kind: target.endsWith('.md') ? 'file' : 'directory', path: target } }) },
    './tree-reveal.ts': { revealInTree: (...args) => { if (shown) reveals.push(args); return shown; } },
    './file-popup': { usePopup() {}, showPopup: target => popups.push(target) },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: shown ? 'p' : null, focus: id => focused.push(id) }) },
  });
  const preview = () => app.render().find(node => node.props?.registerGuard), card = () => app.render().find(node => node.props?.onRevealProject);
  await app.render().find(node => node.type === app.AgentSidebar).props.children({}).props.onSelectFile('readme.md');
  await preview().props.onOpenLink('docs');
  assert.equal(preview()?.props.filePath, 'readme.md', 'the document with the link stays open');
  await card().props.onOpenLink('p', 'src/features');
  assert.deepEqual(reveals, [['p', 'docs', true], ['p', 'src/features', true]], 'a linked folder is opened in the tree, not only lit'); assert.deepEqual(popups, []);
  await card().props.onOpenLink('p', 'docs/a.md');
  assert.deepEqual(popups.splice(0), [{ kind: 'file', projectId: 'p', path: 'docs/a.md' }], 'a file opens as before');
  shown = false; app.render();
  await card().props.onOpenLink('p', 'src');
  assert.deepEqual(popups, [{ kind: 'folder', projectId: 'p', path: 'src' }]); assert.deepEqual(focused, []);
});

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`while a shortcut is recorded every key reaches the page; the end of the recording or a reload brings the edit keys back (${platform})`, t => {
    const { EventEmitter } = require('node:events');
    const { registerWindowContents, setShortcutRecording } = require('../electron/app/window-events.cjs');
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    t.after(() => Object.defineProperty(process, 'platform', original));
    Object.defineProperty(process, 'platform', { value: platform });
    const meta = platform === 'darwin';
    const done = [], contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } });
    for (const action of ['copy', 'pasteAndMatchStyle', 'redo']) contents[action] = () => done.push(action);
    registerWindowContents({ window: { webContents: contents }, getActiveTerminal: () => null, getActiveFileTree: () => null, getShortcuts: () => ({}) });
    const press = key => {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      contents.emit('before-input-event', event, { type: 'keyDown', key, control: !meta, meta, shift: true, alt: false, code: `Key${key.toUpperCase()}` });
      return event.prevented;
    };
    assert.deepEqual(['c', 'v', 'z'].map(press), [true, true, true]);
    setShortcutRecording(contents, true);
    assert.deepEqual(['c', 'v', 'a', 'x', 'z', 'y'].map(press), [false, false, false, false, false, false], 'the page records them');
    setShortcutRecording(contents, false);
    assert.equal(press('c'), true, 'ending recording restores copy');
    setShortcutRecording(contents, true); contents.emit('did-navigate');
    assert.equal(press('v'), true, 'a reloaded page is not recording');
    assert.deepEqual(done, ['copy', 'pasteAndMatchStyle', 'redo', 'copy', 'pasteAndMatchStyle']);
  });
}

test('the file editor keeps Ctrl+S and Ctrl+F when a shortcut takes them; elsewhere the shortcut runs', () => {
  const load = rendererLoader({}, /\/shortcuts$/), { handleAppShortcut } = load('src/app-commands.ts');
  load('src/features/shortcuts/shortcuts.ts').applyShortcuts({ search: 'Ctrl+F', addProject: 'Ctrl+S' });
  const document = { querySelector: () => null }, calls = [];
  const inside = selector => ({ closest: wanted => wanted.includes('input, textarea') ? { value: '', classList: { contains: () => false }, closest: () => selector } : null });
  const press = (code, target) => { const event = { code, ctrlKey: true, target, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    handleAppShortcut(document, event, action => calls.push(action)); return !!event.prevented; };
  assert.equal(press('KeyS', inside({})), false, 'the editor saves');
  assert.equal(press('KeyF', inside({})), false, 'the editor finds');
  assert.equal(press('KeyF', inside(null)), true, 'another text box searches the projects');
  assert.equal(press('KeyS', { closest: () => null }), true);
  assert.deepEqual(calls, ['search', 'addProject']);
});

test('recording Ctrl+S or Ctrl+F is refused with the conflict note, and main hears when the recording starts and ends', t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  let record; const told = [], updates = [];
  stubGlobals(t, { window: { agentrix: { shortcutRecording: active => told.push(active) }, addEventListener: (_type, listener) => { record = listener; }, removeEventListener() {} } });
  const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  const h = hookHarness('src/features/shortcuts/ShortcutSettings.tsx', { './i18n': { t: fill }, './shortcuts': rendererLoader()('src/features/shortcuts/shortcuts.ts') });
  const props = { settings: { shortcuts: {} }, update: patch => updates.push(patch) };
  const find = (node, test) => !node || typeof node !== 'object' ? null : test(node) ? node : [].concat(node.props?.children ?? []).reduce((hit, child) => hit || find(child, test), null);
  const tree = () => h.render('ShortcutSettings', props).result;
  find(tree(), node => node.props?.['aria-label'] === '搜索项目的快捷键').props.onClick(); tree();
  const key = code => record({ key: code.slice(3).toLowerCase(), code, ctrlKey: true, preventDefault() {}, stopPropagation() {} });
  key('KeyS'); key('KeyF');
  assert.equal(find(tree(), node => node.props?.role === 'alert').props.children, 'Ctrl+F 已用于「文件编辑器 · 查找」');
  assert.deepEqual(updates, [], 'nothing is saved');
  assert.deepEqual(told, [true]);
  h.dispose();
  assert.deepEqual(told, [true, false], 'closing the settings ends the recording in main');
});
