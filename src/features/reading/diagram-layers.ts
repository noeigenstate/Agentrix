import { drawnFlow, type Box } from './diagram-look.ts';

// A reply's ```3d block, an ordinary flowchart, as layers in depth: each group of its finished drawing is a thin plane, the first at the
// back and highest, with its boxes set out on it in rows. Everything is read from the sanitized drawing (markdown-diagram.ts) by its
// attributes, never from the text again; one that cannot be told apart for certain, or would be too small to read, has no layers and
// stays the flat flowchart. Only numbers here, and no style or size of the page is read, so a block's height is known before it is shown.
export type Ends = { start: boolean; end: boolean };
type Shape = 'box' | 'round' | 'diamond';
type Line = Ends & { label: string; dashed: boolean; thick: boolean };
export type Drawn = {
  groups: { box: Box; title: string }[]; nodes: { box: Box; words: string[]; shape: Shape }[]; lines: (Line & { from: string | null; to: string | null })[];
};
export type Item = { words: string[]; shape: Shape; width: number; height: number };
// The height that shows it at its best (px), and the least its labels can still be read at.
export type Heights = { most: number; least: number };
// A link's ends count the boxes and, after them, the layers: a line may lead to a whole group.
export type Layered = { layers: { title: string; items: number[] }[]; items: Item[]; links: (Line & { from: number; to: number })[]; wide: Heights; narrow: Heights };
type Plan = Pick<Layered, 'layers' | 'items' | 'links'>;
export type Pose = { yaw: number; pitch: number };

// The type of the labels (px) and its line. MOST: the most layers and boxes drawn in depth. READABLE: the smallest a label is drawn.
export const TYPE = 14, ROW = 18, LAYERS = 8, ITEMS = 40;
const READABLE = 9.5, LARGEST = 1.1, AIR = 14;
// The widths a block's height is made for: a conversation in an opened project, and in a card of at most 480px (reading-marks.css).
const WIDE = 560, NARROW = 300, TALLEST = 640, SHORTEST = 180;
export const REST: Pose = { yaw: -.2, pitch: .6 };

// About how wide words are, since nothing may be measured here; the painter fits them into it.
export const wordsWidth = (words: string) => [...words].reduce((sum, char) => sum + (char > '\u2e7f' ? TYPE : TYPE * .6), 0);

function itemOf({ words, shape }: Drawn['nodes'][number]): Item {
  const width = Math.max(0, ...words.map(wordsWidth)), height = Math.max(1, words.length) * ROW;
  return shape === 'diamond' ? { words, shape, width: Math.max(96, width * 1.3 + 40), height: height * 1.4 + 34 }
    : { words, shape, width: Math.max(76, width + (shape === 'round' ? 44 : 28)), height: height + (shape === 'round' ? 26 : 18) };
}

const holds = (frame: Box, box: Box) => {
  const x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2;
  return x > frame.left && x < frame.right && y > frame.top && y < frame.bottom;
};
const area = (box: Box) => (box.right - box.left) * (box.bottom - box.top);

// The layers of a drawing in the order its text gives its groups; a box belongs to the innermost group around it. Boxes in no group are a
// layer of their own, before the others when more of its lines lead out than in, else after them. Null for a drawing with fewer than two
// layers, too many of anything, a line with an unclear end or one to a group none of whose boxes stands in it alone.
export function layersFrom({ groups, nodes, lines }: Drawn): Layered | null {
  if (nodes.length > ITEMS) return null;
  const home = nodes.map(({ box }) => groups.filter(group => holds(group.box, box)).sort((a, b) => area(a.box) - area(b.box))[0]);
  const layers = groups.map(group => ({ id: group.box.id, title: group.title, items: nodes.flatMap((_, index) => home[index] === group ? [index] : []) }));
  const loose = nodes.flatMap((_, index) => home[index] ? [] : [index]);
  if (loose.length) {
    const out = lines.reduce((sum, { from, to }) => sum + Number(loose.some(index => nodes[index].box.id === from)) - Number(loose.some(index => nodes[index].box.id === to)), 0);
    layers[out >= 0 ? 'unshift' : 'push']({ id: '', title: '', items: loose });
  }
  const shown = layers.filter(({ items }) => items.length);
  if (shown.length < 2 || shown.length > LAYERS) return null;
  const places = new Map([...nodes.map(({ box }) => box.id), ...shown.map(({ id }) => id)].map((id, index) => [id, index]));
  const links = lines.map(line => ({ ...line, from: places.get(line.from ?? '') ?? -1, to: places.get(line.to ?? '') ?? -1 }));
  if (links.some(({ from, to }) => from < 0 || to < 0)) return null;
  const plan = { layers: shown.map(({ title, items }) => ({ title, items })), items: nodes.map(itemOf), links }, wide = heightsAt(plan, WIDE), narrow = heightsAt(plan, NARROW);
  return wide && narrow && { ...plan, wide, narrow };
}
// None for a drawing whose labels cannot be read at this width in any height a reply gives it.
function heightsAt(plan: Plan, width: number): Heights | null {
  const { scale, tall } = arrange(plan, width, TALLEST), smallest = READABLE / TYPE;
  if (scale < smallest) return null;
  const height = (scale: number, tall: number) => Math.round(Math.max(SHORTEST, scale * tall + 2 * AIR));
  const least = rowsOf(plan).map(columns => place(plan, columns)).filter(({ across }) => (width - 2 * AIR) / across >= smallest).map(({ tall }) => height(smallest, tall));
  return { most: height(scale, tall), least: Math.min(...least) };
}

// Read by attributes alone, so it lays nothing out.
export function readLayers(svg: SVGSVGElement) {
  const { nodes, groups, boxes, lines } = drawnFlow(svg), byId = new Map(boxes.map(box => [box.id, box]));
  if (boxes.length !== nodes.length + groups.length || byId.size !== boxes.length) return null;
  const rows = (piece: Element) => [...piece.querySelectorAll('text')].flatMap(text => {
    const lines = text.querySelectorAll(':scope > tspan[x]');
    return (lines.length ? [...lines] : [text]).map(line => line.textContent!.trim());
  }).filter(Boolean);
  const labels = new Map([...svg.querySelectorAll<SVGGElement>(':scope > .edgeLabels > g')].map(label => [label.dataset.id, rows(label).join(' ')]));
  return layersFrom({
    groups: groups.map(group => ({ box: byId.get(group.dataset.id!)!, title: rows(group).join(' ') })),
    nodes: nodes.map(node => ({ box: byId.get(node.dataset.id!)!, words: rows(node),
      shape: node.dataset.role === 'decision' ? 'diamond' : node.querySelector(':scope > :is(circle, ellipse)') ? 'round' : 'box' })),
    lines: lines.map(({ edge, from, to }) => {
      const heads = edge.querySelectorAll(':scope > .marker').length;
      return { from, to, start: heads > 1, end: heads > 0, label: labels.get(edge.dataset.id) ?? '', dashed: /edge-pattern-(?:dotted|dashed)/.test(edge.getAttribute('class')!),
        thick: edge.classList.contains('edge-thickness-thick') };
    }),
  });
}

// The drawing in words: each layer with its boxes, then each link.
export function describeLayers({ layers, items, links }: Layered) {
  const words = items.map(item => item.words.join(' ')), name = (at: number) => words[at] ?? layers[at - items.length].title;
  const planes = layers.map(({ title, items }) => (title ? `${title}: ` : '') + items.map(at => words[at]).join(', '));
  return [...planes, ...links.map(({ from, to, start, end, label }) => `${name(from)} ${start ? '↔' : end ? '→' : '–'} ${name(to)}${label ? ` (${label})` : ''}`)].join('. ');
}

// Points are pixels of the drawing, x to the right, y down and z towards the reader. DISTANCE: how far the reader stands; the nearer, the
// stronger the perspective.
const DISTANCE = 2600;
const axes = ({ yaw, pitch }: Pose) => {
  const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
  return [[cy, 0, sy], [-sy * sp, cp, cy * sp], [-sy * cp, -sp, cy * cp]];
};
export function project(point: number[], pose: Pose) {
  const [x, y, z] = axes(pose).map(axis => axis.reduce((sum, value, index) => sum + value * point[index], 0)), away = 1 - z / DISTANCE;
  return [x / away, y / away];
}
// The room those points take at an angle: how wide and tall, and its middle. Asked for in each frame of a turn, so it makes nothing for a point.
function roomOf(points: number[][], pose: Pose) {
  const [a, b, c] = axes(pose), along = (axis: number[], [x, y, z]: number[]) => axis[0] * x + axis[1] * y + axis[2] * z;
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const point of points) {
    const away = 1 - along(c, point) / DISTANCE, x = along(a, point) / away, y = along(b, point) / away;
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  return { middle: [(left + right) / 2, (top + bottom) / 2], across: right - left, tall: bottom - top };
}
// The same as WebGL takes it, column by column: `middle` of the drawing at that angle (fitted) stands in the middle of a view width by height px.
export function viewMatrix(pose: Pose, scale: number, middle: number[], width: number, height: number) {
  const [x, y, z] = axes(pose), row = (axis: number[], mid: number, by: number) => [...axis.map((value, index) => (value + mid * z[index] / DISTANCE) * by), -mid * by];
  const rows = [row(x, middle[0], 2 * scale / width), row(y, middle[1], -2 * scale / height), [0, 0, 0, 0], [...z.map(value => -value / DISTANCE), 1]];
  return [0, 1, 2, 3].flatMap(column => rows.map(values => values[column]));
}

// A flat piece of the scene, x and y its centre: a layer's plane, a box, or a link's label. layer: whose turn it is drawn in.
export type Face = { x: number; y: number; z: number; width: number; height: number; layer: number; at: number } & ({ plane: number } | { item: number } | { label: string });
// A link's points in space with how far along it each lies; layers: for each stretch between two, the layer nearest to it.
export type Path = { points: number[][]; along: number[]; layers: number[]; at: number; link: number };
// points: every corner and point of it all, which tell the room it takes at an angle; middle, tall and scale: of the layers at rest.
export type Placed = { faces: Face[]; paths: Path[]; points: number[][]; columns: number; middle: number[]; tall: number; scale: number; settled: number };

const GAP = 30, HEAD = 26, PAD = 16, RAISED = 10, BETWEEN = 34, STEPS = 16;
// One layer after another (ms), ENTER each; links once both of their ends are there.
export const ENTER = 420;
const STAGGER = 200;
type Spot = { x: number; y: number; z: number; width: number; height: number; layer: number };

// A link's curve, by its four points. Between layers, or rows, it leaves the edge that faces the other end; beside each other in a row two
// boxes are joined straight, and any others of a row, or a box with itself, by a bow under the row. aside: past others between the same two.
function curveOf(from: Spot, to: Spot, aside: number, beside: boolean) {
  const across = to.z - from.z, down = Math.sign(across || to.y - from.y), self = from === to;
  if (!down && beside) {
    const right = Math.sign(to.x - from.x), start = [from.x + right * from.width / 2, from.y + aside, from.z], end = [to.x - right * to.width / 2, to.y + aside, to.z];
    return [start, start, end, end];
  }
  const leaves = down || 1, enters = -down || 1, reach = down ? Math.min(40, 14 + Math.abs(to.y - from.y) / 3) : 24, turn = self ? from.width / 4 : 0;
  const start = [from.x + aside + turn, from.y + leaves * from.height / 2, from.z], end = [to.x + aside - turn, to.y + enters * to.height / 2, to.z];
  return [start, [start[0], start[1] + leaves * reach, start[2] + across * .2], [end[0], end[1] + enters * reach, end[2] - across * .2], end];
}
const onCurve = (curve: number[][], t: number) => [0, 1, 2].map(axis => {
  const [a, b, c, d] = curve.map(point => point[axis]), u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
});

// The boxes of each layer in rows of so many, on planes of one width; the layers stand so far apart that at rest none covers the next.
function setOut({ layers, items, links }: Plan, columns: number) {
  const home = items.map((_, index) => layers.findIndex(layer => layer.items.includes(index)));
  const rooms = layers.map((_, layer) => Math.max(GAP, ...links.map(({ from, to, label }) => label && from !== to && home[from] === layer && home[to] === layer ? wordsWidth(label) + 34 : 0)));
  const plans = layers.map(({ title, items: own }, layer) => {
    const rows = Array.from({ length: Math.ceil(own.length / columns) }, (_, row) => own.slice(row * columns, (row + 1) * columns));
    const heights = rows.map(row => Math.max(...row.map(at => items[at].height))), widths = rows.map(row => row.reduce((sum, at) => sum + items[at].width, (row.length - 1) * rooms[layer]));
    const head = title ? HEAD : PAD, height = head + heights.reduce((sum, value) => sum + value, (rows.length - 1) * BETWEEN) + PAD + 4;
    return { rows, heights, widths, head, height, width: Math.max(...widths, wordsWidth(title)) + 2 * PAD };
  });
  const width = Math.max(...plans.map(plan => plan.width)), apart = links.some(({ label }) => label) ? 40 : 26, spots: Spot[] = [], depths = [0];
  const deep = (from: number, to: number) => ((plans[from].height + plans[to].height) / 2 * Math.cos(REST.pitch) + apart) / Math.sin(REST.pitch);
  for (let layer = 1; layer < plans.length; layer++) depths.push(depths[layer - 1] + deep(layer - 1, layer));
  const planes = plans.map(({ rows, heights, widths, head, height }, layer): Spot => {
    const z = depths[layer] - depths.at(-1)! / 2;
    let top = head - height / 2;
    rows.forEach((row, index) => {
      let left = -widths[index] / 2;
      for (const at of row) {
        const { width, height } = items[at];
        spots[at] = { x: left + width / 2, y: top + heights[index] / 2, z: z + RAISED, width, height, layer };
        left += width + rooms[layer];
      }
      top += heights[index] + BETWEEN;
    });
    return { x: 0, y: 0, z, width, height, layer };
  });
  const beside = (from: number, to: number) => plans.some(({ rows }) => rows.some(row => row.includes(from) && row.includes(to) && Math.abs(row.indexOf(from) - row.indexOf(to)) === 1));
  return { planes, spots, beside };
}

const cornersOf = ({ x, y, z, width, height }: Omit<Spot, 'layer'>) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([right, down]) => [x + right * width / 2, y + down * height / 2, z]);
function place(plan: Plan, columns: number): Omit<Placed, 'scale'> & { across: number } {
  const { links } = plan, { planes, spots, beside } = setOut(plan, columns), ends = [...spots, ...planes], depths = planes.map(plane => plane.z);
  const nearest = (z: number) => depths.reduce((best, depth, layer) => Math.abs(depth - z) < Math.abs(depths[best] - z) ? layer : best, 0);
  const same = new Map<string, number>(), told = new Map<string, number>();
  const later = (key: string, map: Map<string, number>) => { const count = map.get(key) ?? 0; map.set(key, count + 1); return count; };
  const faces: Face[] = [...planes.map((plane, layer) => ({ ...plane, plane: layer, at: layer * STAGGER })),
    ...spots.map((spot, item) => ({ ...spot, item, at: spot.layer * STAGGER + 60 }))];
  const paths = links.map(({ from, to, label }, link): Path => {
    const count = later(String([from, to].sort()), same), aside = Math.ceil(count / 2) * (count % 2 ? 14 : -14), next = beside(from, to);
    const curve = curveOf(ends[from], ends[to], aside, next), bow = !next && ends[from].z === ends[to].z && ends[from].y === ends[to].y;
    const points = Array.from({ length: STEPS + 1 }, (_, index) => onCurve(curve, index / STEPS)), along = [0], at = (Math.max(ends[from].layer, ends[to].layer) + .5) * STAGGER;
    for (let index = 1; index < points.length; index++) along.push(along[index - 1] + Math.hypot(...points[index].map((value, axis) => value - points[index - 1][axis])));
    if (label) {
      const [x, y, z] = onCurve(curve, (bow ? [.3, .7, .5] : [.5, .36, .64])[later(String([ends[from].layer, ends[to].layer].sort()), told) % 3]);
      faces.push({ x, y, z: z + 1, width: wordsWidth(label) + 14, height: 22, layer: nearest(z), at, label });
    }
    return { points, along, layers: points.slice(1).map((point, index) => nearest((point[2] + points[index][2]) / 2)), at, link };
  });
  const points = [...faces.flatMap(cornersOf), ...paths.flatMap(path => path.points)];
  return { faces, paths, points, columns, ...roomOf(planes.flatMap(cornersOf), REST), settled: planes.length * STAGGER + ENTER };
}

// How many boxes a row may hold, the most first.
const rowsOf = ({ layers }: Plan) => Array.from({ length: Math.max(...layers.map(({ items }) => items.length)) }, (_, index) => index + 1).reverse();

// The layers set out for a view width by height px: with as many boxes in a row as leaves them largest, the fewest rows among equals.
export function arrange(plan: Plan, width: number, height: number): Placed {
  let best: Placed | undefined;
  for (const columns of rowsOf(plan)) {
    const { across, ...placed } = place(plan, columns), scale = Math.max(.05, Math.min(LARGEST, (width - 2 * AIR) / across, (height - 2 * AIR) / placed.tall));
    if (!best || scale > best.scale + .01) best = { ...placed, scale };
  }
  return best!;
}

// It all, turned to that angle, whole in a view width by height px: at its size at rest, smaller where it takes more room. It changes with the angle
// without a step, so nothing jumps as it turns.
export function fitted({ points, scale }: Placed, pose: Pose, width: number, height: number) {
  const { middle, across, tall } = roomOf(points, pose);
  return { middle, scale: Math.max(.05, Math.min(scale, (width - 2 * AIR) / across, (height - 2 * AIR) / tall)) };
}
// How much of its size a label keeps the way it is seen smallest: turned away, a plane is narrowed one way however near it is. The least of all the layers.
function kept(planes: { corners: number[][]; width: number; height: number }[], pose: Pose) {
  return Math.min(...planes.map(({ corners, width, height }) => {
    const [at, right, , down] = corners.map(corner => project(corner, pose));
    const [a, b] = right.map((value, axis) => (value - at[axis]) / width), [c, d] = down.map((value, axis) => (value - at[axis]) / height);
    return (Math.hypot(a + d, b - c) - Math.hypot(a - d, b + c)) / 2;
  }));
}
// How far it turns from rest towards that angle: to the side and up or down, each until its labels, all of it in view, would be seen smaller than the smallest
// that are drawn at rest (or than its own are there). Seen flatter it has more room to the side, so that goes first; steeper it has less, so that goes last.
export function turnedTo(placed: Placed, { yaw, pitch }: Pose, width: number, height: number): Pose {
  const planes = placed.faces.filter(face => 'plane' in face).map(face => ({ corners: cornersOf(face), width: face.width, height: face.height }));
  const sizeAt = (pose: Pose) => fitted(placed, pose, width, height).scale * kept(planes, pose), rest = fitted(placed, REST, width, height).scale;
  const least = Math.min(rest, READABLE / TYPE) * kept(planes, REST) - 1e-6;
  const reach = (from: number, to: number, pose: (value: number) => Pose) => {
    const at = (part: number) => part === 1 ? to : from + (to - from) * part, reads = (part: number) => sizeAt(pose(at(part))) >= least;
    let part = 0;
    while (part < 1 && reads(part + 1 / 16)) part += 1 / 16;
    for (let step = 1 / 32; part < 1 && step > .001; step /= 2) if (reads(part + step)) part += step;
    return at(part);
  };
  const tip = (yaw: number) => reach(REST.pitch, pitch, value => ({ yaw, pitch: value })), swing = (pitch: number) => reach(REST.yaw, yaw, value => ({ yaw: value, pitch }));
  if (pitch < REST.pitch) { const tipped = tip(REST.yaw); return { yaw: swing(tipped), pitch: tipped }; }
  const swung = swing(REST.pitch);
  return { yaw: swung, pitch: tip(swung) };
}
