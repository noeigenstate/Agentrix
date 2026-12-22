const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findMatches, matchFrom, stepMatch } = require('../src/features/files/editor-find.ts');

test('a search finds every place the words occur, ignoring case unless asked, never overlapping', () => {
  const text = 'Alpha alpha ALPHA aa\naaaa';
  assert.deepEqual(findMatches(text, 'alpha', false).map(match => match.start), [0, 6, 12]);
  assert.deepEqual(findMatches(text, 'alpha', true).map(match => match.start), [6]);
  assert.deepEqual(findMatches(text, 'aa', true).map(match => [match.start, match.end]), [[18, 20], [21, 23], [23, 25]], 'next one after the end of the last');
  assert.deepEqual(findMatches(text, '', false), []);
  assert.deepEqual(findMatches('中文 搜索 中文', '中文', false).map(match => match.start), [0, 6]);
  assert.deepEqual(findMatches('İstanbul istanbul', 'istanbul', false).map(match => match.start), [9], 'a text whose lower case is longer keeps its case');
});

test('the match shown first is the one at or after the caret, going round at either end', () => {
  const matches = [{ start: 2, end: 4 }, { start: 10, end: 12 }, { start: 20, end: 22 }];
  assert.equal(matchFrom(matches, 0), 0);
  assert.equal(matchFrom(matches, 10), 1);
  assert.equal(matchFrom(matches, 21), 0, 'after the last: the first');
  assert.equal(matchFrom([], 5), -1);
  assert.deepEqual([stepMatch(0, 3, 1), stepMatch(2, 3, 1), stepMatch(0, 3, -1), stepMatch(0, 0, 1)], [1, 0, 2, -1]);
});

test('Enter confirms an IME composition in the find field without moving the match', t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const noop = () => {}, listeners = new Map(), text = '中文和中文';
  const node = { value: text, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 800,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
  let h;
  stubGlobals(t, { requestAnimationFrame: noop, getComputedStyle: () => ({ lineHeight: '24px' }),
    ResizeObserver: class { observe() {} disconnect() {} },
    cancelAnimationFrame: noop, document: measuringDom().document }, () => h?.dispose());
  h = hookHarness('src/features/files/CodeEditor.tsx', {
    '@phosphor-icons/react': { ArrowUp: noop, ArrowDown: noop, X: noop }, './i18n': { t: value => value },
    './editor-find': require('../src/features/files/editor-find.ts'),
    './editor-git': { findConflicts: () => [], lineMarks: () => new Map() },
  });
  const editor = { current: node }, render = () => elements(h.render('CodeEditor', { editor, text, diff: null, conflicts: [], onResolve: noop }).result);
  render();
  listeners.get('keydown')({ key: 'f', ctrlKey: true, preventDefault: noop });
  const input = () => render().find(node => node.props?.['aria-label'] === '查找' && node.type === 'input').props;
  input().onChange({ target: { value: '中文' } });
  const enter = (isComposing, preventDefault) => input().onKeyDown({ key: 'Enter', nativeEvent: { isComposing }, preventDefault });
  enter(true, assert.fail); render(); assert.equal(node.selectionStart, 0);
  enter(false, noop); render(); assert.equal(node.selectionStart, 3);
});

// A fake DOM that counts forced layouts: a size read after a write (text, children or style) lays the page out again.
function measuringDom() {
  const layout = { dirty: false, count: 0 }, noop = () => {};
  const element = () => ({ isConnected: true, children: [], setAttribute: noop,
    style: new Proxy({}, { set(style, name, value) { style[name] = value; layout.dirty = true; return true; } }),
    set textContent(value) { this.text = value; layout.dirty = true; },
    replaceChildren(...nodes) { this.children = nodes; layout.dirty = true; },
    getBoundingClientRect() { if (layout.dirty) { layout.count++; layout.dirty = false; } return { width: (this.text ?? '').length * 10 }; } });
  return { layout, document: { addEventListener: noop, removeEventListener: noop, createElement: element } };
}

function editorView(t, text, editorGit = { findConflicts: () => [], lineMarks: () => new Map() }) {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const noop = () => {}, listeners = new Map(), adds = [], dom = measuringDom();
  const node = { value: text, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 24 * 500, clientWidth: 800,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    addEventListener: (name, fn) => { adds.push(name); listeners.set(name, fn); }, removeEventListener: name => listeners.delete(name) };
  let h;
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, document: dom.document, ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ lineHeight: '24px', fontFamily: 'mono', fontSize: '14px' }) }, () => h?.dispose());
  h = hookHarness('src/features/files/CodeEditor.tsx', {
    '@phosphor-icons/react': { ArrowUp: noop, ArrowDown: noop, X: noop }, './i18n': { t: value => value },
    './editor-find': require('../src/features/files/editor-find.ts'), './editor-git': editorGit,
  });
  const editor = { current: node };
  const render = (conflicts = []) => elements(h.render('CodeEditor', { editor, text, diff: null, conflicts, onResolve: noop }).result);
  const search = query => {
    render(); listeners.get('keydown')({ key: 'f', ctrlKey: true, preventDefault: noop });
    render().find(item => item.type === 'input').props.onChange({ target: { value: query } });
    return render();
  };
  return { layout: dom.layout, adds, render, search };
}

test('a screen of find marks is measured with one layout, not two per mark', t => {
  const text = Array.from({ length: 300 }, () => 'let foo = foo;').join('\n');
  const { layout, search } = editorView(t, text);
  const layer = search('foo').find(item => item.type?.name === 'FindLayer');
  layout.count = 0;
  const bands = layer.type(layer.props).props.children;
  assert.equal(bands.length, 400, 'the marks of the rows in view, at most 400');
  assert.equal(layout.count, 1, 'every width written before any is read');
  assert.deepEqual([bands[1].props.style.left, bands[1].props.style.width], [100, 30], 'the second foo of the first row: 10 characters in, 3 wide');
});

test('the find keys are bound once, not again on every render', t => {
  const { adds, render } = editorView(t, 'abc');
  render(); render(); render();
  assert.deepEqual(adds.filter(name => name === 'keydown'), ['keydown']);
});

test('the editor draws the conflicts the file view read, without reading them again', t => {
  const conflict = { start: 0, base: null, middle: 2, end: 4, current: 'HEAD', incoming: 'x' };
  const { render } = editorView(t, '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x', { findConflicts: () => assert.fail('read twice'), lineMarks: () => new Map() });
  assert.deepEqual(render([conflict]).find(item => item.type?.name === 'ConflictLayer').props.conflicts, [conflict]);
});

test('a typed page that is no finite number keeps the page shown', () => {
  const { rendererLoader } = require('./helpers/hook-harness.cjs');
  const { typedPage } = rendererLoader({ '@phosphor-icons/react': {}, './platform': {}, './CodeEditor': {}, './editor-commands': {}, './i18n': {} })('src/features/files/FilePreview.tsx');
  assert.deepEqual(['abc', ' ', 'Infinity', '1e400', '-5', '3.9', '99'].map(typed => typedPage(typed, 2, 10)), [2, 2, 2, 2, 0, 2, 9]);
});

test('the text view redraws once a frame while it scrolls and moves its rows by a transform', t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const frames = [];
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: () => {}, ResizeObserver: class { observe() {} disconnect() {} } });
  const h = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': {}, './platform': {}, './CodeEditor': {}, './editor-commands': {}, './i18n': { t: value => value } });
  t.after(() => h.dispose());
  const content = Array.from({ length: 1000 }, (_, at) => `line ${at}`).join('\n');
  const draw = () => elements(h.render('TextContent', { content }).result);
  const scroller = draw().find(item => item.props.className === 'file-code-scroll');
  scroller.props.ref.current = { scrollTop: 2200 };
  scroller.props.onScroll(); scroller.props.onScroll(); scroller.props.onScroll();
  assert.equal(frames.length, 1);
  frames[0]();
  const rows = draw().find(item => item.props.className === 'file-code');
  assert.deepEqual(rows.props.style, { transform: `translateY(${91 * 22}px)` });
});

test('two paths shown in one tick each open their folders', t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const noop = () => {}, calls = [];
  let reveal;
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './file-icons': {}, './entry-noise': {}, './i18n': { t: value => value },
    './ExplorerFileActions': { useExplorerFileActions: () => ({}) }, './tree-reveal.ts': { useTreeReveal: (_id, fn) => { reveal = fn; } },
    './explorer-poll.ts': { foregroundPoll: () => ({ dispose: noop, restart: noop }), listingKey: noop },
    './GitPanel': { GitBadge: noop, GitPanel: noop }, './git-status': { gitDecorations: () => new Map() }, './useGitStatus': { useGitStatus: () => ({}) },
  });
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop, agentrix: { fileTreeFocus: noop } } }, () => view.dispose());
  view.render('ProjectExplorer', { project: { id: 'p', name: 'P', path: '/p', kind: 'local' }, expandedPaths: ['a'], onExpandedChange: paths => calls.push(paths) });
  reveal('x/one.ts', false); reveal('z/two.ts', false);
  assert.deepEqual(calls.at(-1), ['a', '', 'x', 'z']);
});
