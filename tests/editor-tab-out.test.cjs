const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createElement } = require('react');
const { runEditorKey } = require('../src/features/files/editor-commands.ts');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The editor over a plain stand-in for its text box. press() answers whether the key was left to the browser, which for Tab moves the focus on.
function editor(t, text = 'one\n  two') {
  const noop = () => {}, listeners = new Map(), page = new Map();
  const node = { value: text, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 800, focus: noop,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    setRangeText(insert, from, to) { this.value = this.value.slice(0, from) + insert + this.value.slice(to); }, dispatchEvent: noop,
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name) };
  const element = () => ({ style: {}, setAttribute: noop, replaceChildren: noop, getBoundingClientRect: () => ({ width: 0 }) });
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ lineHeight: '24px' }), document: { body: {}, createElement: element, execCommand: () => false,
      addEventListener: (name, run) => page.set(name, run), removeEventListener: name => page.delete(name) } }, () => view.dispose());
  const view = hookHarness('src/features/files/CodeEditor.tsx', { '@phosphor-icons/react': { ArrowUp: noop, ArrowDown: noop, X: noop },
    './i18n': { t: value => value }, './editor-find': require('../src/features/files/editor-find.ts'),
    './editor-git': { findConflicts: () => [], lineMarks: () => new Map() }, 'react-dom': { flushSync: run => run() } });
  const children = createElement('textarea', { 'aria-label': '文件编辑器' });
  const draw = () => elements(view.render('CodeEditor', { editor: { current: node }, text, diff: null, conflicts: [], onResolve: noop, children }).result);
  const press = (key, more = {}) => {
    const event = { key, code: key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, ...more,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
    listeners.get('keydown')(event);
    // The file view takes Ctrl+S before the editor's commands.
    if (!event.stopped && !(event.ctrlKey && key === 's')) runEditorKey(event, node, 'demo.js');
    draw(); return !event.defaultPrevented;
  };
  draw();
  return { node, draw, press, page, listeners };
}

test('Tab indents; after Escape the next Tab or Shift+Tab leaves the editor and writes nothing', t => {
  const { node, press } = editor(t);
  assert.equal(press('Tab'), false); assert.equal(node.value, '  one\n  two');
  press('Escape'); assert.equal(press('Tab'), true);
  press('Escape'); press('Shift', { shiftKey: true }); assert.equal(press('Tab', { shiftKey: true }), true, 'Shift itself is part of Shift+Tab');
  assert.equal(node.value, '  one\n  two');
});

test('any other key, a click or the focus going elsewhere ends it', t => {
  const { press, page, listeners } = editor(t);
  for (const [name, act] of Object.entries({ letter: () => press('a'), arrow: () => press('ArrowDown'), save: () => press('s', { ctrlKey: true }), indent: () => press(']', { code: 'BracketRight', ctrlKey: true }),
    click: () => page.get('pointerdown')({}), blur: () => listeners.get('blur')({}) })) {
    press('Escape'); act(); assert.equal(press('Tab'), false, name);
  }
});

test('an Escape that closed the find bar or a composition, or was taken elsewhere, leaves Tab indenting', t => {
  const { draw, press } = editor(t), bar = () => draw().some(item => item.props.className === 'editor-find');
  press('Escape'); press('f', { ctrlKey: true }); assert.equal(bar(), true);
  assert.equal(press('Escape'), false); assert.equal(bar(), false);
  assert.equal(press('Tab'), false, 'it closed the bar');
  press('Escape', { isComposing: true }); assert.equal(press('Tab'), false, 'it ended a composition');
  press('Escape', { defaultPrevented: true }); assert.equal(press('Tab'), false, 'something else took it');
  assert.equal(press('Escape'), true, 'Escape itself stays with the page'); assert.equal(press('Tab'), true);
});

test('the text box tells assistive technology the way out, and shows no new text', t => {
  const box = editor(t).draw().find(item => item.type === 'textarea');
  assert.deepEqual(box.props, { 'aria-label': '文件编辑器', 'aria-description': '按 Esc 后再按 Tab 离开编辑框' });
});
