// Ctrl+C with a selection on Windows and Linux: it copies once and lets the selection go, so the next Ctrl+C reaches the program.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, disposable = { dispose: noop };

// The pane with a stand-in xterm; copied(result) answers the copy asked last.
function pane(t, { isMac = false } = {}) {
  const node = () => ({ dataset: {}, clientWidth: 800, clientHeight: 400, addEventListener: (name, run) => heard.set(name, run), removeEventListener: noop,
    setAttribute: noop, removeAttribute: noop, contains: () => false, closest: () => null, focus: noop });
  const heard = new Map(), host = node(), observer = class { observe() {} disconnect() {} }, copies = [], errors = [];
  let terminal, answer;
  class Terminal {
    constructor(options) { this.options = options; this.selection = ''; terminal = this; }
    open() { this.element = node(); this.textarea = node(); }
    attachCustomKeyEventHandler(handler) { this.keys = handler; }
    hasSelection() { return !!this.selection; } getSelection() { return this.selection; } clearSelection() { this.selection = ''; }
    registerLinkProvider() { return disposable; } onSelectionChange() { return disposable; } onData() { return disposable; } onResize() { return disposable; }
    parser = { registerOscHandler: () => disposable }; write() {} focus() {} dispose() {}
  }
  const harness = hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); } },
    'react-dom': { createPortal: element => element }, '@xterm/xterm': { Terminal }, './terminal-widths.ts': { setTerminalWidths: noop },
    './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': { styleTerminal: () => disposable },
    './terminal-theme': { terminalOptions: {}, terminalTheme: noop }, './terminal-font': { terminalFontFamily: () => 'monospace' },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './terminal-fit': { fitTerminal: noop },
    './i18n': { t: text => text }, './platform': { isMac, isWindows: false, commandShortcut: key => key },
  });
  stubGlobals(t, {
    document: { body: node(), activeElement: null, documentElement: { dataset: {} }, addEventListener: noop, removeEventListener: noop },
    window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop, agentrix: {
      terminalFocus: noop, onTerminalData: () => noop, onTerminalPaste: () => noop, attachTerminal: () => new Promise(noop),
      copy: text => { copies.push(text); return new Promise(resolve => { answer = resolve; }); } } },
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop, MutationObserver: observer, ResizeObserver: observer,
  }, () => harness.dispose());
  const render = () => harness.render('TerminalPane', { id: 'terminal', sessionId: 'session', fontSize: 14, focused: false, onError: error => errors.push(error), onOpenLink: noop }).result;
  render();
  // Whether the key reaches the program.
  const press = modifiers => terminal.keys({ type: 'keydown', key: 'c', code: 'KeyC', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, preventDefault: noop, ...modifiers });
  // The answer, copy()'s own return and what follows it, each a turn of the microtask queue.
  const copied = async result => { answer(result); for (let turn = 0; turn < 6; turn++) await Promise.resolve(); };
  return { terminal, copies, errors, press, copied, render, heard };
}

test('Ctrl+C with a selection copies and lets it go, so the next one interrupts; held down, its repeats interrupt nothing', async t => {
  const { terminal, copies, press, copied } = pane(t);
  terminal.selection = 'picked';
  assert.equal(press(), false);
  assert.equal(terminal.selection, 'picked', 'not before the copy is known to have worked');
  await copied({ ok: true });
  assert.deepEqual([copies, terminal.selection], [['picked'], '']);
  assert.equal(press({ repeat: true }), false, 'the same press, still held');
  assert.equal(press(), true, 'the next press reaches the program');
  assert.equal(press({ repeat: true }), true, 'and so do its repeats');
  assert.deepEqual(copies, ['picked']);
});

test('a copy that failed keeps the selection and says why; a selection made meanwhile stays', async t => {
  const { terminal, errors, press, copied } = pane(t);
  terminal.selection = 'picked'; press();
  await copied({ ok: false, error: 'busy' });
  assert.deepEqual([terminal.selection, errors], ['picked', ['busy']]);
  press(); terminal.selection = 'another';
  await copied({ ok: true });
  assert.equal(terminal.selection, 'another');
});

test('Ctrl+Shift+C, ⌘C on macOS and the menu’s 复制 keep the selection', async t => {
  for (const [isMac, modifiers] of [[false, { shiftKey: true }], [true, { ctrlKey: false, metaKey: true }]]) {
    const { terminal, copies, press, copied } = pane(t, { isMac });
    terminal.selection = 'picked';
    assert.equal(press(modifiers), false); await copied({ ok: true });
    assert.deepEqual([copies, terminal.selection], [['picked'], 'picked']);
  }
  const { terminal, copies, copied, render, heard } = pane(t);
  terminal.selection = 'picked';
  heard.get('contextmenu')({ preventDefault: noop, clientX: 1, clientY: 1 });
  elements(render()).find(node => node.props.role === 'menuitem').props.onClick(); await copied({ ok: true });
  assert.deepEqual([copies, terminal.selection], [['picked'], 'picked']);
});
