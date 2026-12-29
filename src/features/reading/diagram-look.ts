// The look of a reply's diagrams (markdown-diagram.ts): their colours, type and lines, from the window's own sheet.
// Mermaid 13 paints every colour, width and face as var(--_<alias>) and declares the aliases in the drawing's own style
// attribute, which the sanitizer empties (diagram-guard.ts); this sheet declares them instead, from the theme's --diagram-*
// tokens, so every kind of diagram takes the app's palette and face. A flowchart's boxes are coloured by their place in the
// flow (dressDiagram): read from where its lines are drawn into data-role, an attribute the sanitizer lets no drawing carry.
// Mermaid reads the diagram's text as it was checked: nothing is taken out of it. The colours that text asks for, and the
// opacity, widths and dashes of boxes and lines, are painted over in the finished drawing (undress and the sheet); its type
// sizes stay, since the boxes are laid out by them. That text names boxes, lines and classes, so no name is trusted: a piece
// is known by the group of the drawing it stands in.
export type Role = 'start' | 'end' | 'decision' | 'step';
type Link = { from: string; to: string; both: boolean };
// A box's edges in the drawing; a frame is a group's, which a line meets at its border and whose boxes lie inside.
export type Box = { id: string; left: number; top: number; right: number; bottom: number; frame?: boolean };

const NUMBER = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi;
// The points of an outline: a polygon's, or a path's in the absolute commands Mermaid writes (an arc by where it ends).
export const outlinePoints = (outline: string) => [...outline.matchAll(/([A-Z]?)([^A-Z]+)/g)].flatMap(([, command, rest]) => {
  const values = rest.match(NUMBER)?.map(Number) ?? [], size = command === 'A' ? 7 : 2;
  return Array.from({ length: Math.floor(values.length / size) }, (_, index) => values.slice((index + 1) * size - 2, (index + 1) * size));
});

// The box a line's end is drawn at, within NEAR px of its edge (an arrow's line stops short of its tip); null when there is
// no such box, or more than one. A frame counts only where no box does: a box may stand near its group's border.
const NEAR = 12;
export function boxAt([x, y]: number[], boxes: Box[]) {
  const met = boxes.filter(({ left, top, right, bottom, frame }) => {
    const dx = Math.max(left - x, x - right), dy = Math.max(top - y, y - bottom);
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) <= NEAR && (!frame || Math.max(dx, dy) >= -NEAR);
  });
  const found = met.some(box => !box.frame) ? met.filter(box => !box.frame) : met;
  return found.length === 1 ? found[0].id : null;
}

// A box's outline (a path's d, a polygon's points, around the box's centre) is a diamond: a point at each of the four
// ends of its axes and none at its corners. Arcs and curves other than the rounded tips are some other shape.
export function isDiamond(outline: string) {
  if (/[^MLQZ\d\s,.eE+-]/.test(outline)) return false;
  const points = outlinePoints(outline);
  const wide = Math.max(0, ...points.map(([x]) => Math.abs(x))), tall = Math.max(0, ...points.map(([, y]) => Math.abs(y)));
  const near = (x: number, y: number) => points.some(([px, py]) => Math.abs(px - x * wide) < wide * .15 && Math.abs(py - y * tall) < tall * .15);
  return wide > 0 && tall > 0 && near(0, -1) && near(1, 0) && near(0, 1) && near(-1, 0) && !near(1, 1) && !near(-1, 1);
}

// Each box's place in the flow: a diamond decides; a box only leaving starts, one only reached ends; the rest are steps.
// The lines are followed from the boxes nothing leads to (the first box when every box is reached), and a line back to a
// box still on the way there is a loop, which neither reaches nor leaves: a retry that leads back to the start leaves it
// the start. A two-way or undirected line can be followed either way, a line from a box to itself not at all.
export function flowRoles(boxes: string[], links: Link[], decisions: Set<string>) {
  const next = new Map(boxes.map(box => [box, [] as string[]])), led = new Set<string>();
  for (const { from, to, both } of links) {
    if (from === to) continue;
    next.get(from)?.push(to); led.add(to);
    if (both) next.get(to)?.push(from);
  }
  const reached = new Set<string>(), leaving = new Set<string>(), walking = new Set<string>(), walked = new Set<string>();
  const walk = (box: string) => {
    walking.add(box);
    for (const to of next.get(box)!) {
      if (walking.has(to)) continue;
      leaving.add(box); reached.add(to);
      if (!walked.has(to)) walk(to);
    }
    walking.delete(box); walked.add(box);
  };
  for (const box of [...boxes.filter(box => !led.has(box)), ...boxes]) if (!walked.has(box)) walk(box);
  const role = (box: string): Role => decisions.has(box) ? 'decision' : !reached.has(box) && leaving.has(box) ? 'start'
    : !leaving.has(box) && reached.has(box) ? 'end' : 'step';
  return new Map(boxes.map(box => [box, role(box)]));
}

// Mermaid's arrowhead (tip, then the two corners of its base) made slimmer and notched, its tip and length kept so it
// still meets its line.
const ARROW = /^M(-?[\d.]+),(-?[\d.]+)L(-?[\d.]+),(-?[\d.]+)L(-?[\d.]+),(-?[\d.]+)Z$/, NARROW = .62, NOTCH = .14;
export function slimArrow(outline: string) {
  const match = ARROW.exec(outline);
  if (!match) return null;
  const [tx, ty, ax, ay, bx, by] = match.slice(1).map(Number), mx = (ax + bx) / 2, my = (ay + by) / 2;
  const hx = (bx - ax) / 2 * NARROW, hy = (by - ay) / 2 * NARROW, at = (x: number, y: number) => `${+x.toFixed(2)},${+y.toFixed(2)}`;
  return `M${at(tx, ty)}L${at(mx - hx, my - hy)}L${at(mx + (tx - mx) * NOTCH, my + (ty - my) * NOTCH)}L${at(mx + hx, my + hy)}Z`;
}

// A painted colour as 0-1 rgb; the fallback when it is none.
export const rgb = (color: string, fallback: number[]) => /^rgb/.test(color) ? color.match(/[\d.]+/g)!.slice(0, 3).map(channel => Number(channel) / 255) : fallback;

// The points an outline reaches: its own, and how far a cylinder's caps bulge, half ellipses from side to side that an arc's ends alone leave out.
export const outlineReach = (path: string) => {
  const points = outlinePoints(path), caps = [...path.matchAll(/(-?[\d.]+)[ ,]+(-?[\d.]+)\s*A\s*([\d.]+)[ ,]+([\d.]+)[ ,]+[\d.]+[ ,]+[01][ ,]+[01][ ,]+(-?[\d.]+)[ ,]+(-?[\d.]+)/g)];
  return [...points, ...caps.flatMap(([, ...values]) => {
    const [x, y, rx, ry, toX, toY] = values.map(Number);
    return y === toY && Math.abs(Math.abs(toX - x) - 2 * rx) < 1 ? [[(x + toX) / 2, y - ry], [(x + toX) / 2, y + ry]] : [];
  })];
};

const SHAPES = 'rect, circle, ellipse, polygon, path', TYPE = 14;
const number = (element: Element, name: string) => Number(element.getAttribute(name) ?? 0);
const placed = (element: Element) => /translate\((-?[\d.]+)[ ,]+(-?[\d.]+)\)/.exec(element.getAttribute('transform') ?? '')?.slice(1).map(Number) ?? [0, 0];
const outline = (shape: Element | null) => shape?.getAttribute('d') ?? shape?.getAttribute('points') ?? '';

function shapePoints(shape: Element) {
  const x = number(shape, 'x'), y = number(shape, 'y'), cx = number(shape, 'cx'), cy = number(shape, 'cy');
  if (shape.localName === 'rect') return [[x, y], [x + number(shape, 'width'), y + number(shape, 'height')]];
  if (shape.localName === 'path' || shape.localName === 'polygon') return outlineReach(outline(shape));
  const rx = number(shape, 'r') || number(shape, 'rx'), ry = number(shape, 'r') || number(shape, 'ry');
  return [[cx - rx, cy - ry], [cx + rx, cy + ry]];
}

// Where a box or a group stands, over all its shapes (a stack of documents is several); none for one drawn without any.
function boxOf(piece: SVGGElement, frame: boolean): Box[] {
  const [left, top] = placed(piece), points = [...piece.querySelectorAll(SHAPES)].flatMap(shape => {
    const [dx, dy] = shape.parentElement === piece as Element ? [0, 0] : placed(shape.parentElement!);
    return shapePoints(shape).map(([x, y]) => [x + dx, y + dy]);
  });
  if (!points.length) return [];
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  return [{ id: piece.dataset.id!, left: left + Math.min(...xs), top: top + Math.min(...ys), right: left + Math.max(...xs), bottom: top + Math.max(...ys), frame }];
}

// What a finished flowchart shows: its boxes and groups with their edges, and each line with the two of them it is drawn between, null
// where that is not clear. A line drawn without a path (an invisible one) is none.
export function drawnFlow(svg: SVGSVGElement) {
  const nodes = [...svg.querySelectorAll<SVGGElement>(':scope > .nodes > .node[data-id]')], groups = [...svg.querySelectorAll<SVGGElement>(':scope > .clusters > g[data-id]')];
  const boxes = [...nodes.flatMap(node => boxOf(node, false)), ...groups.flatMap(group => boxOf(group, true))];
  const lines = [...svg.querySelectorAll<SVGGElement>(':scope > .edgePaths > g')].flatMap(edge => {
    const points = outlinePoints(outline(edge.querySelector(':scope > path:not(.marker)')));
    return points.length ? [{ edge, from: boxAt(points[0], boxes), to: boxAt(points.at(-1)!, boxes) }] : [];
  });
  return { nodes, groups, boxes, lines };
}

// A flowchart's boxes get their roles. One line whose two ends are not clear leaves the whole flow unknown: then every box
// is a step, but for the diamonds, which show their place themselves.
function giveRoles(svg: SVGSVGElement) {
  const { nodes, boxes, lines } = drawnFlow(svg);
  const links = lines.map(({ edge, from, to }) => ({ from, to, both: edge.querySelectorAll(':scope > .marker').length !== 1 }));
  const known = links.every((link): link is Link => link.from !== null && link.to !== null);
  const decisions = new Set(nodes.filter(node => isDiamond(outline(node.querySelector(':scope > :is(path, polygon)')))).map(node => node.dataset.id!));
  const roles = flowRoles([...new Set([...nodes.map(node => node.dataset.id!), ...boxes.map(box => box.id)])], known ? links : [], decisions);
  for (const node of nodes) node.setAttribute('data-role', roles.get(node.dataset.id!)!);
}

// What the diagram's own text set on a piece is taken back. Mermaid writes most colours of its own as an alias, which that
// text cannot, so any other colour gives way to the alias of its place. In the kinds of SERIES it writes a series' colours
// out (a branch, a curve, an actor): each takes the next hue, in the order the drawing first shows them; a timeline's event
// is a shade of its period and takes the period's, and GREYS are the lines and faces around them.
const SERIES = /^(?:gitGraph|journey|mindmap|radar|sankey|timeline|treemap|xychart)$/, GREYS = new Set(['#000', '#666', '#999', '#333333']);
const chosen = (value: string | null) => value !== null && !/^(?:none$|url\(#|var\(--_)/.test(value);
function undress(svg: SVGSVGElement, kind: string) {
  const series = SERIES.test(kind), hues = new Map<string, number>();
  let last = 0;
  for (const styled of svg.querySelectorAll('[style]')) styled.removeAttribute('style');
  for (const piece of svg.querySelectorAll('[fill], [stroke], stop')) {
    const [fill, stroke, stop] = ['fill', 'stroke', 'stop-color'].map(name => piece.getAttribute(name));
    const own = [fill, stroke, stop].find(chosen);
    if (!own) continue;
    const period = piece.closest('.timeline-node')?.getAttribute('class'), key = period ?? own;
    let body = 'mb', edge = fill === 'none' ? 'l' : 'nb';
    if (/^t(?:ext|span)$/.test(piece.localName)) body = 'tx';
    else if (series && GREYS.has(key)) body = edge = 'l';
    else if (series) {
      // A line of no period is a mind map's, under the box just drawn, and of its hue.
      if (period || piece.localName !== 'line') { if (!hues.has(key)) hues.set(key, hues.size % HUES.length); last = hues.get(key)!; }
      // A chart's bars are filled as a pie's slices are; the slices' hues are counted from 1.
      body = kind === 'xychart' ? `pi${last + 1}` : `${kind === 'sankey' ? 'hs' : 'hf'}${last}`; edge = `hs${last}`;
    }
    if (chosen(fill)) piece.setAttribute('fill', `var(--_${body})`);
    // A treemap's frame has its edge as an alias, of another hue than its blocks.
    if (chosen(stroke) || (chosen(fill) && stroke?.startsWith('var(--_tmp'))) { piece.setAttribute('stroke', `var(--_${edge})`); piece.setAttribute('stroke-width', '1.5'); }
    if (chosen(stop)) piece.setAttribute('stop-color', `var(--_${edge})`);
  }
}

// A plate under each message of a sequence diagram, as Mermaid lays one under a flowchart line's label; its words are as
// wide as the window's own type measures them.
let ruler: CanvasRenderingContext2D | undefined;
function layPlates(svg: SVGSVGElement, font: string) {
  ruler ??= document.createElement('canvas').getContext('2d')!; ruler.font = `${TYPE}px ${font}`;
  for (const words of svg.querySelectorAll('.messageText')) {
    const spans = words.querySelectorAll('tspan'), rows = spans.length ? [...spans] : [words], ys = rows.map(row => number(row, 'y'));
    const width = Math.max(...rows.map(row => ruler!.measureText(row.textContent ?? '').width)) + 12, plate = document.createElementNS(svg.namespaceURI, 'rect');
    if (width === 12) continue;
    const place = { class: 'plate', x: number(rows[0], 'x') - width / 2, y: Math.min(...ys) - 15, width, height: Math.max(...ys) - Math.min(...ys) + 20, rx: 6 };
    for (const [name, value] of Object.entries(place)) plate.setAttribute(name, String(value));
    words.before(plate);
  }
}

// A sanitized drawing (markdown-diagram.ts) in the app's look, its words in the given face.
export function dressDiagram(markup: string, font: string) {
  const box = document.createElement('div'); box.innerHTML = markup;
  const svg = box.querySelector('svg'), kind = svg?.getAttribute('aria-roledescription') ?? '';
  if (!svg || kind === 'architecture') return markup;
  undress(svg, kind);
  if (/^flowchart/.test(kind)) giveRoles(svg);
  if (kind === 'sequence') layPlates(svg, font);
  for (const marker of svg.querySelectorAll(':scope > .edgePaths > g > path[class="marker"]')) {
    const slim = slimArrow(outline(marker));
    if (slim) marker.setAttribute('d', slim);
  }
  // A sequence's arrowhead is a polygon whose tip is its middle point.
  for (const head of svg.querySelectorAll(':scope > .messages polygon.arrowhead')) {
    const points = outlinePoints(outline(head)), slim = points.length === 3 && slimArrow(`M${points[1]}L${points[0]}L${points[2]}Z`);
    if (slim) head.setAttribute('points', slim.replace(/[MLZ]/g, ' ').trim());
  }
  return box.innerHTML;
}

// The hues a series (pie slices, timeline periods, mind map branches) takes in turn.
export const HUES = ['blue', 'green', 'purple', 'amber', 'teal', 'rose', 'slate', 'red'] as const;
const tint = (hue: string) => `color-mix(in srgb, var(--diagram-${hue}) var(--diagram-tint), var(--ground))`;
const solid = (hue: string) => `color-mix(in srgb, var(--diagram-${hue}) var(--diagram-solid), var(--ground))`;
const same = (value: string, aliases: string) => aliases.split(' ').map(alias => `--_${alias}: ${value};`).join(' ');
const series = (alias: string, from: number, to: number, value: (hue: string) => string) =>
  Array.from({ length: to - from + 1 }, (_, index) => `--_${alias}${from + index}: ${value(HUES[index % HUES.length])};`).join(' ');

// Every alias the everyday kinds of diagram use, by what it paints: the drawing's ground and its washes, a box's tint and
// edge, words, the words on a label's plate, lines, notes, and the series.
export const ALIASES = [
  same('var(--font-ui)', 'ff'), same(`${TYPE}px`, 'fs'), same('11px', 'gcs gts'), same('1.5px', 'sw aew agw mmw rqw rqs'), same('1px', 'cw plw'),
  same('none', 'ds'), same('600', 'mmg'), same('transparent', 'poc'),
  same('var(--ground)', 'bg cvb xyb el feb seb eel ceb c4elb rqeb rqlb beb aeb ueb lbb gb1 pkc q2f q4f re glb'), series('pk', 1, 12, () => 'var(--ground)'),
  same('var(--wash)', 's cb cbg ctb alb gb0 gb2 gdb gxb rcb ro q1f q3f ubb'),
  same(tint('blue'), 'mb p ab sbg emf rqb gtb gab acb c4pbg c4sbg ucb'), same('var(--diagram-blue)', 'nb pb ar rqc gto gao xbs c4pbd c4sbd ucr uar acr'),
  same(tint('teal'), 'c4cbg'), same('var(--diagram-teal)', 'c4cbd'), same(tint('purple'), 'c4mbg'), same('var(--diagram-purple)', 'c4mbd'),
  same(tint('slate'), 'c4xpbg c4xsbg c4xcbg c4xmbg'), same('var(--diagram-slate)', 'gdo c4xpbd c4xsbd c4xcbd c4xmbd'),
  same('var(--border)', 'cs lbr qeb qib ubr agc ggc rgc'),
  same('var(--text-1)', 'nt tx pt at stc ct stx tc ctc ltc lpt cvt gtt gtd gct ptc psc plc pke pkl pks qpt qpf qtf qxt qyt q1t q2t q3t q4t '
    + 'eot eet xal yal xyt yat c4etx c4eta c4r c4t rqt nx vns vnt tmc tmsl tml gti gtc gtx snc'),
  same('var(--text-2)', 'fel sel tlc eec cel c4elc c4b gvl rqec rqlc bel ael uec xak yak gcc'),
  same('var(--diagram-line)', 'l ah sc alc trc aec aea cvl rqrc rda gik gcl xan yan uel uil'),
  same(tint('amber'), 'nk jfc gtk'), same('var(--diagram-amber)', 'no gtr'), same(tint('red'), 'gcb'), same('var(--diagram-red)', 'gco gtl'),
  series('hf', 0, 7, tint), series('hs', 0, 7, hue => `var(--diagram-${hue})`),
  series('pi', 1, 12, solid), series('tlf', 0, 11, tint), series('tlb', 0, 11, hue => `var(--diagram-${hue})`), series('mmf', 1, 11, tint),
  series('mmb', 1, 11, hue => `var(--diagram-${hue})`), series('kbc', 1, 11, tint), series('kbs', 0, 11, hue => `var(--diagram-${hue})`),
  series('kbl', 0, 11, () => 'var(--text-1)'), series('tmf', 0, 11, tint), series('tme', 0, 11, solid), series('tmp', 0, 11, hue => `var(--diagram-${hue})`),
  series('tmi', 0, 11, () => 'var(--text-1)'), series('pkf', 0, 11, tint), series('pkb', 0, 11, hue => `var(--diagram-${hue})`),
  series('jf', 0, 7, tint), series('ja', 0, 5, hue => `var(--diagram-${hue})`), series('gbk', 1, 7, tint), series('vn', 1, 8, hue => `var(--diagram-${hue})`),
].join(' ');

// The drawing's own sheet, inside its shadow root. Its ground is the surface the reply stands on. Every rule on a piece
// starts from the group it stands in, since the diagram's text can give a box or a line any class. A moving flowchart's
// layer (diagram-stage.ts) lies over the drawing in the same grid cell and takes no pointer; the drawing's boxes, lines and
// labels appear in the flow's order, each at its --enter-at, a new picture of the same diagram carrying on --entered into
// it, and leave nothing behind once in place.
const NODE = 'svg:where(:not(.mermaid-sankey)) > :is(.nodes, .block) > .node', LINE = 'svg > .edgePaths > g', GROUP = 'svg > .clusters > g', PLATE = 'svg > .edgeLabels > g';
export const DIAGRAM_SHEET = `.drawing { display: grid; width: max-content; min-width: 100%; --ground: var(--reading-surface, var(--bg-card));
  --wash: color-mix(in srgb, var(--text-1) 4%, var(--ground)); ${ALIASES} }
.drawing > * { grid-area: 1 / 1; margin: 0 auto; } svg { display: block; max-width: none; }
.drawing > .reading-diagram-stage { justify-self: center; pointer-events: none; }
:host(.is-layered) .drawing { position: absolute; inset: 0; min-width: 0; width: auto; } :host(.is-layered) .drawing > svg { display: none; }
.drawing > .reading-diagram-layers { position: absolute; inset: 0; width: 100%; height: 100%; }
:is(${NODE}, ${LINE}, ${GROUP}, ${PLATE}) * { opacity: 1; fill-opacity: 1; stroke-opacity: 1; }
${NODE} { --role: var(--diagram-blue); } ${NODE}[data-role="start"] { --role: var(--diagram-green); }
${NODE}[data-role="end"] { --role: var(--diagram-purple); }
${NODE}:is([data-role="decision"], :has(> rect[fill="var(--_nk)"])) { --role: var(--diagram-amber); }
:is(${NODE}, ${NODE}[data-role] > g) > :is(rect, path, polygon, circle, ellipse):not(.state-start, .state-end, .end-state-inner, .fork-join, .divider) {
  fill: color-mix(in srgb, var(--role) var(--diagram-tint), var(--ground)); stroke: var(--role); stroke-width: 1.5px; stroke-dasharray: none; }
svg:not(.mermaid-er) > :is(.nodes, .block) > .node > rect:is(:not([rx]), [rx="5"]) { rx: 8px; }
${NODE} > .divider, ${NODE} > .divider > path { fill: none; stroke: color-mix(in srgb, var(--role) 50%, var(--ground)); stroke-width: 1px; }
svg.mermaid-er > .nodes > .node > .divider { stroke: var(--role); }
:is(${NODE}, ${GROUP}) text { fill: var(--text-1); }
${GROUP} > rect { fill: var(--wash); stroke: var(--border); stroke-width: 1px; stroke-dasharray: none; rx: 12px; } ${GROUP} > .inner { fill: none; stroke: none; }
${LINE} > path:not(.marker) { stroke: var(--diagram-line); stroke-width: 1.5px; } ${LINE}.edge-thickness-thick > path:not(.marker) { stroke-width: 3.5px; }
${LINE}:not(.edge-pattern-dotted, .edge-pattern-dashed) > path:not(.marker) { stroke-dasharray: none; }
${LINE} > [class="marker"] { fill: var(--diagram-line); } ${LINE} > [class="marker"]:not([fill]) { stroke: var(--diagram-line); stroke-width: 2px; }
${PLATE} > rect, .plate { fill: var(--ground); stroke: var(--border); stroke-width: 1px; } ${PLATE} text, .messageText { fill: var(--text-2); }
rect.actor, rect.note { rx: 8px; ry: 8px; stroke-width: 1.5px; } .actor-line, .loopLine { stroke-width: 1px; } .actor-man line, .actor-man circle { stroke-width: 1.5px; }
.activations > rect { rx: 3px; } .sequenceNumberCircle { fill: ${tint('blue')}; stroke: var(--diagram-blue); } .sequenceNumber { fill: var(--text-1); }
svg.mermaid-pie path { opacity: 1; }
svg > .rects > rect, svg > .boxes rect { fill: var(--wash); stroke: var(--border); stroke-width: 1px; rx: 12px; }
:host(.is-entering) svg > :is(.nodes, .edgePaths, .edgeLabels) > g {
  animation: enter 420ms cubic-bezier(.2, .7, .2, 1) calc(var(--enter-at, 0ms) - var(--entered, 0ms)) backwards; }
@keyframes enter { from { opacity: 0; translate: 0 3px; } }`;
