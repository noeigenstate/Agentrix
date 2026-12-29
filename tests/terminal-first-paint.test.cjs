const { test } = require('node:test');
const assert = require('node:assert/strict');
const jsx = require('react/jsx-runtime');
const { rendererLoader, hookHarness } = require('./helpers/hook-harness.cjs');

// xterm's open(), as far as the renderer choice goes: it tells its onWillOpen listeners (an error in one is reported, not thrown), then
// builds the DOM renderer only when none was set. The WebGL addon sets the GPU renderer as it loads into an open terminal.
function fakes({ webgl = true } = {}) {
  const log = { domBuilt: 0, reported: [] };
  class Terminal {
    constructor(options = {}) {
      const listeners = new Set();
      this.options = { ...options }; this.renderer = null;
      this._core = { onWillOpen: listener => { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; }, listeners };
    }
    loadAddon(addon) { addon.activate(this); }
    open() {
      this.element = {};
      for (const listener of [...this._core.listeners]) try { listener(); } catch (error) { log.reported.push(error.message); }
      if (!this.renderer) { this.renderer = 'dom'; log.domBuilt++; }
    }
    dispose() {}
  }
  class WebglAddon {
    activate(terminal) {
      if (!terminal.element) { terminal._core.onWillOpen(() => this.activate(terminal)); return; }
      if (!webgl) throw new Error('WebGL2 not supported');
      this.terminal = terminal; this._renderer = {}; terminal.renderer = 'gpu';
    }
    onContextLoss() {}
    dispose() { if (this.terminal) { this.terminal.renderer = 'dom'; log.domBuilt++; } }
  }
  const noop = () => {};
  const load = rendererLoader({
    '@xterm/xterm': { Terminal }, '@xterm/addon-webgl': { WebglAddon },
    './terminal-selection': { keepDomSelectionCleared: noop, keepPausedScroll: noop }, './terminal-measure': { measureLettersTogether: noop },
    './terminal-font': { terminalFontFamily: () => 'monospace' }, './terminal-theme': { terminalOptions: { fontWeight: '400' }, terminalTheme: () => ({}) },
  });
  return { Terminal, log, renderer: load('src/features/terminal/terminal-renderer.ts') };
}

test('a terminal set to the GPU before open() starts on it, and open() builds no DOM renderer to replace', async () => {
  const { Terminal, log, renderer } = fakes(), terminal = new Terminal();
  renderer.setTerminalWeight(terminal, 400);
  renderer.gpuRenderer(terminal).set(true);
  terminal.open();
  await Promise.resolve();
  assert.equal(terminal.renderer, 'gpu');
  assert.equal(log.domBuilt, 0);
  assert.equal(terminal.options.fontWeight, 350, 'the GPU weight');
});

test('WebGL that fails to start leaves the DOM renderer and its weight, and reports no error', async () => {
  const { Terminal, log, renderer } = fakes({ webgl: false }), terminal = new Terminal();
  renderer.setTerminalWeight(terminal, 400);
  renderer.gpuRenderer(terminal).set(true);
  terminal.open();
  await Promise.resolve();
  assert.deepEqual({ renderer: terminal.renderer, domBuilt: log.domBuilt, reported: log.reported }, { renderer: 'dom', domBuilt: 1, reported: [] });
  assert.equal(terminal.options.fontWeight, 400);
});

test('the pane sets the renderer before it opens the terminal', () => {
  const noop = () => {}, order = [], node = () => ({ addEventListener: noop, removeEventListener: noop, closest: () => null, contains: () => false, clientWidth: 0 });
  const saved = Object.fromEntries(['document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const observer = class { observe() {} disconnect() {} };
  Object.assign(globalThis, { document: { body: node(), documentElement: { dataset: {} } }, requestAnimationFrame: () => 1, cancelAnimationFrame: noop, MutationObserver: observer, ResizeObserver: observer,
    window: { agentrix: { onTerminalData: () => noop, onTerminalPaste: () => noop, terminalFocus: noop, attachTerminal: () => new Promise(noop) } } });
  const disposable = { dispose: noop };
  class Terminal {
    constructor(options) { this.options = options; }
    open() { order.push('open'); this.element = node(); }
    registerLinkProvider() { return disposable; } onData() { return disposable; } onSelectionChange() { return disposable; } onResize() { return disposable; }
    attachCustomKeyEventHandler() {} dispose() {}
  }
  const host = node();
  const view = hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); } },
    '@xterm/xterm': { Terminal }, './terminal-widths.ts': { setTerminalWidths: noop },
    './terminal-fit': { fitTerminal: noop }, './terminal-links': { createTerminalLinkProvider: noop },
    './terminal-styling': { styleTerminal: () => disposable }, './terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: noop },
    './terminal-renderer': { gpuRenderer: () => ({ set: enabled => order.push(`set ${enabled}`), dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'gpu', useTerminalRenderer: () => 'gpu' },
    './terminal-font': { terminalFontFamily: () => 'monospace' }, './i18n': { t: text => text }, './platform': { isMac: false, isWindows: false },
  });
  try {
    view.render('TerminalPane', { id: 'terminal', sessionId: 'session', fontSize: 14, focused: false, onError: assert.fail, onOpenLink: noop });
    assert.deepEqual(order.slice(0, 2), ['set true', 'open']);
  } finally {
    view.dispose();
    for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  }
});

test('the first GPU start is made once, out of sight, while the window is idle, and only for the GPU renderer', () => {
  const idle = [], appended = [];
  const saved = Object.fromEntries(['document', 'requestIdleCallback'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const element = () => ({ style: {}, setAttribute() {}, remove() { appended.splice(appended.indexOf(this), 1); } });
  Object.assign(globalThis, { requestIdleCallback: callback => idle.push(callback),
    document: { documentElement: { dataset: {} }, createElement: element, body: { appendChild: child => { appended.push(child); return child; } } } });
  try {
    const dom = fakes().renderer;
    dom.setTerminalRenderer('dom'); dom.warmGpuRenderer(); idle.shift()();
    assert.equal(appended.length, 0, 'nothing for the DOM renderer');
    const { renderer, log } = fakes();
    renderer.warmGpuRenderer(); renderer.warmGpuRenderer();
    assert.equal(idle.length, 1, 'once');
    idle.shift()();
    assert.equal(appended.length, 1);
    assert.match(appended[0].style.cssText, /left:-10000px.*visibility:hidden/);
    assert.equal(log.domBuilt, 0, 'opened on the GPU');
    idle.shift()();
    assert.equal(appended.length, 0, 'removed in the next idle moment');
  } finally {
    for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  }
});

// xterm's width cache as far as measuring goes: a write into the document makes the next width read lay the window out.
function widthCache({ shown = true } = {}) {
  const page = { layouts: 0, dirty: false };
  class HTMLElement {
    constructor() { this.text = ''; this.children = []; }
    set textContent(text) { this.text = text; page.dirty = true; }
    get textContent() { return this.text; }
    get offsetWidth() { if (page.dirty) { page.layouts++; page.dirty = false; } return shown ? this.text.length * 8 : 0; }
    cloneNode() { return new HTMLElement(); }
    append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.remove = () => { this.children.splice(this.children.indexOf(node), 1); page.dirty = true; }; page.dirty = true; }
  }
  class WidthCache {
    constructor() { this._flat = new Float32Array(256).fill(-9999); this._container = new HTMLElement(); this._measureElements = [new HTMLElement()]; }
    get(letter) { const code = letter.charCodeAt(0); if (this._flat[code] !== -9999) return this._flat[code]; const width = this._measure(letter, 0); if (width > 0) this._flat[code] = width; return width; }
    _measure(letter, variant) { const element = this._measureElements[variant]; element.textContent = letter.repeat(32); return element.offsetWidth / 32; }
  }
  const cache = new WidthCache();
  const terminal = { _core: { _renderService: { _renderer: { value: { _widthCache: cache } } } } };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  globalThis.HTMLElement = HTMLElement;
  const { measureLettersTogether } = rendererLoader()('src/features/terminal/terminal-measure.ts');
  measureLettersTogether(terminal);
  const restore = () => { if (saved) Object.defineProperty(globalThis, 'HTMLElement', saved); else delete globalThis.HTMLElement; };
  return { cache, page, restore };
}

test('the DOM renderer measures a new prompt’s letters in two layouts, not one per letter, with the widths xterm would find', () => {
  const { cache, page, restore } = widthCache();
  try {
    for (const letter of 'PS C:\\Users\\agentrix> ') assert.equal(cache.get(letter), 8);
    assert.equal(page.layouts, 2);
    assert.ok([...cache._flat.slice(32, 127)].every(width => width === 8), 'every printable ASCII letter is known');
    assert.equal(cache._container.children.length, 0, 'the extra spans are gone');
  } finally { restore(); }
});

test('off screen a letter measures 0 and nothing else is measured', () => {
  const { cache, page, restore } = widthCache({ shown: false });
  try {
    assert.equal(cache.get('A'), 0);
    assert.equal(cache.get('B'), 0);
    assert.equal(page.layouts, 2);
    assert.ok([...cache._flat.slice(32, 127)].every(width => width === -9999));
  } finally { restore(); }
});
