const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { blocks } = require('../src/features/reading/useVisibleTail.ts');
const entries = count => Array.from({ length: count }, (_, index) => ({ id: String(index), role: 'assistant', at: 0 }));

function scrollHarness(t) {
  const handlers = {}, writes = [], frames = new Map(); let frame = 0, resize;
  const node = {
    scrollTop: 0, scrollHeight: 1000, clientHeight: 200,
    scrollTo(options) { writes.push(options); if (options.behavior !== 'smooth') this.scrollTop = Math.max(0, Math.min(options.top, this.scrollHeight - this.clientHeight)); },
    addEventListener(name, handler) { handlers[name] = handler; }, removeEventListener() {},
  };
  const globals = {
    requestAnimationFrame: callback => { frames.set(++frame, callback); return frame; },
    cancelAnimationFrame: id => frames.delete(id),
    ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
  };
  const descriptors = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  const harness = hookHarness('src/features/reading/useStickToBottom.ts');
  t.after(() => {
    harness.dispose();
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });
  const container = { current: node }, content = { current: {} };
  return {
    node, writes, handlers, container,
    render: (list, key = 'terminal:session') => harness.render('useStickToBottom', container, content, list, key),
    resize: () => resize(),
    frame: () => { for (const callback of frames.values()) callback(); frames.clear(); },
  };
}

test('the first nonempty layout pins instantly and becomes ready before paint', t => {
  const h = scrollHarness(t), empty = [];
  assert.equal(h.render(empty).result.ready, false);
  h.node.scrollHeight = 2000;
  const frame = h.render(entries(40));
  assert.equal(frame.renders[0].ready, false, 'list begins hidden');
  assert.equal(frame.result.ready, true, 'layout update reveals it before paint');
  assert.equal(h.node.scrollTop, 1800);
  assert.ok(h.writes.every(write => write.behavior === 'instant'));
});

test('switching terminal or session resets readiness, follow state and unseen IDs', t => {
  const h = scrollHarness(t), list = entries(40);
  h.render(list); h.frame();
  h.handlers.wheel({ deltaY: -1 }); h.node.scrollTop = 100; h.handlers.scroll();
  assert.equal(h.render([...list, { id: 'new' }]).result.unseen, 1);
  for (const key of ['second:session', 'second:new-session']) {
    h.node.scrollTop = 0;
    const frame = h.render(list, key);
    assert.equal(frame.renders[0].ready, false);
    assert.deepEqual([frame.result.stuck, frame.result.unseen, frame.result.ready], [true, 0, true]);
    assert.equal(h.node.scrollTop, 800);
  }
});

test('stuck streaming and resize pin instantly; a scrolled-up reader stays and counts only new IDs', t => {
  const h = scrollHarness(t), list = entries(40);
  h.render(list); h.frame();
  h.node.scrollHeight = 1200; h.resize();
  assert.equal(h.node.scrollTop, 1000); h.frame();
  h.node.scrollHeight = 1400; h.render([...list, { id: 'new' }]);
  assert.equal(h.node.scrollTop, 1000, 'a new entry measures nothing itself: its growth is pinned when the content resizes, before paint');
  h.resize(); assert.equal(h.node.scrollTop, 1200); h.frame();
  h.handlers.wheel({ deltaY: -20 }); h.node.scrollTop = 300; h.handlers.scroll();
  const count = h.writes.length;
  h.node.scrollHeight = 1600;
  assert.equal(h.render([...list, { id: 'new' }, { id: 'newer' }]).result.unseen, 1);
  h.resize(); assert.equal(h.node.scrollTop, 300); assert.equal(h.writes.length, count);
  assert.equal(h.render([...list, { id: 'new', text: 'updated' }, { id: 'newer' }]).result.unseen, 1);
});

test('prepending a history page keeps the new-message count at zero while live arrivals still count', t => {
  const h = scrollHarness(t), list = entries(80);
  h.render(list); h.frame();
  h.handlers.wheel({ deltaY: -20 }); h.node.scrollTop = 300; h.handlers.scroll();
  const older = Array.from({ length: 40 }, (_, n) => ({ id: `old-${n}` }));
  assert.equal(h.render([...older, ...list]).result.unseen, 0);
  assert.equal(h.render([...older, ...list, { id: 'new-live-message' }]).result.unseen, 1);
});

test('a live reply arriving before the unchanged pending card counts once; prepends and prompt receipts do not', t => {
  const h = scrollHarness(t), list = [...entries(2), { id: 'pending:echo' }];
  h.render(list); h.frame(); h.handlers.wheel({ deltaY: -20 }); h.node.scrollTop = 300; h.handlers.scroll();
  assert.equal(h.render([...entries(2), { id: 'new' }, { id: 'pending:echo' }]).result.unseen, 1);
  assert.equal(h.render([{ id: 'old' }, ...entries(2), { id: 'new' }, { id: 'pending:echo' }]).result.unseen, 1);
});

test('automatic content growth interrupts a smooth latest-button jump with an instant pin', t => {
  const h = scrollHarness(t), list = entries(40);
  const initial = h.render(list).result; h.frame();
  h.node.scrollTop = 200; initial.toBottom('smooth');
  assert.equal(h.writes.at(-1).behavior, 'smooth');
  h.node.scrollHeight = 1500; h.resize();
  assert.equal(h.writes.at(-1).behavior, 'instant');
  assert.equal(h.node.scrollTop, 1300);
  h.node.scrollTop = 0; initial.toBottom();
  assert.equal(h.writes.at(-1).behavior, 'instant', 'sending a prompt does not animate');
});

test('earlier-page layout compensates scroll height and anchors streamed arrivals', t => {
  const harness = hookHarness('src/features/reading/useVisibleTail.ts'); t.after(() => harness.dispose());
  let held = 0;
  const node = { scrollTop: 230, scrollHeight: 1000, scrollTo(options) { assert.equal(options.behavior, 'instant'); this.scrollTop = options.top; } };
  const container = { current: node }, list = blocks(entries(100));
  const render = (grouped, key = 'first', stuck = false) => harness.render('useVisibleTail', grouped, key, container, stuck, () => held++).result;
  const initial = render(list, 'first', true);
  assert.equal(initial.visible.length, 16); initial.showEarlier(); node.scrollHeight = 1800;
  const earlier = render(list);
  assert.equal(held, 1); assert.equal(earlier.visible.length, 28); assert.equal(earlier.earlier, 72);
  assert.equal(node.scrollTop, 1030);
  const streaming = render(blocks(entries(102)));
  assert.equal(streaming.visible[0].entry.id, '72'); assert.equal(streaming.visible.length, 30);
  assert.equal(node.scrollTop, 1030);
  assert.equal(render(list, 'second', true).visible.length, 16, 'another session starts with the opening window');
});

test('a paged prepend waits for its asynchronous entries and compensates once they commit', async t => {
  const harness = hookHarness('src/features/reading/useVisibleTail.ts'); t.after(() => harness.dispose());
  let complete, held = 0, asked = 0;
  const node = { scrollTop: 150, scrollHeight: 1000, scrollTo(options) { this.scrollTop = options.top; } };
  const container = { current: node }, list = blocks(entries(10));
  const remote = { hasEarlier: true, loading: false, loadEarlier: () => { asked++; return new Promise(resolve => { complete = resolve; }); } };
  const render = (grouped = list, options = remote) => harness.render('useVisibleTail', grouped, 'session', container, false, () => held++, options).result;
  const initial = render(); assert.equal(initial.visible.length, 10); assert.equal(initial.earlier, 0); assert.equal(initial.hasEarlier, true);
  const loading = initial.showEarlier(); render(list, { ...remote, loading: true });
  assert.equal(node.scrollTop, 150); assert.equal(asked, 1);
  complete(true); await loading; node.scrollHeight = 1600;
  const prepended = blocks([...Array.from({ length: 40 }, (_, n) => ({ id: `old${n}`, role: 'assistant', at: 0 })), ...entries(10)]);
  const shown = render(prepended);
  assert.equal(shown.visible.length, 22, 'a page of the older entries joins the window'); assert.equal(shown.visible[0].entry.id, 'old28');
  assert.equal(node.scrollTop, 750); assert.equal(held, 1);
  render(prepended); assert.equal(node.scrollTop, 750);
});

test('a window grown past 16 at the end keeps its size while the remote page loads, fails, or lands after a new message', async t => {
  const harness = hookHarness('src/features/reading/useVisibleTail.ts'); t.after(() => harness.dispose());
  const pending = [], node = { scrollTop: 150, scrollHeight: 1000, scrollTo(options) { this.scrollTop = options.top; } };
  const remote = { hasEarlier: true, loading: false, loadEarlier: () => new Promise(resolve => pending.push(resolve)) };
  const render = (grouped, stuck = false, options = remote) => harness.render('useVisibleTail', grouped, 'session', { current: node }, stuck, () => {}, options).result;
  render(blocks(entries(16)), true);
  for (let count = 17; count <= 40; count++) render(blocks(entries(count)), true);
  const failing = render(blocks(entries(40))).showEarlier();
  assert.deepEqual([render(blocks(entries(40)), false, { ...remote, loading: true }).visible.length, pending.length], [40, 1], 'loading keeps the window');
  pending[0](false); await failing;
  assert.equal(render(blocks(entries(40))).visible.length, 40, 'a failed page leaves the window as it was');
  const loading = render(blocks(entries(40))).showEarlier();
  assert.equal(render(blocks(entries(41)), false, { ...remote, loading: true }).visible.length, 41);
  pending[1](true); await loading;
  const older = Array.from({ length: 40 }, (_, n) => ({ id: `old${n}`, role: 'assistant', at: 0 }));
  const shown = render(blocks([...older, ...entries(41)]));
  assert.deepEqual([shown.visible.length, shown.visible[0].entry.id], [53, 'old28'], 'the page grows from the window drawn last');
});

test('back at the end, a window grown past 120 messages shrinks to the opening one', async t => {
  const harness = hookHarness('src/features/reading/useVisibleTail.ts'); t.after(() => harness.dispose());
  const node = { scrollTop: 150, scrollHeight: 1000, scrollTo(options) { this.scrollTop = options.top; } }, list = blocks(entries(300));
  const render = stuck => harness.render('useVisibleTail', list, 'session', { current: node }, stuck, () => {}).result;
  for (let page = 0; page < 9; page++) await render(false).showEarlier();
  assert.equal(render(false).visible.length, 124);
  assert.equal(render(true).visible.length, 16, 'at the end the long window goes');
  for (let page = 0; page < 2; page++) await render(false).showEarlier();
  assert.equal(render(true).visible.length, 40, 'a window under the limit stays as the owner left it');
});

test('following the end, each new message joins below a steady window: nothing above is unmounted until it passes 120, then it shrinks once', t => {
  const harness = hookHarness('src/features/reading/useVisibleTail.ts'); t.after(() => harness.dispose());
  const node = { scrollTop: 0, scrollHeight: 1000, scrollTo() {} };
  const render = (count, key = 'session') => harness.render('useVisibleTail', blocks(entries(count)), key, { current: node }, true, () => {}).result;
  assert.equal(render(100).visible[0].entry.id, '84');
  for (let count = 101; count <= 204; count++) assert.equal(render(count).visible[0].entry.id, '84', `message ${count} takes out nothing above`);
  const compacted = render(205);
  assert.deepEqual([compacted.visible.length, compacted.visible[0].entry.id], [16, '189'], 'past the high-water mark it goes back to the opening window');
  assert.equal(render(206).visible[0].entry.id, '189', 'and from there holds still again');
  assert.equal(render(206, 'other').visible.length, 16, 'another conversation opens with its own window');
});

test('the top of the window draws what is held here before it asks the remote source', async t => {
  const harness = hookHarness('src/features/reading/useVisibleTail.ts'); t.after(() => harness.dispose());
  let asked = 0;
  const node = { scrollTop: 150, scrollHeight: 1000, scrollTo(options) { this.scrollTop = options.top; } };
  const remote = { hasEarlier: true, loading: false, loadEarlier: async () => { asked++; return true; } };
  const render = () => harness.render('useVisibleTail', blocks(entries(30)), 'session', { current: node }, false, () => {}, remote).result;
  const first = render(); assert.equal(first.earlier, 14);
  await first.showEarlier();
  const second = render(); assert.deepEqual([second.earlier, second.visible.length, asked], [2, 28, 0], 'a page of the held entries first');
  await second.showEarlier();
  const third = render(); assert.deepEqual([third.earlier, asked], [0, 0], 'the last held entries');
  await third.showEarlier(); assert.equal(asked, 1, 'then the remote source');
});

test('returning to the bottom releases the prepend ResizeObserver before later image or Markdown growth', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let active = false, resize, position = 300;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  globalThis.ResizeObserver = class { constructor(callback) { resize = callback; } observe() { active = true; } disconnect() { active = false; } };
  const h = hookHarness('src/features/reading/useVisibleTail.ts');
  t.after(() => { h.dispose(); if (previous) Object.defineProperty(globalThis, 'ResizeObserver', previous); else delete globalThis.ResizeObserver; });
  const anchor = { isConnected: true, getBoundingClientRect: () => ({ top: position - node.scrollTop, bottom: position - node.scrollTop + 30 }) };
  const node = { scrollTop: 150, scrollHeight: 1000, firstElementChild: {}, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [anchor],
    scrollTo({ top }) { this.scrollTop = top; }, addEventListener() {}, removeEventListener() {} };
  const container = { current: node }, list = blocks(entries(100));
  const render = stuck => h.render('useVisibleTail', list, 'session', container, stuck, () => {}).result;
  render(false).showEarlier(); position += 600; node.scrollHeight += 600; render(false);
  assert.equal(node.scrollTop, 750); assert.equal(active, true);
  node.scrollTop = 1400; render(true); assert.equal(active, false);
  position += 100; node.scrollHeight += 100; if (active) resize();
  assert.equal(node.scrollTop, 1400, 'the old anchor cannot drag a latest-button or composer jump back');
});

function prependHarness(t) {
  const observers = { ResizeObserver: new Set(), MutationObserver: new Set() }, handlers = new Map();
  const descriptors = Object.fromEntries(Object.keys(observers).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, active] of Object.entries(observers)) globalThis[key] = class {
    constructor(callback) { this.callback = callback; }
    observe() { active.add(this); }
    disconnect() { active.delete(this); }
  };
  let position = 300;
  const anchor = { isConnected: true, getBoundingClientRect: () => ({ top: position - node.scrollTop, bottom: position - node.scrollTop + 30 }) };
  const node = {
    scrollTop: 150, scrollHeight: 1000, firstElementChild: {}, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [anchor],
    scrollTo({ top, behavior }) { assert.equal(behavior, 'instant'); this.scrollTop = top; },
    addEventListener(event, callback) { handlers.set(event, callback); },
    removeEventListener(event, callback) { if (handlers.get(event) === callback) handlers.delete(event); },
  };
  const h = hookHarness('src/features/reading/useVisibleTail.ts'), container = { current: node }, list = blocks(entries(100));
  const render = (grouped = list, key = 'session', stuck = false, remote) => h.render('useVisibleTail', grouped, key, container, stuck, () => {}, remote).result;
  t.after(() => {
    h.dispose();
    assert.equal(observers.ResizeObserver.size + observers.MutationObserver.size, 0, 'unmount disconnects both observers');
    assert.equal(handlers.size, 0, 'unmount releases input listeners');
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });
  return {
    node, render, handlers, observers,
    y: () => anchor.getBoundingClientRect().top,
    grow(amount, total = amount) { position += amount; node.scrollHeight += total; },
    notify(key) { for (const observer of observers[key]) observer.callback(); },
  };
}

test('prepend and subsequent React commits compensate in layout before paint, even with unchanged total height', t => {
  const h = prependHarness(t), before = h.y();
  h.render().showEarlier(); h.grow(600); h.render();
  assert.equal(h.y(), before, 'the prepend is compensated before any observer delivery or animation frame');
  h.grow(460, 0); h.render();
  assert.equal(h.y(), before, 'a later commit must retain the anchor without waiting for total-height notification');
});

test('child Markdown mutations and late image or file-card sizes compensate before the next paint until released', t => {
  const h = prependHarness(t), before = h.y();
  h.render().showEarlier(); h.grow(600); h.render();
  assert.ok(h.observers.MutationObserver.size, 'child-only commits need a pre-paint mutation checkpoint');
  h.grow(-460, 0); h.notify('MutationObserver');
  assert.equal(h.y(), before, 'Markdown can move the anchor without resizing the entire content');
  h.grow(240); h.notify('ResizeObserver');
  assert.equal(h.y(), before, 'intrinsic image or file-card growth is compensated in the resize delivery');
  h.handlers.get('wheel')();
  const released = h.node.scrollTop;
  h.grow(300); h.notify('MutationObserver'); h.notify('ResizeObserver'); h.render();
  assert.equal(h.node.scrollTop, released, 'user input releases observers and later layout compensation');
});

test('after a page lands, a commit registers only the entries it adds above the anchor, never the whole conversation again', t => {
  const watched = [], previous = { resize: globalThis.ResizeObserver, mutation: globalThis.MutationObserver };
  let mutated;
  globalThis.ResizeObserver = class { observe(target) { watched.push(target); } disconnect() {} };
  globalThis.MutationObserver = class { constructor(callback) { mutated = callback; } observe() {} disconnect() {} };
  // An entry above the view ends above its top; the anchor is the first one that does not.
  const entry = (name, position) => ({ name, nodeType: 1, matches: () => true, querySelectorAll: () => [], getBoundingClientRect: () => ({ top: -20, bottom: -1 }),
    compareDocumentPosition: other => other.position < position ? 2 : 4, position });
  const anchor = { ...entry('anchor', 10), isConnected: true, getBoundingClientRect: () => ({ top: 0, bottom: 30 }) };
  let queries = 0;
  const node = { name: 'scroll', scrollTop: 150, scrollHeight: 1000, firstElementChild: { name: 'content' }, getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => { queries++; return [entry('above', 9), anchor, entry('below', 11)]; },
    scrollTo({ top }) { this.scrollTop = top; }, addEventListener() {}, removeEventListener() {} };
  const h = hookHarness('src/features/reading/useVisibleTail.ts');
  t.after(() => { h.dispose(); globalThis.ResizeObserver = previous.resize; globalThis.MutationObserver = previous.mutation; });
  h.render('useVisibleTail', blocks(entries(100)), 'session', { current: node }, false, () => {}).result.showEarlier();
  assert.deepEqual(watched.map(target => target.name), ['content', 'above', 'anchor', 'scroll'], 'the content, the prefix up to the anchor and the view, once');
  const wrapper = { nodeType: 1, matches: () => false, querySelectorAll: () => [entry('new above', 1), entry('new below', 20)] };
  mutated([{ addedNodes: [wrapper, { nodeType: 3 }] }, { addedNodes: [] }]);
  mutated([{ addedNodes: [] }]);
  assert.equal(queries, 2, 'the conversation is searched once to find the anchor and once to watch its prefix, and never per commit');
  assert.deepEqual(watched.slice(4).map(target => target.name), ['new above'], 'a commit adds only what landed above the anchor');
});

test('a completed prepend releases the commit observer after the layout settles and keeps the resize observer for late pictures', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = prependHarness(t);
  h.render().showEarlier(); h.grow(250); h.render();
  assert.equal(h.observers.ResizeObserver.size + h.observers.MutationObserver.size, 2);
  t.mock.timers.runAll();
  assert.equal(h.observers.MutationObserver.size, 0, 'commits are watched only until the page settles');
  assert.equal(h.observers.ResizeObserver.size, 1, 'a picture or diagram drawn late is still compensated');
  const top = h.node.scrollTop;
  h.grow(250); h.render();
  assert.equal(h.node.scrollTop, top);
});

test('a user gesture during an asynchronous prepend releases its pending anchor before the page commits', async t => {
  const h = prependHarness(t);
  let finish;
  const remote = { hasEarlier: true, loading: false, loadEarlier: () => new Promise(resolve => { finish = resolve; }) };
  const loading = h.render(blocks(entries(10)), 'session', false, remote).showEarlier();
  assert.ok(h.handlers.has('wheel'), 'input can release the anchor while IPC is pending');
  h.handlers.get('wheel')();
  h.node.scrollTop = 200; h.grow(600); finish(true); await loading;
  h.render(blocks(entries(140)), 'session', false, remote);
  assert.equal(h.node.scrollTop, 200);
});

test('a failed page releases only its own anchor after switching away and back', async t => {
  const h = prependHarness(t), pending = [];
  const remote = { hasEarlier: true, loading: false, loadEarlier: () => new Promise(resolve => pending.push(resolve)) };
  const old = h.render(blocks(entries(10)), 'session', false, remote).showEarlier();
  h.render(undefined, 'other');
  const latest = h.render(blocks(entries(10)), 'session', false, remote).showEarlier();
  const before = h.y(); pending[0](false); await old;
  assert.ok(h.handlers.has('wheel'), 'the new anchor keeps its own release listener');
  h.grow(600); pending[1](true); await latest; h.render(blocks(entries(140)), 'session', false, remote);
  assert.equal(h.y(), before, 'the old IPC failure cannot release the newer anchor');
});
