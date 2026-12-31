const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// Flowcharts and ```3d blocks on a page of plain objects: only the test moves the clock and gives the frames that were asked for.
function restPage(t) {
  const page = { now: 0, raf: null, scale: 1, reduced: false, focused: true, paints: [], contexts: [] };
  const heard = {}, turns = [], sizes = [], scales = [], root = { dataset: {}, addEventListener(kind, run) { heard[`root ${kind}`] = run; } }, loaded = Promise.withResolvers();
  let see, motion;
  const box = { querySelector: () => null, getBBox: () => ({ x: 0, y: 0, width: 80, height: 40 }), getCTM: () => ({}), style: { setProperty() {} } };
  const canvas = () => {
    const made = { style: {}, hidden: false, width: 0, height: 0, on: {}, setAttribute() {}, addEventListener(kind, run) { made.on[kind] = run; }, remove() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 60 }),
      getContext(kind) { if (kind === 'webgl2') page.contexts.push(made); return { canvas: made, drawImage(from) { made.copied = from; } }; } };
    return made;
  };
  stubGlobals(t, {
    performance: { now: () => page.now }, window: { setTimeout: run => turns.push(run) }, requestAnimationFrame: run => { page.raf = run; return 1; },
    matchMedia: query => { const list = { matches: /reduced/.test(query) && page.reduced }; if (/resolution/.test(query)) scales.push(list); return list; },
    addEventListener: (kind, run) => { heard[kind] = run; }, getComputedStyle: () => ({ color: 'rgb(1, 2, 3)', fill: 'rgb(1, 2, 3)', stroke: 'rgb(1, 2, 3)' }),
    document: { hasFocus: () => page.focused, visibilityState: 'visible', activeElement: null, addEventListener(kind, run) { heard[kind] = run; }, createElement: canvas, documentElement: root },
    IntersectionObserver: class { constructor(run) { see = run; } observe() {} unobserve() {} }, MutationObserver: class { observe() {} },
    ResizeObserver: class { constructor(run) { this.run = run; } observe() { sizes.push((width, height) => this.run([{ contentRect: { width, height } }])); } disconnect() {} },
    DOMPoint: class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } },
    DOMQuad: class { constructor(from, _, to) { this.getBounds = () => ({ x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y }); } },
    SVGRectElement: class {}, SVGCircleElement: class {}, SVGEllipseElement: class {},
  });
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, get: () => page.scale });
  t.after(() => { delete globalThis.devicePixelRatio; });
  const painter = { built: () => 1, held() {}, rest() {}, forget() {}, buildLayers: () => ({ dispose() {} }),
    paint(name, _layout, _target, frame) { page.paints.push({ name, ...frame }); }, paintLayers(_scene, _target, frame) { page.paints.push({ name: '3d', ...frame }); } };
  const stage = rendererLoader({ './motion.ts': { observeMotion: run => { motion = run; } },
    './diagram-stage-gl.ts': { createPainter() { loaded.resolve(); return painter; } } }, /diagram-layers-view/)('src/features/reading/diagram-stage.ts');
  const run = () => { while (turns.length) turns.shift()(); };
  const picture = () => {
    const made = { isConnected: true, on: {}, canvas: null, classes: new Set(), style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, removeAttribute() {}, setPointerCapture() {} };
    const append = canvas => { made.canvas = canvas; };
    made.svg = { viewBox: { baseVal: { width: 80, height: 40 } }, style: {}, parentElement: { append }, getAttribute: () => 'flowchart-v2',
      getBoundingClientRect: () => ({ width: 80 }), querySelector: () => null, querySelectorAll: pieces => pieces.endsWith('.nodes > .node') ? [box] : [] };
    made.classList = { add: name => made.classes.add(name), remove: name => made.classes.delete(name), contains: name => made.classes.has(name) };
    made.addEventListener = (kind, run) => { made.on[kind] = run; };
    made.shadowRoot = { querySelector: pieces => pieces === '.drawing' ? { append } : made.svg };
    // A picture that has the focus by a press does not show it.
    made.closest = pieces => /focus-visible/.test(pieces) && made.pressed ? null : made;
    return made;
  };
  const item = { words: ['A'], shape: 'box', width: 80, height: 40 }, sized = { most: 300, least: 200 };
  const layered = { layers: [{ title: 'U', items: [0] }, { title: 'S', items: [1] }], items: [item, item], links: [], wide: sized, narrow: sized };
  return Object.assign(page, {
    stage, run, picture, async show(name, { still = false, made = picture() } = {}) {
      stage.stageDiagram(made, name, name, still, name === '3d' ? { layered, hint: '' } : undefined);
      page.see(made, true); page.size(500, 400); run();
      if (!still) await loaded.promise;
      // The painter is the stage's one step after it is made.
      await null; await null;
      return made;
    },
    see(target, isIntersecting) { see?.([{ target, isIntersecting }]); run(); },
    size(width, height) { for (const tell of sizes) tell(width, height); },
    point(target, x = 100) { heard.pointermove({ target: target ?? { closest: () => null }, clientX: x, clientY: 60 }); },
    leave() { heard['root pointerleave'](); }, key(target, to = null) { if (target) heard.focusin({ target }); else heard.focusout({ relatedTarget: to }); },
    front(on) { page.focused = on; heard[on ? 'focus' : 'blur'](); run(); }, setMotion(mode) { root.dataset.motion = mode; motion(); run(); },
    reduce(on) { page.reduced = on; motion(); run(); }, rescale(scale) { page.scale = scale; const list = scales.at(-1); list.onchange(); run(); },
    lose() { page.contexts[0].on.webglcontextlost(); run(); },
    // Gives the frames asked for during so many ms, 16 ms apart; what they painted.
    pass(ms) {
      const from = page.paints.length, until = page.now + ms;
      while (page.raf && page.now + 16 <= until) { const frame = page.raf; page.raf = null; page.now += 16; frame(page.now); }
      page.now = until;
      return page.paints.slice(from);
    },
  });
}
const names = paints => [...new Set(paints.map(({ name }) => name))];
const atRest = (page, message) => assert.deepEqual([page.raf, page.pass(5000)], [null, []], message);

test('a flowchart and a ```3d block move for about six seconds in view, slow down smoothly to a stop and ask for no frame any more', async t => {
  for (const name of ['一', '3d']) {
    const page = restPage(t); await page.show(name);
    assert.ok(page.pass(6000).length > 360, name);
    const slowing = page.pass(4000), steps = slowing.slice(1).map(({ clock }, index) => (clock - slowing[index].clock) * (name === '3d' ? 1000 : 1));
    assert.ok(slowing.length > 50 && slowing.length < 80, `${name}: ${slowing.length} frames to a stop`);
    // Each step is a little shorter than the one before, down to none.
    steps.slice(1).forEach((step, index) => assert.ok(step <= steps[index] + 1e-6 && steps[index] - step < .5, `${name}: ${steps[index]} then ${step}`));
    assert.ok(steps.at(-1) < .5, name);
    atRest(page, name);
  }
});

test('pointing wakes only the one pointed at, from where its flow stood; it goes on while the pointer is there and a moment after, and lies flat again', async t => {
  const page = restPage(t), one = await page.show('一'); await page.show('二');
  const before = page.pass(10000).filter(({ name }) => name === '一').at(-1);
  atRest(page);
  page.point(one);
  const woken = page.pass(20000);
  assert.deepEqual([names(woken), woken.length > 1200], [['一'], true]);
  assert.ok(woken[0].clock - before.clock < 1, 'no jump as it starts again');
  assert.notEqual(one.svg.style.translate, '');
  page.leave();
  const after = page.pass(10000);
  assert.ok(after.length * 16 > 1000 && after.length * 16 < 4000, String(after.length));
  assert.deepEqual([after.at(-1).lift.map(Math.abs), after.at(-1).shade, one.svg.style.translate, one.canvas.hidden], [[0, 0], [0, 3], '', false]);
  atRest(page);
});

test('the keyboard’s focus wakes it as the pointer does, a press that focuses it does not', async t => {
  const page = restPage(t), one = await page.show('一'), deep = await page.show('3d');
  page.pass(10000);
  for (const [box, name] of [[one, '一'], [deep, '3d']]) {
    page.key(box); assert.deepEqual(names(page.pass(10000)), [name]); assert.ok(page.raf);
    page.key(null); page.pass(4000); atRest(page, name);
  }
  one.pressed = true; page.key(one); atRest(page);
});

test('scrolled out of view and back it moves once more for the same time; a reply that grows gives it no more and keeps its picture', async t => {
  const page = restPage(t), one = await page.show('一');
  page.pass(10000);
  page.see(one, false); atRest(page);
  page.see(one, true); assert.ok(page.pass(6000).length > 360);
  page.pass(2000); atRest(page);
  for (const front of [true, false]) {
    page.front(front);
    const [prior] = [page.last ?? one], next = page.picture();
    prior.isConnected = false; page.last = await page.show('一', { made: next });
    assert.deepEqual([next.canvas.copied === prior.canvas, next.canvas.hidden], [true, false]);
    atRest(page, `in front: ${front}`);
  }
});

test('at rest it keeps its last picture: another scale draws it once, sharp; blur and focus, motion off and a lost context draw nothing', async t => {
  const page = restPage(t), one = await page.show('一');
  const last = page.pass(10000).at(-1), shown = () => assert.deepEqual([one.canvas.hidden, one.canvas.width], [false, Math.round(104 * page.scale)]);
  const again = () => { const [frame, ...more] = page.pass(5000); assert.deepEqual([more, frame.clock, frame.ratio], [[], last.clock, page.scale]); shown(); };
  page.rescale(1.5); again();
  page.front(false); shown(); atRest(page);
  page.rescale(2); again();
  // The pointer over a window behind others changes nothing.
  page.point(one); page.rescale(1.25); again(); page.leave();
  page.front(true); shown(); atRest(page);
  for (const [off, on] of [[() => page.reduce(true), () => page.reduce(false)], [() => page.setMotion('off'), () => page.setMotion('smooth')]]) {
    off(); shown(); page.point(one); page.leave(); shown(); atRest(page);
    on(); shown(); atRest(page);
  }
  page.lose(); shown(); atRest(page);
  // Nothing can draw it at another scale any more: the drawing's own lines and words are left, which are sharp at any.
  page.rescale(1); assert.equal(one.canvas.hidden, true); atRest(page);
});

test('a ```3d block at rest is drawn at its new size or scale at once and rests again; a drag turns it, and only it', async t => {
  const page = restPage(t), deep = await page.show('3d'); await page.show('一');
  page.pass(12000); atRest(page);
  const count = page.paints.length;
  page.size(400, 300);
  assert.deepEqual([page.paints.length, page.paints.at(-1).size, page.paints.at(-1).glow], [count + 1, [400, 300], 0]);
  atRest(page);
  page.rescale(2); assert.deepEqual([page.pass(1000).map(({ name, ratio }) => [name, ratio]), deep.canvas.width], [[['3d', 2], ['一', 2]], 800]);
  const press = x => ({ button: 0, isPrimary: true, pointerId: 1, clientX: x, clientY: 0 }), { view } = page.paints.findLast(({ name }) => name === '3d');
  deep.on.pointerdown(press(0)); deep.on.pointermove(press(60)); deep.on.lostpointercapture();
  const turned = page.pass(3000);
  assert.deepEqual(names(turned), ['3d']); assert.notDeepEqual(turned.at(-1).view, view);
  atRest(page);
});

test('one still under way stops at once behind another window or with motion off, and moves on for the time it had left; a still one never starts', async t => {
  const page = restPage(t), one = await page.show('一');
  page.pass(2000);
  for (const [stop, go] of [[() => page.front(false), () => page.front(true)], [() => page.setMotion('off'), () => page.setMotion('smooth')]]) {
    stop(); assert.deepEqual([page.pass(60000).length, one.canvas.hidden], [0, true]);
    go(); assert.ok(page.pass(1000).length > 50);
  }
  page.pass(10000); atRest(page);
  const still = restPage(t), none = await still.show('二', { still: true });
  assert.deepEqual([still.raf, none.canvas, still.contexts.length], [null, null, 0]);
});
