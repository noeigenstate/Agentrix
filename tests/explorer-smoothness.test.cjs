const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, words = { t: text => text };
const icons = new Proxy({}, { get: () => noop });
const files = count => Array.from({ length: count }, (_, index) => ({ name: `f${index}.ts`, path: `f${index}.ts`, kind: 'file' }));

// The elements of a render as they are; the shared helper copies them.
const walk = node => Array.isArray(node) ? node.flatMap(walk) : node?.props ? [node, ...walk(node.props.children)] : [];

// The project's folder in the tree, its reads answered by `answer`.
function tree(t, answer, extra = {}) {
  let reads = 0, last;
  stubGlobals(t, { window: { agentrix: { listDirectory: () => { reads++; return last = Promise.resolve(answer()); } } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './ExplorerFileActions': {},
    './entry-noise': { isCache: noop, isQuiet: noop }, './tree-reveal.ts': {}, './GitPanel': {}, './git-status': { gitMark: () => ({}) }, './useGitStatus': {}, './i18n': words });
  const props = { projectId: 'p', entry: { name: 'p', path: '', kind: 'directory' }, depth: -1, expanded: new Set(), revision: 0, enabled: true, selectedFile: null,
    hideNoise: false, selected: new Set(), decorations: new Map(), reveal: null, tabStop: null, setTabStop: noop, setFilled: noop, onToggle: noop, onSelect: noop,
    choose: noop, contextMenu: noop, onRevealed: noop, onListingChanged: noop, ...extra };
  const draw = patch => walk(view.render('TreeNode', { ...props, ...patch }).result);
  const rows = nodes => nodes.filter(node => node.type.name === 'TreeNode');
  return { draw, rows, reads: () => reads, answered: async () => { await last; await null; await null; } };
}
const listing = entries => ({ ok: true, value: { entries, nextOffset: null, total: entries.length } });
// React skips a child whose element is the one of the last render.
const redrawn = (before, after) => after.filter((row, index) => row !== before[index]).map(row => row.props.entry.path);

test('in a folder of a thousand files only the rows a change touches are drawn again', async t => {
  const h = tree(t, () => listing(files(1000)));
  h.draw(); await h.answered();
  const first = h.rows(h.draw());
  assert.equal(first.length, 1000);
  h.draw({ revision: 1 }); await h.answered();
  assert.deepEqual(redrawn(first, h.rows(h.draw({ revision: 1, decorations: new Map(), selected: new Set() }))), [], 'a poll that found nothing new');
  const moved = h.rows(h.draw({ revision: 1, tabStop: 'f5.ts' }));
  assert.deepEqual(redrawn(first, moved), ['f0.ts', 'f5.ts'], 'an arrow key: the row that had the Tab stop and the one that has it');
  const chosen = h.rows(h.draw({ revision: 1, tabStop: 'f5.ts', selected: new Set(['f7.ts']) }));
  assert.deepEqual(redrawn(moved, chosen), ['f7.ts']);
  const changed = h.rows(h.draw({ revision: 1, tabStop: 'f5.ts', selected: new Set(['f7.ts']), decorations: new Map([['f9.ts', { code: 'M', title: 'x' }]]) }));
  assert.deepEqual(redrawn(chosen, changed), ['f9.ts']);
});

test('an open folder follows every change, and one opened after a poll it was kept through reads once', async t => {
  const folder = { name: 'src', path: 'src', kind: 'directory' };
  const parent = tree(t, () => listing([folder]));
  parent.draw(); await parent.answered();
  const open = revision => parent.rows(parent.draw({ revision, expanded: new Set(['src']) }));
  assert.deepEqual(redrawn(open(0), open(0)), ['src']);
  const child = tree(t, () => listing(files(1)), { entry: folder, depth: 0 });
  child.draw(); child.draw({ revision: 3, expanded: new Set(['src']) }); await child.answered();
  child.draw({ revision: 3, expanded: new Set(['src']) }); await child.answered();
  assert.equal(child.reads(), 1);
});

test('a read that fails keeps the rows listed before it and says why', async t => {
  let answer = listing(files(3));
  const h = tree(t, () => answer);
  h.draw(); await h.answered(); h.draw();
  answer = { ok: false, error: 'SSH connection lost' };
  h.draw({ revision: 1 }); await h.answered();
  const nodes = h.draw({ revision: 1 });
  assert.deepEqual([h.rows(nodes).length, nodes.find(node => node.props.className === 'tree-error')?.props.children], [3, 'SSH connection lost']);
  answer = listing(files(2));
  h.draw({ revision: 2 }); await h.answered();
  const back = h.draw({ revision: 2 });
  assert.deepEqual([h.rows(back).length, back.some(node => node.props.className === 'tree-error')], [2, false]);
});

function findBar(t, value) {
  const listeners = new Map();
  const node = { value, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 800, parentElement: { append: noop }, focus: noop,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name) };
  const element = () => ({ style: {}, isConnected: true, children: [], setAttribute: noop, replaceChildren(...nodes) { this.children = nodes; }, getBoundingClientRect: () => ({ width: 0 }) });
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, getComputedStyle: () => ({ lineHeight: '24px' }), ResizeObserver: class { observe() {} disconnect() {} },
    document: { addEventListener: noop, removeEventListener: noop, createElement: element } }, () => view.dispose());
  const view = hookHarness('src/features/files/CodeEditor.tsx', { '@phosphor-icons/react': icons, './i18n': words,
    './editor-find': require('../src/features/files/editor-find.ts'), './editor-git': { findConflicts: () => [], lineMarks: () => new Map() } });
  const render = () => elements(view.render('CodeEditor', { editor: { current: node }, text: node.value, diff: null, conflicts: [], onResolve: noop }).result);
  const press = (key, extra = {}) => { listeners.get('keydown')({ key, preventDefault: noop, stopPropagation: noop, ...extra }); render(); };
  render(); press('f', { ctrlKey: true });
  render().find(item => item.type === 'input').props.onChange({ target: { value: 'foo' } }); render();
  // A key typed in the text, as the browser puts it in: over what is selected.
  const type = letter => {
    node.value = node.value.slice(0, node.selectionStart) + letter + node.value.slice(node.selectionEnd);
    node.selectionStart = node.selectionEnd = node.selectionStart + 1; render();
  };
  return { node, type, press };
}

test('typing in the file while the find bar is open stays at the caret and overwrites no match', t => {
  const { node, type, press } = findBar(t, 'foo bar foo baz foo');
  assert.deepEqual([node.selectionStart, node.selectionEnd], [0, 3], 'the search shows its first match');
  node.setSelectionRange(7, 7);
  for (const letter of 'xyz') type(letter);
  assert.deepEqual([node.value, node.selectionStart], ['foo barxyz foo baz foo', 10]);
  press('F3');
  assert.deepEqual([node.selectionStart, node.selectionEnd], [11, 14], 'the next match is the first one after the caret');
  press('F3');
  assert.equal(node.selectionStart, 19);
});

test('the Git panel stays in place behind another tab, and its history is read again on the way back', t => {
  const { explorerView } = require('./helpers/explorer-view.cjs');
  const { render } = explorerView(t);
  const panel = () => render().find(node => node.props.onRefresh)?.props, tab = label => render().find(node => node.type === 'button' && node.props['aria-label'] === label).props.onClick();
  assert.equal(panel(), undefined, 'not read before it is asked for');
  tab('Git 历史'); const first = panel();
  assert.equal(first.hidden, false);
  tab('Agent'); assert.deepEqual([panel().hidden, panel().revision], [true, first.revision]);
  tab('Git 历史'); assert.deepEqual([panel().hidden, panel().revision], [false, first.revision + 1]);
});
