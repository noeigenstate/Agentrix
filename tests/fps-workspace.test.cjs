// What a drag, a landing card and the pointer cost: a frame only when something moved, the slots measured once, nothing restyled that did not change.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

// Two cards side by side in an area that scrolls by `room`; reads counts every size asked of the area, the grid and the slots.
function drag(t, room = 0) {
  const on = {}, page = { reads: 0, frames: [], writes: [], top: 0, end: Infinity, watched: [], view: rect(0, 0, 812, 300) };
  let hold, view, clock = 0;
  const host = { addEventListener: (type, run) => { on[type] = run; }, removeEventListener: type => { delete on[type]; } };
  const measured = box => ({ getBoundingClientRect: () => { page.reads++; return typeof box === 'function' ? box() : box; }, getClientRects: () => { page.reads++; return [box]; } });
  const animate = () => ({ finished: new Promise(noop), cancel: noop });
  const panel = { dataset: { projectId: 'a' }, style: { setProperty: noop }, getBoundingClientRect: () => rect(0, 0, 400, 300), animate };
  const slots = ['a', 'b'].map((id, index) => ({ ...measured(rect(index * 412, 0, 400, 300)), animate, dataset: { projectSlot: id },
    offsetLeft: index * 412, offsetTop: 0, offsetWidth: 400, offsetHeight: 300 }));
  const area = { ...measured(() => page.view), scrollHeight: 300 + room, clientHeight: 300,
    get scrollTop() { return page.top; }, set scrollTop(value) { page.writes.push(value); page.top = Math.min(value, page.end); } };
  const grid = { ...measured(rect(0, 0, 812, 300)), ...host, closest: () => area, querySelectorAll: () => slots, setPointerCapture: noop, hasPointerCapture: () => false };
  const above = {}; grid.parentElement = area; area.children = [above, grid];
  class ResizeObserver { constructor(run) { page.sized = run; } observe(node) { page.watched.push(node); } disconnect() {} }
  stubGlobals(t, { ResizeObserver, window: { ...host, setTimeout: run => { hold = run; }, clearTimeout: noop, getSelection: () => null }, document: host,
    getComputedStyle: () => ({ transform: 'none' }), requestAnimationFrame: run => page.frames.push(run), cancelAnimationFrame: noop }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectReorder.ts', {
    './motion': { motionReduced: () => false, observeMotion: () => noop }, 'react-dom': { flushSync: run => run() }, './held-turns.ts': { holdTurns: () => noop } });
  const render = () => view.render('useProjectReorder', true, '', ['a', 'b'], async () => {}).result;
  const at = (x, y) => ({ pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y, preventDefault: noop });
  render().onPointerDown({ ...at(100, 150), currentTarget: grid, target: { closest: selector => (selector === '.panel-header' ? { closest: () => panel } : null) } });
  hold(); render();
  return Object.assign(page, { area, grid, above, slots, on, render, move: (x, y) => on.pointermove(at(x, y)),
    frame(elapsed = 4) { clock += elapsed; const due = page.frames.splice(0); due.forEach(run => run(clock)); } });
}

test('a still pointer asks for no frames, a moved one reads two boxes, and the slots are measured again only after their layout changed', t => {
  const page = drag(t);
  page.frame(); assert.equal(page.frames.length, 0, 'lifted and still');
  page.reads = 0;
  for (let x = 110; x < 160; x += 10) { page.move(x, 150); page.move(x + 1, 150); assert.equal(page.frames.length, 1, 'one frame for all that moved before it'); page.frame(); }
  assert.deepEqual([page.reads, page.frames.length], [10, 0], 'the area and the grid, once in each of the five frames');
  page.reads = 0; page.on.resize(); page.frame(); assert.ok(page.reads > 2, 'a window of another size');
  page.move(500, 150); page.frame(); assert.deepEqual(page.render().order, ['b', 'a']);
  page.reads = 0; page.render(); page.move(505, 150); page.frame(); assert.ok(page.reads > 2, 'cards in another order');
  page.reads = 0; page.move(510, 150); page.frame(); assert.equal(page.reads, 2);
});

test('the edge scrolls at the screen’s own rate from its first frame on, and an area at its end is not written to', t => {
  const page = drag(t, 500);
  page.move(100, 290); page.frame(); assert.deepEqual(page.writes, [], 'no time has passed: nothing to scroll');
  page.frame(4); page.frame(4);
  assert.deepEqual(page.writes.map(value => +value.toFixed(2)), [2.88, 5.76], '720 px a second at 250 Hz, with no 60 Hz step ahead of it');
  page.move(100, 150); page.frame(); page.frame(); assert.equal(page.frames.length, 0, 'away from the edge it rests');
  page.writes.length = 0; page.top = 0; page.move(100, 10); page.frame();
  assert.deepEqual([page.writes, page.frames.length], [[], 0], 'nothing above');
  page.top = 500; page.move(100, 290); page.frame();
  assert.deepEqual([page.writes, page.frames.length], [[], 0], 'nothing below');
  page.on.scroll({ target: { contains: () => false } }); assert.equal(page.frames.length, 0, 'a conversation that follows its words moves no card');
  page.on.scroll({ target: { contains: node => node === page.grid } }); assert.equal(page.frames.length, 1);
});

test('the edge scrolls to the very end, rests where a write moves nothing, and never writes less than a pixel', t => {
  const page = drag(t, 500);
  page.end = 500; page.top = 499; page.move(100, 290); page.frame(); page.frame(4);
  assert.equal(page.top, 500, 'the last pixel as well'); page.frame(); page.frame(); assert.equal(page.frames.length, 0);
  // The browser gives the heights rounded: the true end can lie short of them.
  page.move(100, 150); page.frame(); page.end = 499.6; page.top = 499.6; page.writes.length = 0;
  page.move(100, 290); page.frame(); page.frame(4); page.frame(4);
  assert.deepEqual([page.writes.length, page.frames.length], [1, 0]);
  page.move(101, 290); page.frame(); assert.deepEqual([page.writes.length, page.frames.length], [1, 0], 'nor asked again there');
  page.move(100, 150); page.frame(); page.top = 0; page.writes.length = 0;
  page.move(100, 290); page.frame(); page.frame(.5); assert.deepEqual(page.writes, [], 'the browser would round it away');
  page.frame(3.5); assert.equal(+page.top.toFixed(2), 2.88, 'the time is not lost');
});

test('an area scrolled back by hand to where the last write set out from goes on scrolling at its edge', t => {
  const page = drag(t, 500), told = () => page.on.scroll({ target: { contains: node => node === page.grid } });
  page.move(100, 290); page.frame(); page.frame(4); assert.equal(page.writes.length, 1); told();
  page.top = 0; told(); page.frame(4);
  assert.deepEqual([page.writes.length, page.frames.length], [2, 1]);
});

test('what the grid’s place hangs on is watched, and a size told of asks for a frame only where the place is another', t => {
  const page = drag(t);
  assert.deepEqual(new Set(page.watched), new Set([page.area, page.above, page.grid, ...page.slots]));
  const added = { ...page.slots[1], getClientRects: () => [] }; page.slots.push(added); page.render(); page.render();
  assert.deepEqual([page.watched.length, page.watched.at(-1)], [6, added], 'a slot that comes during the drag too, each once');
  page.frame(); page.sized(); assert.equal(page.frames.length, 0, 'what the browser tells once of all it begins to watch');
  page.view = rect(0, 0, 812, 200); page.sized(); assert.equal(page.frames.length, 1);
  page.reads = 0; page.frame(); assert.equal(page.reads, 0, 'measured once, as it was told of');
});

test('what settles after a card has landed is looked for once, in the frame that settles the first', t => {
  let frames = [], asked = 0;
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop });
  const tick = () => { const due = frames; frames = []; due.forEach(run => run()); };
  const turns = Array.from({ length: 3 }, () => ({ dataset: {}, getElementsByTagName: () => ({ length: 500 }), querySelectorAll: () => [] }));
  const conversation = { checkVisibility: () => { asked++; return true; }, querySelectorAll: () => turns };
  const shell = { dataset: {}, querySelectorAll: selector => (selector === '.reading-content' ? [conversation] : turns.filter(turn => 'turnSettled' in turn.dataset)) };
  rendererLoader()('src/shared/held-turns.ts').holdTurns(shell)();
  tick(); assert.equal(asked, 0, 'not in the click or the landing, nor in the frame that shows it');
  while (frames.length) tick();
  assert.deepEqual([asked, 'turnsHeld' in shell.dataset], [1, false]);
});

test('the pointer coming into the window or over a reply restyles neither the whole page nor the reply', () => {
  assertRule(readCss('src/shared/styles/styles.css'), 'html:root, :root .reading-markdown', { '--scroll-use': '0' });
});

test('turns that could not be held or settled are let go: no error leaves them out of sight', t => {
  let frames = [], fails = true;
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop });
  const tick = () => { const due = frames; frames = []; due.forEach(run => run()); };
  const conversation = { checkVisibility: () => { if (fails) throw new Error('gone'); return true; }, querySelectorAll: () => [] };
  const shell = { dataset: {}, querySelectorAll: selector => (selector === '.reading-content' ? [conversation] : []) };
  const { holdTurns } = rendererLoader()('src/shared/held-turns.ts'), held = () => 'turnsHeld' in shell.dataset;
  holdTurns(shell)(); tick(); assert.throws(tick, /gone/); assert.equal(held(), false, 'settling failed');
  fails = false; assert.throws(() => holdTurns(null));
  holdTurns(shell)(); tick(); tick(); assert.equal(held(), false, 'a hold that failed counts for nothing');
});
