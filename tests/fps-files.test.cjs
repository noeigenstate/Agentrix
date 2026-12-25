// Scrolling the file tree, the editor and a file's changes stays cheap: what is away from the view is skipped by the browser or not drawn, and a scroll redraws nothing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop }), words = { t: text => text };
const file = name => ({ name, path: name, kind: 'file' }), folder = name => ({ name, path: name, kind: 'directory' });

function tree(t, first) {
  let entries = first, last;
  stubGlobals(t, { window: { agentrix: { listDirectory: () => last = Promise.resolve({ ok: true, value: { entries, nextOffset: null, total: entries.length } }) } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './ExplorerFileActions': {},
    './entry-noise': { isCache: noop, isQuiet: noop }, './tree-reveal.ts': {}, './GitPanel': {}, './git-status': {}, './useGitStatus': {}, './i18n': words });
  let revision = 0;
  const draw = (expanded, extra) => elements(view.render('TreeNode', { projectId: 'p', entry: folder(''), depth: -1, expanded: new Set(expanded), revision, enabled: true, selectedFile: null,
    selected: new Set(), decorations: new Map(), reveal: null, tabStop: 'f0', setTabStop: noop, onListingChanged: noop, ...extra }).result)
    .filter(node => node.props.className?.startsWith('tree-block'))
    .map(node => ({ key: node.key, rests: node.props.className === 'tree-block can-rest', rows: node.props.style['--rows'], paths: node.props.children.map(row => row.props.entry.path) }));
  const read = async next => { if (next) { entries = next; revision++; } draw(); await last; await null; await null; return draw(); };
  return { draw, read };
}

test('the tree’s rows stand in blocks of twenty, all there and in order for the keys and a screen reader', async t => {
  const names = Array.from({ length: 45 }, (_, at) => folder(`d${at}`)), view = tree(t, names), blocks = await view.read();
  assert.deepEqual(blocks.map(block => block.paths.length), [20, 20, 5]);
  assert.deepEqual([blocks.flatMap(block => block.paths), blocks.map(block => block.rows)], [names.map(entry => entry.path), [20, 20, 5]]);
  const rests = (expanded, extra) => view.draw(expanded, extra).map(block => block.rests);
  assert.deepEqual(rests([]), [true, true, true]);
  assert.deepEqual(rests(['d21']), [true, false, true], 'the height of an open folder is not known');
  assert.deepEqual([rests([], { tabStop: 'd44' }), rests([], { tabStop: null })], [[true, true, false], [false, true, true]], 'Tab and the focus always find their row');
  assert.deepEqual(rests([], { reveal: { path: 'd30', found: true } }), [true, false, true]);
});

test('a refresh leaves every listed row in its block: none loses the focus or what is open in it', async t => {
  const names = Array.from({ length: 45 }, (_, at) => file(`f${at}`)), view = tree(t, names);
  const home = new Map((await view.read()).flatMap(block => block.paths.map(path => [path, block.key])));
  const after = await view.read([file('new'), ...names.slice(0, 19), file('mid'), ...names.slice(21), ...Array.from({ length: 30 }, (_, at) => file(`z${at}`))]);
  for (const block of after) for (const path of block.paths) if (home.has(path)) assert.equal(block.key, home.get(path), path);
  assert.deepEqual(after.map(block => block.paths.length), [21, 19, 20, 15], 'new rows between others join them, those at the end fill the last block and start new ones');
  assert.equal(new Set(after.map(block => block.key)).size, 4);
});

test('blocks more than three views away are marked, and a scroll reads no place again', t => {
  const listeners = new Map(), noted = []; let resized, reads = 0;
  const node = { scrollTop: 0, clientHeight: 500, firstElementChild: {}, getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500 }), querySelectorAll: () => blocks,
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name) };
  const blocks = Array.from({ length: 10 }, (_, at) => ({ far: false, toggleAttribute(_name, far) { this.far = far; },
    getBoundingClientRect() { reads++; return { top: at * 560 - node.scrollTop, bottom: (at + 1) * 560 - node.scrollTop }; } }));
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop, agentrix: { fileTreeFocus: noop } },
    ResizeObserver: class { constructor(run) { resized = run; } observe(target) { noted.push(target); } disconnect() {} } }, () => view.dispose());
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './entry-noise': {}, './i18n': words,
    './ExplorerFileActions': { useExplorerFileActions: () => ({ tree: { current: node } }) }, './tree-reveal.ts': { useTreeReveal: noop }, './GitPanel': {},
    './explorer-poll.ts': { foregroundPoll: () => ({ restart: noop, dispose: noop }) }, './git-status': { gitDecorations: () => new Map() }, './useGitStatus': { useGitStatus: () => ({}) } });
  view.render('ProjectExplorer', { project: { id: 'p', name: 'P', path: '/p', kind: 'local' }, expandedPaths: [] });
  const near = () => blocks.flatMap((block, at) => block.far ? [] : [at]), scroll = top => { node.scrollTop = top; reads = 0; listeners.get('scroll')(); return reads; };
  assert.deepEqual(noted, [node, node.firstElementChild]); resized();
  assert.deepEqual(near(), [0, 1, 2, 3]);
  assert.equal(scroll(3400), 0);
  assert.deepEqual(near(), [3, 4, 5, 6, 7, 8, 9]);
});

test('a row or line away from the view keeps its exact height', () => {
  const files = readCss('src/features/files/files.css'), git = readCss('src/features/git/git.css');
  assertRule(files, '.tree-row', { height: '28px' });
  assertRule(files, '.tree-block.can-rest', { 'content-visibility': 'auto', 'contain-intrinsic-height': 'calc(var(--rows) * 28px)' });
  // A skipped block would not take the change that drops its rows.
  assertRule(files, '.tree-block.can-rest[data-far]', { 'content-visibility': 'visible', height: 'calc(var(--rows) * 28px)' });
  assertRule(files, '.tree-node .tree-node > .tree-children::before', { 'z-index': '1' });
  assertRule(files, '.file-tree', { isolation: 'isolate' });
  assertRule(files, '.tree-block.can-rest[data-far] > *', { display: 'none' });
  assertRule(git, '.git-block', { 'content-visibility': 'auto', 'contain-intrinsic-height': 'calc(var(--rows) * var(--lh-ui))' });
});

function editor(t, text) {
  const listeners = new Map(), frames = [];
  const node = { value: text, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 480, clientWidth: 800,
    parentElement: { append: noop }, focus: noop, setSelectionRange: noop,
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: noop };
  const element = () => ({ style: {}, isConnected: true, setAttribute: noop, replaceChildren(...nodes) { this.children = nodes; },
    getBoundingClientRect() { return { width: this.textContent.length * 10 }; } });
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop,
    getComputedStyle: () => ({ lineHeight: '24px' }), ResizeObserver: class { observe() {} disconnect() {} },
    document: { addEventListener: noop, removeEventListener: noop, createElement: element } }, () => view.dispose());
  let draws = 0;
  const view = hookHarness('src/features/files/CodeEditor.tsx', { '@phosphor-icons/react': icons, './i18n': words, 'react-dom': { flushSync: run => run() },
    './editor-find': require('../src/features/files/editor-find.ts'), './editor-git': { lineMarks: () => new Map() } }, {}, () => draws++);
  const draw = () => elements(view.render('CodeEditor', { editor: { current: node }, text, diff: null, conflicts: [], onResolve: noop }).result);
  const part = name => { const found = draw().find(item => item.type?.name === name); return found.type(found.props); };
  const scroll = (top, left = 0) => { Object.assign(node, { scrollTop: top, scrollLeft: left }); draws = 0;
    listeners.get('scroll')(); listeners.get('scroll')(); frames.splice(0).forEach(run => run()); return draws; };
  const press = key => listeners.get('keydown')({ key, ctrlKey: true, preventDefault: noop });
  return { draw, part, scroll, press };
}

test('a short scroll moves the line numbers without a redraw, a longer one draws the rows there in as many places', t => {
  const { draw, part, scroll } = editor(t, 'x\n'.repeat(999)); draw();
  const gutter = () => part('EditorGutter').props.children, numbers = () => gutter().props.children.map(row => row.props.children);
  const layer = { style: {} }, drop = gutter().props.ref(layer), count = numbers().length;
  assert.equal(scroll(200, 30), 0);
  assert.equal(layer.style.transform, 'translate(0px, -200px)', 'down with the text, never sideways');
  assert.equal(scroll(12000), 1);
  // Rows 500 to 519 are in view, each at its place in the text.
  assert.deepEqual([numbers().includes(501), numbers().includes(520), gutter().props.style.top], [true, true, (numbers()[0] - 1) * 24]);
  scroll(24000 - 480); assert.deepEqual([numbers().at(-1), numbers().length], [1000, count]);
  drop(); scroll(0); assert.equal(layer.style.transform, 'translate(0px, -23520px)', 'a layer that is gone is left alone');
});

test('where a screen holds more find marks than are drawn, every scroll draws them again', t => {
  const { draw, part, scroll, press } = editor(t, `${'a '.repeat(30)}\n`.repeat(200)); draw();
  press('f'); draw().find(item => item.type === 'input').props.onChange({ target: { value: 'a' } });
  assert.equal(part('FindLayer').props.children.length, 400);
  assert.equal(scroll(24 * 50), 1); part('FindLayer');
  assert.equal(scroll(24 * 51), 1);
});
