// What terminals nobody looks at cost the window: GPU contexts, renderers built, timers and rows read, counted for 1, 4 and 8 of them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const jsx = require('react/jsx-runtime');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { tellRoom } = require('../src/features/terminal/terminal-shown.ts');
const noop = () => {};

// Terminals on a stand-in xterm whose render service pauses off screen, with the addon's context kept until it is lost, as Chromium keeps it.
function window8(t) {
  const timers = new Map(), contexts = new Set(), log = { domBuilt: 0, draws: [], weights: 0 };
  let next = 0;
  const clear = id => { timers.delete(id); };
  stubGlobals(t, { window: { setTimeout: (run, ms) => { timers.set(++next, { run, ms }); return next; } }, clearTimeout: clear });
  class Terminal {
    constructor() {
      let weight; const willOpen = new Set();
      this.options = { get fontWeight() { return weight; }, set fontWeight(value) { if (value !== weight) { weight = value; log.weights++; } } };
      this.renderer = null;
      this._core = { onWillOpen: listener => { willOpen.add(listener); return { dispose: () => willOpen.delete(listener) }; }, willOpen };
    }
    open() {
      const terminal = this;
      this.element = {};
      this._core._renderService = { _isPaused: false, _handleIntersectionChange(entry) {
        this._isPaused = !entry.isIntersecting;
        if (entry.isIntersecting) log.draws.push(terminal.renderer);
      } };
      for (const listener of [...this._core.willOpen]) listener();
      if (!this.renderer) { this.renderer = 'dom'; log.domBuilt++; }
    }
    loadAddon(addon) { addon.terminal = this; this.addon = addon; this.renderer = 'gpu'; contexts.add(addon); }
    dispose() { this.closed = true; this.addon?.dispose(); }
    // The pane finds its room gone; shown again, xterm hears of it first.
    on(shown) { this.covered(!shown); tellRoom(this, shown); }
    covered(hidden) { this._core._renderService._handleIntersectionChange({ isIntersecting: !hidden }); }
  }
  class WebglAddon {
    constructor() { this._renderer = { _gl: { getExtension: name => name === 'WEBGL_lose_context' ? { loseContext: () => contexts.delete(this) } : null } }; }
    onContextLoss(lost) { this.lost = lost; }
    dispose() { if (!this.gone && !this.terminal.closed) { this.terminal.renderer = 'dom'; log.domBuilt++; } this.gone = true; }
  }
  const { gpuRenderer, setTerminalWeight } = rendererLoader({ '@xterm/xterm': { Terminal }, '@xterm/addon-webgl': { WebglAddon },
    './terminal-font': {}, './terminal-theme': {}, './terminal-selection': { keepDomSelectionCleared: noop, keepPausedScroll: noop },
    './terminal-measure': { measureLettersTogether: noop } })('src/features/terminal/terminal-renderer.ts');
  const open = async (shown, chosen = true) => {
    const terminal = new Terminal(); setTerminalWeight(terminal, 400);
    const gpu = gpuRenderer(terminal, shown); gpu.set(chosen); terminal.open();
    await null; gpu.set(chosen); terminal.on(shown); // the pane's own effect sets it once more
    return { terminal, gpu };
  };
  const pass = () => { for (const [id, { run }] of [...timers]) { timers.delete(id); run(); } };
  return { open, pass, timers, contexts, log };
}

test('only terminals with room hold a GPU context, with 1, 4 and 8 of them, and one shown again has it before xterm draws', async t => {
  for (const count of [1, 4, 8]) {
    const { open, pass, timers, contexts, log } = window8(t), list = [];
    for (let i = 0; i < count; i++) list.push(await open(false));
    assert.deepEqual([contexts.size, timers.size], [0, 0], `${count} opened hidden hold nothing and wait for nothing`);
    log.weights = 0;
    list.forEach(({ terminal }) => terminal.on(true));
    assert.deepEqual([contexts.size, log.draws], [count, Array(count).fill('gpu')], 'the first draw is the GPU renderer’s');
    // A quick look elsewhere keeps them.
    const addons = [...contexts];
    list.forEach(({ terminal }) => { terminal.on(false); terminal.on(true); });
    assert.deepEqual([[...contexts], timers.size], [addons, 0]);
    list.forEach(({ terminal }) => terminal.on(false));
    assert.deepEqual([...timers.values()].map(({ ms }) => ms), Array(count).fill(120_000), 'each is given back two minutes after it was hidden');
    pass();
    assert.deepEqual([contexts.size, timers.size], [0, 0], `${count} hidden for a while hold nothing`);
    log.draws.length = 0;
    list.forEach(({ terminal }) => terminal.on(true));
    assert.deepEqual([contexts.size, log.draws, log.weights], [count, Array(count).fill('gpu'), 0], 'shown again at the same weight');
  }
});

test('a covered terminal keeps its context, since it can still be fitted; a pane fitted before xterm sees it shown has the GPU renderer first', async t => {
  const { open, timers, contexts } = window8(t), { terminal } = await open(true);
  terminal.covered(true);
  assert.deepEqual([contexts.size, timers.size], [1, 0]);
  const hidden = (await open(false)).terminal;
  tellRoom(hidden, true);
  assert.equal(hidden.renderer, 'gpu');
});

test('a terminal that closes ends its GPU context at once and builds no other renderer', async t => {
  const { open, contexts, log } = window8(t);
  for (let i = 0; i < 20; i++) { const { terminal, gpu } = await open(true); terminal.dispose(); gpu.dispose(); }
  assert.deepEqual([contexts.size, log.domBuilt], [0, 0]);
});

test('a terminal hidden for a while leaves its place to one on screen, and the compatible renderer gets its own weight back', async t => {
  const { open, pass, contexts } = window8(t), list = [];
  for (let i = 0; i < 13; i++) list.push(await open(true));
  assert.equal(list[12].terminal.renderer, 'dom');
  list[0].terminal.on(false); pass(); await null;
  assert.deepEqual([list[12].terminal.renderer, contexts.size, list[0].terminal.options.fontWeight], ['gpu', 12, 350]);
  list[0].gpu.set(false); list[0].terminal.on(true);
  assert.deepEqual([list[0].terminal.renderer, list[0].terminal.options.fontWeight], ['dom', 400]);
  // No place is left for this one: it draws with the DOM renderer, at that renderer's weight.
  list[0].gpu.set(true);
  assert.deepEqual([list[0].terminal.renderer, list[0].terminal.options.fontWeight], ['dom', 400]);
});

test('output to a hidden terminal is not read for marks and sets no timer; shown again it is read once, before xterm draws', t => {
  const timers = [], order = [], buffer = { type: 'normal', viewportY: 0, getNullCell: noop, getLine: () => { order.push('read'); } };
  let parsed;
  stubGlobals(t, { window: { setTimeout: run => timers.push(run) }, clearTimeout: () => { timers.length = 0; } });
  const service = { _isPaused: false, _handleIntersectionChange: ({ isIntersecting }) => { if (isIntersecting) order.push('draw'); } };
  const terminal = { rows: 1, cols: 1, buffer: { active: buffer }, _core: { _renderService: service }, onScroll: () => ({ dispose: noop }),
    onResize: () => ({ dispose: noop }), onWriteParsed: run => { parsed = run; return { dispose: noop }; } };
  const styling = require('../src/features/terminal/terminal-styling.ts').styleTerminal(terminal);
  service._handleIntersectionChange({ isIntersecting: false });
  timers.splice(0).forEach(run => run()); // set as it opened
  for (let i = 0; i < 100; i++) { parsed(); timers.splice(0).forEach(run => run()); assert.equal(timers.length, 0); }
  assert.deepEqual(order, []);
  service._handleIntersectionChange({ isIntersecting: true });
  assert.deepEqual(order, ['read', 'draw']);
  service._handleIntersectionChange({ isIntersecting: false }); service._handleIntersectionChange({ isIntersecting: true });
  assert.deepEqual(order, ['read', 'draw', 'draw'], 'nothing came: nothing is read');
  styling.dispose();
});

test('a project tells each pane whether it is on screen as it opens', t => {
  stubGlobals(t, { window: { agentrix: {} }, ResizeObserver: class { observe() {} disconnect() {} } });
  const TerminalPane = noop, terminal = (id, more) => ({ id, title: id, sessionId: `s-${id}`, status: 'shell', ...more });
  const bodies = [], empty = () => null;
  const view = hookHarness('src/features/terminal/ProjectTerminals.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (type?.name === 'WithHandoff') bodies.push(props); return jsx.jsx(type, props); },
      jsxs: (type, props) => jsx.jsxs(type, props) },
    './i18n': { t: text => text }, '@phosphor-icons/react': new Proxy({}, { get: () => empty }),
    './TerminalPane': { TerminalPane }, './LeadStart': { LeadStart: empty }, './NativeSessionView': { NativeSessionView: empty },
    './NativePathNote': { NativePathNote: empty }, './NativeToast': { NativeToast: empty }, './draft-handoff.ts': { useHandoff: () => ({}) },
    './native-store.ts': { ensureNativeSession: noop, nativeShown: () => false, useNativeValue: () => '' },
    './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) },
  });
  const shown = props => {
    bodies.length = 0;
    const project = { id: 'p', name: 'p', kind: 'ssh', terminals: [terminal('shell'), terminal('cli', { cliActive: true }), terminal('starting', { agentStarting: true })] };
    view.render('ProjectTerminals', { project, activeId: null, fontSize: 14, setActiveId: noop, onExpand: noop, onAction: noop, onError: noop, onOpenLink: noop, ...props });
    return bodies.slice(-3).map(({ children }) => [children({}).props.children].flat(2).find(node => node?.type === TerminalPane).props.shown);
  };
  assert.deepEqual(shown({ focused: false }), [false, true, true]);
  assert.deepEqual(shown({ focused: true }), [true, true, true]);
  assert.deepEqual(shown({ focused: false, visible: false }), [false, false, false]);
  view.dispose();
});
