import { rgb } from './diagram-look.ts';
import { REST, arrange, describeLayers, fitted, turnedTo, viewMatrix, type Layered, type Placed, type Pose } from './diagram-layers.ts';
import type { LayersScene, Look } from './diagram-layers-gl.ts';
import type { Painter } from './diagram-stage-gl.ts';

// One ```3d block on the page: the canvas its layers are copied onto, how it is turned (dragging, the arrow keys; a double click or
// Home puts it back) and when it has something to draw. diagram-stage.ts asks for its frames among all diagrams', so one frame loop and one
// budget serve them. FLOWS: how long the lights run after the layers came into view or were touched (ms), going out over the last FADE;
// then it stands still and draws nothing. LARGEST: a canvas's longest side in device pixels.
const FLOWS = 8000, FADE = 600, LARGEST = 4096, BY_KEY = .14, BY_PIXEL = .006, EASE = 70;
const KEYS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const within = (value: number, least: number, most: number) => Math.max(least, Math.min(most, value));

// The frame of a block drawn in layers, its height known by its layers alone: it is there before the first layer is drawn.
export function holdLayers(picture: HTMLElement, { wide, narrow }: Layered) {
  picture.classList.add('is-layered');
  for (const [name, { most, least }] of Object.entries({ wide, narrow })) {
    picture.style.setProperty(`--layers-${name}`, `${most}px`); picture.style.setProperty(`--layers-${name}-least`, `${least}px`);
  }
}

// The paint of the flat drawing's own pieces, as the window's sheet gives it (diagram-look.ts).
function lookOf(svg: SVGSVGElement): Look {
  const first = (pieces: string) => getComputedStyle(svg.querySelector(pieces) ?? svg), paint = ({ fill, stroke }: CSSStyleDeclaration) => ({ fill, stroke });
  const root = first(':scope > .nodes text'), line = rgb(first(':scope > .edgePaths > g > path:not(.marker)').stroke, [.5, .5, .5]);
  const items = [...svg.querySelectorAll(':scope > .nodes > .node[data-id]')].map(node => paint(getComputedStyle(node.querySelector(':scope > :is(rect, circle, ellipse, path, polygon)') ?? node)));
  const plane = paint(first(':scope > .clusters > g > rect'));
  const plated = svg.querySelector(':scope > .edgeLabels > g > rect') ? paint(first(':scope > .edgeLabels > g > rect')) : plane;
  return { font: root.fontFamily, words: root.fill, quiet: root.fill, line, plane, plate: plated, items, inks: items.map(({ stroke }) => rgb(stroke, line)) };
}

export type LayersView = ReturnType<typeof createLayersView>;
// changed: there may be a frame to draw; resized: the frame must be drawn again before the page is painted.
export function createLayersView(layered: Layered, hint: string, changed: () => void, resized: (view: LayersView) => void) {
  const canvas = document.createElement('canvas'), paint = canvas.getContext('2d')!;
  canvas.className = 'reading-diagram-layers'; canvas.setAttribute('aria-hidden', 'true');
  let picture: HTMLElement | undefined, heard: AbortController | undefined, width = 0, height = 0, stale = true, lit = false, flows = 0;
  let pose: Pose = REST, aim: Pose = REST, placed: Placed | undefined, scene: LayersScene | undefined, made = '';
  const observer = new ResizeObserver(([{ contentRect }]) => {
    if (!contentRect.width || !contentRect.height || (contentRect.width === width && contentRect.height === height)) return;
    ({ width, height } = contentRect); placed = undefined; stale = true; resized(view);
  });
  const reach = (pose: Pose) => placed ? turnedTo(placed, pose, width, height) : pose;
  const turn = (yaw: number, pitch: number) => { aim = reach({ yaw: within(yaw, -1, 1), pitch: within(pitch, .1, 1.2) }); view.wake(); };
  const reset = () => turn(REST.yaw, REST.pitch);

  function listen(box: HTMLElement) {
    heard = new AbortController();
    const on = <K extends keyof HTMLElementEventMap>(kind: K, run: (event: HTMLElementEventMap[K]) => void) => box.addEventListener(kind, run, { signal: heard!.signal });
    let held: { x: number; y: number; aim: Pose } | null = null;
    on('pointerdown', event => {
      if (event.button || !event.isPrimary) return;
      box.setPointerCapture(event.pointerId); held = { x: event.clientX, y: event.clientY, aim };
    });
    on('pointermove', event => { if (held) turn(held.aim.yaw + (event.clientX - held.x) * BY_PIXEL, held.aim.pitch + (event.clientY - held.y) * BY_PIXEL); });
    on('lostpointercapture', () => { held = null; });
    // A press takes neither the focus from the message being typed nor selects the words around.
    on('mousedown', event => event.preventDefault());
    on('dblclick', reset); on('pointerenter', () => view.wake()); on('focus', () => view.wake());
    on('keydown', event => {
      const way = KEYS[event.key];
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !way && event.key !== 'Home') return;
      event.preventDefault(); event.stopPropagation();
      if (way) turn(aim.yaw + way[0] * BY_KEY, aim.pitch + way[1] * BY_KEY); else reset();
    });
  }
  // The picture shows its flat drawing again, and nothing of the layers is held.
  function free() {
    heard?.abort(); observer.disconnect(); scene?.dispose(); canvas.remove();
    canvas.width = canvas.height = width = height = 0; scene = placed = undefined; made = ''; stale = true; lit = false;
    picture?.classList.remove('is-layered');
    for (const name of ['role', 'tabindex', 'aria-label', 'title']) picture?.removeAttribute(name);
    picture = undefined;
  }
  // In a new picture of the same diagram (the reply was laid out again) the canvas goes over as it is, its last frame on it.
  function attach(next: HTMLElement) {
    if (picture === next) return;
    heard?.abort(); observer.disconnect(); picture = next;
    holdLayers(next, layered); next.shadowRoot!.querySelector('.drawing')!.append(canvas);
    for (const [name, value] of Object.entries({ role: 'img', tabindex: '0', 'aria-label': describeLayers(layered), title: hint })) next.setAttribute(name, value);
    listen(next); observer.observe(next);
  }
  // time: since the layers began to appear; still: a single frame with everything in place and no light.
  function draw(painter: Painter, now: number, step: number, time: number, still: boolean) {
    // Another size: turned no further than it can be read at now.
    if (!placed) { placed = arrange(layered, width, height); aim = reach(aim); }
    const ease = still ? 1 : 1 - Math.exp(-step / EASE), yaw = pose.yaw + (aim.yaw - pose.yaw) * ease, pitch = pose.pitch + (aim.pitch - pose.pitch) * ease;
    pose = Math.hypot(aim.yaw - yaw, aim.pitch - pitch) < .0005 ? aim : { yaw, pitch };
    const ratio = Math.min(devicePixelRatio, LARGEST / Math.max(width, height)), wide = Math.round(width * ratio), tall = Math.round(height * ratio);
    if (canvas.width !== wide || canvas.height !== tall) { canvas.width = wide; canvas.height = tall; }
    // The words are painted at about the size they are seen, in half steps, so a card on its way open does not paint them in every frame.
    const { scale: largest, columns } = placed, density = Math.ceil(largest * ratio * 2.2) / 2, key = `${columns} ${density}`;
    if (key !== made) {
      scene?.dispose(); made = key;
      scene = painter.buildLayers(placed, layered, lookOf(picture!.shadowRoot!.querySelector('.drawing > svg')!), density);
    }
    const { scale, middle } = fitted(placed, pose, width, height), glow = still ? 0 : within((flows - now) / FADE, 0, 1);
    painter.paintLayers(scene!, paint, { view: viewMatrix(pose, scale, middle, width, height), size: [width, height], scale, ratio, time, clock: now / 1000 % 3600, glow });
    lit = glow > 0; stale = false;
  }
  const view = {
    attach, free, draw,
    wake() { flows = performance.now() + FLOWS + layered.layers.length * 200; changed(); },
    outdate() { stale = true; },
    built: () => !!scene,
    shown: () => !!picture,
    // A frame is owed whatever else stands still: nothing, or another size, is on the canvas.
    owes: () => stale && width > 0,
    moves: (now: number) => width > 0 && (lit || now < flows || pose !== aim),
  };
  return view;
}
