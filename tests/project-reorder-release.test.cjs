const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const original = ['a', 'b', 'c', 'd', 'e', 'f'];
const reordered = ['b', 'c', 'a', 'd', 'e', 'f'];

// Execute the real hook and its registered handlers. Only its host (hooks, DOM rectangles,
// event delivery and animation clock) is simulated; insertion and finish logic come from source.
function fixture(t, initial = reordered, { deferCommit = false, refuseCapture = false, moveBefore = true, failCommit = false, hidden = [] } = {}) {
  let workspace = [...initial], hook, cursor = 0, sequence = 0, effects = [], clock = 0, reduced = false, motionChange;
  let styleWrites = 0, held = 0, flushes = 0, context = '';
  const values = [], dependencies = [], frames = new Map(), timers = new Map(), animations = [];
  const commits = [], pendingCommits = [], captured = new Set(), observers = new Set();
  const host = () => {
    const listeners = new Map();
    return {
      addEventListener(type, callback) { listeners.set(type, [...(listeners.get(type) || []), callback]); },
      removeEventListener(type, callback) { listeners.set(type, (listeners.get(type) || []).filter(fn => fn !== callback)); },
      handlers(type) { return [...(listeners.get(type) || [])]; },
      dispatch(type, event = {}) { for (const fn of this.handlers(type)) fn(pointer(event)); render(); },
    };
  };
  const pointer = overrides => ({ pointerId: 1, preventDefault() {}, stopPropagation() {}, ...overrides });
  const rect = (left, top, width = 400, height = 280) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const order = () => hook?.order || workspace;
  // How the page lies: the grid's columns and corner, the area's box and the slots that are not shown.
  const page = { columns: 3, top: 50, view: rect(20, 40, 1244, 592), hidden: new Set(hidden) };
  const placeOf = id => order().filter(each => !page.hidden.has(each)).indexOf(id);
  const animate = (keyframes, options) => {
    let finish;
    const animation = { keyframes, options, playState: 'running', finished: new Promise(resolve => { finish = resolve; }),
      finish() { this.playState = 'finished'; finish(); }, cancel() { this.canceled = true; this.playState = 'idle'; finish(); } };
    animations.push(animation);
    return animation;
  };
  const slots = Object.fromEntries(initial.map(id => [id, {
    dataset: { projectSlot: id },
    get offsetLeft() { return placeOf(id) % page.columns * 412; },
    get offsetTop() { return Math.floor(placeOf(id) / page.columns) * 292; },
    offsetWidth: 400, offsetHeight: 280,
    getBoundingClientRect() { return rect(30 + this.offsetLeft, page.top + this.offsetTop); },
    getClientRects() { return page.hidden.has(id) ? [] : [this.getBoundingClientRect()]; }, animate,
  }]));
  const panels = Object.fromEntries(initial.map(id => [id, {
    dataset: { projectId: id }, style: { setProperty() { styleWrites++; } },
    getBoundingClientRect: () => slots[id].getBoundingClientRect(), animate,
  }]));
  const area = { scrollTop: 0, getBoundingClientRect: () => page.view };
  // As in the browser: insertBefore and appendChild take a child out and put it in again, which drops its scroll position; moveBefore keeps it.
  const put = (node, before) => {
    const children = grid.children.filter(child => child !== node);
    children.splice(before ? children.indexOf(before) : children.length, 0, node); grid.children = children; node.parentNode = grid;
  };
  const inserting = {
    insertBefore(node, before) { put(node, before); node.scrollTop = 0; return node; },
    appendChild(node) { return this.insertBefore(node, null); },
    ...moveBefore && { moveBefore(node, before) { if (node.parentNode !== this) throw new Error('moveBefore takes only a child already in the page'); put(node, before); } },
  };
  const grid = { ...host(), __proto__: inserting, scrollLeft: 0, scrollTop: 0, children: Object.values(slots),
    closest: () => area, querySelectorAll: () => order().map(id => slots[id]),
    parentElement: area, getBoundingClientRect: () => rect(30, page.top, 1224, 572),
    setPointerCapture: id => { if (refuseCapture) throw new Error('NotFoundError'); captured.add(id); }, hasPointerCapture: id => captured.has(id), releasePointerCapture: id => captured.delete(id),
  };
  area.children = [grid];
  const document = host();
  const window = { ...host(), getSelection: () => ({ removeAllRanges() {} }),
    setTimeout(fn) { const id = ++sequence; timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
  };
  const same = (a, b) => a && a.length === b.length && a.every((value, index) => value === b[index]);
  const effect = (fn, deps) => {
    const index = cursor++;
    if (!same(dependencies[index], deps)) { dependencies[index] = deps; effects.push(fn); }
  };
  const react = {
    useState(initial) { const index = cursor++; if (!(index in values)) values[index] = initial; return [values[index], value => { values[index] = value; }]; },
    useRef(initial) { const index = cursor++; if (!(index in values)) values[index] = { current: initial }; return values[index]; },
    useEffect: effect, useLayoutEffect: effect,
  };
  for (const slot of grid.children) slot.parentNode = grid;
  class ResizeObserver { constructor(run) { this.run = run; observers.add(this); } observe() {} disconnect() { observers.delete(this); } }
  stubGlobals(t, { window, document, ResizeObserver, Node: { prototype: inserting }, getComputedStyle: () => ({ transform: 'none' }),
    requestAnimationFrame(fn) { const id = ++sequence; frames.set(id, fn); return id; }, cancelAnimationFrame: id => frames.delete(id),
  });
  const { useProjectReorder } = rendererLoader({
    react, 'react-dom': { flushSync(fn) { flushes++; fn(); render(); } },
    './motion': { motionReduced: () => reduced, observeMotion(fn) { motionChange = fn; return () => {}; } },
    './held-turns.ts': { holdTurns() { held++; return () => { held--; }; } },
  })('src/features/workspace/useProjectReorder.ts');
  function commit(next) {
    commits.push(Array.from(next));
    if (failCommit) throw new Error('not saved');
    const broadcast = () => { workspace = Array.from(next); render(); };
    if (!deferCommit) { broadcast(); return Promise.resolve(); }
    return new Promise(resolve => pendingCommits.push(() => { broadcast(); resolve(); }));
  }
  function render() {
    cursor = 0; effects = [];
    hook = useProjectReorder(true, context, workspace, commit);
    const pending = effects; effects = [];
    for (const fn of pending) fn();
  }
  render();
  const point = index => ({ clientX: 30 + index % 3 * 412 + 70, clientY: 50 + Math.floor(index / 3) * 292 + 70 });
  const down = (id = 'a', kind = 'name') => {
    const header = { closest: () => panels[id] };
    const target = { closest(selector) {
      if (selector === '.panel-header') return kind === 'terminal' ? null : header;
      if (selector === 'button:not(.panel-name), [role="menu"]') return kind === 'toolbar' ? {} : null;
      throw new Error(`Unexpected pick selector: ${selector}`);
    } };
    hook.onPointerDown({ ...pointer(point(order().indexOf(id))), target, currentTarget: grid, button: 0, isPrimary: true });
    render();
  };
  const activate = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } render(); };
  const frame = (elapsed = 1000 / 60) => { clock += elapsed; render(); for (const [id, fn] of [...frames]) { frames.delete(id); fn(clock); } render(); };
  const flushPromises = () => new Promise(resolve => setImmediate(resolve));
  const finishLanding = async () => { for (const animation of animations) animation.finish(); await flushPromises(); render(); };
  return {
    down, activate, frame, finishLanding, grid, slots, area, page,
    // What the browser tells of a page that lies otherwise: a size that changed, or a scroll of what holds the grid.
    sized() { for (const observer of observers) observer.run(); render(); },
    scrolledAbove() { document.dispatch('scroll', { target: { contains: node => node === grid } }); },
    // The grid's search or project changes under a drag: the hook's effect lets the drag go, and the next render shows it.
    setContext(next) { context = next; render(); render(); },
    get flushes() { return flushes; },
    // A delivered movement is observed after its display frame; queueMove models coalesced input within one frame.
    move(index, overrides) { document.dispatch('pointermove', { ...point(index), ...overrides }); frame(); },
    queueMove(index, overrides) { document.dispatch('pointermove', { ...point(index), ...overrides }); },
    release(index, overrides) { document.dispatch('pointerup', { ...point(index), ...overrides }); },
    releaseHandler: () => document.handlers('pointerup')[0],
    callRelease(fn, index, overrides) { fn(pointer({ ...point(index), ...overrides })); render(); },
    cancel(type, event) {
      if (type === 'Escape') document.dispatch('keydown', { key: 'Escape' });
      else if (type === 'blur') window.dispatch('blur');
      else if (type === 'lostpointercapture') grid.dispatch(type, event);
      else document.dispatch('pointercancel');
    },
    click(detail = 1) {
      const event = { detail, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      hook.onClickCapture(event); return event;
    },
    resolveCommit() { assert.equal(pendingCommits.length, 1); pendingCommits.shift()(); },
    get drag() { return hook.drag; }, get order() { return Array.from(order()); }, get workspace() { return [...workspace]; },
    get commits() { return commits; }, get captured() { return captured.size; },
    get held() { return held; }, get styleWrites() { return styleWrites; }, get scrollTop() { return area.scrollTop; }, get animations() { return animations; },
    motionOff() { reduced = true; motionChange(); render(); },
  };
}

test('an active release inserts at its final cell without a delivered final pointermove', async t => {
  const f = fixture(t); f.down(); f.activate();
  assert.equal(f.drag.id, 'a');
  f.release(0); f.frame();
  assert.deepEqual(f.commits, [original]);
  assert.ok(f.drag, 'the floating card remains until landing finishes');
  await f.finishLanding();
  assert.deepEqual(f.workspace, original); assert.equal(f.drag, null);
});

test('release reconciles an intermediate preview with the final cell', async t => {
  const f = fixture(t); f.down(); f.activate(); f.move(1);
  assert.deepEqual(f.order, ['b', 'a', 'c', 'd', 'e', 'f']);
  f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual(f.commits, [original]); assert.deepEqual(f.order, original);
});

test('coalesced release coordinates include the final row as well as the column', async t => {
  const f = fixture(t); f.down(); f.activate(); f.release(3); f.frame(); await f.finishLanding();
  assert.deepEqual(f.commits, [['b', 'c', 'd', 'a', 'e', 'f']]);
});

test('an active release in the source cell remains a no-op', async t => {
  const f = fixture(t); f.down(); f.activate(); f.release(2); f.frame(); await f.finishLanding();
  assert.deepEqual(f.order, reordered); assert.equal(f.commits.length, 0); assert.equal(f.drag, null);
});

test('normal delivered movement keeps the preview and commits once', async t => {
  const f = fixture(t); f.down(); f.activate(); f.move(1); f.move(0);
  assert.deepEqual(f.order, original);
  f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual(f.commits, [original]);
  assert.equal(f.click().prevented, true, 'drag consumes the following click');
  assert.equal(f.click().prevented, false, 'ordinary later clicks are not suppressed');
});

test('forward insertion, Escape and reverse release preserve the original three-gesture sequence', async t => {
  const f = fixture(t, original); f.down(); f.activate(); f.move(1); f.move(2);
  f.release(2); f.frame(); await f.finishLanding();
  assert.deepEqual(f.workspace, reordered);
  f.down(); f.activate(); f.move(1); f.cancel('Escape'); f.release(1); f.frame(); await f.finishLanding();
  assert.deepEqual(f.workspace, reordered);
  f.down(); f.activate(); f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual(f.workspace, original); assert.deepEqual(f.commits, [reordered, original]);
});

test('a wrong pointer cannot reconcile, end, or commit the active gesture', async t => {
  const f = fixture(t); f.down(); f.activate(); f.move(1);
  f.release(0, { pointerId: 2 });
  assert.deepEqual(f.order, ['b', 'a', 'c', 'd', 'e', 'f']);
  assert.equal(f.captured, 1); assert.equal(f.commits.length, 0);
  f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual(f.commits, [original]);
});

test('duplicate releases cannot change a settling draft, and stale handlers cannot change a later gesture', async t => {
  const f = fixture(t); f.down(); f.activate();
  const stale = f.releaseHandler();
  f.release(0);
  f.callRelease(stale, 2);
  assert.deepEqual(f.order, original, 'settling guards run before update');
  f.frame(); await f.finishLanding();
  f.down(); f.activate();
  f.callRelease(stale, 2);
  assert.deepEqual(f.order, original, 'ended guards protect even a later active gesture');
  assert.equal(f.drag.id, 'a'); assert.deepEqual(f.commits, [original]);
  f.cancel('Escape'); f.frame(); await f.finishLanding();
});

test('an inactive click released elsewhere does not activate, reorder or suppress the click', t => {
  const f = fixture(t); f.down(); f.release(0); f.activate(); f.frame();
  assert.equal(f.drag, null); assert.equal(f.captured, 0);
  assert.deepEqual(f.order, reordered); assert.equal(f.commits.length, 0);
  assert.equal(f.click().prevented, false);
});

test('release outside the grid cancels an intermediate insertion', async t => {
  const f = fixture(t); f.down(); f.activate(); f.move(1);
  f.release(0, { clientX: -100 }); f.frame(); await f.finishLanding();
  assert.deepEqual(f.order, reordered); assert.equal(f.commits.length, 0); assert.equal(f.drag, null);
});

for (const reason of ['Escape', 'blur', 'pointercancel', 'lostpointercapture']) {
  test(`${reason} cancels without a commit and a stale release cannot revive it`, async t => {
    const f = fixture(t); f.down(); f.activate(); f.move(1);
    const stale = f.releaseHandler();
    f.cancel(reason); f.callRelease(stale, 0); f.frame(); await f.finishLanding();
    assert.deepEqual(f.order, reordered); assert.equal(f.commits.length, 0); assert.equal(f.drag, null);
  });
}

test('clear waits for persistence as well as landing', async t => {
  const f = fixture(t, reordered, { deferCommit: true }); f.down(); f.activate(); f.release(0); f.frame();
  await f.finishLanding();
  assert.ok(f.drag); assert.deepEqual(f.workspace, reordered); assert.deepEqual(f.order, original);
  f.resolveCommit(); await f.finishLanding();
  assert.equal(f.drag, null); assert.deepEqual(f.workspace, original);
});

test('terminal and toolbar pointer interactions do not pick up project cards or suppress clicks', t => {
  for (const kind of ['terminal', 'toolbar']) {
    const f = fixture(t); f.down('a', kind); f.activate(); f.release(0);
    assert.equal(f.drag, null); assert.equal(f.captured, 0); assert.equal(f.commits.length, 0);
    assert.equal(f.click().prevented, false);
  }
});

test('pointer motion is coalesced into one transform update per display frame', t => {
  const f = fixture(t); f.down(); f.activate();
  const before = f.styleWrites;
  f.queueMove(1); f.queueMove(0); f.queueMove(1);
  assert.equal(f.styleWrites, before); assert.deepEqual(f.order, reordered);
  f.frame();
  assert.equal(f.styleWrites - before, 2);
  assert.deepEqual(f.order, ['b', 'a', 'c', 'd', 'e', 'f']);
  f.cancel('blur');
});

test('switching motion off settles an in-flight reorder and its landing without bypassing persistence', async t => {
  const f = fixture(t, reordered, { deferCommit: true }); f.down(); f.activate(); f.move(1);
  assert.ok(f.animations.some(animation => animation.playState === 'running'));
  f.release(0); f.frame(); f.motionOff();
  assert.ok(f.animations.every(animation => animation.playState !== 'running'));
  await f.finishLanding(); assert.ok(f.drag, 'persistence still owns the floating card');
  f.resolveCommit(); await f.finishLanding();
  assert.equal(f.drag, null); assert.deepEqual(f.workspace, original);
  f.motionOff(); assert.ok(f.animations.every(animation => animation.playState !== 'running'), 'cancelled landings never restart');
});

test('a press holds the conversations out of sight until the card has landed, and lets go once however the drag ends', async t => {
  const f = fixture(t);
  f.down('a', 'terminal'); assert.equal(f.held, 0, 'a press inside a terminal moves no card');
  f.down(); assert.equal(f.held, 1, 'held before the card lifts');
  f.release(2); assert.equal(f.held, 0, 'a plain click');
  for (const ending of ['Escape', 'blur', 'pointercancel', 'lostpointercapture']) {
    f.down(); f.activate(); f.move(1); f.cancel(ending); f.frame(); await f.finishLanding();
    assert.equal(f.held, 0, ending);
  }
  f.down(); f.activate(); f.release(0); f.frame();
  assert.equal(f.held, 1, 'still held while the card lands');
  await f.finishLanding(); assert.equal(f.held, 0);
});

test('the moves a drag makes keep what is scrolled in the cards, and a card new to the grid still goes in', t => {
  const f = fixture(t, original), { grid, slots } = f, { a, b, c, d, e } = slots;
  a.scrollTop = 9255; b.scrollTop = 40;
  f.down(); f.activate(); f.move(1);
  // React's two ways of moving a child: in front of another, and to the end.
  assert.equal(grid.insertBefore(a, c), a); assert.equal(grid.appendChild(b), b);
  assert.deepEqual(grid.children, [a, c, d, e, slots.f, b]);
  assert.deepEqual([a.scrollTop, b.scrollTop], [9255, 40]);
  const added = { parentNode: null }; grid.insertBefore(added, c);
  assert.equal(grid.children[1], added);
  f.cancel('blur');
});

test('edge auto-scroll has the same speed on remote and high-refresh displays', t => {
  for (const hz of [32, 60, 144]) {
    const f = fixture(t); f.down(); f.activate(); f.queueMove(2, { clientY: 630 }); f.frame();
    const before = f.scrollTop;
    for (let i = 0; i < hz; i++) f.frame(1000 / hz);
    assert.ok(Math.abs(f.scrollTop - before - 720) < 1e-8, `${hz} Hz`);
    f.cancel('blur');
  }
});

test('a capture the page refuses ends the press and lets go of the held turns', t => {
  const f = fixture(t, reordered, { refuseCapture: true }); f.down();
  assert.equal(f.held, 1, 'held from the press');
  f.activate();
  assert.deepEqual([f.held, f.drag, f.captured, f.order], [0, null, 0, reordered]);
  assert.equal(f.click().prevented, false, 'nothing was dragged, so the click is the owner’s');
  f.down(); assert.equal(f.held, 1, 'the next press starts afresh'); f.release(2); assert.equal(f.held, 0);
});

test('without moveBefore the grid keeps the browser’s own moves and a drag still reorders', async t => {
  const f = fixture(t, reordered, { moveBefore: false }); f.down(); f.activate();
  assert.equal(Object.hasOwn(f.grid, 'insertBefore'), false, 'insertBefore is not replaced by a call to a method that is not there');
  f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual(f.workspace, original); assert.equal(f.held, 0);
});

test('a drag the hook’s effect ends is let go without flushSync, and releases the held turns', t => {
  const f = fixture(t); f.down(); f.activate(); f.move(1);
  const flushes = f.flushes;
  f.setContext('search');
  assert.deepEqual([f.flushes, f.drag, f.held, f.captured], [flushes, null, 0, 0]);
});

test('an edge-scroll frame reads the page before it writes the scroll, and hit-tests the scrolled slots on the next frame', t => {
  const f = fixture(t), log = [];
  let top = 0;
  const box = f.area.getBoundingClientRect, gridBox = f.grid.getBoundingClientRect;
  Object.defineProperty(f.area, 'scrollTop', { get() { log.push('read'); return top; }, set(value) { log.push('write'); top = value; } });
  f.area.getBoundingClientRect = () => { log.push('read'); return box(); };
  f.grid.getBoundingClientRect = () => { log.push('read'); return gridBox(); };
  f.down(); f.activate(); f.queueMove(2, { clientY: 630 });
  for (let i = 0; i < 4; i++) {
    log.length = 0; f.frame();
    assert.equal(log.includes('write'), i > 0, `frame ${i}: the first has no time to scroll for yet`);
    if (i) assert.equal(log.indexOf('read', log.indexOf('write')), -1, `frame ${i}: ${log.join(' ')}`);
  }
  assert.ok(top > 0);
  f.cancel('blur');
});

for (const [name, at, options, change] of [
  ['a grid of fewer columns', 4, {}, f => { f.page.columns = 2; f.sized(); }],
  ['a hidden card that shows', 3, { hidden: ['b'] }, f => { f.page.hidden.clear(); f.sized(); }],
  ['a scroll of what holds the area', 1, {}, f => { f.page.top -= 292; f.page.view = { ...f.page.view, top: -252, bottom: 340 }; f.scrolledAbove(); }],
]) {
  test(`${name} under a still pointer: the preview follows, and the drop saves what it shows`, async t => {
    const f = fixture(t, reordered, options); f.down(); f.activate(); f.move(at); f.frame();
    const before = f.order; change(f); f.frame();
    const preview = f.order; assert.notDeepEqual(preview, before);
    f.release(at); f.frame(); await f.finishLanding();
    assert.deepEqual(f.commits, [preview]);
  });
}

test('a grid pushed aside at the same size, of which nothing tells: the next move aims at where it lies, and the drop saves what it shows', async t => {
  const f = fixture(t); f.down(); f.activate(); f.move(2);
  f.page.top += 292; f.page.view = { ...f.page.view, top: 332, bottom: 924 };
  f.move(4);
  const preview = f.order; assert.deepEqual(preview, ['b', 'a', 'c', 'd', 'e', 'f']);
  f.release(4); f.frame(); await f.finishLanding();
  assert.deepEqual(f.commits, [preview]);
});

test('an area that shrinks under a still pointer scrolls at its new edge', t => {
  const f = fixture(t); f.down(); f.activate(); f.move(2, { clientY: 520 }); f.frame(); f.frame();
  assert.equal(f.scrollTop, 0);
  f.page.view = { ...f.page.view, bottom: 532 }; f.sized(); f.frame(); f.frame();
  assert.ok(f.scrollTop > 0);
  f.cancel('blur');
});

test('a save that throws is reported and leaves neither the drag nor the held turns behind', async t => {
  const f = fixture(t, reordered, { failCommit: true }), reported = [];
  stubGlobals(t, { reportError: error => reported.push(error.message) });
  f.down(); f.activate(); f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual([reported, f.drag, f.held, f.order], [['not saved'], null, 0, reordered]);
  f.down(); assert.equal(f.held, 1, 'the next press starts afresh'); f.release(2);
});

test('an error in the frame that lands the card is reported and leaves neither the drag nor the held turns behind', async t => {
  const f = fixture(t), reported = [];
  stubGlobals(t, { reportError: error => reported.push(error.message), getComputedStyle: () => { throw new Error('no style'); } });
  f.down(); f.activate(); f.release(0); f.frame(); await f.finishLanding();
  assert.deepEqual([reported, f.drag, f.held, f.order, f.commits], [['no style'], null, 0, reordered, []]);
  f.down(); assert.equal(f.held, 1, 'the next press starts afresh'); f.release(2);
});

test('a cancelled drag swallows the click of its own release, never one from the keyboard', t => {
  const f = fixture(t); f.down(); f.activate(); f.cancel('Escape');
  assert.equal(f.click(0).prevented, false, 'Enter on a button, which no press comes before');
  assert.equal(f.click().prevented, true);
});

test('another pointer’s lost capture leaves the drag as it is', t => {
  const f = fixture(t); f.down(); f.activate();
  f.cancel('lostpointercapture', { pointerId: 2 }); assert.equal(f.drag?.id, 'a');
  f.cancel('lostpointercapture'); assert.equal(f.drag, null);
});
