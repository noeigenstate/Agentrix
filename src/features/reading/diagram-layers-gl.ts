import { BufferAttribute, BufferGeometry, CanvasTexture, DoubleSide, LinearMipmapLinearFilter, Mesh, RawShaderMaterial, Scene, type Texture } from 'three';
import { ENTER, ROW, TYPE, type Face, type Layered, type Placed } from './diagram-layers.ts';

// The layers of a ```3d block (diagram-layers.ts) as one mesh, drawn in a single call on the window's one WebGL context
// (diagram-stage-gl.ts): every plane, box and label is a flat piece of one picture painted here once, every link a ribbon as wide on
// screen as its line, with its arrowhead and its lights worked out in the shader. So a frame changes a few numbers and uploads nothing.
type Paint = { fill: string; stroke: string };
export type Look = { font: string; words: string; quiet: string; line: number[]; inks: number[][]; plane: Paint; plate: Paint; items: Paint[] };
// view: diagram-layers.ts viewMatrix; size: the view in CSS pixels; scale: its pixels to one of the drawing; glow: how bright the lights are.
export type LayersFrame = { view: number[]; size: number[]; scale: number; ratio: number; time: number; clock: number; glow: number };
export type LayersScene = { scene: Scene; picture: Texture; line: number[]; dispose: () => void };

// EDGE: room around each piece for its line's soft edge (px of the drawing). SIDE: the picture's longest side, PIXELS all it may have.
// HALF: half a ribbon (CSS px), room for a light. SPEED and APART (px) as a flat flowchart's lights (diagram-stage-gl.ts).
const EDGE = 2, SIDE = 2048, PIXELS = 3_500_000, HALF = 6, SPEED = 42, APART = 150;
const VERTEX = `precision highp float;
attribute vec3 position, aToward, aInk; attribute vec4 aMap; attribute vec2 aTurn;
uniform mat4 uView; uniform vec2 uSize; uniform float uTime;
varying vec4 vMap; varying vec3 vInk; varying float vShown, vLine;
void main() {
  float t = clamp((uTime - aTurn.x) / ${ENTER.toFixed(1)}, 0.0, 1.0);
  vShown = t * t * (3.0 - 2.0 * t); vMap = aMap; vInk = aInk; vLine = aTurn.y;
  vec3 at = position - vec3(0.0, 0.0, (1.0 - vShown) * 36.0);
  gl_Position = uView * vec4(at, 1.0);
  if (aTurn.y > 0.5) {
    vec4 next = uView * vec4(at + aToward, 1.0);
    vec2 way = (next.xy / next.w - gl_Position.xy / gl_Position.w) * uSize;
    way /= max(length(way), 0.0001);
    gl_Position.xy += vec2(-way.y, way.x) * aMap.x * ${(HALF * 2).toFixed(1)} / uSize * gl_Position.w;
  }
}`;
// A link's aMap: side, px along it, its length, and its kind as bits (1 an arrowhead at its start, 2 at its end, 4 dashed, 8 thick).
const FRAGMENT = `precision highp float;
uniform sampler2D uPicture; uniform vec3 uLine; uniform float uRatio, uScale, uClock, uGlow;
varying vec4 vMap; varying vec3 vInk; varying float vShown, vLine;
float bit(float value) { return mod(floor(vMap.w / value + 0.01), 2.0); }
void main() {
  if (vLine < 0.5) { gl_FragColor = texture2D(uPicture, vMap.xy) * vShown; return; }
  float off = abs(vMap.x) * ${HALF.toFixed(1)}, along = vMap.y * uScale, size = vMap.z * uScale, soft = 0.6 / uRatio;
  float start = bit(1.0) > 0.5 ? along : 99.0, end = bit(2.0) > 0.5 ? size - along : 99.0, near = min(start, end);
  float wide = near < 9.0 ? near * 0.45 : 0.75 + bit(8.0);
  float body = 1.0 - smoothstep(wide - soft, wide + soft, off);
  if (bit(4.0) > 0.5 && near >= 9.0) body *= step(mod(along, 7.0), 4.0);
  float gap = size / max(1.0, floor(size / ${APART.toFixed(1)} + 0.5)), behind = mod(uClock * ${SPEED.toFixed(1)} - along, gap);
  float light = 1.0 - smoothstep(0.8, 3.5, length(vec2(min(behind, gap - behind), off)));
  float tail = behind < 14.0 ? (1.0 - behind / 14.0) * 0.5 * (1.0 - smoothstep(0.6, 2.2, off)) : 0.0;
  float lit = max(light, tail) * uGlow * min(1.0, min(along / 10.0, (size - along) / 14.0));
  float a = max(body, lit);
  gl_FragColor = vec4(mix(uLine, vInk, lit), 1.0) * a * vShown;
}`;

type Spot = { left: number; top: number };
// Where each piece stands in the picture, in rows, at so many of its pixels to one of the drawing: as many as asked, while it stays in bounds.
function pack(faces: Face[], density: number): { spots: Spot[]; width: number; height: number; density: number } {
  const spots: Spot[] = [], limit = Math.min(density, SIDE / (Math.max(...faces.map(face => face.width)) + 2 * EDGE + 4));
  let left = 0, top = 0, row = 0, wide = 0;
  for (const face of faces) {
    const width = Math.ceil((face.width + 2 * EDGE) * limit) + 2, height = Math.ceil((face.height + 2 * EDGE) * limit) + 2;
    if (left + width > SIDE) { top += row; left = row = 0; }
    spots.push({ left, top }); left += width; row = Math.max(row, height); wide = Math.max(wide, left);
  }
  return top + row > SIDE || wide * (top + row) > PIXELS ? pack(faces, limit * .8) : { spots, width: wide, height: top + row, density: limit };
}

function outline(paint: CanvasRenderingContext2D, shape: string, x: number, y: number, width: number, height: number, radius = 8) {
  paint.beginPath();
  if (shape === 'round') paint.ellipse(x, y, width / 2, height / 2, 0, 0, Math.PI * 2);
  else if (shape === 'diamond') { paint.moveTo(x, y - height / 2); paint.lineTo(x + width / 2, y); paint.lineTo(x, y + height / 2); paint.lineTo(x - width / 2, y); paint.closePath(); }
  else paint.roundRect(x - width / 2, y - height / 2, width, height, radius);
}

function paintFaces({ faces }: Placed, { layers, items }: Layered, look: Look, asked: number) {
  const { spots, width, height, density } = pack(faces, asked), canvas = document.createElement('canvas');
  Object.assign(canvas, { width, height });
  const paint = canvas.getContext('2d')!;
  const write = (words: string, x: number, y: number, room: number, color: string, type = TYPE) => {
    paint.font = `${type}px ${look.font}`; paint.fillStyle = color; paint.fillText(words, x, y, room);
  };
  const fill = ({ fill, stroke }: Paint, line: number) => { paint.fillStyle = fill; paint.fill(); paint.strokeStyle = stroke; paint.lineWidth = line; paint.stroke(); };
  paint.textBaseline = 'middle';
  faces.forEach((face, index) => {
    const { left, top } = spots[index];
    // Counted from the piece's middle, in pixels of the drawing.
    paint.setTransform(density, 0, 0, density, left + 1 + (face.width / 2 + EDGE) * density, top + 1 + (face.height / 2 + EDGE) * density);
    paint.textAlign = 'center';
    if ('plane' in face) {
      outline(paint, 'box', 0, 0, face.width, face.height, 12);
      paint.globalAlpha = .86; fill(look.plane, 1); paint.globalAlpha = 1;
      paint.textAlign = 'left';
      write(layers[face.plane].title, -face.width / 2 + 16, -face.height / 2 + 15, face.width - 32, look.quiet, 12);
      // Its boxes stand off it: the soft shadow of each lies on it.
      for (const other of faces) {
        if (!('item' in other) || other.layer !== face.layer) continue;
        paint.save();
        Object.assign(paint, { shadowColor: 'rgb(0 0 0 / .5)', shadowBlur: 10 * density, shadowOffsetY: 5 * density, fillStyle: look.plane.fill });
        outline(paint, items[other.item].shape, other.x, other.y, other.width - 2, other.height - 2); paint.fill(); paint.restore();
      }
    } else if ('item' in face) {
      const { words, shape } = items[face.item];
      outline(paint, shape, 0, 0, face.width, face.height); fill(look.items[face.item], 1.5);
      words.forEach((line, row) => write(line, 0, (row - (words.length - 1) / 2) * ROW + 1, face.width - 12, look.words));
    } else {
      outline(paint, 'box', 0, 0, face.width, face.height, 6); fill(look.plate, 1); write(face.label, 0, 1, face.width - 8, look.quiet);
    }
  });
  return { canvas, spots, density };
}

// Everything in the order it is painted, so nothing is sorted and no depth is kept: layer by layer from the back, on each its plane, the
// stretches of the links nearest to it, its boxes, then its labels. A link so never strikes through the words of a box.
export function buildLayers(material: RawShaderMaterial, placed: Placed, layered: Layered, look: Look, asked: number): LayersScene {
  const { canvas, spots, density } = paintFaces(placed, layered, look, asked), { faces, paths } = placed;
  const at: number[] = [], toward: number[] = [], map: number[] = [], ink: number[] = [], turn: number[] = [], index: number[] = [];
  const corner = (point: number[], way: number[], values: number[], color: number[], turns: number[]) => {
    at.push(...point); toward.push(...way); map.push(...values); ink.push(...color); turn.push(...turns);
  };
  const join = () => { const first = at.length / 3 - 4; index.push(first, first + 1, first + 2, first, first + 2, first + 3); };
  const lay = (face: Face) => {
    const { left, top } = spots[faces.indexOf(face)], width = face.width / 2 + EDGE, height = face.height / 2 + EDGE;
    for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      corner([face.x + x * width, face.y + y * height, face.z], [0, 0, 0],
        [(left + 1 + (x + 1) * width * density) / canvas.width, (top + 1 + (y + 1) * height * density) / canvas.height, 0, 0], [0, 0, 0], [face.at, 0]);
    }
    join();
  };
  layered.layers.forEach((_, layer) => {
    const own = faces.filter(face => face.layer === layer);
    own.filter(face => 'plane' in face).forEach(lay);
    for (const { points, along, layers, at: begins, link } of paths) {
      const { from, start, end, dashed, thick } = layered.links[link], kind = Number(start) + 2 * Number(end) + 4 * Number(dashed) + 8 * Number(thick);
      const way = (step: number) => {
        const before = points[Math.max(0, step - 1)], after = points[Math.min(points.length - 1, step + 1)];
        return before.map((value, axis) => (after[axis] - value) / 8);
      };
      layers.forEach((nearest, step) => {
        if (nearest !== layer) return;
        for (const [side, end] of [[-1, 0], [1, 0], [1, 1], [-1, 1]]) corner(points[step + end], way(step + end), [side, along[step + end], along.at(-1)!, kind], look.inks[from] ?? look.line, [begins, 1]);
        join();
      });
    }
    own.filter(face => 'item' in face).forEach(lay); own.filter(face => 'label' in face).forEach(lay);
  });
  const shape = new BufferGeometry(), picture = new CanvasTexture(canvas), scene = new Scene();
  for (const [name, values, size] of [['position', at, 3], ['aToward', toward, 3], ['aMap', map, 4], ['aInk', ink, 3], ['aTurn', turn, 2]] as const) {
    shape.setAttribute(name, new BufferAttribute(new Float32Array(values), size));
  }
  shape.setIndex(index);
  // Once the picture is on the graphics card its canvas is let go.
  Object.assign(picture, { flipY: false, premultiplyAlpha: true, minFilter: LinearMipmapLinearFilter, anisotropy: 4, onUpdate: () => { canvas.width = canvas.height = 0; } });
  const mesh = new Mesh(shape, material);
  mesh.frustumCulled = false; scene.add(mesh);
  return { scene, picture, line: look.line, dispose: () => { shape.dispose(); picture.dispose(); } };
}

// The one material all layered diagrams are drawn with, told of each before its frame.
export function layersMaterial() {
  const uniforms = Object.fromEntries('uView uSize uTime uPicture uLine uRatio uScale uClock uGlow'.split(' ').map(name => [name, { value: null as unknown }]));
  return new RawShaderMaterial({ vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms, transparent: true, premultipliedAlpha: true, depthTest: false, depthWrite: false, side: DoubleSide });
}
export function tellMaterial({ uniforms }: RawShaderMaterial, { picture, line }: LayersScene, { view, size, scale, ratio, time, clock, glow }: LayersFrame) {
  const values = { uView: view, uSize: size, uTime: time, uPicture: picture, uLine: line, uRatio: ratio, uScale: scale, uClock: clock, uGlow: glow };
  for (const [name, value] of Object.entries(values)) uniforms[name].value = value;
}
