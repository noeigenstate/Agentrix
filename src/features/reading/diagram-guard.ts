// What a reply's diagram may ask of the window. Mermaid draws on the window's own thread, so a diagram is read for its
// weight before Mermaid sees it and for its size after: one too heavy or too large stays its source. No DOM here, so the
// checks run in Node's tests as they do in the window. No check here throws: whatever it cannot read counts as too heavy.

// Mermaid's own limits for one drawing, set by the app alone (diagram text cannot raise them): each keeps the worst
// diagram it lets through within about 100 ms of the window's thread. A flowchart's links cost the most to lay out.
export const LIMITS = {
  maxSourceLength: 3000, maxNodes: 80, maxEdges: 120, maxDepth: 12, maxOutputLength: 150_000, maxLayoutWork: 60_000,
} as const;
const FLOWCHART_EDGES = 65;
// Drawn per reply; the rest stay code. Drawings kept for a growing reply, in characters of their markup.
export const SHOWN = 6, KEPT_CHARACTERS = 4_000_000;
// A drawing larger than this (px, from its viewBox) is not put in the reply.
const SIDE = 6000, AREA = 20_000_000, LINES = 200;

// Every key of Mermaid's config: none can be set from a diagram's own text.
export const LOCKED = ('theme themeVariables themeCSS look layout lineHops curve groupTitlePosition maxTextSize maxEdges ascii darkMode '
  + 'htmlLabels imageLabels fontFamily altFontFamily logLevel securityLevel startOnLoad arrowMarkerAbsolute secure legacyMathML '
  + 'forceLegacyMathML deterministicIds deterministicIDSeed flowchart swimlane agentflow sequence gantt journey timeline class state '
  + 'er pie quadrantChart xyChart requirement architecture mindmap ishikawa treemap kanban gitGraph c4 c4beta sankey packet block '
  + 'eventmodeling treeView radar usecase venn wardley-beta cynefin railroad json zenuml dompurifyConfig wrap fontSize '
  + 'markdownAutoWrap markdownAlwaysOn suppressErrorRendering limits').split(' ');

const SPACE = /\s*/y, FENCE = /---[^\S\n]*(?:\n|$)/y, CLOSING_FENCE = /\n[^\S\n]*---[^\S\n]*(?:\n|$)/g;
// What Mermaid reads before a diagram's kind, in any order and number: blank space (a BOM is one), %% comment lines,
// %%{…}%% directives and front matter between two --- lines. The config parts ([start, end) of each directive and front
// matter) and where the kind starts; null when a directive or front matter is never closed.
function opening(text: string) {
  const config: [number, number][] = [];
  for (let at = 0; ;) {
    SPACE.lastIndex = at; SPACE.test(text); at = SPACE.lastIndex; FENCE.lastIndex = at;
    if (text.startsWith('%%{', at)) {
      const close = text.indexOf('}%%', at + 3);
      if (close < 0) return null;
      config.push([at, at = close + 3]);
    } else if (text.startsWith('%%', at)) {
      const end = text.indexOf('\n', at);
      at = end < 0 ? text.length : end;
    } else if (FENCE.test(text)) {
      CLOSING_FENCE.lastIndex = FENCE.lastIndex - 1;
      if (!CLOSING_FENCE.exec(text)) return null;
      config.push([at, at = CLOSING_FENCE.lastIndex]);
    } else return { config, kind: at };
  }
}

// The text without its %%{…}%% directives (each up to its first }%%); null when one is left open or the cuts join a new one.
function withoutDirectives(text: string) {
  let kept = '', at = 0;
  for (let open = text.indexOf('%%{'); open >= 0; open = text.indexOf('%%{', at)) {
    const close = text.indexOf('}%%', open + 3);
    if (close < 0) return null;
    kept += text.slice(at, open); at = close + 3;
  }
  kept += text.slice(at);
  return kept.includes('%%{') ? null : kept;
}

// The diagram without the config its text carries (%%{init}%% directives and front matter), and with its line breaks as
// \n: Mermaid finds front matter after a lone \r but its kind only after \n, and cuts a comment out from a U+2028 to the \n
// after it, which joins two lines. Null when some config is left.
function diagramText(source: string) {
  const text = source.replace(/\r\n?|[\u2028\u2029]/g, '\n'), head = opening(text);
  if (!head) return null;
  let kept = '', at = 0;
  for (const [start, end] of head.config) { kept += text.slice(at, start); at = end; }
  const diagram = withoutDirectives(kept + text.slice(at));
  return diagram !== null && opening(diagram)?.config.length === 0 ? diagram : null;
}

// The kinds drawn, each by the exact word Mermaid 13 reads it by, under the type Mermaid then gives it; any other diagram
// stays its source. Only a kind whose work LIMITS hold within the window's budget is here, whatever numbers its text gives:
// a packet's bits, a block diagram's spaces, a swimlane's lanes and a venn's circles are drawn or laid out before any limit
// stops them.
const FLOWCHART = 'flowchart-v2', STATE = 'stateDiagram', GANTT = 'gantt';
const KINDS = new Map(Object.entries({
  [FLOWCHART]: 'flowchart graph', [STATE]: 'stateDiagram stateDiagram-v2', [GANTT]: 'gantt', sequence: 'sequenceDiagram',
  classDiagram: 'classDiagram classDiagram-v2', er: 'erDiagram', pie: 'pie', mindmap: 'mindmap', timeline: 'timeline', journey: 'journey',
  gitGraph: 'gitGraph', quadrantChart: 'quadrantChart', xychart: 'xychart xychart-beta', sankey: 'sankey sankey-beta', radar: 'radar-beta',
  requirement: 'requirementDiagram', kanban: 'kanban', c4: 'C4Context C4Container C4Component C4Dynamic C4Deployment',
  architecture: 'architecture-beta', treemap: 'treemap treemap-beta',
}).flatMap(([type, words]) => words.split(' ').map(word => [word, type] as const)));
const WORD = /[a-z][\w-]*/iy;
// The type of a diagram without config, from its first word, read after its opening as Mermaid reads it.
function typeOf(text: string) {
  WORD.lastIndex = opening(text)!.kind;
  return KINDS.get(WORD.exec(text)?.[0] ?? '');
}

// A diagram of any kind inside another, which a flowchart and a state diagram take: a statement "mermaid", a blank and a
// name (any words, a "{" among them), its line ending in "{" (Mermaid's parser-kit/embed-block.js). Mermaid drops the last
// ";" of some lines before it reads them, which can join two halves of a word, so a ";" may stand anywhere in it.
const NESTED = /(?:^|;)[^\S\n]*m;*e;*r;*m;*a;*i;*d;*[^\S\n]+\S[^\n]*\{(?:[^\S\n]|;)*$/im;
// What a gantt chart walks day by day or tick by tick, however many its dates span: a tick drawn 10,000 times with a long
// axisFormat took 3 s before any limit stopped it. Such a word counts where a statement begins: first on its line, or after
// one that ends before its line does; after a click or a description in braces, which end anywhere, any such word counts.
const WALKED = /^(?:\s|gantt|topAxis|inclusiveEndDates|week(?:day|end)\s+\w+\b|\d{4}-\d\d-\d\d)*(?:excludes|includes|tickInterval)\s/im;
const ENDS_ANYWHERE = /click|accDescr\s*\{/i, WALKED_WORD = /(?:excludes|includes|tickInterval)\s/i;
const walks = (text: string) => WALKED.test(text) || (ENDS_ANYWHERE.test(text) && WALKED_WORD.test(text));

// The links a text asks for, so that most diagrams over the limit are told before Mermaid loads; Mermaid counts them itself
// when it reads one. A flowchart's "A & B --> C & D" draws every pair of its statement (a line may hold several, a ";" between
// them), its labels' own words left out; in any other kind each -->, ->>, <|--, ..> or ||--o{ is one. A %% comment line asks for none.
const COMMENT = /^\s*%%/, LINK = /[-=.~]{2,}|->/g, FLOWCHART_LINK = /--+[-xo>]|==+[=xo>]|(?<!\.)\.+-[xo>]?|~~~+/;
const LABEL = /"[^"\n]*"|\|[^|\n]*\||\[[^[\]\n]*\]|\([^()\n]*\)|\{[^{}\n]*\}/g;
function flowchartLinks(line: string) {
  return line.replace(LABEL, '').split(';').reduce((links, statement) => {
    const boxes = statement.split(FLOWCHART_LINK).map(part => part.split(/\s&\s/).length);
    return boxes.reduce((sum, count, at) => sum + (at ? boxes[at - 1] * count : 0), links);
  }, 0);
}

// Why a diagram stays its source: too heavy or large for the window, or not of a kind drawn here (one with another inside too).
export type Refusal = 'heavy' | 'kind';
// The one text Mermaid is given, the type it must read it as, and the most links it may draw.
export type Prepared = { text: string; type: string; maxEdges: number };
// A diagram block made ready for Mermaid: checked as it will be drawn, so nothing may change the text from here on.
export function prepareDiagram(source: string): Prepared | Refusal {
  try {
    const text = diagramText(source);
    if (text === null) return 'heavy';
    const type = typeOf(text);
    if (!type) return 'kind';
    const lines = text.split('\n'), maxEdges = type === FLOWCHART ? FLOWCHART_EDGES : LIMITS.maxEdges;
    if (text.length > LIMITS.maxSourceLength || lines.length > LINES) return 'heavy';
    if ((type === FLOWCHART || type === STATE) && NESTED.test(text)) return 'kind';
    const links = lines.reduce((sum, line) => sum + (COMMENT.test(line) ? 0 : type === FLOWCHART ? flowchartLinks(line) : line.match(LINK)?.length ?? 0), 0);
    return links > maxEdges || (type === GANTT && walks(text.replaceAll(';', ''))) ? 'heavy' : { text, type, maxEdges };
  } catch { return 'heavy'; }
}

// A drawing's size from its viewBox ("x y width height"): null without one, or when it is larger than a reply shows.
export function drawingSize(viewBox: string | null) {
  try {
    const [, , width, height] = (viewBox ?? '').split(/[\s,]+/).map(Number);
    return width > 0 && height > 0 && width <= SIDE && height <= SIDE && width * height <= AREA ? { width, height } : null;
  } catch { return null; }
}

// What a drawing may never carry, in any attribute or style sheet: a load from outside (url() to anything but the
// drawing's own #id, image-set, @import, a CSS escape that could spell one) or script (expression, javascript:).
export const OUTSIDE = /url\(\s*['"]?\s*(?!#)|image-set|@import|expression\(|javascript:|\\/i;
// In its style sheet, the declaration or selector that holds one goes, as does one reaching the box the drawing sits in
// (:host, ::slotted, ::part); the rest of the sheet stays.
const SHEET_OUTSIDE = new RegExp(`[^;{}]*(?:${OUTSIDE.source}|:host|::?slotted|::?part)[^;{}]*`, 'gi');
// A sheet or style it cannot read is dropped whole.
export const cleanSheet = (sheet: string) => { try { return sheet.replace(SHEET_OUTSIDE, ''); } catch { return ''; } };

// The paint and type a drawing's own style attribute may set; anything else (place, size, layer, motion) goes.
const PAINT = new Set(['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-opacity', 'opacity', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'font-style',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'text-decoration', 'letter-spacing', 'display', 'visibility']);
export const cleanStyle = (style: string) => {
  try {
    return style.split(';').filter(declaration => PAINT.has(declaration.split(':')[0].trim().toLowerCase()) && declaration.includes(':')).join(';').trim();
  } catch { return ''; }
};
