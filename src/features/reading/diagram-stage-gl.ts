import {
  BufferAttribute, BufferGeometry, Camera, DynamicDrawUsage, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, Points, RawShaderMaterial,
  Scene, WebGLRenderer, type IUniform,
} from 'three';
import { buildLayers, layersMaterial, tellMaterial, type LayersFrame, type LayersScene, type Look } from './diagram-layers-gl.ts';
import type { Layered, Placed } from './diagram-layers.ts';
import { ENTER, MARGIN, type Layout, type Route } from './diagram-stage.ts';

// diagram-stage.ts's layer, drawn with three.js on the window's one WebGL context and copied onto a diagram's own canvas.
// Everything here comes from the layout's numbers. Points are CSS pixels from the drawing's corner, MARGIN inside the layer's;
// time is ms, ratio the layer's own pixels to one of CSS.
// time: since the diagram's entrance began; clock: the flow's; lift: where the drawing stands; shade: where shadows fall.
export type Frame = { time: number; clock: number; ratio: number; lift: number[]; shade: number[] };
export type Painter = ReturnType<typeof createPainter>;
type Built = { scene: Scene; dots: BufferGeometry; flow: { route: Route; count: number }[]; dispose: () => void };

// A light every GAP pixels of a line, moving SPEED pixels a second, DOT pixels wide, with a short tail behind it; at its
// brightest GLOW opaque, so it shows on the line without glaring.
const SPEED = 42, GAP = 150, DOT = 7, GLOW = .85, TRAIL = [[0, GLOW], [4, GLOW * .45], [8, GLOW * .18]];
const CLIP = `vec2 at = (point + ${MARGIN.toFixed(1)}) / uView; gl_Position = vec4(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0);`;

// A soft shadow under each box, appearing with it and never over the box itself: outside its outline only.
const SHADOW_VERTEX = `precision highp float;
attribute vec2 position; attribute vec4 aRect; attribute vec3 aShape;
uniform vec2 uView, uShade; uniform float uTime;
varying vec2 vPoint; varying vec4 vRect; varying vec2 vShape; varying float vShown;
void main() {
  vec2 point = aRect.xy + uShade + position * (aRect.zw + 14.0);
  float t = clamp((uTime - aShape.z) / ${ENTER.toFixed(1)}, 0.0, 1.0);
  vPoint = point; vRect = aRect; vShape = aShape.xy; vShown = t * t * (3.0 - 2.0 * t);
  ${CLIP}
}`;
const SHADOW_FRAGMENT = `precision highp float;
uniform vec2 uShade, uLift; uniform vec4 uShadow;
varying vec2 vPoint; varying vec4 vRect; varying vec2 vShape; varying float vShown;
float outline(vec2 p) {
  vec2 size = vRect.zw;
  if (vShape.x < 0.5) { vec2 q = abs(p) - size + vShape.y; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - vShape.y; }
  if (vShape.x < 1.5) return (length(p / size) - 1.0) * min(size.x, size.y);
  return (abs(p.x) / size.x + abs(p.y) / size.y - 1.0) * min(size.x, size.y) * 0.7;
}
void main() {
  float fall = 1.0 - smoothstep(-4.0, 9.0, outline(vPoint - vRect.xy - uShade));
  float a = fall * smoothstep(0.5, 1.5, outline(vPoint - vRect.xy - uLift)) * vShown * uShadow.a;
  gl_FragColor = vec4(uShadow.rgb * a, a);
}`;
const DOT_VERTEX = `precision highp float;
attribute vec2 position; attribute float aAlpha; attribute vec3 aInk;
uniform vec2 uView, uLift; uniform float uSize;
varying float vAlpha; varying vec3 vInk;
void main() { vec2 point = position + uLift; vAlpha = aAlpha; vInk = aInk; gl_PointSize = uSize; ${CLIP} }`;
const DOT_FRAGMENT = `precision highp float;
varying float vAlpha; varying vec3 vInk;
void main() {
  float d = length(gl_PointCoord * 2.0 - 1.0), a = vAlpha * max(1.0 - smoothstep(0.2, 0.5, d), 0.4 * (1.0 - smoothstep(0.4, 1.0, d)));
  gl_FragColor = vec4(vInk * a, a);
}`;

const material = (vertexShader: string, fragmentShader: string, uniforms: Record<string, IUniform>) =>
  new RawShaderMaterial({ vertexShader, fragmentShader, uniforms, transparent: true, premultipliedAlpha: true, depthTest: false, depthWrite: false });

function build(layout: Layout, shadows: RawShaderMaterial, lights: RawShaderMaterial): Built {
  const boxes = new InstancedBufferGeometry();
  // Wound counter-clockwise as drawn: the corners are in pixels, whose y runs down.
  boxes.setIndex([0, 2, 1, 0, 3, 2]);
  boxes.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]), 2));
  boxes.setAttribute('aRect', new InstancedBufferAttribute(Float32Array.from(layout.shapes.flatMap(s => [s.x, s.y, s.hw, s.hh])), 4));
  boxes.setAttribute('aShape', new InstancedBufferAttribute(Float32Array.from(layout.shapes.flatMap(s => [s.kind, s.radius, s.at])), 3));
  boxes.instanceCount = layout.shapes.length;
  const flow = layout.routes.map(route => ({ route, count: route.length ? Math.max(1, Math.round(route.length / GAP)) : 0 }));
  const total = flow.reduce((sum, { count }) => sum + count, 0) * TRAIL.length, dots = new BufferGeometry();
  dots.setAttribute('position', new BufferAttribute(new Float32Array(total * 2), 2).setUsage(DynamicDrawUsage));
  dots.setAttribute('aAlpha', new BufferAttribute(new Float32Array(total), 1).setUsage(DynamicDrawUsage));
  // Each light keeps its line's colour, set once.
  dots.setAttribute('aInk', new BufferAttribute(Float32Array.from(flow.flatMap(({ route, count }) =>
    Array.from({ length: count * TRAIL.length }, () => route.ink).flat())), 3));
  const shadow = new Mesh(boxes, shadows), light = new Points(dots, lights), scene = new Scene();
  shadow.frustumCulled = light.frustumCulled = false;
  scene.add(shadow, light);
  return { scene, dots, flow, dispose: () => { boxes.dispose(); dots.dispose(); } };
}

// One light (or tail) at a distance along its line, faded in from the line's start, out before its arrow and under labels.
function place({ points, mask, length, step }: Route, at: number, weight: number, xy: Float32Array, alpha: Float32Array, index: number) {
  const along = Math.max(0, at) / step, near = Math.min(Math.floor(along), mask.length - 2), part = along - near;
  xy[index * 2] = points[near * 2] + (points[near * 2 + 2] - points[near * 2]) * part;
  xy[index * 2 + 1] = points[near * 2 + 1] + (points[near * 2 + 3] - points[near * 2 + 1]) * part;
  alpha[index] = at < 0 ? 0 : weight * mask[near] * Math.min(1, at / 10, (length - at) / 16);
}

function flowAt({ dots, flow }: Built, { time, clock }: Frame) {
  const points = dots.getAttribute('position') as BufferAttribute, alpha = dots.getAttribute('aAlpha') as BufferAttribute;
  let index = 0;
  for (const { route, count } of flow) {
    const t = Math.min(1, Math.max(0, (time - route.at) / ENTER)), shown = t * t * (3 - 2 * t);
    for (let dot = 0; dot < count; dot++) {
      const head = (clock * SPEED / 1000 + dot * route.length / count) % route.length;
      for (const [behind, weight] of TRAIL) place(route, head - behind, weight * shown, points.array as Float32Array, alpha.array as Float32Array, index++);
    }
  }
  points.needsUpdate = true; alpha.needsUpdate = true;
}

export function createPainter(canvas: HTMLCanvasElement, context: WebGL2RenderingContext) {
  const renderer = new WebGLRenderer({ canvas, context });
  // Drawn in the order added, shadows then lights: no sorting, which would also read 3D bounds these flat points lack.
  renderer.setClearColor(0, 0); renderer.setScissorTest(true); renderer.sortObjects = false;
  const camera = new Camera(), scenes = new Map<string, Built>(), common = { uView: { value: [1, 1] }, uLift: { value: [0, 0] } };
  const shadows = material(SHADOW_VERTEX, SHADOW_FRAGMENT, { ...common, uShade: { value: [0, 0] }, uTime: { value: 0 }, uShadow: { value: [0, 0, 0, .55] } });
  const lights = material(DOT_VERTEX, DOT_FRAGMENT, { ...common, uSize: { value: DOT } });
  let width = 0, height = 0, built = 0, layers: RawShaderMaterial | undefined;
  // A scene is drawn in the canvas's lower left corner, the corner WebGL counts from, and copied from there.
  const copy = (scene: Scene, target: CanvasRenderingContext2D) => {
    const { width: w, height: h } = target.canvas;
    if (w > width || h > height) renderer.setSize(width = Math.max(w, width), height = Math.max(h, height), false);
    renderer.setViewport(0, 0, w, h); renderer.setScissor(0, 0, w, h);
    renderer.render(scene, camera);
    target.clearRect(0, 0, w, h);
    target.drawImage(canvas, 0, height - h, w, h, 0, 0, w, h);
  };
  return {
    built: () => built,
    // What stands on the graphics card for the diagrams.
    held: () => renderer.info.memory,
    // With no diagram left on the page the canvas they share gives its memory back.
    rest() { renderer.setSize(1, 1, false); width = height = 1; },
    buildLayers: (placed: Placed, layered: Layered, look: Look, density: number) => buildLayers(layers ??= layersMaterial(), placed, layered, look, density),
    paintLayers(scene: LayersScene, target: CanvasRenderingContext2D, frame: LayersFrame) { tellMaterial(layers!, scene, frame); copy(scene.scene, target); },
    forget(key: string) { scenes.get(key)?.dispose(); scenes.delete(key); },
    paint(key: string, layout: Layout, target: CanvasRenderingContext2D, frame: Frame) {
      let scene = scenes.get(key);
      if (!scene) { scenes.set(key, scene = build(layout, shadows, lights)); built++; }
      const { uShade, uTime } = shadows.uniforms;
      common.uView.value = [layout.width + 2 * MARGIN, layout.height + 2 * MARGIN]; common.uLift.value = frame.lift;
      uShade.value = frame.shade; uTime.value = frame.time; lights.uniforms.uSize.value = DOT * frame.ratio;
      flowAt(scene, frame);
      copy(scene.scene, target);
    },
  };
}
