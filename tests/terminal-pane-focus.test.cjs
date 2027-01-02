'use strict';
// Where the keys go as a terminal comes back by itself while the owner uses the left column, and as the owner turns to it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, disposable = { dispose: noop }, elsewhere = { closest: () => null };
const column = (shown = true) => ({ closest: selector => selector === '.focus-sidebar' ? {} : null, matches: () => true, checkVisibility: () => shown });

// A terminal drawn in each of these states, [focused, sessionId], a frame after each; `at` has the focus as the last comes. Whether the terminal took it.
function taken(t, at, ...states) {
  const frames = new Map(), observer = class { observe() {} disconnect() {} };
  const node = { addEventListener: noop, removeEventListener: noop }, host = { ...node, closest: () => null, setAttribute: noop };
  let sequence = 0;
  class Terminal {
    constructor(options) { this.options = options; this.parser = { registerOscHandler: () => disposable }; this.element = node; this.textarea = { ...node, closest: () => null }; }
    focus() { document.activeElement = this.textarea; took = true; }
    registerLinkProvider() { return disposable; } onData() { return disposable; } onSelectionChange() { return disposable; } onResize() { return disposable; }
    open() {} attachCustomKeyEventHandler() {} write() {} dispose() {}
  }
  let took = false;
  stubGlobals(t, { document: { activeElement: null, documentElement: { dataset: {} } }, MutationObserver: observer, ResizeObserver: observer,
    requestAnimationFrame: run => { frames.set(++sequence, run); return sequence; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { onTerminalData: () => noop, onTerminalPaste: () => noop, terminalFocus: noop, attachTerminal: async () => ({ ok: true, value: { sessionId: 's', seq: 0, data: '' } }) } } });
  const view = hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); } },
    '@xterm/xterm': { Terminal }, '@xterm/xterm/css/xterm.css': {}, './terminal-widths.ts': { setTerminalWidths: noop }, './terminal-fit': { fitTerminal: noop },
    './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': { styleTerminal: () => disposable }, './terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: noop },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './terminal-font': { terminalFontFamily: () => 'monospace' }, './i18n': { t: text => text }, './platform': { isMac: false, isWindows: false } });
  states.forEach(([focused, sessionId], index) => {
    if (index === states.length - 1) { document.activeElement = at; took = false; }
    view.render('TerminalPane', { id: 'terminal', sessionId, fontSize: 14, focused, onError: assert.fail, onOpenLink: noop });
    for (const [id, run] of [...frames]) { frames.delete(id); run(); }
  });
  view.dispose();
  return took;
}

test('a terminal that restarts or comes back by itself leaves the keys in the left column', t => {
  assert.equal(taken(t, column(), [true, 's'], [true, 'restarted']), false, 'restarted in place');
  assert.equal(taken(t, column(), [true, 's'], [true, null], [true, 'restarted']), false, 'gone for a moment');
  assert.equal(taken(t, column(), [true, 's']), false, 'drawn in place of the start box');
});

test('a terminal the owner opens or turns to takes the keys, and so does a restarted one with nobody in the column', t => {
  for (const at of [elsewhere, null, column(false)]) {
    assert.equal(taken(t, at, [true, 's']), true, 'a project or a split opened');
    assert.equal(taken(t, at, [true, 's'], [true, 'restarted']), true);
  }
  assert.equal(taken(t, column(), [false, 's'], [true, 's']), true, 'its split chosen');
});
