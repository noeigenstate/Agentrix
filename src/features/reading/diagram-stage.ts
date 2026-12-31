import { observeMotion } from '../../shared/motion.ts';
import { isSeen } from '../../shared/seen.ts';
import { rgb } from './diagram-look.ts';
import { createLayersView, holdLayers, type LayersView } from './diagram-layers-view.ts';
import type { Layered } from './diagram-layers.ts';
import type { Painter } from './diagram-stage-gl.ts';

// The moving layer over a drawn flowchart (markdown-diagram.ts): a soft shadow under each box, light flowing along each
// line in its direction in the colour of the box it leaves, the boxes appearing in the flow's order and a slight depth
// while the pointer is over it. Only the places and paint of the sanitized drawing's boxes, lines and labels are read; its
// words stay the drawing's own vector text. The layer lies beside the drawing in the picture's shadow root
// (markdown-diagram.ts), styled by diagram-look.ts.
// One WebGL context serves the whole window (terminals draw on WebGL too, and Chromium keeps 16): each frame draws a
// diagram's layer there and copies it onto that diagram's plain 2D canvas. A diagram moves only while it is on screen, the
// window is in front and shown, motion is on, the GPU renderer is chosen, WebGL works and frames stay in budget; otherwise
// the drawing is the still picture it was before.
// Even then it moves only for RUN ms after it came into view, and while the pointer or the keyboard's focus is on it; then its flow
// slows to a stop and no frame is asked for. A layer at rest stays as it was last drawn, whatever stops the others, and is drawn once
// more only for another scale of the screen; where that cannot be, the drawing alone is shown.
// A ```3d block (diagram-layers-view.ts) shares all of this. It moves on the same terms but stands still, as it was last drawn, while the
// window is behind; where nothing may move at all, or WebGL is not there, it is its flat drawing.
export type Shape = { x: number; y: number; hw: number; hh: number; kind: number; radius: number; at: number };
// A line's points every step px from its start, and the colour (0-1 rgb) of the box it leaves, which its lights take.
export type Route = { points: Float32Array; mask: Float32Array; length: number; step: number; at: number; ink: number[] };
export type Layout = { width: number; height: number; shapes: Shape[]; routes: Route[]; settled: number };
// left: how long the flow still runs (ms); speed: 0 at rest to 1; clock: how far it has run (ms at full speed); pointed, focused: what is on the diagram.
type Flow = { left: number; speed: number; clock: number; pointed: boolean; focused: boolean };
// ratio: the screen's scale its layer was last drawn for, 0 when it has to be drawn anew.
type Entry = {
  picture: HTMLElement; svg: SVGSVGElement; key: string; source: string; visible: boolean; lift: string; flow: Flow; ratio: number;
  canvas?: HTMLCanvasElement; paint?: CanvasRenderingContext2D; aim: number[]; tilt: number[]; view?: LayersView;
};
// A drawing being read, a little each turn: svg is its picture now in place, which a growing reply replaces in between.
type Reading = { key: string; svg: SVGSVGElement; steps: Generator<void, Layout | null> };

// SAMPLE: a line's points, every this many pixels along it at the finest; a diagram whose lines are long is read coarser, up
// to COARSEST px, its lights placed between the points. ENTER: one box's appearing (ms), as the picture's sheet (diagram-look.ts).
// MARGIN: how far the layer reaches past the drawing on every side (px), so a shadow at its edge fades out whole: a diamond's
// falls 18 px below its tip, 8 of them inside the drawing. Within the picture's own padding (reading-marks.css).
export const SAMPLE = 2, ENTER = 420, MARGIN = 12;
// SAMPLES: the most points a diagram's lines are read at; each costs the window's thread 20-50 µs. SLICE: how long one turn
// reads (ms), POINTS a line's points at a time, before the window's other work has its turn. LARGEST: a layer's longest side in
// device pixels; a longer one is drawn at fewer and stretched, which its soft light and shadows do not show. The drawing is vector.
// BUDGET: what frames may cost on average (ms). STALL: the most one frame counts for, so one held up once (the first compiles
// the shaders) does not alone put the average over it.
const KEPT = 60, STEP = 120, SPREAD = 900, LIFT = 2, SHADE = 1.5, DROP = 3, BUDGET = 4, STALL = 40, LARGEST = 4096, SAMPLES = 1000, COARSEST = 12;
const SLICE = 4, POINTS = 8;
// RUN: how long a diagram moves once it came into view (ms), LINGER after the pointer or the focus left it; SLOW: how long its flow
// takes to stop, or to run again. LONGEST: the most one frame moves it on, so none after a pause makes it jump.
const RUN = 6000, LINGER = 1500, SLOW = 1000, LONGEST = 100;
// A piece is known by the group it stands in: the diagram's text can give a box or a line any class.
const NODE = ':scope > .nodes > .node', EDGE = ':scope > .edgePaths > g', LABEL = ':scope > .edgeLabels > g', REDUCED = '(prefers-reduced-motion: reduce)';

const entries = new Map<HTMLElement, Entry>();
// Kept by drawing, so a reply that grows never measures or builds its diagrams again; entrances by source, so a change
// of font does not play them again.
const layouts = new Map<string, Layout | null>(), entrances = new Map<string, number>();
let observer: IntersectionObserver | undefined, gl: WebGL2RenderingContext | null | undefined, painter: Painter | undefined;
let loading: Promise<void> | undefined, broken = false, focused = false, raf = 0, turn = 0, reading: Reading | undefined, last = 0, spent = 0, frames = 0, measured = 0;

// The system's "reduce motion" stops diagrams whatever the app's animation setting, as does that setting's "off".
const barred = () => broken || document.documentElement.dataset.renderer === 'dom'
  || document.documentElement.dataset.motion === 'off' || matchMedia(REDUCED).matches;
const drawable = () => !barred() && isSeen(), stopped = () => !focused || !drawable();

const touched = ({ flow }: Entry) => flow.pointed || flow.focused;
// Nothing of it is under way: its flow has stopped and it lies flat.
const calm = ({ flow, tilt }: Entry) => !flow.left && !flow.speed && !tilt[0] && !tilt[1];
const moves = (entry: Entry) => touched(entry) || !calm(entry) || !!entry.view?.turns();
// Whether a diagram has a frame to draw while the window can draw at all: behind another window only one it owes, so it never stands
// empty or blurred.
function due(entry: Entry) {
  const { view, canvas } = entry;
  if (!entry.visible || !(view ? view.sized() : canvas && !canvas.hidden && layouts.get(entry.key))) return false;
  return (view ? view.owes() : entry.ratio !== devicePixelRatio) || focused && moves(entry);
}
// A layer at rest needs nothing to stay as it is, except a drawing at another scale.
const keeps = (entry: Entry) => entry.visible && !!entry.canvas && !entry.canvas.hidden && calm(entry) && (entry.ratio === devicePixelRatio || !barred());

// Moves a diagram's flow on by one frame: at full speed while it has time left, then slower and slower.
function run(entry: Entry, step: number) {
  const { flow } = entry, way = touched(entry) || flow.left > 0 ? step : -step;
  flow.left = touched(entry) ? Math.max(flow.left, LINGER) : Math.max(0, flow.left - step);
  flow.speed = Math.max(0, Math.min(1, flow.speed + way / SLOW));
  flow.clock += step * flow.speed;
}

function keep<T>(map: Map<string, T>, key: string, value: T) {
  map.set(key, value);
  if (map.size <= KEPT) return;
  const oldest = map.keys().next().value!;
  map.delete(oldest); painter?.forget(oldest);
}

const nearest = (shapes: Shape[], x: number, y: number) => shapes.reduce((best, shape, index) => {
  const far = Math.hypot(Math.max(Math.abs(x - shape.x) - shape.hw, 0), Math.max(Math.abs(y - shape.y) - shape.hh, 0));
  return far < best[1] ? [index, far] : best;
}, [0, Infinity])[0];

// Where a piece lies in its drawing's own pixels. Never read from the screen: the card around the drawing may be scaled just
// then, on its way open, and what is read is kept.
function boundsOf(piece: SVGGraphicsElement) {
  const { x, y, width, height } = piece.getBBox(), matrix = piece.getCTM()!, corner = (x: number, y: number) => new DOMPoint(x, y).matrixTransform(matrix);
  return new DOMQuad(corner(x, y), corner(x + width, y), corner(x + width, y + height), corner(x, y + height)).getBounds();
}

// A box's outline: a rectangle (with its rounding), an ellipse, or a diamond when its corner and the quarter of its top
// lie outside the fill.
function shapeOf(node: SVGGElement): Shape {
  const body = node.querySelector<SVGGeometryElement>('rect, circle, ellipse, path, polygon'), rect = boundsOf(body ?? node);
  const hw = rect.width / 2, hh = rect.height / 2, shape = { x: rect.x + hw, y: rect.y + hh, hw, hh, kind: 0, radius: 0, at: 0 };
  if (body instanceof SVGRectElement) shape.radius = Math.min(parseFloat(getComputedStyle(body).rx) || 0, hw, hh);
  else if (body instanceof SVGCircleElement || body instanceof SVGEllipseElement) shape.kind = 1;
  else if (body) {
    const bound = body.getBBox(), inside = (x: number, y: number) => body.isPointInFill(new DOMPoint(bound.x + bound.width * x, bound.y + bound.height * y));
    if (!inside(.02, .02)) Object.assign(shape, inside(.25, .04) ? { radius: Math.min(hw, hh) } : { kind: 2 });
  }
  return shape;
}

// A line's points from its start (the box it leaves) to its end, every step px, with the stretches under a label masked out.
// The line is asked for again after every pause, in which a growing reply may have put a new picture in place.
function* routeOf(path: () => SVGPathElement | null, length: number, step: number, labels: DOMRect[]): Generator<void, Route> {
  if (length < SAMPLE) return { points: new Float32Array(0), mask: new Float32Array(0), length: 0, step, at: 0, ink: [] };
  const count = Math.ceil(length / step) + 1, points = new Float32Array(count * 2), mask = new Float32Array(count);
  for (let start = 0; start < count; start += POINTS) {
    yield;
    const line = path()!, matrix = line.getCTM()!;
    for (let index = start; index < Math.min(start + POINTS, count); index++) {
      const { x, y } = line.getPointAtLength(Math.min(index * step, length)).matrixTransform(matrix);
      points.set([x, y], index * 2);
      mask[index] = labels.some(label => x > label.left - 3 && x < label.right + 3 && y > label.top - 3 && y < label.bottom + 3) ? 0 : 1;
    }
  }
  return { points, mask, length, step, at: 0, ink: [] };
}

// Each box's step in the flow: the boxes nothing leads to first, then each box one after the first that leads to it;
// a box only a loop reaches starts after all of them.
function ranks(count: number, links: number[][]) {
  const next = Array.from({ length: count }, () => [] as number[]), led = new Array(count).fill(false), rank = new Array(count).fill(-1);
  for (const [from, to] of links) if (from !== to) { next[from].push(to); led[to] = true; }
  const queue: number[] = [], visit = (node: number, depth: number) => { if (rank[node] < 0) { rank[node] = depth; queue.push(node); } };
  led.forEach((has, node) => { if (!has) visit(node, 0); });
  for (let read = 0; ;) {
    while (read < queue.length) { const node = queue[read++]; for (const to of next[node]) visit(to, rank[node] + 1); }
    const left = rank.indexOf(-1);
    if (left < 0) return rank;
    visit(left, Math.max(...rank) + 1);
  }
}

// Where each box, line and label of a drawn flowchart is, in the drawing's own pixels, and when each appears:
// a box at its step in the flow, a line half a step before the later of its two boxes. The lines are read at SAMPLES
// points in all, never closer than SAMPLE px. None for a drawing whose lines are too long to read even COARSEST px apart: it
// stays still. Read in small steps, the picture found anew in each.
function* measure(reading: Reading): Generator<void, Layout | null> {
  const all = (pieces: string) => reading.svg.querySelectorAll<SVGGElement>(pieces);
  const { width, height } = reading.svg.viewBox.baseVal, count = all(EDGE).length, shapes: Shape[] = [], inks: number[][] = [], labels: DOMRect[] = [], lengths: number[] = [], routes: Route[] = [];
  if (!all(NODE).length) return null;
  const path = (edge: number) => all(EDGE)[edge].querySelector<SVGPathElement>(':scope > path:not(.marker)');
  for (let edge = 0; edge < count; edge++) { lengths.push(path(edge)?.getTotalLength() ?? 0); yield; }
  // Each line takes up to two points beyond its length's share: its last and the one its rounding adds.
  const step = Math.max(SAMPLE, lengths.reduce((sum, length) => sum + length, 0) / Math.max(1, SAMPLES - 2 * count));
  if (step > COARSEST) return null;
  // A line's lights are the colour of the box it leaves (diagram-look.ts colours a box by its place in the flow).
  const fallback = rgb(getComputedStyle(reading.svg).color, [1, 1, 1]);
  for (let index = 0; index < all(NODE).length; index++) {
    const node = all(NODE)[index];
    shapes.push(shapeOf(node));
    inks.push(rgb(getComputedStyle(node.querySelector(':scope > :is(rect, circle, ellipse, path, polygon)') ?? node).stroke, fallback));
    yield;
  }
  for (const label of all(LABEL)) {
    const rect = boundsOf(label);
    if (rect.width) labels.push(rect);
  }
  for (let edge = 0; edge < count; edge++) routes.push(yield* routeOf(() => path(edge), lengths[edge], step, labels));
  yield;
  measured++;
  const ends = routes.map(({ points: p }) => p.length ? [nearest(shapes, p[0], p[1]), nearest(shapes, p[p.length - 2], p[p.length - 1])] : [0, 0]);
  const rank = ranks(shapes.length, ends), gap = Math.min(STEP, SPREAD / Math.max(1, ...rank));
  shapes.forEach((shape, index) => { shape.at = rank[index] * gap; });
  routes.forEach((route, index) => {
    route.at = Math.max(0, Math.max(...ends[index].map(end => shapes[end].at)) - gap / 2);
    route.ink = inks[ends[index][0]];
  });
  return { width, height, shapes, routes, settled: Math.max(...shapes.map(shape => shape.at)) + ENTER };
}

function settle(picture: HTMLElement) { picture.classList.remove('is-entering'); picture.style.removeProperty('--entered'); }

// The boxes and lines appear in the flow's order the first time a diagram is seen moving; a new picture of the same
// diagram (the reply grew) carries on from where the last one was.
function enter(entry: Entry, layout: Layout) {
  const now = performance.now(), start = entrances.get(entry.source) ?? now;
  if (!entrances.has(entry.source)) keep(entrances, entry.source, now);
  if (now - start >= layout.settled) return settle(entry.picture);
  const lines = new Map<string, number>(), at = (element: SVGElement, time: number) => element.style.setProperty('--enter-at', `${time}ms`);
  entry.svg.querySelectorAll<SVGElement>(NODE).forEach((node, index) => at(node, layout.shapes[index]?.at ?? 0));
  entry.svg.querySelectorAll<SVGElement>(EDGE).forEach((edge, index) => { at(edge, layout.routes[index]?.at ?? 0); lines.set(edge.dataset.id ?? '', layout.routes[index]?.at ?? 0); });
  entry.svg.querySelectorAll<SVGElement>(LABEL).forEach(label => at(label, lines.get(label.dataset.id ?? '') ?? 0));
  entry.picture.style.setProperty('--entered', `${now - start}ms`);
  entry.picture.classList.add('is-entering');
}

function mount(entry: Entry, layout: Layout) {
  const canvas = document.createElement('canvas');
  canvas.className = 'reading-diagram-stage'; canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, { width: `${layout.width + 2 * MARGIN}px`, height: `${layout.height + 2 * MARGIN}px`, margin: `${-MARGIN}px` });
  entry.svg.parentElement!.append(canvas);
  entry.canvas = canvas; entry.paint = canvas.getContext('2d')!;
  enter(entry, layout);
}

// Shows a diagram's layer; false when it stays still (not read yet, or no box or lines to read).
function stage(entry: Entry) {
  const layout = layouts.get(entry.key);
  if (!layout) return false;
  if (!entry.canvas) mount(entry, layout);
  entry.canvas!.hidden = false;
  return true;
}

// A diagram on screen that could move but has no layer yet.
function waits(entry: Entry) {
  const layout = layouts.get(entry.key);
  return !entry.view && entry.visible && entry.picture.isConnected && layout !== null && !(entry.canvas && layout);
}

// Diagrams seen for the first time get their layers one after another, each turn reading for SLICE ms or putting one
// layer in place, so however many come into view at once the window answers in between; until its turn each is the still
// drawing. One left half read goes on where it was, unless another was read since.
function prepare() {
  turn = 0;
  if (stopped()) return;
  const until = performance.now() + SLICE;
  // A drawing without a size is folded away: the observer tells when it is back.
  const waiting = [...entries.values()].filter(entry => waits(entry) && entry.svg.getBoundingClientRect().width > 0);
  const entry = waiting.find(({ key }) => key === reading?.key) ?? waiting[0];
  if (!entry) return;
  if (layouts.has(entry.key)) { stage(entry); return update(); }
  if (reading?.key !== entry.key) { reading = { key: entry.key, svg: entry.svg } as Reading; reading.steps = measure(reading); }
  reading.svg = entry.svg;
  let read = reading.steps.next();
  while (!read.done && performance.now() < until) read = reading.steps.next();
  if (read.done) { keep(layouts, entry.key, read.value); reading = undefined; }
  turn = window.setTimeout(prepare);
}

// The still picture: the layer hidden, the drawing back in place, an entrance cut short ends shown in full.
function rest(entry: Entry) {
  if (entry.canvas) entry.canvas.hidden = true;
  entry.svg.style.translate = entry.lift = '';
  entry.tilt = [0, 0]; entry.ratio = 0;
  if (!entry.picture.classList.contains('is-entering')) return;
  entrances.set(entry.source, -Infinity); settle(entry.picture);
}

// A drawing half read is let go with the last picture of it: a growing reply's next picture, in place by then, is read on.
function forget(entry: Entry) {
  entry.canvas?.remove(); observer?.unobserve(entry.picture); entries.delete(entry.picture);
  if (![...entries.values()].some(({ key }) => key === reading?.key)) reading = undefined;
  entry.view?.free();
  if (entry.picture.isConnected) settle(entry.picture);
  if (!entries.size) painter?.rest();
}

function context() {
  if (gl === undefined) {
    const canvas = document.createElement('canvas');
    gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    canvas.addEventListener('webglcontextlost', () => { broken = true; update(); });
    if (!gl) broken = true;
  }
  return !broken;
}

function load() {
  loading ??= import('./diagram-stage-gl.ts').then(({ createPainter }) => createPainter(gl!.canvas as HTMLCanvasElement, gl!))
    .then(made => { painter = made; update(); }, () => { broken = true; update(); });
}

// In layers, or flat; one or the other within the layout that puts it in, so its height never changes after.
function showLayers({ view, picture }: Entry) {
  if (barred() || !context()) view!.free(); else view!.attach(picture);
}
// Draws the diagrams that have a frame to draw, building one new scene in layers at most, and tells whether there were any.
function drawDue(now: number, step: number, still: boolean) {
  const owed = [...entries.values()].filter(due), fresh = owed.find(({ view }) => view && !view.built());
  for (const entry of owed) {
    const { view, source, picture, flow } = entry, layout = layouts.get(entry.key);
    if (layout && picture.classList.contains('is-entering') && now - (entrances.get(source) ?? -Infinity) >= layout.settled) settle(picture);
    if (!painter || view && !view.built() && entry !== fresh) continue;
    if (!still) run(entry, step);
    if (!view) { draw(entry, layout!, now, step); continue; }
    if (still || !entrances.has(source)) keep(entrances, source, still ? -Infinity : now);
    view.draw(painter, step, Math.min(now - entrances.get(source)!, 1e6), flow, still);
  }
  return owed.length > 0;
}
function redraw(view: LayersView) {
  const entry = [...entries.values()].find(entry => entry.view === view), now = performance.now();
  if (entry?.visible && painter && view.built() && isSeen()) view.draw(painter, 0, Math.min(now - (entrances.get(entry.source) ?? -Infinity), 1e6), entry.flow, !focused);
  update();
}

function update() {
  const live = !stopped() && context();
  for (const entry of [...entries.values()]) {
    if (!entry.picture.isConnected) forget(entry);
    else if (entry.view) showLayers(entry);
    else if (!keeps(entry) && !(live && entry.visible && entry.canvas && stage(entry))) rest(entry);
  }
  const all = [...entries.values()];
  if (live && all.some(waits)) turn ||= window.setTimeout(prepare);
  if (drawable() && all.some(due)) { load(); if (live || painter) raf ||= requestAnimationFrame(frame); }
}

function draw(entry: Entry, layout: Layout, now: number, step: number) {
  const ease = 1 - Math.exp(-step / 120), ratio = devicePixelRatio, canvas = entry.canvas!;
  entry.tilt = entry.tilt.map((tilt, axis) => {
    const next = tilt + (entry.aim[axis] - tilt) * ease;
    return Math.abs(entry.aim[axis] - next) < .002 ? entry.aim[axis] : next;
  });
  // The drawing rises over its shadows by whole device pixels, so its words stay sharp.
  const [x, y] = entry.tilt.map(tilt => Math.round(-tilt * LIFT * ratio) / ratio), lift = x || y ? `${x}px ${y}px` : '';
  if (lift !== entry.lift) entry.svg.style.translate = entry.lift = lift;
  const wide = layout.width + 2 * MARGIN, tall = layout.height + 2 * MARGIN, scale = Math.min(ratio, LARGEST / Math.max(wide, tall));
  const width = Math.round(wide * scale), height = Math.round(tall * scale);
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  painter!.paint(entry.key, layout, entry.paint!, {
    time: Math.min(now - (entrances.get(entry.source) ?? -Infinity), 1e6), clock: entry.flow.clock, ratio: scale, lift: [x, y],
    shade: [entry.tilt[0] * SHADE, DROP + entry.tilt[1] * SHADE],
  });
  entry.ratio = ratio;
}

function frame(now: number) {
  raf = 0;
  if (stopped()) { last = 0; if (drawable()) drawDue(now, 0, true); return update(); }
  const started = performance.now(), step = Math.min(now - (last || now), LONGEST);
  for (const entry of [...entries.values()]) if (!entry.picture.isConnected) forget(entry);
  const drew = drawDue(now, step, false);
  // Frames that keep costing more than the budget would slow the conversation's scrolling: the diagrams go still.
  const cost = Math.min(performance.now() - started, STALL);
  if (painter && drew) spent = frames++ ? spent * .95 + cost * .05 : cost;
  if (frames > 60 && spent > BUDGET) { broken = true; return update(); }
  // The last frame of the last diagram under way asks for no other.
  const more = [...entries.values()].some(due);
  last = more ? now : 0;
  if (more) raf ||= requestAnimationFrame(frame);
}

// What the pointer or the focus is on now, null for nothing: only a diagram it came to or left has something new to draw.
function touch(kind: 'pointed' | 'focused', on: Element | null) {
  let changed = false;
  for (const { picture, flow } of entries.values()) {
    if (flow[kind] === (picture === on)) continue;
    flow[kind] = !flow[kind]; changed = true;
  }
  if (changed) update();
}

function aimAt(event: PointerEvent) {
  const over = (event.target as Element).closest?.('.reading-diagram') ?? null;
  for (const entry of entries.values()) {
    const box = entry.picture === over && entry.canvas && !entry.canvas.hidden ? entry.canvas.getBoundingClientRect() : null;
    const unit = (at: number, from: number, size: number) => Math.max(-1, Math.min(1, (at - from) / size * 2 - 1));
    entry.aim = box ? [unit(event.clientX, box.left, box.width), unit(event.clientY, box.top, box.height)] : [0, 0];
  }
  touch('pointed', over);
}
// A press focuses a drawing that scrolls too: only the keyboard's focus, the one that shows, counts.
const focusOn = (target: EventTarget | null) => touch('focused', (target as Element | null)?.closest?.('.reading-diagram:focus-visible') ?? null);

// Another scale of the screen, which need not change the window's size: what stands still is drawn once more.
function rescale() { for (const { view } of entries.values()) view?.outdate(); update(); }
function watchScale() {
  const scale = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
  scale.onchange = () => { scale.onchange = null; watchScale(); rescale(); };
}

function watch() {
  if (observer) return;
  observer = new IntersectionObserver(seen => {
    for (const { target, isIntersecting } of seen) {
      const entry = entries.get(target as HTMLElement);
      if (!entry) continue;
      if (isIntersecting && !entry.visible) entry.flow.left = RUN;
      entry.visible = isIntersecting;
    }
    update();
  });
  focused = document.hasFocus();
  addEventListener('focus', () => { focused = true; update(); });
  addEventListener('blur', () => { focused = false; update(); });
  document.addEventListener('visibilitychange', update);
  addEventListener('resize', rescale); watchScale();
  observeMotion(update);
  new MutationObserver(update).observe(document.documentElement, { attributes: true, attributeFilter: ['data-renderer'] });
  // The page can scroll a diagram away from under a resting pointer, which then only comes over something else.
  for (const kind of ['pointermove', 'pointerover'] as const) addEventListener(kind, aimAt, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => { entries.forEach(entry => { entry.aim = [0, 0]; }); touch('pointed', null); });
  addEventListener('focusin', ({ target }) => focusOn(target)); addEventListener('focusout', ({ relatedTarget }) => focusOn(relatedTarget));
}

// Called with each picture markdown-diagram.ts puts in place. still: the block was written "mermaid static". Only a
// flowchart moves; other kinds of diagram stay still. layers: of a ```3d block, with the words that say how it is turned.
export function stageDiagram(picture: HTMLElement, key: string, source: string, still: boolean, layers?: { layered: Layered; hint: string }) {
  const prior = [...entries.values()].find(entry => entry.key === key && !entry.picture.isConnected && !entry.view === !layers);
  const shown = entries.get(picture), svg = picture.shadowRoot?.querySelector<SVGSVGElement>('.drawing > svg');
  if (shown) forget(shown);
  if (still || !svg || !/^flowchart/.test(svg.getAttribute('aria-roledescription') ?? '')) return;
  watch();
  const flow = { left: 0, speed: 0, clock: 0, pointed: false, ...prior?.flow, focused: document.activeElement === picture };
  const entry: Entry = { picture, svg, key, source, visible: prior?.visible ?? false, lift: '', flow, ratio: 0, aim: prior?.aim ?? [0, 0], tilt: prior?.tilt ?? [0, 0] };
  if (layers) entry.view = prior?.view ?? createLayersView(layers.layered, layers.hint, update, redraw);
  entries.set(picture, entry); observer!.observe(picture);
  if (entry.view) { showLayers(entry); if (prior) prior.view = undefined; }
  // The reply's other diagrams still to come find their own last pictures; the frame and update() sweep the rest.
  if (prior) forget(prior);
  // A reply that grows is laid out anew: the new picture of a diagram with its layer takes its last frame at once, never blinking still.
  if (!prior?.canvas || prior.canvas.hidden || !stage(entry)) return;
  Object.assign(entry.canvas!, { width: prior.canvas.width, height: prior.canvas.height });
  entry.paint!.drawImage(prior.canvas, 0, 0);
  entry.svg.style.translate = entry.lift = prior.lift; entry.ratio = prior.ratio;
}

// A block whose picture waits for its turn to go in has its height already.
export function holdPlace(picture: HTMLElement, layered: Layered) { if (!barred() && context()) holdLayers(picture, layered); }
// The diagrams of a reply that left the page are let go at once, moving or not.
export function sweepStage() { for (const entry of [...entries.values()]) if (!entry.picture.isConnected) forget(entry); }

// What the window's diagrams are doing, for the tests and the measurements.
export const diagramStageState = () => ({
  contexts: gl ? 1 : 0, layouts: measured, scenes: painter?.built() ?? 0, running: raf !== 0, frameMs: spent, held: painter?.held(),
  layered: [...entries.values()].filter(({ view }) => view?.shown()).length,
  moving: [...entries.values()].filter(entry => entry.canvas && !entry.canvas.hidden && moves(entry)).length,
});
