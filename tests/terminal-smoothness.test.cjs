const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The renderer module on stand-ins for xterm and its WebGL addon; every terminal is open already.
function renderers(t) {
  const noop = () => {}, timers = new Map(), clock = { now: 0 };
  let next = 0;
  class Terminal { constructor() { this.options = {}; this.element = {}; this.renderer = 'dom'; } loadAddon(addon) { addon.terminal = this; this.addon = addon; this.renderer = 'gpu'; } }
  class WebglAddon { onContextLoss(lost) { this.lost = lost; } dispose() { this.terminal.renderer = 'dom'; } }
  const clear = id => timers.delete(id);
  stubGlobals(t, { window: { setTimeout: run => { timers.set(++next, run); return next; } }, clearTimeout: clear });
  t.mock.method(Date, 'now', () => clock.now);
  const { gpuRenderer } = rendererLoader({ '@xterm/xterm': { Terminal }, '@xterm/addon-webgl': { WebglAddon }, './terminal-font': {}, './terminal-theme': {},
    './terminal-selection': { keepDomSelectionCleared: noop, keepPausedScroll: noop }, './terminal-contrast': { keepTerminalContrast: noop },
    './terminal-measure': { measureLettersTogether: noop } })('src/features/terminal/terminal-renderer.ts');
  const open = () => { const terminal = new Terminal(), gpu = gpuRenderer(terminal); gpu.set(true); return { terminal, gpu }; };
  // The driver takes the context, and the retry's wait passes.
  const lose = terminal => { terminal.addon.lost(); for (const [id, run] of [...timers]) { timers.delete(id); run(); } };
  return { open, lose, clock };
}
const drawn = list => list.map(({ terminal }) => terminal.renderer);

test('a terminal comes back to the GPU after each wake from sleep, however many; a context lost over and over is given up', t => {
  const { open, lose, clock } = renderers(t), { terminal } = open();
  for (let wake = 0; wake < 10; wake++) { clock.now += 3_600_000; lose(terminal); assert.equal(terminal.renderer, 'gpu', `after wake ${wake + 1}`); }
  for (let loss = 0; loss < 4; loss++) lose(terminal);
  assert.equal(terminal.renderer, 'dom');
});

test('a terminal over the GPU limit takes the place of one that closes; switched to the compatible renderer none does', async t => {
  const { open } = renderers(t), list = Array.from({ length: 14 }, open);
  assert.deepEqual(drawn(list).slice(11), ['gpu', 'dom', 'dom']);
  list[0].gpu.dispose(); await null;
  assert.deepEqual(drawn(list).slice(11), ['gpu', 'gpu', 'dom'], 'the one that has waited longest');
  list[13].gpu.dispose(); list[1].gpu.dispose(); await null;
  assert.equal(list[13].terminal.renderer, 'dom', 'a closed one waits no more');
  for (const { gpu } of list) gpu.set(false);
  await null;
  assert.ok(drawn(list).every(renderer => renderer === 'dom'));
});
