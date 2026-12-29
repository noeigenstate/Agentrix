const { test } = require('node:test');
const assert = require('node:assert/strict');
const { timeoutScale } = require('../scripts/wait.mjs');
const { cleanupTerminal } = require('./helpers/terminal-cleanup.cjs');

function fixture() {
  let cleanup, exit, disposed = false;
  const signals = [];
  cleanupTerminal({ after: callback => { cleanup = callback; } }, {
    onExit: callback => { exit = callback; return { dispose: () => { disposed = true; } }; },
    kill: signal => signals.push(signal),
  });
  return { cleanup, exit, signals, disposed: () => disposed };
}

test('terminal cleanup forces termination and awaits the exit notification', { timeout: 15000 * timeoutScale }, async () => {
  const terminal = fixture();
  let settled = false;
  const cleanup = terminal.cleanup().then(() => { settled = true; });
  await new Promise(setImmediate);
  assert.deepEqual(terminal.signals, ['SIGKILL']);
  assert.equal(settled, false, 'sending a signal does not prove the shell exited');
  terminal.exit();
  await cleanup;
  assert.equal(terminal.disposed(), true);
});

test('terminal cleanup remembers an earlier exit without signalling the old PID', { timeout: 15000 * timeoutScale }, async () => {
  const terminal = fixture();
  terminal.exit();
  await terminal.cleanup();
  assert.deepEqual(terminal.signals, []);
  assert.equal(terminal.disposed(), true);
});

test('terminal cleanup fails within the scaled deadline when exit is never reported', { timeout: 15000 * timeoutScale }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const terminal = fixture();
  let settled = false;
  const failed = assert.rejects(terminal.cleanup().finally(() => { settled = true; }), /Timed out: isolated terminal exit/);
  await new Promise(setImmediate);
  t.mock.timers.tick(5000 * timeoutScale - 1);
  await new Promise(setImmediate);
  assert.equal(settled, false, 'cleanup retains the full scaled exit budget');
  t.mock.timers.tick(81);
  await failed;
  assert.equal(terminal.disposed(), true);
});

// A project terminal's view (TerminalPane) on a stand-in xterm: what it leaves behind when it closes, and a resize xterm gives no marker for.
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

function pane(t, { history = { data: '', cols: 80, rows: 24 }, box, element } = {}) {
  const noop = () => {}, frames = new Map(), timers = new Map(), mutations = [], resizes = [], errors = [];
  let next = 0, focused = 0, width = 400, attached = null;
  const later = store => (run => { store.set(++next, run); return next; });
  const host = { closest: () => null, setAttribute: noop, removeAttribute: noop, get clientWidth() { return width; }, get clientHeight() { return width; } };
  class Terminal {
    constructor(options) { this.options = { ...options }; this.cols = 80; this.rows = 24; }
    open() { this.element = element; } focus() { focused++; } getSelection() { return ''; } refresh() {} dispose() {} attachCustomKeyEventHandler() {} write(_data, done) { done?.(); }
    onData() { return { dispose: noop }; } onSelectionChange() { return { dispose: noop }; } registerLinkProvider() { return { dispose: noop }; }
    // A line outside the buffer: xterm gives no marker.
    registerMarker() { return undefined; }
    resize(cols, rows) { resizes.push([cols, rows]); this.cols = cols; this.rows = rows; }
    get buffer() { return { active: { type: 'normal', baseY: 0, cursorY: 0, cursorX: 3, getLine: () => ({ isWrapped: false }) } }; }
    get _core() { return { buffer: { x: 3, y: 0 } }; }
  }
  const setTimer = later(timers), clearTimer = id => timers.delete(id);
  stubGlobals(t, {
    document: { documentElement: { dataset: {} } }, MutationObserver: class { constructor(run) { mutations.push(run); } observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} }, setTimeout: setTimer, clearTimeout: clearTimer,
    requestAnimationFrame: later(frames), cancelAnimationFrame: id => frames.delete(id),
    window: { addEventListener: noop, removeEventListener: noop, setTimeout: setTimer, clearTimeout: clearTimer, agentrix: {
      attachTerminal: () => (attached = Promise.resolve({ ok: true, value: { sessionId: 's', seq: 0, first: false, ...history } })),
      onTerminalData: () => noop, onTerminalSize: () => noop, onTerminalPaste: () => noop, detachTerminal: noop, terminalFocus: noop,
      resizeTerminal: async () => true, writeTerminal: noop,
    } },
  });
  const view = hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); },
      jsxs: (type, props) => { if (props.role === 'menu') props.ref.current = box; return jsx.jsxs(type, props); } },
    'react-dom': { createPortal: node => node }, '@xterm/xterm': { Terminal }, './terminal-widths.ts': { setTerminalWidths: noop },
    './terminal-fit': { fitTerminal: noop },
    './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': { styleTerminal: () => ({ dispose: noop }) },
    './terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: () => ({}) }, './terminal-font': { terminalFontFamily: () => 'monospace' },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './i18n': { t: text => text }, './platform': { isWindows: true, isMac: false, commandShortcut: key => key },
  });
  const render = () => view.render('TerminalPane', { id: 'pane', sessionId: 's', fontSize: 14, focused: false, onError: message => errors.push(message), onOpenLink: noop }).result;
  render();
  // The view's own answer to its attach runs first: it was asked for first.
  const settle = () => attached.then(noop);
  return { view, render, focused: () => focused, frames, timers, mutations, resizes, errors, settle, hide: hidden => { width = hidden ? 0 : 400; } };
}

test('a terminal view that closes leaves no frame or timer of its own behind', { timeout: 15000 * timeoutScale }, async t => {
  const terminal = pane(t);
  await terminal.settle();
  // A font change asks for a fit on the next frame; a pane hidden and shown again is fitted a turn later.
  const fontChange = () => terminal.mutations[0]([{ attributeName: 'data-terminal-font-family' }]);
  const frame = () => { for (const [id, run] of [...terminal.frames]) { terminal.frames.delete(id); run(); } };
  terminal.hide(true); fontChange(); frame();
  terminal.hide(false); fontChange(); frame(); fontChange();
  assert.deepEqual([terminal.frames.size, terminal.timers.size], [1, 1], 'a fit waits for the next frame and one for the next turn');
  terminal.view.dispose();
  assert.deepEqual([terminal.frames.size, terminal.timers.size], [0, 0]);
});

test('a history drawn at a width xterm gives no marker for takes its size and reports no error', { timeout: 15000 * timeoutScale }, async t => {
  const terminal = pane(t, { history: { data: '', cols: 100, rows: 30 } });
  await terminal.settle();
  assert.deepEqual([terminal.resizes, terminal.errors], [[[100, 30]], []]);
  terminal.view.dispose();
});

const { elements } = require('./helpers/renderer-fixtures.cjs');

// Buttons that take the focus of a stand-in document, and an open menu holding them.
function menuBox(width, height, names) {
  const items = names.map(name => ({ name, focus() { document.activeElement = this; } }));
  return { style: {}, offsetWidth: width, offsetHeight: height, contains: () => false, querySelector: () => items[0], querySelectorAll: () => items };
}

test('the terminal’s context menu is held in the window at its measured size and is worked from the keyboard', { timeout: 15000 * timeoutScale }, t => {
  const listeners = new Map(), opened = {}, box = menuBox(300, 260, ['all', 'select', 'paste']);
  const terminal = pane(t, { box, element: { addEventListener: (name, run) => { opened[name] = run; }, removeEventListener() {} } });
  Object.assign(document, { activeElement: null, addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name) });
  Object.assign(window, { innerWidth: 1000, innerHeight: 700 });
  const open = (clientX, clientY) => { opened.contextmenu({ preventDefault() {}, clientX, clientY }); return elements(terminal.render()).find(node => node.props.role === 'menu'); };
  assert.equal(elements(open(990, 690).props.children).filter(node => node.props.role === 'separator').length, 1);
  assert.deepEqual([box.style, document.activeElement.name], [{ left: '692px', top: '432px' }, 'all'], 'its own size and 8px off the edges; the first item has the focus');
  const press = key => { let taken = 0; listeners.get('keydown')({ key, preventDefault() { taken++; }, stopPropagation() { taken++; } }); return [document.activeElement.name, taken]; };
  assert.deepEqual(['ArrowDown', 'End', 'ArrowDown', 'ArrowUp', 'Home', 'x'].map(press), [['select', 2], ['paste', 2], ['all', 2], ['paste', 2], ['all', 2], ['all', 0]]);
  open(-5, 20);
  assert.deepEqual(box.style, { left: '8px', top: '20px' });
  press('Tab');
  assert.deepEqual([elements(terminal.render()).some(node => node.props.role === 'menu'), listeners.size, terminal.focused()], [false, 0, 1], 'Tab closes it, back to the terminal');
  terminal.view.dispose();
});
