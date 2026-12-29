import createDOMPurify from 'dompurify';
import { DIAGRAM_LAYERED, DIAGRAM_SOURCE, DIAGRAM_STILL } from './markdown-marks.ts';
import { readLayers, type Layered } from './diagram-layers.ts';
import { holdPlace, stageDiagram, sweepStage } from './diagram-stage.ts';
import { DIAGRAM_SHEET, dressDiagram } from './diagram-look.ts';
import { KEPT_CHARACTERS, LIMITS, LOCKED, OUTSIDE, SHOWN, cleanSheet, cleanStyle, drawingSize, prepareDiagram, type Prepared, type Refusal } from './diagram-guard.ts';

// A closed ```mermaid block of a reply, drawn as a picture above its source. Mermaid loads with the first diagram, never
// at startup. A drawing is kept by font and source, so a reply that grows under a drawn diagram puts the same picture
// back before the next paint (several heavy ones frame by frame) instead of drawing it again; a diagram that cannot be
// drawn stays a code block, and one the window refuses (diagram-guard.ts) a code block with a line saying why. A drawn
// flowchart gets its moving layer (diagram-stage.ts) unless written ```mermaid static; one written ```3d is drawn the same way and shown
// as layers in depth, or as that flat drawing where it cannot be. Each picture lives in its own shadow
// root: the app's style sheets do not reach the drawing, and the class names and ids its text chose do not reach the app.
// Its look, colours included, is diagram-look.ts's sheet; the frame is a card whose source and copy buttons show on hover
// or focus.
type MermaidApi = typeof import('mermaid')['default'];
// A drawing, why there is none, or null when Mermaid cannot read it.
// layers: of one shown by a ```3d block, null when it has none.
type Drawing = { markup: string; layers?: Layered | null } | Refusal | null;
const drawings = new Map<string, Drawing>();
let mermaid: Promise<MermaidApi> | undefined, sequence = 0, kept = 0;

let purifier: ReturnType<typeof createDOMPurify> | undefined;
function diagramPurifier() {
  if (purifier) return purifier;
  purifier = createDOMPurify(window);
  purifier.addHook('uponSanitizeAttribute', (node, event) => {
    const { attrName, attrValue } = event;
    // Only a reference inside the drawing stays: no element links or loads anywhere, and nothing in it is clickable.
    if (/(?:^|:)href$/.test(attrName)) event.keepAttr = node.localName !== 'a' && attrValue.startsWith('#');
    else if (OUTSIDE.test(attrValue)) event.keepAttr = false;
    else if (attrName === 'style') event.attrValue = cleanStyle(attrValue);
  });
  purifier.addHook('afterSanitizeElements', node => {
    if ((node as Element).localName === 'style') node.textContent = cleanSheet(node.textContent ?? '');
  });
  return purifier;
}

// '' without a drawing, false for one larger than a reply shows.
export function sanitizeDiagram(svg: string) {
  const fragment = diagramPurifier().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true }, RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, ADD_ATTR: ['data-id'],
    FORBID_TAGS: ['image', 'feImage', 'foreignObject', 'animate', 'animateMotion', 'animateTransform', 'set', 'script'],
  });
  const drawing = fragment.querySelector('svg');
  if (!drawing) return '';
  // Drawn at its own size: a wide diagram scrolls in its frame instead of shrinking its words.
  const size = drawingSize(drawing.getAttribute('viewBox'));
  if (!size) return false;
  drawing.setAttribute('width', String(size.width)); drawing.setAttribute('height', String(size.height));
  thinDates(drawing); cutToday(drawing);
  const box = document.createElement('div'); box.append(drawing);
  return box.innerHTML;
}

export const loadMermaid = () => mermaid ??= import('mermaid').then(({ default: api }) => {
  // Diagram text cannot change any of this, nor any other key: links refused, no pictures in labels, the look and the
  // layout are the app's, and the limits are the window's.
  api.initialize({
    startOnLoad: false, securityLevel: 'stricter', linkSchemes: [], imageLabels: false, suppressErrorRendering: true,
    secure: LOCKED, limits: LIMITS, output: { dataAst: false },
  });
  return api;
});

const weight = (key: string, drawing: Drawing) => key.length + (typeof drawing === 'string' ? 0 : drawing?.markup.length ?? 0);
function keep(key: string, drawing: Drawing) {
  drawings.set(key, drawing); kept += weight(key, drawing);
  for (const [old, held] of drawings) {
    if (kept <= KEPT_CHARACTERS || old === key) break;
    drawings.delete(old); kept -= weight(old, held);
  }
}

// The sizes of every drawing (px). Mermaid gives some kinds a canvas and type of their own (a gantt chart 1200 wide, a pie's
// title 25), so each is told these: words TYPE, a chart's small print SMALL, its title TITLE (a reply's first heading), and a
// canvas no words of its own size WIDTH, which a reply's card in the default window shows whole.
const TYPE = 14, SMALL = 12, TITLE = 18, WIDTH = 540;
// Every drawing starts from Mermaid's neutral theme, the only one that writes no colour of its own into a drawing: the colours are
// the window's (diagram-look.ts). Text is measured at the size it is drawn in, boxes padded as Mermaid's own dark theme pads
// them and only as wide as their words (at least 80px), diamonds kept small. A flowchart's lines are smooth curves, its
// labels wrapped at about ten CJK characters: the heaviest flowchart the limits let through stays within a reply's size.
// A sequence's participants are as tall as a flowchart's boxes, and the space beside them is the card's. A radar chart adds
// 50 on each side for its words; a gantt chart's sections have room for six CJK characters.
const CONFIG = {
  theme: 'neutral',
  themeVariables: { fontSize: `${TYPE}px`, nodePaddingX: 16, nodePaddingY: 12, pieTitleTextSize: `${TITLE}px`, pieSectionTextSize: `${TYPE}px`, pieLegendTextSize: `${TYPE}px` },
  flowchart: { curve: 'basis', rankSpacing: 48, nodeSpacing: 32, padding: 8, minNodeWidth: 80, wrappingWidth: 144 },
  sequence: { width: 120, height: 40, diagramMarginX: 8 },
  gantt: { useWidth: WIDTH, leftPadding: 84, fontSize: SMALL, sectionFontSize: SMALL },
  xyChart: { width: WIDTH, height: 360, titleFontSize: TITLE, xAxis: { titleFontSize: TYPE }, yAxis: { titleFontSize: TYPE } },
  quadrantChart: { titleFontSize: TITLE, xAxisLabelFontSize: TYPE, yAxisLabelFontSize: TYPE, quadrantLabelFontSize: TYPE },
  radar: { width: WIDTH - 100, height: WIDTH - 100 }, sankey: { width: WIDTH }, journey: { titleFontSize: `${TITLE}px` },
} as const;

// How wide a gantt chart's words are, by character, since nothing may read a size here (keepFont); AIR is left on each side.
const AIR = 4;
const wordsWidth = (words: Element) => [...words.textContent!].reduce((sum, char) => sum + (char > '\u2e7f' ? 10 : 6), 0) * Number(words.getAttribute('font-size')) / 10;
// Mermaid writes a date under every tick of a gantt chart, however close they stand: one that would touch the date before it
// goes, its tick stays.
function thinDates(drawing: SVGSVGElement) {
  for (const axis of drawing.querySelectorAll('svg.mermaid-gantt > .grid')) {
    let end = -Infinity;
    for (const date of axis.querySelectorAll(':scope > .tick > text')) {
      const x = Number(date.getAttribute('x')), half = wordsWidth(date) / 2 + AIR;
      if (x - half < end) date.remove(); else end = x + half;
    }
  }
}

// Mermaid draws today's line over a gantt chart's words (a milestone's name, a bar's, a date, the title): it is drawn in
// pieces instead, between the words it would cross.
const BEFORE: Record<string, number> = { middle: .5, end: 1 };
function cutToday(drawing: SVGSVGElement) {
  const line = drawing.querySelector('svg.mermaid-gantt > .today > line');
  if (!line) return;
  const at = (piece: Element, name: string) => Number(piece.getAttribute(name)), x = at(line, 'x1');
  const crossed = [...drawing.querySelectorAll('text')].flatMap(words => {
    const width = wordsWidth(words), left = at(words, 'x') - width * (BEFORE[words.getAttribute('text-anchor')!] ?? 0);
    const y = at(words, 'y'), size = at(words, 'font-size');
    return left - AIR < x && x < left + width + AIR ? [{ top: y - size * 1.1, bottom: y + size * .3 }] : [];
  }).sort((a, b) => a.top - b.top);
  let from = at(line, 'y1');
  for (const { top, bottom } of [...crossed, { top: at(line, 'y2'), bottom: Infinity }]) {
    if (top > from) {
      const piece = line.cloneNode() as Element;
      piece.setAttribute('y1', String(from)); piece.setAttribute('y2', String(top)); line.before(piece);
    }
    from = Math.max(from, bottom);
  }
  line.remove();
}

// Mermaid's drawing of a prepared diagram. Mermaid is asked first what it reads in the same text: another kind than the
// checks read, or a diagram inside, is not drawn. Nor is one no longer wanted once Mermaid has read it: that gives undefined.
export async function renderDiagram(api: MermaidApi, { text, type, maxEdges }: Prepared, font: string, wanted = () => true): Promise<{ svg: string } | Refusal | undefined> {
  const options = { config: { ...CONFIG, fontFamily: font, limits: { maxEdges } } };
  try {
    if (api.detectType(text) !== type || (await api.prepare(text, options)).parse.embeds?.length) return 'kind';
    if (!wanted()) return undefined;
    return await api.render(`reading-diagram-${++sequence}`, text, options);
  } catch (error) {
    if ((error as { code?: string } | undefined)?.code === 'LIMIT') return 'heavy';
    throw error;
  }
}

// A diagram still to draw for a reply shown.
type Wanted = { key: string; font: string; prepared: Prepared };
// A drawing not done LATE ms after its turn came stays its source and is dropped unread when it does end; until then no
// other is begun, so however many are asked for meanwhile, they stay their source and never come all at once.
const LATE = 5000;
async function drawNext(api: MermaidApi, { key, font, prepared }: Wanted) {
  const timer = window.setTimeout(() => keep(key, null), LATE);
  const drawing = await renderDiagram(api, prepared, font, () => isWanted(key)).catch(() => null);
  clearTimeout(timer);
  if (drawing !== undefined && !drawings.has(key)) keep(key, !drawing || typeof drawing === 'string' ? drawing : await finish(drawing.svg, font));
}
// Cleaning a large drawing takes the window as long as drawing it, so each step of it is a task of its own.
const task = () => new Promise<void>(resolve => setTimeout(resolve));
async function finish(svg: string, font: string): Promise<Drawing> {
  try {
    await task();
    const markup = sanitizeDiagram(svg);
    if (!markup) return markup === false ? 'heavy' : null;
    await task();
    const dressed = dressDiagram(markup, font);
    // Cleaning and dressing can lengthen what Mermaid drew, and the limit is on what goes into the page.
    return dressed.length > LIMITS.maxOutputLength ? 'heavy' : { markup: dressed };
  } catch { return null; }
}

// The replies shown with a diagram still to draw or to put in, in the order they asked. Each is read again at every turn, so
// one that has left, or whose words have changed, gets nothing that it no longer shows.
const waiting = new Map<HTMLElement, DiagramLabels>();
function nextWanted(): Wanted | undefined {
  for (const reply of waiting.keys()) {
    for (const { source, key, font, over } of missing(reply)) {
      const prepared = over || drawings.has(key) ? 'kind' : prepareDiagram(source);
      if (typeof prepared !== 'string') return { key, font, prepared };
    }
  }
}
// Not once it is late (drawNext): its source is then kept as its answer.
const isWanted = (key: string) => !drawings.has(key) && [...waiting.keys()].some(reply => missing(reply).some(diagram => !diagram.over && diagram.key === key));

// One drawing at a time, and its picture in a task after it, so the window paints and answers in between.
let working = false;
async function drawWaiting() {
  working = true;
  try {
    for (let api: MermaidApi | null | undefined; ;) {
      await (painted ?? task());
      const next = nextWanted();
      if (!next) return;
      if (api === undefined) { api = await loadMermaid().catch(() => null); continue; }
      if (api) await drawNext(api, next); else keep(next.key, null);
      await task();
      placeWaiting();
    }
  } finally { working = false; }
}

// The window lays out and paints all pictures put in since its last frame in one go, whichever replies they stand in. So
// only ROOM characters of their markup go in before it paints, as many as one drawing may have, and the rest frame by frame.
// A drawing that waits holds its place with an empty tag, which gives the window nothing to lay out and is not counted.
const ROOM = LIMITS.maxOutputLength;
let room: number = ROOM, painted: Promise<void> | undefined;
function spend(characters: number) {
  room -= characters;
  painted ??= new Promise(resolve => requestAnimationFrame(resolve)).then(task).then(() => { room = ROOM; painted = undefined; placeWaiting(); });
}
function placeWaiting() {
  for (const [reply, labels] of waiting) if (!place(reply, labels)) waiting.delete(reply);
  if (waiting.size && !working) void drawWaiting();
}

// The source button is named for the source and pressed while it shows: a frame the reader had switched to its source before the reply
// was laid out again (Markdown.tsx) keeps it.
function show(frame: HTMLElement, drawing: string, labels: DiagramLabels) {
  let picture = frame.querySelector<HTMLElement>(':scope > .reading-diagram');
  if (!picture) {
    picture = document.createElement('div'); picture.className = 'reading-code-doc reading-diagram';
    picture.attachShadow({ mode: 'open' }).adoptedStyleSheets = [diagramSheet()];
    const toggle = document.createElement('button'), source = frame.classList.contains('is-source');
    toggle.type = 'button'; toggle.dataset.codeSource = ''; toggle.textContent = source ? labels.preview : labels.source;
    toggle.setAttribute('aria-label', labels.source); toggle.setAttribute('aria-pressed', String(source));
    const bar = frame.querySelector(':scope > .reading-code-bar')!;
    bar.insertBefore(toggle, bar.querySelector('[data-copy-code]'));
    frame.classList.add('is-document', 'is-diagram'); frame.insertBefore(picture, frame.querySelector(':scope > pre'));
  }
  picture.shadowRoot!.innerHTML = `<div class="drawing">${drawing}</div>`;
  return picture;
}

let sheet: CSSStyleSheet | undefined;
function diagramSheet() {
  if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(DIAGRAM_SHEET); }
  return sheet;
}

// Read once, from the drawing's attributes.
function layersOf(drawing: { markup: string; layers?: Layered | null }) {
  if (drawing.layers === undefined) {
    const box = document.createElement('div'); box.innerHTML = drawing.markup;
    const svg = box.querySelector('svg')!;
    drawing.layers = /^flowchart/.test(svg.getAttribute('aria-roledescription') ?? '') ? readLayers(svg) : null;
  }
  return drawing.layers;
}

// A diagram the window refuses, or one past a reply's first SHOWN, says why in one line above its source.
function refuse(frame: HTMLElement, label: string) {
  const line = document.createElement('p'); line.className = 'reading-diagram-note'; line.textContent = label;
  frame.querySelector(':scope > .reading-diagram-note')?.remove();
  frame.insertBefore(line, frame.querySelector(':scope > pre'));
}

export const hasDiagrams = (html: string | null | undefined) => !!html?.includes(DIAGRAM_SOURCE);

// The source button's words, showing the drawing and showing the source, and the line above a diagram not drawn by its reason ('more': a
// reply draws SHOWN); turn: how a diagram in layers is turned.
export type DiagramLabels = Record<'source' | 'preview' | 'more' | 'turn' | Refusal, string>;

// The face diagrams are drawn in, the window's own (--font-ui). A reply with a diagram asks for it before its new words go
// into the page (Markdown.tsx), and it is read again only when the page's root changes (a face set on it).
// From those words until their pictures are back nothing may read a style or a size: in this window that lays the whole page
// out, and the reply, shorter while its diagrams are still their source, would pull the conversation up from its end.
let font = '';
const readFont = () => { font = getComputedStyle(document.documentElement).fontFamily; };
export function keepFont() {
  if (font) return;
  readFont();
  new MutationObserver(readFont).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
}

// The diagrams of a reply on the page that do not show this font's drawing or their line yet; over: past the first SHOWN.
function missing(reply: HTMLElement) {
  if (!reply.isConnected) return [];
  return [...reply.querySelectorAll<HTMLElement>(`.reading-code:has(> pre.${DIAGRAM_SOURCE})`)].map((frame, index) => {
    const pre = frame.querySelector(':scope > pre')!, source = pre.textContent ?? '';
    return { frame, pre, source, font, key: `${font}\n${source}`, over: index >= SHOWN };
  }).filter(({ frame, key }) => frame.dataset.drawn !== key);
}

// Puts each diagram of a reply in place as far as it is drawn or refused and there is room; tells whether any is still to
// come. One that waits for room holds its place at its size, so a growing reply neither shows its source in between nor
// moves; after a change of font the old drawing stays until the new one goes in. One that cannot be put in stays its source.
function place(reply: HTMLElement, labels: DiagramLabels) {
  let waits = false;
  for (const { frame, pre, source, key, over } of missing(reply)) {
    let drawing: Drawing | 'more' | undefined = over ? 'more' : drawings.get(key);
    if (drawing === undefined) {
      const prepared = prepareDiagram(source);
      if (typeof prepared !== 'string') { waits = true; continue; }
      keep(key, drawing = prepared);
    }
    if (!drawing) continue;
    try {
      const layered = typeof drawing !== 'string' && pre.classList.contains(DIAGRAM_LAYERED) ? layersOf(drawing) : null;
      if (typeof drawing === 'string') refuse(frame, labels[drawing]);
      else if (room < ROOM && drawing.markup.length > room) {
        if (!frame.classList.contains('is-diagram')) {
          const picture = show(frame, `${drawing.markup.slice(0, drawing.markup.indexOf('>') + 1)}</svg>`, labels);
          if (layered) holdPlace(picture, layered);
        }
        waits = true; continue;
      } else {
        spend(drawing.markup.length);
        stageDiagram(show(frame, drawing.markup, labels), key, source, pre.classList.contains(DIAGRAM_STILL), layered ? { layered, hint: labels.turn } : undefined);
      }
    } catch { /* the reply's other diagrams go on */ }
    frame.dataset.drawn = key;
  }
  return waits;
}

// A reply's diagrams: those drawn before go in at once as far as there is room, the others once Mermaid has drawn them.
export function drawDiagrams(reply: HTMLElement, labels: DiagramLabels) {
  if (!place(reply, labels)) { waiting.delete(reply); return; }
  waiting.set(reply, labels);
  if (!working) void drawWaiting();
}
// A reply taken away waits for nothing and is held by nothing here, nor on the graphics card.
export const leaveDiagrams = (reply: HTMLElement) => { waiting.delete(reply); sweepStage(); };
