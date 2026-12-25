// Ctrl+F and a key right after it, before the browser draws a frame: the key is typed into the find box, never into the document.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, TEXT = 'let foo = foo;';

// The editor with the focus in its text. No frame ever comes; `type` puts a letter where the focus is, over what is selected there.
function editorView(t) {
  const listeners = new Map(), doc = { activeElement: null, addEventListener: noop, removeEventListener: noop,
    createElement: () => ({ style: {}, isConnected: true, setAttribute: noop, replaceChildren(...nodes) { this.children = nodes; }, getBoundingClientRect: () => ({ width: 0 }) }) };
  const field = extra => ({ value: '', selectionStart: 0, selectionEnd: 0, focus() { doc.activeElement = this; },
    select() { this.setSelectionRange(0, this.value.length); }, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }, ...extra });
  const node = field({ value: TEXT, scrollTop: 0, scrollLeft: 0, clientHeight: 480, clientWidth: 800, parentElement: { append: noop },
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: noop });
  let input = null, box, view;
  // What React does as it commits: the find box is made with the bar, holds the words and goes with it.
  const draw = () => {
    box = elements(view.render('CodeEditor', { editor: { current: node }, text: node.value, diff: null, conflicts: [], onResolve: noop, children: null }).result)
      .find(item => item.type === 'input')?.props;
    input = box ? input ?? field() : null;
    if (box) { box.ref.current = input; input.value = box.value; }
  };
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, getComputedStyle: () => ({ lineHeight: '24px' }),
    ResizeObserver: class { observe() {} disconnect() {} }, document: doc }, () => view.dispose());
  view = hookHarness('src/features/files/CodeEditor.tsx', { 'react-dom': { flushSync(run) { run(); draw(); } },
    '@phosphor-icons/react': { ArrowUp: noop, ArrowDown: noop, X: noop }, './i18n': { t: text => text },
    './editor-find': require('../src/features/files/editor-find.ts'), './editor-git': { findConflicts: () => [], lineMarks: () => new Map() } });
  node.focus(); draw();
  return { node, words: () => box?.value,
    find() { listeners.get('keydown')({ key: 'f', ctrlKey: true, preventDefault: noop }); },
    type(letter) {
      const at = doc.activeElement, value = at.value.slice(0, at.selectionStart) + letter + at.value.slice(at.selectionEnd);
      if (at === input) box.onChange({ target: { value } }); else at.value = value;
      draw(); at.setSelectionRange(at.selectionStart + 1, at.selectionStart + 1);
    } };
}

test('the first key after Ctrl+F is typed into the find box, the first time the bar opens too', t => {
  const { node, words, find, type } = editorView(t);
  find(); type('f');
  assert.deepEqual([words(), node.value], ['f', TEXT]);
});

test('the first key takes the place of the words the box opens with: those selected in the text, or the last search', t => {
  const { node, words, find, type } = editorView(t);
  node.setSelectionRange(4, 7);
  find(); assert.equal(words(), 'foo');
  type('l'); assert.deepEqual([words(), node.value], ['l', TEXT]);
  // Back in the text with the bar still open, nothing selected: asked again, it holds the last words.
  node.focus(); node.setSelectionRange(0, 0);
  find(); type('t');
  assert.deepEqual([words(), node.value], ['t', TEXT]);
});
