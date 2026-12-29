const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// A conversation in a view 200 high: `above` px of earlier messages, then the answer `tall` high. The project is opened (or a small card), the window seen or
// not, and the feed names the answer it ended on (data-answer) as ConversationFeed does.
function page(t) {
  const state = { above: 800, tall: 600, session: 's', opened: false, seen: true, top: 0 }, handlers = {}, watchers = new Set(), frames = [], dataset = {};
  const height = () => state.above + state.tall, clamp = top => Math.max(0, Math.min(top, height() - 200));
  const answer = { isConnected: true, dataset: {}, querySelectorAll: selector => selector === '.reading-markdown' ? [{ textContent: state.words ?? dataset.answer }] : [],
    getBoundingClientRect: () => ({ top: state.above - state.top, height: state.tall }) };
  const body = { dataset, contains: () => true, querySelectorAll: () => { answer.dataset.readingEntry = dataset.answer; return [answer]; } };
  const node = { offsetHeight: 200, clientHeight: 200, offsetWidth: 200, clientWidth: 200, children: [body], get scrollHeight() { return height(); }, get scrollTop() { return state.top; },
    scrollTo({ top }) { state.top = clamp(top); }, getBoundingClientRect: () => ({ top: 0, right: 200, height: 200 }), addEventListener: (name, run) => { handlers[name] = run; },
    removeEventListener() {}, closest: selector => selector === '.focus-mode' ? state.opened ? {} : null : selector === '[data-terminal-id]' ? { dataset: { terminalId: 't1' } } : null };
  const document = { get visibilityState() { return state.seen ? 'visible' : 'hidden'; }, addEventListener: (name, run) => { handlers[name] = run; }, removeEventListener() {} };
  const harness = hookHarness('src/features/reading/useStickToBottom.ts'), container = { current: node }, content = { current: body };
  t.after(() => harness.dispose());
  stubGlobals(t, { document, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: id => { frames[id - 1] = () => {}; }, window: { addEventListener() {}, removeEventListener() {} },
    ResizeObserver: class { constructor(run) { this.run = run; } observe() { watchers.add(this); } disconnect() { watchers.delete(this); } } });
  const frame = () => { for (const run of frames.splice(0)) run(); };
  const grow = patch => { Object.assign(state, patch); state.top = clamp(state.top); for (const { run } of [...watchers]) run(); };
  // draw: a commit, with the answer the feed names ('' while the agent works; undefined while it is out of sight).
  const draw = (id, patch = {}) => {
    const { opening, ...rest } = patch;
    Object.assign(state, rest); state.top = clamp(state.top);
    if (id === undefined) delete dataset.answer; else dataset.answer = id;
    if (opening) dataset.opening = ''; else delete dataset.opening;
    return harness.render('useStickToBottom', container, content, [{ id: 'u' }, { id: id || 'a' }], state.session).result;
  };
  const see = seen => { state.seen = seen; handlers.visibilitychange(); frame(); };
  return { state, handlers, draw, grow, frame, see, start: () => state.above - 24, end: () => height() - 200 };
}

test('an answer that ended in a small card stands at its first line in the commit that opens the project, with the way to the end offered', t => {
  const p = page(t);
  p.draw(''); p.draw('a');
  assert.equal(p.state.top, p.end(), 'a small card keeps to its end');
  const view = p.draw('a', { opened: true });
  assert.deepEqual([p.state.top, view.stuck, view.unseen], [p.start(), false, 0]);
  view.toBottom();
  assert.deepEqual([p.state.top, p.draw('a').stuck], [p.end(), true]);
  p.draw('a', { opened: false }); p.draw('a', { opened: true });
  assert.equal(p.state.top, p.end(), 'read once, it opens at the end');
});

test('the first line stays where it is as things above and below it grow, until the reader moves', t => {
  const p = page(t);
  p.draw('a', { opened: true });
  p.grow({ above: 1300 }); assert.equal(p.state.top, p.start());
  p.state.top += 300; p.frame(); assert.equal(p.state.top, p.start(), 'the room’s history added its own height a frame later');
  p.grow({ tall: 2000 }); p.frame(); assert.equal(p.state.top, p.start());
  p.handlers.wheel({ deltaY: 50 }); p.state.top += 50; p.handlers.scroll(); p.frame();
  const at = p.state.top; p.grow({ tall: 2400 }); p.frame();
  assert.equal(p.state.top, at);
});

test('an answer that ended while the window was not seen is stood at as the window shows again', t => {
  const p = page(t);
  p.draw('', { opened: true }); p.see(false); p.draw('a');
  p.see(true);
  assert.deepEqual([p.state.top, p.draw('a').stuck], [p.start(), false]);
  p.draw('a').toBottom(); p.draw(''); p.see(false); p.draw('b', { words: 'a' }); p.see(true);
  assert.equal(p.state.top, p.start(), 'another answer that ends in the same words is another answer');
});

test('an answer written in view, one that fits the view and a turn at work are followed to the end as before', t => {
  const p = page(t);
  p.draw('', { opened: true }); p.draw('a');
  assert.deepEqual([p.state.top, p.draw('a').stuck], [p.end(), true], 'ended in view');
  p.see(false); p.draw('b', { tall: 180 }); p.see(true);
  assert.deepEqual([p.state.top, p.draw('b').stuck], [p.end(), true], 'short');
  p.see(false); p.draw('', { tall: 600 }); p.see(true); p.draw('c');
  p.grow({ tall: 700 });
  assert.deepEqual([p.state.top, p.draw('c').stuck], [p.end(), true], 'still at work as the window came back');
});

test('a reader who left the end stays where they were', t => {
  const p = page(t);
  p.draw('', { opened: true }); p.frame();
  p.handlers.wheel({ deltaY: -50 }); p.state.top = 100; p.handlers.scroll(); p.frame();
  p.see(false); p.draw('a'); p.see(true);
  assert.deepEqual([p.state.top, p.draw('a').stuck], [100, false]);
});

test('records read back stand at the last answer before they are all there; one that was read before opens at the end, under another id too', t => {
  const p = page(t);
  p.draw('old', { opened: true, opening: true, words: 'old' }); assert.equal(p.state.top, p.start());
  p.draw('new', { opening: true, above: 1500, words: 'new' }); assert.equal(p.state.top, p.start());
  p.draw('new'); assert.equal(p.state.top, p.start(), 'nothing moves as the last of them is in');
  p.draw('old2', { session: 's2', opening: true, above: 800, words: 'old' }); assert.equal(p.state.top, p.start());
  p.draw('new2', { opening: true, above: 1500, words: 'new' }); p.draw('new2');
  assert.deepEqual([p.state.top, p.draw('new2').stuck], [p.end(), true]);
});
