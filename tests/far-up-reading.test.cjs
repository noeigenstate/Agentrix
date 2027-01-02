// Reading far up in a long conversation: the turns far below the view are left to the browser to skip, and are back before the view gets to them. The page is stood in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { blocks } = require('../src/features/reading/useVisibleTail.ts');

// A view 500 high at the top of 30 messages drawn, each a turn 200 high, of 100 held.
function farUp(t) {
  const sizes = [], listeners = new Map(), scrolls = [];
  stubGlobals(t, { MutationObserver: undefined, ResizeObserver: class { constructor(run) { this.run = run; } observe(node) { if (node === view) sizes.push(this.run); } disconnect() {} } }, () => h.dispose());
  const turn = index => { const box = { isConnected: true, style: { contentVisibility: '' }, getBoundingClientRect: () => ({ top: index * 200 - view.scrollTop, bottom: index * 200 + 200 - view.scrollTop }) };
    return Object.assign(box, { closest: () => box, querySelectorAll: () => [] }); };
  const turns = Array.from({ length: 30 }, (_, index) => turn(index));
  const view = { scrollTop: 0, scrollHeight: 6000, clientHeight: 500, clientWidth: 700, getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500 }), querySelectorAll: () => turns,
    scrollTo({ top }) { scrolls.push(top); this.scrollTop = top; }, addEventListener: (name, run) => listeners.set(name, [...listeners.get(name) ?? [], run]), removeEventListener() {} };
  const h = hookHarness('src/features/reading/useVisibleTail.ts');
  const grouped = blocks(Array.from({ length: 100 }, (_, index) => ({ id: String(index), role: 'assistant', text: 'message', at: 0 })));
  const render = (stuck = false, conversation = 'session') => h.render('useVisibleTail', grouped, conversation, { current: view }, stuck, () => {}).result;
  return { view, render, scrolls, skipped: () => turns.flatMap(({ style }, index) => style.contentVisibility === 'auto' ? [index] : []),
    scrollTo(top) { view.scrollTop = top; for (const run of listeners.get('scroll')) run(); }, resize(width) { view.clientWidth = width; for (const run of sizes) run(); } };
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

test('as an earlier page is asked for, the turns more than two views below are skipped, but never the newest message’s', t => {
  const page = farUp(t);
  page.render(); assert.deepEqual(page.skipped(), []);
  page.render().showEarlier();
  assert.deepEqual(page.skipped(), range(8, 28));
});

test('on the way down, and in the very scroll event of a jump, the turns around the view are back; the others stay skipped, and nothing is scrolled', t => {
  const page = farUp(t);
  page.render().showEarlier(); page.scrollTo(400);
  assert.deepEqual(page.skipped(), range(10, 28));
  page.scrollTo(3600); assert.deepEqual(page.skipped(), [10, 11, 26, 27, 28], 'two views above it and two below are back');
  page.scrollTo(3000); assert.deepEqual(page.skipped(), [26, 27, 28], 'on the way up again');
  assert.deepEqual(page.scrolls, []);
});

test('at the end, at another width and in another conversation every turn is drawn again', t => {
  for (const [name, back] of [['end', page => page.render(true)], ['width', page => page.resize(900)], ['conversation', page => page.render(false, 'other')]]) {
    const page = farUp(t);
    page.render().showEarlier(); page.resize(700);
    assert.equal(page.skipped().length, 21, 'another height of the view alone changes none');
    back(page); assert.deepEqual(page.skipped(), [], name);
  }
});
