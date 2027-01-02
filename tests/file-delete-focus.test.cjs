// Where the keys go as a file is deleted or renamed in the file list: never into the conversation under the view that closes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => noop }) }, words = { './i18n': { t: text => text } };
const turns = async () => { for (let turn = 0; turn < 20; turn++) await null; };
const event = extra => ({ preventDefault: noop, stopPropagation: noop, ...extra });

// The tree's actions over a small page: its rows, the conversation's box, frames the test lets pass, and the closing of the open file's view.
function list(t, paths, { closing = noop, deleted = asked => asked } = {}) {
  const page = { body: { blur: noop }, activeElement: null, addEventListener: noop, removeEventListener: noop }, heard = new Set(), frames = [], watchers = new Set(), stops = [];
  const node = path => ({ path, isConnected: true, dataset: { nodePath: path, nodeKind: 'file' }, getAttribute: () => path, closest() { return this; }, blur() { page.activeElement = page.body; },
    focus() { if (!this.isConnected || page.activeElement === this) return; page.activeElement = this; for (const hear of [...heard]) hear(); } });
  let rows = paths.map(node);
  const box = { ...node(null), path: 'message box' }, tree = { ...node(null), path: 'list', querySelectorAll: () => rows, contains: at => at === tree || rows.includes(at) };
  stubGlobals(t, { document: page, requestAnimationFrame: run => frames.push(run),
    MutationObserver: class { constructor(look) { this.look = look; } observe() { watchers.add(this.look); } disconnect() { watchers.delete(this.look); } },
    window: { agentrix: { onFileProgress: () => noop, getFileProgress: async () => ({ ok: true, value: null }), fileTreeFocus: noop,
      deleteEntries: async (_id, asked) => { await during?.(); return { ok: true, value: { deleted: deleted(asked) } }; },
      renameEntry: async (_id, from, name) => ({ ok: true, value: { path: [...from.split('/').slice(0, -1), name].join('/') } }) } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ExplorerFileActions.tsx', { ...icons, ...words, './platform': { commandShortcut: key => key }, './held-turns.ts': { showModalHeld: noop } });
  let during;
  const files = () => view.render('useExplorerFileActions', { id: 'p', name: 'P', kind: 'local' }, noop, noop, paths => paths.length && closing({ page, box, heard, frames }), noop, noop,
    path => stops.push(path)).result;
  files().tree.current = tree;
  return { page, box, stops, watchers, during: run => { during = run; }, at: () => page.activeElement?.path ?? 'nothing', focus: path => rows.find(row => row.path === path).focus(),
    press: async key => { files().onKeyDown(event({ key })); await turns(); files(); }, frame: () => { for (const run of frames.splice(0)) run(); },
    async rename(name) { const { edit, save, close } = elements(files().overlays).find(({ props }) => props.save).props; assert.ok(edit); await save(name); close(); files(); },
    // The folder read again: rows that are gone take the focus with them.
    read(next) { const was = rows; rows = next.map(path => was.find(row => row.path === path) ?? node(path));
      for (const row of was) if (!rows.includes(row)) { row.isConnected = false; if (page.activeElement === row) page.activeElement = page.body; }
      for (const look of [...watchers]) look(); } };
}

const panes = {
  'the message box, once it is laid out': ({ box, heard, frames }) => {
    const stop = () => { heard.delete(stop); stopped = true; }; let stopped = false;
    heard.add(stop); frames.push(() => { if (!stopped) box.focus(); });
  },
  'a start box, at once': ({ box }) => box.focus(),
  'a terminal, in the next frame': ({ box, frames }) => frames.push(() => box.focus()),
  'nothing (the file was not open)': noop,
};
test('deleting a file keeps the focus in the list, on the next row, whatever the conversation under the closed view does', async t => {
  for (const [name, closing] of Object.entries(panes)) await t.test(name, async t => {
    const view = list(t, ['a.txt', 'b.txt', 'c.txt'], { closing });
    view.focus('b.txt'); await view.press('Delete'); assert.equal(view.at(), 'c.txt');
    view.frame(); assert.equal(view.at(), 'c.txt'); assert.equal(view.stops.at(-1), 'c.txt', 'drawn as the Tab stop first');
    view.read(['a.txt', 'c.txt']); view.frame(); assert.equal(view.at(), 'c.txt');
  });
});

test('the last row leaves the focus to the one before, a folder takes its rows along, and an empty list holds it itself', async t => {
  const view = list(t, ['a.txt', 'src', 'src/x.ts', 'src/y.ts']);
  view.focus('src'); await view.press('Delete'); assert.equal(view.at(), 'a.txt');
  view.read(['a.txt']); await view.press('Delete'); assert.equal(view.at(), 'list');
});

test('a delete called off or only half done leaves the focus on its row, and one that takes long leaves it where the owner went', async t => {
  let gone = []; const view = list(t, ['a.txt', 'b.txt', 'c.txt'], { closing: panes['the message box, once it is laid out'], deleted: () => gone });
  view.focus('b.txt'); await view.press('Delete'); view.frame(); assert.equal(view.at(), 'b.txt', 'called off');
  gone = ['a.txt']; await view.press('Delete'); view.frame(); assert.equal(view.at(), 'b.txt', 'another of the picked files went, with its view');
  gone = ['b.txt']; view.during(() => view.box.focus()); await view.press('Delete'); view.frame(); assert.equal(view.at(), 'message box', 'the owner went there');
});

test('a renamed file has the focus again under its new name, or the row beside it has where that one is not shown', async t => {
  for (const [shown, expected] of [[['a.txt', 'c.txt', 'z.txt'], 'z.txt'], [['a.txt', 'c.txt'], 'c.txt']]) {
    const view = list(t, ['a.txt', 'b.txt', 'c.txt']);
    view.focus('b.txt'); await view.press('F2'); await view.rename('z.txt');
    assert.equal(view.at(), 'b.txt', 'until the folder is read again');
    view.read(shown); assert.equal(view.at(), expected); assert.equal(view.watchers.size, 0);
  }
});

test('a renamed file does not call the focus back from where the owner went meanwhile', async t => {
  const view = list(t, ['a.txt', 'b.txt']);
  view.focus('b.txt'); await view.press('F2'); await view.rename('z.txt'); view.box.focus();
  view.read(['a.txt', 'z.txt']); assert.equal(view.at(), 'message box');
});

test('a box that opens again by itself leaves the focus to the keys used in the left column; the way to the conversation takes it', t => {
  const window = new EventTarget(), box = { closest: () => null, focus() { document.activeElement = box; } }, input = { current: box };
  const inColumn = (shown = true) => ({ closest: () => ({}), matches: () => true, checkVisibility: () => shown }), elsewhere = { closest: () => null };
  stubGlobals(t, { window, document: { activeElement: null }, ResizeObserver: class { constructor(run) { this.run = run; } observe() { this.run(); } disconnect() {} } });
  const stands = Object.fromEntries(['useFittingHint', 'action-text', 'ConversationFeed', 'feed-parts', 'voice-input', 'VoiceButton', 'VoiceUndoBar', 'NativeRequestCard', 'NativePanel',
    'NewConversationAsk', 'NativeToast', 'NativeCutOff'].map(name => [`./${name}`, {}]));
  // The hook's one ref and one effect, for a card that is drawn in each of these states; `at` has the focus as the last comes.
  let ref, cleanup;
  const react = { ...require('react'), useRef: current => ref ??= { current }, useEffect: run => { cleanup?.(); cleanup = run(); } };
  const { useBoxFocus } = rendererLoader({ react, ...icons, ...words, ...stands }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/native-session/NativeSessionView.tsx');
  const taken = (at, ...states) => {
    ref = cleanup = undefined;
    states.forEach(([autoFocus, writable], index) => { if (index === states.length - 1) document.activeElement = at; useBoxFocus(input, autoFocus, writable, 's'); });
    return document.activeElement === box;
  };
  assert.equal(taken(inColumn(), [true, true]), false, 'a new session in an open card');
  assert.equal(taken(inColumn(), [true, true], [true, false], [true, true]), false, 'the box shut for a moment');
  for (const at of [elsewhere, null, inColumn(false)]) assert.equal(taken(at, [true, true]), true);
  assert.equal(taken(elsewhere, [true, true], [true, false], [true, true]), true);
  assert.equal(taken(inColumn(), [false, true], [true, true]), true, 'the owner goes to the conversation');
});
