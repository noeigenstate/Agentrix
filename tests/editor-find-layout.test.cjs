// The find bar of the file editor: its own row above the text, a view that stays put as it opens and closes, and jumps that do not read the whole text again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, BAR = 41, LINE = 24;

// The editor over a text box `height` high, from which an open bar takes its row, as the browser lays them out.
function editorView(t, value, height = 480) {
  const listeners = new Map(), doc = new Map(), measured = [], focused = [];
  let tree = [], font = 'mono', made = false, open = false, view;
  const bar = () => tree.find(item => item.props?.className === 'editor-find');
  const node = { value, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientWidth: 800, parentElement: { append: noop },
    get clientHeight() { return height - (open ? BAR : 0); }, focus(options) { focused.push(options); },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name) };
  const element = () => ({ style: {}, isConnected: true, children: [], setAttribute: noop, replaceChildren(...nodes) { this.children = nodes; },
    getBoundingClientRect() { measured.push(this.textContent); return { width: this.textContent.length * 10 }; } });
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, getComputedStyle: () => ({ lineHeight: `${LINE}px`, fontFamily: font }),
    ResizeObserver: class { observe() {} disconnect() {} },
    document: { activeElement: node, addEventListener: (name, run) => doc.set(name, run), removeEventListener: noop, createElement: element } }, () => view.dispose());
  // The browser has laid the drawn bar out before a layout effect runs, so its row is taken as the editor under it is made.
  const jsx = require('react/jsx-runtime'), take = make => (type, props, key) => {
    if (props.className === 'editor-find') made = true;
    if (props.className === 'file-editor') { open = made; made = false; }
    return make(type, props, key); };
  view = hookHarness('src/features/files/CodeEditor.tsx', { 'react/jsx-runtime': { ...jsx, jsx: take(jsx.jsx), jsxs: take(jsx.jsxs) },
    '@phosphor-icons/react': { ArrowUp: noop, ArrowDown: noop, X: noop }, './i18n': { t: text => text },
    './editor-find': require('../src/features/files/editor-find.ts'), './editor-git': { findConflicts: () => [], lineMarks: () => new Map() } });
  const render = () => { tree = elements(view.render('CodeEditor', { editor: { current: node }, text: node.value, diff: null, conflicts: [], onResolve: noop, children: null }).result); return tree; };
  const event = (key, extra) => ({ key, preventDefault: noop, stopPropagation: noop, ...extra });
  const press = (key, extra) => { listeners.get('keydown')(event(key, extra)); render(); };
  const enter = (key, extra) => { bar().props.children[0].props.onKeyDown(event(key, extra)); render(); };
  const search = words => { bar().props.children[0].props.onChange({ target: { value: words } }); render(); };
  const marks = () => { const layer = render().find(item => item.type?.name === 'FindLayer'); return layer.type(layer.props).props.children; };
  render();
  return { node, bar, render, press, enter, search, marks, measured, focused, count: () => bar().props.children[1].props.children,
    font(name) { font = name; }, caret() { doc.get('selectionchange')(); return render().find(item => item.type?.name === 'EditorGutter').props; } };
}
const long = Array.from({ length: 6000 }, (_, at) => at % 20 ? `const value${at} = ${at};` : `  needle ${at}`).join('\n');

test('a jump in a file of 6000 lines reads no line break of the text and measures no place twice', t => {
  const { node, press, enter, search, marks, measured, count, caret } = editorView(t, long);
  press('f', { ctrlKey: true }); search('needle'); marks();
  let scans = 0;
  for (const name of ['indexOf', 'lastIndexOf']) {
    const native = String.prototype[name];
    t.mock.method(String.prototype, name, function (...args) { if (args[0] === '\n' && this.length === long.length) scans++; return native.apply(this, args); });
  }
  measured.length = 0;
  enter('Enter'); assert.equal(marks().length > 0, true); assert.equal(measured.length, 0, 'the next match was in view: measured already');
  for (let jump = 0; jump < 40; jump++) { enter('Enter'); caret(); marks(); }
  const at = node.selectionStart;
  assert.deepEqual([scans, count(), caret().view.caret, caret().count], [0, '42/300', 41 * 20, 6000]);
  measured.length = 0; enter('Enter', { shiftKey: true }); enter('Enter'); marks();
  assert.deepEqual([measured.length, node.selectionStart], [0, at], 'and back');
});

test('an edit and another font measure the marks anew', t => {
  const { node, press, search, marks, measured, font } = editorView(t, 'a foo');
  press('f', { ctrlKey: true }); search('foo');
  assert.deepEqual(marks().map(mark => mark.props.style.left), [20]);
  node.value = 'long foo'; assert.deepEqual(marks().map(mark => mark.props.style.left), [50]);
  measured.length = 0; marks(); assert.equal(measured.length, 0);
  font('other'); marks(); assert.deepEqual(measured, ['long ', 'long foo']);
});

test('the bar has a row of its own above the editor, not a place over the text', t => {
  const { render, press, bar } = editorView(t, long);
  press('f', { ctrlKey: true });
  const surface = render().find(item => item.props?.className === 'editor-surface');
  assert.equal(elements(surface).includes(bar()), false);
  const rule = readCss('src/features/files/files.css').rule('.editor-find');
  assert.deepEqual([rule.position, rule.flex], [undefined, 'none']);
});

test('opening and closing the bar leave the lines in view where they are', t => {
  const { node, press, enter, search, focused, count } = editorView(t, long);
  press('f', { ctrlKey: true }); search('needle'); enter('Enter');
  node.scrollTop = 50000; enter('Escape');
  assert.deepEqual([node.scrollTop, focused], [50000, [{ preventScroll: true }]], 'the focus is back in the text without a scroll to its caret');
  node.setSelectionRange(node.selectionStart, node.selectionStart); const caret = node.selectionStart;
  press('f', { ctrlKey: true });
  assert.deepEqual([node.scrollTop, node.selectionStart, node.selectionEnd, count()], [50000, caret, caret, '2/300'], 'the last words are still there, not gone to');
  enter('Enter'); assert.deepEqual([node.selectionStart, node.selectionEnd, count()], [caret, caret + 6, '2/300']);
  press('Escape'); press('f', { ctrlKey: true }); enter('Enter'); assert.equal(count(), '3/300', 'the words selected were shown already');
});

test('a word selected on the last line in view stays in view as the bar takes its row', t => {
  const { node, press } = editorView(t, long);
  const at = long.indexOf('value19 ');
  node.setSelectionRange(at, at + 7); press('f', { ctrlKey: true });
  assert.deepEqual([node.scrollTop, node.selectionStart], [BAR, at], 'by the row the bar took, not to the middle');
});
