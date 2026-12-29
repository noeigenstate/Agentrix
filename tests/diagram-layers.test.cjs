const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
const { prepareDiagram } = require('../src/features/reading/diagram-guard.ts');
const { REST, arrange, describeLayers, layersFrom, project, viewMatrix } = require('../src/features/reading/diagram-layers.ts');

const box = (id, x, y, width = 80, height = 40) => ({ id, left: x - width / 2, right: x + width / 2, top: y - height / 2, bottom: y + height / 2 });
const node = (id, x, y, shape = 'box') => ({ box: box(id, x, y), words: [`${id} 说明`], shape });
const group = (id, y, width = 400, height = 90) => ({ box: { ...box(id, 200, y, width, height), frame: true }, title: `${id} 层` });
const line = (from, to, more = {}) => ({ from, to, start: false, end: true, label: '', dashed: false, thick: false, ...more });
// Three groups one under another, as Mermaid's finished drawing gives them.
const drawn = (more = {}) => ({ groups: [group('U', 50), group('S', 200), group('D', 350)],
  nodes: [node('a', 100, 50), node('b', 300, 50), node('c', 100, 200, 'diamond'), node('d', 300, 200), node('e', 200, 350, 'round')],
  lines: [line('a', 'c'), line('c', 'd', { label: '通过' }), line('a', 'e'), line('b', 'D')], ...more });

test('a closed ```3d fence is marked as layers and read by the guard as any flowchart: no config of its own, nothing heavy, nothing nested', () => {
  assert.match(readingMarked.parse('```3d\nflowchart TB\nA-->B\n```'), /^<pre class="reading-diagram-source reading-diagram-layered"><code class="language-3d">/);
  for (const open of ['```3d\nflowchart TB\nA-->B', '```3d static\nA-->B\n```', '```js\n3d\n```']) assert.doesNotMatch(readingMarked.parse(open), /reading-diagram/);
  const chart = 'flowchart TB\nsubgraph U\nA\nend\nsubgraph S\nB\nend\nA-->B';
  assert.equal(prepareDiagram(`%%{init: {"flowchart": {"curve": "linear"}}}%%\n${chart}`).text, `\n${chart}`);
  assert.equal(prepareDiagram(`${chart}\nmermaid x {\npie\n}`), 'kind');
  assert.equal(prepareDiagram(`const scene = new THREE.Scene();`), 'kind');
  assert.equal(prepareDiagram(`${chart}\n${'A-->B\n'.repeat(66)}`), 'heavy');
});

test('each group is a layer in the text\'s order; a box is of the innermost group, and boxes in none are a layer where their lines lead', () => {
  assert.deepEqual(layersFrom(drawn()).layers, [{ title: 'U 层', items: [0, 1] }, { title: 'S 层', items: [2, 3] }, { title: 'D 层', items: [4] }]);
  const inner = layersFrom(drawn({ groups: [group('U', 50), group('S', 200), group('D', 350), { box: { ...box('I', 100, 200, 100, 60), frame: true }, title: 'I' }] }));
  assert.deepEqual(inner.layers.map(({ items }) => items), [[0, 1], [3], [4], [2]]);
  const loose = lines => layersFrom(drawn({ nodes: [...drawn().nodes, node('x', 700, 200)], lines })).layers.map(({ items }) => items);
  assert.deepEqual(loose([line('x', 'a')]), [[5], [0, 1], [2, 3], [4]]);
  assert.deepEqual(loose([line('e', 'x')]), [[0, 1], [2, 3], [4], [5]]);
});

test('text it cannot use has no layers and stays the flat flowchart: one layer, an unclear line, too many boxes, words too small to read', () => {
  assert.equal(layersFrom(drawn({ groups: [] })), null);
  assert.equal(layersFrom(drawn({ lines: [line('a', null)] })), null);
  assert.equal(layersFrom(drawn({ nodes: Array.from({ length: 41 }, (_, index) => node(`n${index}`, 200, index % 2 ? 50 : 200)), lines: [] })), null);
  assert.equal(layersFrom(drawn({ nodes: Array.from({ length: 40 }, (_, index) => node(`n${index}`, 200, [50, 200, 350][index % 3])), lines: [] })), null);
});

test('at rest no layer covers another, every piece lies in view, and the heights are known without a page', () => {
  const layered = layersFrom(drawn());
  // In a card too short for it the block gives way to its least height, where every label is still 9.5 px or more.
  for (const [width, height] of [[560, layered.wide.most], [560, layered.wide.least], [300, layered.narrow.most], [300, layered.narrow.least]]) {
    assert.ok(height >= 180 && height <= 640, String(height));
    const { faces, scale, middle } = arrange(layered, width, height), matrix = viewMatrix(REST, scale, middle, width, height);
    const seen = face => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => [face.x + x * face.width / 2, face.y + y * face.height / 2, face.z]);
    assert.ok(scale * 14 >= 9.4, String(scale));
    for (const point of faces.flatMap(seen)) {
      const [x, y, , w] = [0, 1, 2, 3].map(row => [...point, 1].reduce((sum, value, column) => sum + value * matrix[column * 4 + row], 0)), [px, py] = project(point, REST);
      assert.ok(Math.abs(x / w) <= 1 && Math.abs(y / w) <= 1, `${width}: ${[x / w, y / w]}`);
      assert.ok(Math.abs(x / w - (px - middle[0]) * scale * 2 / width) < 1e-6 && Math.abs(y / w + (py - middle[1]) * scale * 2 / height) < 1e-6);
    }
    const planes = faces.filter(face => 'plane' in face).map(face => seen(face).map(point => project(point, REST)));
    // Edge by edge: the lower edge of each lies above the upper edge of the next, at both ends.
    planes.slice(1).forEach((plane, index) => { assert.ok(planes[index][3][1] < plane[0][1] && planes[index][2][1] < plane[1][1], `layers ${index} and ${index + 1}`); });
  }
});

test('its text alternative names every layer, box and link', () => {
  assert.equal(describeLayers(layersFrom(drawn({ lines: [line('a', 'c', { label: '通过' }), line('b', 'D', { start: true }), line('c', 'd', { end: false })] }))),
    'U 层: a 说明, b 说明. S 层: c 说明, d 说明. D 层: e 说明. a 说明 → c 说明 (通过). b 说明 ↔ D 层. c 说明 – d 说明');
});

// The stage and a layered block's view on a page of plain objects, with a painter that counts and a clock only the test moves.
function layersPage(t, { webgl = true, focused = true } = {}) {
  const page = { now: 0, frames: 0, made: 0, disposed: 0, rested: 0, cost: 1, raf: null };
  const root = { dataset: {}, addEventListener() {} }, loaded = Promise.withResolvers(), heard = {}, sizes = [];
  let see, motion;
  const canvas = () => ({ style: {}, width: 0, height: 0, setAttribute() {}, addEventListener() {}, remove() {},
    getContext: kind => kind === 'webgl2' && !webgl ? null : { drawImage() {} } });
  stubGlobals(t, {
    performance: { now: () => page.now }, devicePixelRatio: 1, window: { setTimeout() { return 1; } }, matchMedia: () => ({ matches: false }), addEventListener: (kind, run) => { heard[kind] = run; },
    requestAnimationFrame: run => { page.raf = run; return 1; }, getComputedStyle: () => ({ fill: 'rgb(1, 2, 3)', stroke: 'rgb(4, 5, 6)', fontFamily: 'UI' }),
    document: { hasFocus: () => focused, visibilityState: 'visible', addEventListener() {}, createElement: canvas, documentElement: root },
    IntersectionObserver: class { constructor(run) { see = run; } observe() {} unobserve() {} }, MutationObserver: class { observe() {} },
    ResizeObserver: class { constructor(run) { this.run = run; } observe() { sizes.push(() => this.run([{ contentRect: { width: 500, height: 400 } }])); } disconnect() {} },
  });
  const painter = { built: () => 0, held() {}, forget() {}, rest() { page.rested++; }, buildLayers() { page.made++; return { dispose() { page.disposed++; } }; },
    paintLayers(_scene, _target, frame) { page.frames++; page.last = frame; page.now += page.cost; } };
  const stage = rendererLoader({ './motion.ts': { observeMotion: run => { motion = run; } },
    './diagram-stage-gl.ts': { createPainter() { loaded.resolve(); return painter; } } }, /diagram-layers-view/)('src/features/reading/diagram-stage.ts');
  const picture = () => {
    const classes = new Set(), names = new Map(), on = {}, svg = { getAttribute: () => 'flowchart', style: {}, querySelector: () => null, querySelectorAll: () => [] };
    return { isConnected: true, classes, names, on, classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
      style: { setProperty() {}, removeProperty() {} }, setAttribute: (name, value) => names.set(name, value), removeAttribute: name => names.delete(name), setPointerCapture() {},
      addEventListener(kind, run, { signal }) { on[kind] = run; signal.addEventListener('abort', () => { delete on[kind]; }); },
      shadowRoot: { querySelector: pieces => pieces === '.drawing' ? { append(made) { page.canvas = made; } } : svg } };
  };
  return Object.assign(page, {
    stage, picture, focus: on => heard[on ? 'focus' : 'blur'](), seen: (box, isIntersecting) => see([{ target: box, isIntersecting }]), setMotion(mode) { root.dataset.motion = mode; motion(); },
    async show(box = picture(), name = '图') {
      stage.stageDiagram(box, name, name, false, { layered: layersFrom(drawn()), hint: '拖动' });
      see([{ target: box, isIntersecting: true }]);
      while (sizes.length) sizes.shift()();
      if (webgl) { await loaded.promise; await null; await null; }
      return box;
    },
    // Lets the window paint for so many ms; the frames drawn meanwhile.
    run(ms) {
      const from = page.frames, until = page.now + ms;
      while (page.now < until && page.raf) { const frame = page.raf; page.raf = null; page.now += 16; frame(page.now); }
      page.now = Math.max(page.now, until);
      return page.frames - from;
    },
  });
}

test('it moves for a while, then stands still and asks for no frame; a drag turns it, a double click and Home put it back', async t => {
  const page = layersPage(t), box = await page.show();
  assert.ok(box.classes.has('is-layered') && box.names.get('tabindex') === '0' && /U 层/.test(box.names.get('aria-label')));
  assert.ok(page.run(2000) > 50);
  page.run(20000);
  assert.deepEqual([page.run(5000), page.raf, page.last.glow], [0, null, 0]);
  const rest = page.last.view, press = (x, y) => ({ button: 0, isPrimary: true, pointerId: 1, clientX: x, clientY: y });
  box.on.pointerdown(press(0, 0)); box.on.pointermove(press(80, 20)); box.on.lostpointercapture(); page.run(20000);
  assert.notDeepEqual(page.last.view, rest);
  box.on.dblclick(); page.run(20000);
  assert.deepEqual(page.last.view, rest);
  const key = name => { const event = { key: name, stopped: 0, preventDefault() { this.stopped++; }, stopPropagation() { this.stopped++; } }; box.on.keydown(event); page.run(20000); return event.stopped; };
  assert.equal(key('ArrowLeft'), 2); assert.notDeepEqual(page.last.view, rest);
  assert.equal(key('Home'), 2); assert.deepEqual(page.last.view, rest);
  // Letters, and the wheel, are not its own: they go where they went before.
  assert.deepEqual([key('a'), box.on.wheel, box.on.click], [0, undefined, undefined]);
  let kept = 0; box.on.mousedown({ preventDefault: () => { kept++; } });
  assert.equal(kept, 1, 'a press leaves the focus where it is typed');
});

test('off screen or behind another window it draws nothing; first shown behind one it draws a single frame with everything in place', async t => {
  const page = layersPage(t), box = await page.show();
  page.run(1000); page.seen(box, false);
  assert.ok(page.run(3000) <= 1);
  page.seen(box, true); assert.ok(page.run(1000) > 20);
  page.focus(false); page.run(100); assert.equal(page.run(3000), 0);
  const behind = layersPage(t, { focused: false }); await behind.show();
  assert.deepEqual([behind.run(3000), behind.last.glow, behind.last.time], [1, 0, 1e6]);
});

test('without WebGL, with motion off or once frames keep costing too much it is the flat flowchart, holding nothing; motion on brings it back', async t => {
  const bare = layersPage(t, { webgl: false }), flat = await bare.show();
  assert.deepEqual([flat.classes.has('is-layered'), flat.names.size, bare.frames], [false, 0, 0]);
  const page = layersPage(t), box = await page.show();
  page.run(500); page.setMotion('off');
  assert.deepEqual([box.classes.has('is-layered'), box.names.size, page.disposed, page.canvas.width, Object.keys(box.on)], [false, 0, 1, 0, []]);
  page.setMotion('smooth');
  assert.ok(box.classes.has('is-layered'));
  const slow = layersPage(t), heavy = await slow.show();
  slow.cost = 6; slow.run(6000);
  assert.deepEqual([heavy.classes.has('is-layered'), slow.disposed, slow.run(1000)], [false, 1, 0]);
});

test('a reply laid out again keeps the scene and the canvas with its last frame; one that left the page frees them at once', async t => {
  const page = layersPage(t), box = await page.show();
  page.run(1000);
  const { canvas } = page, again = page.picture();
  box.isConnected = false; page.stage.stageDiagram(again, '图', '图', false, { layered: layersFrom(drawn()), hint: '拖动' });
  assert.ok(again.classes.has('is-layered'));
  assert.deepEqual([page.canvas === canvas, canvas.width > 0, page.made, page.disposed, page.stage.diagramStageState().layered], [true, true, 1, 0, 1]);
  assert.ok(page.run(500) > 10);
  again.isConnected = false; page.stage.sweepStage();
  assert.deepEqual([page.disposed, canvas.width, page.rested, page.stage.diagramStageState().layered], [1, 0, 1, 0]);
  assert.equal(page.run(1000), 0);
});
