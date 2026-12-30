const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const ROWS = 5000, content = Array.from({ length: ROWS }, (_, at) => `row ${at + 1}`).join('\n');
const rows = (from, to) => content.split('\n').slice(from - 1, to).join('\n');

// The text view on a small page: the header, the one text node of the drawn rows and the footer, in this order. Writing the rows anew moves the ends
// of the selection in them to their start, as a browser does.
function textView(t) {
  const listeners = new Map(), frames = [], body = { name: 'body' }, header = { at: -1 }, footer = { at: 1 };
  const text = { data: '', at: 0, get length() { return this.data.length; } };
  const selection = { anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, get rangeCount() { return this.anchorNode ? 1 : 0; },
    setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset) {
      for (const [node, offset] of [[anchorNode, anchorOffset], [focusNode, focusOffset]]) assert.ok(node !== text || offset <= text.length);
      Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
    } };
  const code = { firstChild: text, contains: node => node === text, closest: () => card };
  const card = { contains: node => [code, header, footer, card].includes(node) };
  const view = { scrollTop: 0, clientHeight: 700 };
  const document = { body, activeElement: card, addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name),
    createRange: () => ({ selectNodeContents() {}, comparePoint: node => node.at }) };
  let h, shown;
  stubGlobals(t, { document, getSelection: () => selection, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} } }, () => h?.dispose());
  const place = tree => {
    const next = elements(tree).find(node => node.type === 'code').props.children;
    if (next === text.data) return;
    text.data = next;
    if (selection.anchorNode === text) selection.anchorOffset = 0;
    if (selection.focusNode === text) selection.focusOffset = 0;
  };
  // Refs are set and the rows written before any effect runs, as React does it.
  const refs = tree => { for (const node of elements(tree)) if (node.props.ref) node.props.ref.current = node.type === 'code' ? code : view; };
  h = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': {}, './platform': {}, './CodeEditor': {}, './editor-commands': {},
    './i18n': { t: value => value }, 'react-dom': { flushSync(run) { run(); draw(); } },
    'react/jsx-runtime': commitJsx(tree => { refs(tree); place(tree); }) });
  const draw = () => { shown = h.render('TextContent', { content }).result; };
  draw();
  const select = (anchor, focus) => { selection.setBaseAndExtent(...anchor, ...focus); listeners.get('selectionchange')(); };
  return { selection, header, footer, body, text, document, listeners, select,
    // A place in a drawn row, by its number and the characters before it.
    at: (row, column = 0) => [text, column + (text.data.startsWith(`row ${row}\n`) ? 0 : text.data.indexOf(`\nrow ${row}\n`) + 1)],
    scroll(row) { view.scrollTop = (row - 1) * 22; elements(shown).find(node => node.props.onScroll).props.onScroll(); frames.splice(0).forEach(run => run()); },
    copy() {
      let copied = null;
      listeners.get('copy')({ defaultPrevented: false, preventDefault() {}, clipboardData: { setData: (type, value) => { assert.equal(type, 'text/plain'); copied = value; } } });
      return copied;
    } };
}

// The outermost element of the view is made last: with it the whole of what was drawn is there.
function commitJsx(commit) {
  const real = require('react/jsx-runtime');
  const make = kind => (type, props, key) => {
    const node = real[kind](type, props, key);
    if (props.className === 'file-code-scroll') commit(node);
    return node;
  };
  return { ...real, jsx: make('jsx'), jsxs: make('jsxs') };
}

test('a selection begun on row 2 and drawn out with the wheel copies every row of it, and few are drawn', t => {
  const ui = textView(t);
  ui.select(ui.at(2), ui.at(20, 6));
  assert.equal(ui.copy(), rows(2, 20));
  ui.scroll(1000);
  assert.equal(ui.copy(), rows(2, 20), 'out of sight it is still what is selected');
  // The button is still down: the browser moves only the far end.
  ui.select([ui.selection.anchorNode, ui.selection.anchorOffset], ui.at(1010, 8));
  ui.scroll(3000);
  ui.select([ui.selection.anchorNode, ui.selection.anchorOffset], ui.at(3010, 8));
  assert.equal(ui.copy(), rows(2, 3010));
  assert.ok(ui.text.data.split('\n').length < 60);
  ui.scroll(1);
  assert.deepEqual([ui.selection.anchorNode, ui.selection.anchorOffset], ui.at(2), 'back in sight it is marked where it began');
});

test('a selection drawn upwards, and one not reported before the rows move, copy exactly too', t => {
  const ui = textView(t);
  ui.scroll(2000);
  ui.select(ui.at(2005, 8), ui.at(2001));
  ui.scroll(1500);
  ui.selection.setBaseAndExtent(ui.selection.anchorNode, ui.selection.anchorOffset, ...ui.at(1498));
  ui.scroll(1400);
  assert.equal(ui.copy(), rows(1498, 2005));
});

test('Ctrl+A takes every row, whether the browser asks first or selects the whole page', t => {
  const ui = textView(t);
  let stopped = false;
  ui.listeners.get('selectstart')({ target: ui.body, preventDefault() { stopped = true; } });
  assert.ok(stopped); assert.equal(ui.copy(), content);
  ui.scroll(2500); assert.equal(ui.copy(), content);
  ui.select([ui.header, 0], [ui.header, 0]); assert.equal(ui.copy(), null, 'a click elsewhere gives it up');
  ui.select([ui.header, 0], [ui.footer, 0]); assert.equal(ui.copy(), content);
});

test('a selection elsewhere is left alone', t => {
  const ui = textView(t);
  ui.document.activeElement = ui.body;
  ui.listeners.get('selectstart')({ target: ui.body, preventDefault: () => assert.fail('taken') });
  ui.select([ui.header, 0], [ui.footer, 0]); assert.equal(ui.copy(), null);
  ui.scroll(300); assert.equal(ui.selection.anchorNode, ui.header);
});
