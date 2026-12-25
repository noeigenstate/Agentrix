const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shouldStickToBottom, countNewEntries, scrollToLatest, seeEntries, scrollKey } = require('../src/features/reading/useStickToBottom.ts');
const { hookHarness } = require('./helpers/hook-harness.cjs');

const metrics = (scrollTop, scrollHeight = 1000, clientHeight = 200) => ({ scrollTop, scrollHeight, clientHeight });
// An element of this tag: closest() finds it in a selector list that names the tag.
const element = tag => ({ closest: selector => selector.split(', ').includes(tag) ? {} : null });

// A conversation of 40 entries in a view that counts the layout read right after a write in the same frame (back), its bounds read (bounds) and every
// height read (heights).
function follow(t) {
  const handlers = {}, frames = new Map(), box = { top: 0, height: 1000, client: 200 }, reads = { back: 0, bounds: 0 };
  let frame = 0, resize, wrote = false, heights = 0, above = 0;
  const read = key => { if (wrote) reads.back++; return box[key]; };
  const node = {
    get scrollTop() { return read('top'); }, get scrollHeight() { heights++; return read('height'); }, get clientHeight() { return read('client'); }, offsetWidth: 200, clientWidth: 200,
    scrollTo({ top, behavior }) { wrote = true; if (behavior !== 'smooth') box.top = Math.max(0, Math.min(top, box.height - box.client)); },
    getBoundingClientRect() { reads.bounds++; return { right: 200 }; },
    addEventListener(name, handler) { handlers[name] = handler; }, removeEventListener() {},
  };
  const globals = { requestAnimationFrame: callback => { frames.set(++frame, callback); return frame; }, cancelAnimationFrame: id => frames.delete(id),
    ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} disconnect() {} },
    window: { addEventListener(name, handler) { handlers[name] = handler; }, removeEventListener() {} } };
  const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  const h = hookHarness('src/features/reading/useStickToBottom.ts'), list = Array.from({ length: 40 }, (_, index) => ({ id: String(index) }));
  const container = { current: node }, last = { isConnected: true, getBoundingClientRect: () => ({ top: above + 700 - box.top }) },
    content = { current: { contains: () => true, querySelectorAll: () => [last] } };
  t.after(() => {
    h.dispose();
    for (const [key, descriptor] of Object.entries(saved)) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  });
  // to: the reader's scroll, with the wheel where it has a direction (deltaY).
  // page: an earlier page lands above the last message, the view kept in place under the reader, with live text below it.
  return { box, node, handlers, reads, heights: () => heights, frames, dispose: h.dispose,
    render: (conversation = 'session', entries = list) => h.render('useStickToBottom', container, content, entries, conversation).result,
    to: (top, deltaY) => { if (deltaY) handlers.wheel({ deltaY }); box.top = top; handlers.scroll(); },
    page: (height, live) => { above += height; box.height += height + live; box.top += height; handlers.scroll(); handlers.scrollend(); },
    grow: height => { box.height = height; resize(); },
    resize: () => resize(), frame: () => { const due = [...frames.values()]; frames.clear(); for (const callback of due) callback(); wrote = false; } };
}

test('a user scrolling upward beyond 40px releases the bottom', () => {
  assert.equal(shouldStickToBottom(true, metrics(700), metrics(800), false, true), false);
});

test('a user gesture with no upward movement cannot unstick', () => {
  assert.equal(shouldStickToBottom(true, metrics(500), metrics(500), false, true), true);
  assert.equal(shouldStickToBottom(true, metrics(600), metrics(500), false, true), true);
});

test('a user within the inclusive 40px threshold remains stuck', () => {
  assert.equal(shouldStickToBottom(true, metrics(760), metrics(800), false, true), true);
  assert.equal(shouldStickToBottom(true, metrics(759), metrics(800), false, true), false);
});

test('scrolling back near the bottom re-sticks', () => {
  assert.equal(shouldStickToBottom(false, metrics(760), metrics(500), false, true), true);
});

test('scrolling down while still far from the bottom preserves reading position', () => {
  assert.equal(shouldStickToBottom(false, metrics(700), metrics(500), false, true), false);
});

test('our write in the same frame cannot release the bottom', () => {
  assert.equal(shouldStickToBottom(true, metrics(500), metrics(800), true, true), true);
});

test('the scroll events of our own write keep the end followed wherever they are read', () => {
  for (const top of [100, 200, 400, 600, 750, 800]) {
    assert.equal(shouldStickToBottom(true, metrics(top), metrics(100), true, false), true);
  }
});

test('content growth without user input stays stuck', () => {
  assert.equal(shouldStickToBottom(true, metrics(800, 1400), metrics(800), false, false), true);
});

test('a view that grew or content that shrank explains an upward move as large as itself, not as a gesture', () => {
  assert.equal(shouldStickToBottom(true, metrics(600, 1000, 300), metrics(700), false, true), true);
  assert.equal(shouldStickToBottom(true, metrics(500, 800), metrics(700), false, true), true);
});

test('content shrinking in the frame the reader scrolls up far does not swallow their move', () => {
  assert.equal(shouldStickToBottom(true, metrics(700, 1950, 500), metrics(900, 2000, 500), false, true), false);
});

test('a button or a link keeps its own keys and the paging keys still scroll from it; a field keeps every key', () => {
  const key = (name, tag, extra) => scrollKey({ key: name, target: element(tag), ...extra });
  assert.deepEqual(['PageUp', 'PageDown', 'Home', 'End', ' ', 'Enter', 'ArrowUp'].map(name => key(name, 'button')), ['up', 'down', 'up', 'down', null, null, null]);
  assert.deepEqual([key('End', 'a'), key('PageUp', 'textarea'), key('ArrowUp', 'div'), key(' ', 'div', { shiftKey: true }), key('PageUp', 'div', { ctrlKey: true })],
    ['down', null, 'up', 'up', null]);
});

test('PageUp from a focused button is the reader scrolling: content growing after it does not pull them back', t => {
  const h = follow(t);
  h.render(); h.frame();
  h.handlers.keydown({ key: 'PageUp', target: element('button') }); h.box.top = 600; h.handlers.scroll();
  assert.equal(h.render().stuck, false);
  h.box.height = 1400; h.resize();
  assert.equal(h.box.top, 600);
});

test('the app going to an earlier message is no pull back to the end: not as the glide ends, nor as content grows; a message by the end keeps following it', t => {
  const h = follow(t);
  h.render(); h.frame();
  h.handlers['agentrix-jump']({}); h.handlers.scroll();
  h.box.height = 1100; h.resize(); h.frame();
  assert.equal(h.box.top, 900, 'nothing moved: the end is still followed');
  h.handlers['agentrix-jump']({}); h.box.top = 870; h.handlers.scroll(); h.box.top = 100; h.handlers.scroll(); h.handlers.scrollend();
  assert.equal(h.box.top, 100, 'the glide ended on the message');
  h.box.height = 1400; h.resize(); h.frame();
  assert.equal(h.box.top, 100, 'what arrives below leaves the reader there');
  assert.equal(h.render().stuck, false, 'and the way back to the end is offered');
});

test('a jump to the end reads the layout before writing it, never right after; a click in the content reads none', t => {
  const h = follow(t), view = h.render(); h.frame(); h.reads.back = 0;
  h.box.height = 1400; h.resize(); h.frame();
  h.box.top = 200; view.toBottom(); h.frame();
  h.handlers.wheel({ deltaY: -10 });
  h.handlers.pointerdown({ target: {}, clientX: 190 });
  assert.deepEqual(h.reads, { back: 0, bounds: 0 });
});

test('back at the end in the frame the view was held is told; a scroll of our own in that frame, or one before the hold, takes nobody back', t => {
  const h = follow(t);
  h.render().holdPosition(); h.to(800); h.frame();
  assert.equal(h.render().stuck, false, 'our own scroll');
  h.to(300, -5); h.frame(); h.to(800, 5); h.render().holdPosition(); h.frame();
  assert.equal(h.render().stuck, false, 'the hold came last');
  h.to(300, -5); h.frame();
  h.render().holdPosition(); h.to(800, 5); h.handlers.scrollend(); h.frame();
  assert.equal(h.render().stuck, true);
  h.grow(1400); assert.equal(h.box.top, 1200);
});

test('the end reached before more was written is followed, whichever way the reader came and however much was written', async t => {
  const entries = Array.from({ length: 41 }, (_, index) => ({ id: String(index) })), text = { target: {}, clientX: 50, button: 0 };
  const ways = { wheel: h => h.to(800, 5), key: h => { h.handlers.keydown({ key: 'End', target: element('div') }); h.to(800); },
    touch: h => { h.handlers.touchstart({ touches: [{ clientY: 300 }] }); h.handlers.touchmove({ touches: [{ clientY: 100 }] }); h.handlers.touchend(); h.to(800); },
    'the scrollbar, let go before its last scroll is told': h => { h.handlers.pointerdown({ target: h.node, clientX: 195 }); h.handlers.pointerup(); h.to(800); },
    'a selection, let go after more was written': h => { h.handlers.pointerdown(text); h.to(800); } };
  for (const [way, go] of Object.entries(ways)) for (const [from, height] of [[300, 1060], [700, 1100], [300, 1500]]) await t.test(`${way}, ${from} to ${height}`, t => {
    const h = follow(t); h.render(); h.frame(); h.to(from, -5); h.handlers.scrollend(); h.frame();
    go(h); h.handlers.scrollend(); h.grow(height); h.handlers.pointerup(); h.render('session', entries); h.frame();
    const { stuck, unseen } = h.render('session', entries);
    assert.deepEqual([stuck, unseen, h.box.top], [true, 0, height - 200]);
  });
});

test('an earlier page that keeps the reader’s place is no return, wherever it leaves the view and whatever was written with it', async t => {
  for (const live of [0, 1, 20, 60, 400]) for (const page of [770, 800]) await t.test(`${page} above, ${live} written`, t => {
    const h = follow(t); h.render(); h.frame(); h.to(0, -5); h.handlers.scrollend(); h.frame();
    h.handlers.wheel({ deltaY: 5 }); h.page(page, live); h.frame(); h.resize();
    assert.deepEqual([h.render().stuck, h.box.top], [false, page]);
    h.to(800 + page + live, 5); h.handlers.scrollend(); h.frame(); assert.equal(h.render().stuck, true, 'their own way back is one');
  });
});

test('what is unfolded right after coming back to the end stays in view, whether or not the frame of that return was drawn', async t => {
  const button = { isConnected: true, closest: () => button, getBoundingClientRect: () => ({ top: 0 }) };
  for (const between of [false, true]) for (const told of [false, true]) await t.test(`drawn ${between}, pressed before the scroll is told ${told}`, t => {
    const h = follow(t); h.render(); h.frame(); h.to(300, -5); h.handlers.scrollend(); h.frame();
    const unfold = () => { h.handlers.click({ target: button }); h.box.height = 1200; };
    if (told) unfold();
    h.to(800, 5); h.handlers.scrollend(); if (between && !told) h.frame();
    if (!told) unfold();
    h.frame(); h.resize(); h.frame();
    assert.deepEqual([h.render().stuck, h.box.top], [false, 800]);
  });
});

test('a reader who has left the end has no height read by a scroll event, only once in its frame', t => {
  const h = follow(t);
  h.render(); h.frame(); h.to(500, -5);
  const before = h.heights();
  for (const top of [450, 400, 420]) h.to(top, 5);
  assert.equal(h.heights(), before); h.frame(); assert.equal(h.heights(), before + 1);
});

test('a fold’s frame ends with its conversation: after a switch it changes nothing there, and after the view is gone none is left', t => {
  const h = follow(t), button = { isConnected: true, closest: () => button, getBoundingClientRect: () => ({ top: 0 }) };
  h.render('a'); h.frame();
  h.handlers.click({ target: button }); h.render('b'); h.box.top = 500; h.frame();
  assert.equal(h.render('b').stuck, true);
  h.handlers.click({ target: button }); h.dispose();
  assert.equal(h.frames.size, 0);
});

test('selecting upward scrolls as the reader: a few pixels let go, also while a reply is written, and the end is looked for once the button is let go', t => {
  const h = follow(t);
  h.render(); h.frame(); h.grow(1100);
  h.handlers.pointerdown({ target: {}, clientX: 50, button: 0 });
  h.to(900); assert.equal(h.render().stuck, true, 'our own pin during the press');
  h.to(890); h.handlers.scrollend(); h.grow(1200); h.frame();
  assert.deepEqual([h.render().stuck, h.box.top], [false, 890]);
  h.to(400); h.handlers.scrollend(); h.handlers.pointerup(); h.frame(); h.grow(1300);
  assert.deepEqual([h.render().stuck, h.box.top], [false, 400]);
  h.handlers.pointerdown({ target: {}, clientX: 50, button: 0 }); h.to(1090); h.handlers.scrollend(); h.handlers.pointerup(); h.frame();
  assert.deepEqual([h.render().stuck, h.box.top], [true, 1100], 'selected down to the end');
});

test('near the end, however long the thumb, a finger or the text is held, the end of the scroll takes the view the rest of the way', async t => {
  const holds = { thumb: h => h.handlers.pointerdown({ target: h.node, clientX: 195 }), finger: h => h.handlers.touchstart({ touches: [{ clientY: 300 }] }),
    text: h => h.handlers.pointerdown({ target: {}, clientX: 50, button: 0 }) };
  for (const [name, hold] of Object.entries(holds)) await t.test(name, t => {
    const h = follow(t); h.render(); h.frame(); h.to(300, -5); h.handlers.scrollend(); h.frame();
    hold(h); h.to(780); h.frame(); h.frame();
    assert.equal(h.box.top, 780, 'the scroll may still go on');
    h.handlers.pointerup(); h.handlers.touchend(); h.handlers.scrollend(); assert.equal(h.box.top, 800);
  });
});

test('a few pixels up from a view held at the end stay the reader’s', t => {
  const h = follow(t);
  h.render().holdPosition(); h.frame(); h.to(790, -5); h.handlers.scrollend(); h.frame(); h.grow(1100);
  assert.deepEqual([h.render().stuck, h.box.top], [false, 790]);
});

test('a scroll still going on at a switch is not the next conversation’s: the end of its own pin reads no height', t => {
  const h = follow(t);
  h.render('a'); h.frame(); h.to(300, -5); h.render('b'); h.frame();
  const before = h.heights();
  h.handlers.scrollend(); assert.equal(h.heights(), before);
});

test('scrolling up while a reply is being written releases the bottom in the same frame', () => {
  assert.equal(shouldStickToBottom(true, metrics(700, 1060), metrics(800), false, true), false);
  assert.equal(shouldStickToBottom(true, metrics(700, 1060), metrics(800), false, false), true);
});

test('an unexplained upward scroll cannot release the bottom', () => {
  assert.equal(shouldStickToBottom(true, metrics(500), metrics(800), false, false), true);
});

test('non-overflowing content and bottom overscroll count as at the bottom', () => {
  assert.equal(shouldStickToBottom(false, metrics(0, 100, 200), metrics(0), false, true), true);
  assert.equal(shouldStickToBottom(false, metrics(801), metrics(700), false, true), true);
});

test('replacing or streaming an existing entry does not count a new message', () => {
  assert.equal(countNewEntries(new Set(['a', 'b']), [{ id: 'a', text: 'updated' }, { id: 'b', done: true }]), 0);
});

test('new message count includes arrivals in a rolling list with unchanged length', () => {
  assert.equal(countNewEntries(new Set(['a', 'b', 'c']), [{ id: 'b' }, { id: 'c' }, { id: 'd' }]), 1);
});

test('message count includes multiple new IDs and ignores removals', () => {
  assert.equal(countNewEntries(new Set(['a', 'b']), [{ id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]), 3);
  assert.equal(countNewEntries(new Set(['a', 'b']), [{ id: 'b' }]), 0);
});

test('opening, resizing and following new entries use an explicit instant jump', () => {
  const writes = [], node = { scrollHeight: 1400, scrollTo: options => writes.push(options) };
  scrollToLatest(node);
  node.scrollHeight = 1800; scrollToLatest(node);
  assert.deepEqual(writes, [{ top: 1400, behavior: 'instant' }, { top: 1800, behavior: 'instant' }]);
});

test('only the last entry’s words changing keeps the seen ids without a lookup; a page, an entry added or gone and one replaced are read whole', () => {
  // A set that counts the ids looked up in it.
  class Counted extends Set { has(id) { this.lookups = (this.lookups ?? 0) + 1; return super.has(id); } }
  const list = Array.from({ length: 1000 }, (_, index) => ({ id: `e${index}`, text: 'words' }));
  const seen = new Counted(list.map(entry => entry.id)), streamed = [...list.slice(0, -1), { id: 'e999', text: 'more words' }];
  assert.equal(seeEntries(seen, streamed, list), seen);
  assert.equal(seen.lookups, undefined, 'the same ids in the same places: nothing is looked up');
  const page = [{ id: 'old' }, ...streamed], added = [...streamed, { id: 'new' }], gone = streamed.slice(1);
  const swapped = streamed.map((entry, index) => index === 500 ? { id: 'x' } : entry);
  for (const [next, label] of [[page, 'an earlier page'], [added, 'a new entry'], [gone, 'an entry gone'], [swapped, 'one replaced in the middle']]) {
    const ids = seeEntries(new Counted(seen), next, streamed);
    assert.deepEqual([ids.size, next.every(entry => ids.has(entry.id))], [next.length, true], label);
  }
});

test('a protected prepend preserves the released follow state', () => {
  assert.equal(shouldStickToBottom(false, metrics(1800, 2200), metrics(600), true, false), false);
});
