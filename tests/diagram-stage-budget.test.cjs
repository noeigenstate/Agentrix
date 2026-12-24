const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The moving layer on a page of plain objects: flowcharts of one box, a painter whose frames cost what the test says and a
// clock only those frames move.
function stagePage(t) {
  const page = { now: 0, cost: 1, painted: 0, frame: null, turns: [], see: null }, loaded = Promise.withResolvers();
  const box = { querySelector: () => null, getBBox: () => ({ x: 0, y: 0, width: 80, height: 40 }), getCTM: () => ({}), style: { setProperty() {} } };
  const canvas = () => ({ style: {}, hidden: false, setAttribute() {}, addEventListener() {}, remove() {}, getContext: () => ({}) });
  const run = () => { while (page.turns.length) page.turns.shift()(); };
  stubGlobals(t, {
    performance: { now: () => page.now }, devicePixelRatio: 1, window: { setTimeout: turn => page.turns.push(turn) },
    requestAnimationFrame: frame => { page.frame = frame; return 1; }, addEventListener() {}, matchMedia: () => ({ matches: false }),
    document: { hasFocus: () => true, visibilityState: 'visible', addEventListener() {}, createElement: canvas, documentElement: { dataset: {}, addEventListener() {} } },
    IntersectionObserver: class { constructor(seen) { page.see = target => seen([{ target, isIntersecting: true }]); } observe() {} unobserve() {} },
    MutationObserver: class { observe() {} }, getComputedStyle: () => ({ color: 'rgb(1, 2, 3)', stroke: 'rgb(1, 2, 3)' }),
    DOMPoint: class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } },
    DOMQuad: class { constructor(from, _, to) { this.getBounds = () => ({ x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y }); } },
    SVGRectElement: class {}, SVGCircleElement: class {}, SVGEllipseElement: class {},
  });
  const stage = rendererLoader({
    './themes.ts': { currentTheme: () => 'dark' }, './motion.ts': { observeMotion() {} },
    './diagram-stage-gl.ts': { createPainter() { loaded.resolve(); return { built: () => 1, forget() {}, paint() { page.painted++; page.now += page.cost; } }; } },
  })('src/features/reading/diagram-stage.ts');
  return Object.assign(page, {
    moving: () => stage.diagramStageState().moving,
    // Puts a flowchart on the page and in view, its layer read and, for the first, the painter loaded.
    async show(name) {
      const svg = { viewBox: { baseVal: { width: 80, height: 40 } }, style: {}, parentElement: { append() {} }, getAttribute: () => 'flowchart-v2',
        getBoundingClientRect: () => ({ width: 80 }), querySelectorAll: pieces => pieces.includes('.node') ? [box] : [] };
      const picture = { isConnected: true, classList: { add() {}, remove() {}, contains: () => false }, style: { setProperty() {}, removeProperty() {} }, shadowRoot: { querySelector: () => svg } };
      stage.stageDiagram(picture, name, name, false); page.see(picture); run();
      // The painter is the stage's one step after it is made.
      await loaded.promise; await null;
    },
    frames(count, cost = 1) {
      page.cost = cost;
      for (let index = 0; index < count && page.frame; index++) { const frame = page.frame; page.frame = null; page.now += 16; frame(page.now); }
    },
  });
}

test('one stalled frame, the first or a later one, leaves the flowcharts moving and the next one gets its layer', async t => {
  const page = stagePage(t);
  await page.show('一');
  // The first frame compiles the shaders.
  page.frames(1, 300); page.frames(100);
  assert.deepEqual([page.moving(), page.painted], [1, 101], 'after a slow first frame');
  page.frames(1, 500); page.frames(100);
  assert.equal(page.moving(), 1, 'after a stall later on');
  await page.show('二');
  assert.equal(page.moving(), 2);
});

test('frames that keep costing more than the budget, or stall again and again, leave every flowchart still', async t => {
  for (const costs of [[5], [100, 1, 1, 1, 1, 1, 1, 1, 1, 1]]) {
    const page = stagePage(t);
    await page.show('一');
    for (let frame = 0; frame < 200; frame++) page.frames(1, costs[frame % costs.length]);
    assert.equal(page.moving(), 0, String(costs));
    await page.show('二');
    assert.equal(page.moving(), 0, String(costs));
  }
});
