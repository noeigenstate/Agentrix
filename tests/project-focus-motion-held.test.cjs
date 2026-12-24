// While a card flies or is dragged, only the turns in sight are laid out; the others, and the cards that come back, follow a few in each frame.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const HELD = 'src/shared/held-turns.ts';

// The display: tick() draws one frame.
function display(t) {
  let frames = new Map(), next = 0;
  stubGlobals(t, { requestAnimationFrame: run => { frames.set(++next, run); return next; }, cancelAnimationFrame: id => frames.delete(id) });
  return { tick() { const due = frames; frames = new Map(); for (const run of due.values()) run(); }, get waiting() { return frames.size; } };
}
const turn = (elements, messages = []) => ({ dataset: {}, getElementsByTagName: () => ({ length: elements }), querySelectorAll: () => messages });
const conversation = (turns, shown = true) => ({ turns, checkVisibility: () => shown, querySelectorAll: () => turns });
const shellOf = (...conversations) => ({ dataset: {}, querySelectorAll: selector => (selector === '.reading-content' ? conversations
  : selector === '.reading-scroll' ? [] : conversations.flatMap(each => each.turns).filter(each => 'turnSettled' in each.dataset)) });
const settled = turns => turns.map(each => 'turnSettled' in each.dataset);

test('turns stay held until the last moving card has landed, then settle by their load, and no mark is left', t => {
  const screen = display(t), { holdTurns } = rendererLoader()(HELD);
  const message = turn(290), turns = [turn(300, [message]), message, turn(40), turn(40)], hidden = [turn(10)];
  const shell = shellOf(conversation(turns), conversation(hidden, false));
  const first = holdTurns(shell), second = holdTurns(shell);
  first(); first();
  assert.equal(screen.waiting, 0, 'one card still moves, and letting go twice counts once');
  second(); screen.tick();
  assert.deepEqual(settled(turns), [false, false, false, false], 'the frame that shows the landed card has work of its own');
  screen.tick();
  assert.deepEqual(settled(turns), [true, true, false, false], 'a turn’s load leaves out its message, which settles on its own');
  assert.equal('turnsHeld' in shell.dataset, true);
  screen.tick();
  assert.deepEqual([settled([...turns, ...hidden]).some(Boolean), 'turnsHeld' in shell.dataset, screen.waiting], [false, false, 0]);
});

test('a card that moves again stops the settling and holds every turn again', t => {
  const screen = display(t), { holdTurns } = rendererLoader()(HELD);
  const turns = [turn(200), turn(200)], shell = shellOf(conversation(turns));
  holdTurns(shell)(); screen.tick(); screen.tick();
  assert.deepEqual(settled(turns), [true, false]);
  holdTurns(shell);
  assert.deepEqual([settled(turns).some(Boolean), 'turnsHeld' in shell.dataset, screen.waiting], [false, true, 0]);
});

// The overview a card goes back to: its own slot, two cards in sight and one filtered out.
function overview(log) {
  const rect = { left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 };
  const animate = name => (_frames, options) => { log.push([name, options.delay]); return { finished: new Promise(noop), cancel: () => log.push([name, 'cancel']) }; };
  const slot = (name, shown = true) => ({ name, marks: new Set(), getBoundingClientRect: () => rect, animate: animate(name),
    getClientRects() { log.push(['read', name]); return shown ? [rect] : []; },
    toggleAttribute(mark, on) { if (on) this.marks.add(mark); else this.marks.delete(mark); }, removeAttribute(mark) { this.marks.delete(mark); } });
  const slots = [slot('own'), slot('a'), slot('b'), slot('filtered', false)];
  const panel = { parentElement: slots[0], dataset: {}, getBoundingClientRect: () => rect, animate: animate('own'), style: { setProperty: noop, removeProperty: noop } };
  const shell = { dataset: {}, querySelector: selector => (selector.startsWith('[data-project-id') ? panel : null),
    querySelectorAll: selector => (selector === '.project-slot' ? slots : []) };
  return { shell, waits: () => slots.filter(each => each.marks.has('data-slot-waits')).map(each => each.name) };
}

test('going back, the other cards come in one in each frame and fade in at the same moment; a stop lets in all that still wait', t => {
  const screen = display(t), log = []; let now = 1000, view;
  stubGlobals(t, { CSS: { escape: value => value }, ResizeObserver: class { observe() {} disconnect() {} }, performance: { now: () => now },
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop }, getComputedStyle: () => ({ visibility: 'visible' }) }, () => view?.dispose());
  const page = overview(log);
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts',
    { './motion': { motionReduced: () => false, observeMotion: () => noop }, './held-turns.ts': rendererLoader()(HELD) });
  const render = () => view.render('useProjectFocusMotion', 'smooth').result;
  const step = id => { render().focus(id); log.length = 0; render(); };
  render().root.current = page.shell;
  step('p'); assert.deepEqual(page.waits(), [], 'opening leaves the other cards alone');
  step(null); assert.deepEqual(page.waits(), ['a', 'b', 'filtered']);
  screen.tick(); now += 20; screen.tick();
  assert.deepEqual(page.waits(), ['b', 'filtered']);
  now += 100; screen.tick();
  assert.deepEqual(log.filter(([name, delay]) => 'ab'.includes(name) && typeof delay === 'number'), [['a', 40], ['b', 0]], 'due 60 ms after the click');
  step('p'); assert.deepEqual(page.waits(), []);
  step(null); step('p');
  assert.deepEqual([page.waits(), 'turnsHeld' in page.shell.dataset], [[], true], 'stopped before any came in, and the flight back holds the turns itself');
});

test('what the side panes of an opening project hold waits until the card is on its way, and every landing lets go of the mark', t => {
  const screen = display(t); let view;
  stubGlobals(t, { CSS: { escape: value => value }, ResizeObserver: class { observe() {} disconnect() {} },
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop }, getComputedStyle: () => ({ visibility: 'visible' }) }, () => view?.dispose());
  const { shell } = overview([]);
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts',
    { './motion': { motionReduced: () => false, observeMotion: () => noop }, './held-turns.ts': rendererLoader()(HELD) });
  const render = () => view.render('useProjectFocusMotion', 'smooth').result;
  const marks = () => [shell.dataset.focusMotion, 'panesIn' in shell.dataset];
  render().root.current = shell;
  render().focus('p'); render(); screen.tick();
  assert.deepEqual(marks(), ['opening', false], 'not in the frame the flight starts in');
  screen.tick(); assert.deepEqual(marks(), ['opening', true]);
  render().focus(null); render(); screen.tick(); screen.tick();
  assert.deepEqual(marks(), ['closing', false]);
  assertRule(readCss('src/features/workspace/workspace.css'),
    '.app-shell[data-focus-motion="opening"]:not([data-panes-in]) :is(.focus-sidebar, .activity-pane)', { 'content-visibility': 'hidden' });
});

test('held turns keep their height, and a drag changes no inherited property of what lies in the cards', () => {
  const css = readCss('src/features/workspace/workspace.css');
  assertRule(css, ':is(.reading-step, .reading-turn-message)', { 'contain-intrinsic-block-size': 'auto 240px' });
  assertRule(css, '.app-shell[data-turns-held] :is(.reading-step, .reading-turn-message):not([data-turn-settled])', { 'content-visibility': 'auto' });
  assertRule(css, '.project-slot[data-slot-waits]', { 'content-visibility': 'hidden' });
  // Inherited, each restyled all 3,440 elements of the overview as a card was picked up and let go.
  assertRule(css, '.project-slot, .terminal-slot', { cursor: 'auto' });
  assertRule(css, '.panel-terminal-area, .terminal-split-body', { 'pointer-events': 'auto' });
  assert.deepEqual(css.blocks.flatMap(block => block.selectors).filter(selector => /\.drag-source\s+\*/.test(selector)), []);
});
