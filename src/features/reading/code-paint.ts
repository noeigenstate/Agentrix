import { codeSpans, type CodeColor, type CodeSpan } from './code-colors.ts';
import { headRows } from './code-frame.ts';
import { opened } from './card-turns.ts';

// Puts the colors of a reply's code, and of a count of changed lines (+12 −3), on the page as CSS custom highlights: ranges over the words as they
// stand, so no element is put in for a word, and what is copied, selected or grown in place is the text it was. A diff's rows are its frame's ground, their
// signs in the counts' colors and its heads as quiet as a comment.
// A written block in one of the overview's small cards is the exception: its words are colored by elements put into its text, as the page paints every range
// it holds again in each frame where any style changed. They are taken out again, and the text nodes are the ones they were, before anything else is done to it.
type Ink = 'keyword' | 'string' | 'number' | 'comment' | 'more' | 'fewer' | 'none';
// Where a colored word stands: its text nodes, and its lines in the block. held: its range is among the page's highlights.
type Mark = { ink: Ink; from: Text; start: number; to: Text; end: number; line: number; last: number; range?: StaticRange; held: boolean };
// What is painted in one code block, or in one cell or code span that is a count. near: the lines whose marks are held while it is in view.
// head: its first lines not shown (code-frame.ts). read: what of a block its marks were made from. written: a block no more words come to; growing: its reply
// still gets some. small: in a small card. inked: its marks that are elements now, and cuts what they made of its text nodes.
type Painted = { marks: Mark[]; shown: boolean; near: [first: number, last: number]; rows: number; head: number;
  code?: Element; written: boolean; growing: boolean; small: boolean; inked: Mark[]; cuts: Map<Text, { data: string; nodes: ChildNode[] }>;
  read?: { first: Node | null; pieces: number; text: string; language: string } };

const INKS: Partial<Record<CodeColor, Ink>> = { keyword: 'keyword', string: 'string', number: 'number', comment: 'comment', hunk: 'comment' };
const CONSTANTS = /^(?:true|false|null|undefined|nil|none|nullptr|iota)$/i;
const COUNT = /^\s*\+\d[\d,]*\s*[/,，、]?\s*[−–-]\d[\d,]*\s*$/, SIGNED = /([+−–-])(\d[\d,]*)/g;
// A diff of more runs of changed rows than this keeps its plain ground: each run is a layer of it.
const RUNS = 400;
// The page paints the words of every range held again whenever anything on it changes, so only blocks within REACH of the view hold theirs, and one of
// more than TALL lines only those of its lines in view and NEAR it. REACH is a share of the view's height: with a fixed 600px the overview's small cards held
// more words out of view than in it, and every card's were painted in each frame that drew one.
const REACH = '25%', NEAR = 300, TALL = 120, ALL: Painted['near'] = [0, Infinity], NONE: Painted['near'] = [Infinity, -1];

export const codeLanguage = (code: Element | null) => code?.className.match(/language-([\w+#-]+)/)?.[1] ?? '';

const highlightOf = (ink: Ink) => {
  const name = `code-${ink}`;
  if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
  return CSS.highlights.get(name)!;
};
function hold(mark: Mark, held: boolean) {
  if (mark.held === held) return;
  mark.held = held;
  if (held) highlightOf(mark.ink).add(mark.range ??= new StaticRange({ startContainer: mark.from, startOffset: mark.start, endContainer: mark.to, endOffset: mark.end }));
  else highlightOf(mark.ink).delete(mark.range!);
}
function settle(painted: Painted) {
  const { marks, shown, near: [first, last], code } = painted, near = marks.filter(mark => shown && mark.last >= first && mark.line <= last);
  const inked = code && painted.written && painted.small ? near : [];
  // Words the reader has selected keep their nodes, and so the colors they have.
  if (code && (inked.length !== painted.inked.length || inked.some((mark, index) => mark !== painted.inked[index])) && !selected(code)) {
    takeInk(painted); putInk(painted, inked);
  }
  const ranges = new Set(near), elements = new Set(painted.inked);
  for (const mark of marks) hold(mark, ranges.has(mark) && !elements.has(mark));
}

// The reader's selection, read once after it moved: any question to it has the page laid out. The range follows what changes on the page by itself. It is
// listened for from the first block on, before which no code can be selected, so code that comes to a page where none stood asks nothing.
let selection: Range | null = null, isRead = true;
const selectionMoved = () => { isRead = false; };
function selected(code: Element) {
  if (!isRead) { const now = getSelection(); selection = now?.rangeCount ? now.getRangeAt(0) : null; isRead = true; }
  return !!selection?.intersectsNode(code);
}
const small = (box: Element) => !!box.closest('.project-slot') && !opened(box);
// The text nodes a mark runs over: more than one where a path stands in it, whose element stays as it is.
function textsOf({ from, to }: Mark) {
  const texts = [from];
  if (from === to) return texts;
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
  walker.currentNode = from;
  while (texts.at(-1) !== to && walker.nextNode()) texts.push(walker.currentNode as Text);
  return texts;
}
function putInk(painted: Painted, marks: Mark[]) {
  const words = new Map<Text, { start: number; end: number; ink: Ink }[]>();
  for (const mark of marks) for (const text of textsOf(mark)) {
    const start = text === mark.from ? mark.start : 0, end = text === mark.to ? mark.end : text.data.length;
    if (end <= start) continue;
    if (!words.has(text)) words.set(text, []);
    words.get(text)!.push({ start, end, ink: mark.ink });
  }
  for (const [text, inks] of words) {
    const { data } = text, nodes = inks.flatMap(({ start, end, ink }, index): ChildNode[] => {
      const word = document.createElement('span'), next = inks[index + 1]?.start ?? data.length;
      word.className = `code-${ink}`; word.textContent = data.slice(start, end);
      return next > end ? [word, document.createTextNode(data.slice(end, next))] : [word];
    });
    text.data = data.slice(0, inks[0].start); text.after(...nodes);
    painted.cuts.set(text, { data, nodes });
  }
  keepInked(painted, marks);
}
function takeInk(painted: Painted) {
  for (const [text, { data, nodes }] of painted.cuts) { for (const node of nodes) node.remove(); text.data = data; }
  painted.cuts.clear(); keepInked(painted, []);
}
function keepInked(painted: Painted, marks: Mark[]) {
  painted.inked = marks;
  if (painted.read) painted.read.pieces = painted.code!.childNodes.length;
}

// A new block is taken as in view until the observer has looked, so its words never show plain first.
const watched = new WeakMap<Element, Painted>();
// The browser works out the place of all it watches in every frame that moves anything. So a reply of more boxes than FEW is watched as one element, and
// its boxes only while it is in view itself (near): a long conversation then costs a frame no more than a short one.
type Whole = { boxes: Map<Element, Painted>; near: boolean };
const wholes = new WeakMap<Element, Whole>(), FEW = 2;
let watcher: IntersectionObserver | undefined;
const watch = () => watcher ??= new IntersectionObserver(entries => {
  for (const entry of entries) {
    const whole = wholes.get(entry.target), painted = watched.get(entry.target);
    if (whole) seeWhole(whole, entry); else if (painted) see(entry.target, painted, entry.isIntersecting, entry.boundingClientRect);
  }
}, { scrollMargin: REACH } as IntersectionObserverInit);
// place: of the box, or of the reply it is in.
function see(box: Element, painted: Painted, isShown: boolean, place: DOMRectReadOnly) {
  // A card behind an opened one keeps its elements: they cost nothing there, and are there as it comes back.
  if (painted.shown === isShown || !isShown && painted.inked.length && !place.width) return;
  painted.shown = isShown;
  // Elements out of view go as their reply is drawn next, in the layout that takes anyway.
  if (isShown || !painted.growing || !painted.inked.length) settle(painted);
  if (tall.has(box)) lookSoon();
}
// Its boxes are told by the part of the reply that is in view, as the observer would tell them a frame later: a jump shows no plain code.
function seeWhole(whole: Whole, { isIntersecting, intersectionRect, boundingClientRect }: IntersectionObserverEntry) {
  // A card behind an opened one stays near: what is written there meanwhile has its colors as it comes back.
  if (whole.near === isIntersecting || !isIntersecting && !boundingClientRect.width) return;
  whole.near = isIntersecting;
  for (const [box, painted] of whole.boxes) {
    if (isIntersecting) watch().observe(box); else watch().unobserve(box);
    const place = isIntersecting ? box.getBoundingClientRect() : boundingClientRect;
    see(box, painted, isIntersecting && place.bottom > intersectionRect.top && place.top < intersectionRect.bottom, place);
  }
}

// The code blocks on the page. Their colors change over in the commit that opens, closes or covers their card, before its first frame.
const blocks = new Map<Element, Painted>();
let places: MutationObserver | undefined;
function follow(block: Element, painted: Painted) {
  // The same listener again is none more, and it stays.
  if (!blocks.size) document.addEventListener('selectionchange', selectionMoved);
  blocks.set(block, painted); painted.small = small(block);
  const slot = block.closest('.project-slot'), shell = slot?.closest('.app-shell');
  if (!slot || !shell) return;
  places ??= new MutationObserver(() => { for (const [box, own] of blocks) if (own.small !== small(box)) { own.small = !own.small; settle(own); } });
  places.observe(slot, { attributeFilter: ['style'] }); places.observe(shell, { attributeFilter: ['class'] });
}
function unfollow(block: Element) {
  if (!blocks.delete(block) || blocks.size) return;
  places?.disconnect(); places = undefined;
  // A range kept here would keep the page it was made on; the next block that asks reads it anew.
  if (selection) { selection = null; isRead = false; }
}

// The tall blocks on the page. Which of their lines are near the view is read before the next frame is drawn, when the page is laid out anyway.
const tall = new Map<Element, Painted>();
let looking = 0;
const lookSoon = () => { looking ||= requestAnimationFrame(look); };
function look() {
  looking = 0;
  for (const [block, painted] of tall) {
    if (!painted.shown) continue;
    // A folded block (code-frame.ts) is only as high as the lines it shows.
    const { top, height } = block.getBoundingClientRect(), line = parseFloat(getComputedStyle(block).lineHeight);
    const first = painted.head + Math.floor(Math.max(0, -top / line)), last = painted.head + Math.ceil(Math.min(height, innerHeight - top) / line);
    // They move once the view has run past them, not at every step of a scroll: each move paints them all again.
    if (first >= painted.near[0] && last <= painted.near[1]) continue;
    painted.near = [first - Math.ceil(NEAR / line), last + Math.ceil(NEAR / line)];
    settle(painted);
  }
}
function setTall(block: Element, painted: Painted, isTall: boolean) {
  if (isTall) lookSoon();
  if (tall.has(block) === isTall) return;
  painted.near = isTall ? NONE : ALL;
  if (isTall) tall.set(block, painted); else tall.delete(block);
  if (tall.size > 1 || isTall !== (tall.size === 1)) return;
  const listen = isTall ? 'addEventListener' : 'removeEventListener';
  // A scroll does not bubble; it is seen on its way down.
  document[listen]('scroll', lookSoon, { capture: true, passive: true }); window[listen]('resize', lookSoon);
}

const sameMark = (a: Mark | undefined, b: Mark) => a?.ink === b.ink && a.from === b.from && a.start === b.start && a.to === b.to && a.end === b.end;
// The marks a block had stay up to the first that differs: a block being written changes only its last ones.
function repaint(painted: Painted, marks: Mark[]) {
  let same = 0;
  while (same < marks.length && sameMark(painted.marks[same], marks[same])) same++;
  for (const mark of painted.marks.splice(same)) hold(mark, false);
  painted.marks.push(...marks.slice(same));
  settle(painted);
}

// Makes the marks of a box from places in its whole text, asked for in order: a path in it is an element of its own (reading-paths.ts), and a word may
// begin before it and end after it.
function marker(box: Element, lineAt: (at: number) => number) {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT), texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  let index = 0, before = 0;
  const reach = (at: number) => { while (index < texts.length - 1 && before + texts[index].data.length < at) before += texts[index++].data.length; };
  return (start: number, end: number, ink: Ink): Mark => {
    reach(start + 1);
    const from = texts[index], begins = start - before, line = lineAt(start);
    reach(end);
    return { ink, from, start: begins, to: texts[index], end: end - before, line, last: lineAt(end), held: false };
  };
}
// The line a place in the source is on, for places asked for in order.
function lines(source: string) {
  let line = 0, next = source.indexOf('\n');
  return (at: number) => { while (next >= 0 && next < at) { line++; next = source.indexOf('\n', next + 1); } return line; };
}

// The layers of a diff's ground: one for each run of added or removed rows, at its place in lines from the first one shown, after the head (no
// space stands over it, reading.css). Nothing for other code.
function rowsOf(source: string, spans: CodeSpan[], head: number) {
  const runs: { color: CodeColor; from: number; rows: number }[] = [], lineAt = lines(source);
  for (const { start, color } of spans) {
    if (color !== 'added' && color !== 'removed') continue;
    const line = lineAt(start) - head, last = runs.at(-1);
    if (last?.color === color && last.from + last.rows === line) last.rows++;
    else runs.push({ color, from: line, rows: 1 });
  }
  if (runs.length > RUNS) return '';
  return runs.map(({ color, from, rows }) =>
    `linear-gradient(var(--code-${color}) 0 0) 0 ${from}lh / 100% ${rows}lh no-repeat`).join(', ');
}

function setStyle({ style }: HTMLElement, name: string, value: string) {
  if (value) style.setProperty(name, value); else if (style.getPropertyValue(name)) style.removeProperty(name);
}
function paintBlock(block: Element, code: Element, painted: Painted, written: boolean) {
  const first = code.firstChild, pieces = code.childNodes.length, text = code.textContent ?? '', language = codeLanguage(code), { read } = painted;
  if (read?.first === first && read?.pieces === pieces && read.text === text && read.language === language) {
    if (painted.written === written && (painted.shown || !painted.inked.length)) return;
    painted.written = written; settle(painted);
    return;
  }
  painted.code = code; painted.written = written;
  painted.read = { first, pieces, text, language };
  const frame = code.closest<HTMLElement>('.reading-code')!;
  painted.rows = lines(text)(text.length) + 1; painted.head = headRows(frame, text);
  const spans = codeSpans(text, language) ?? [], mark = marker(code, lines(text));
  setTall(block, painted, spans.length > 0 && painted.rows > TALL);
  repaint(painted, spans.flatMap(({ start, end, color }) => {
    if (color === 'added' || color === 'removed') return mark(start, start + 1, color === 'added' ? 'more' : 'fewer');
    const ink = color === 'keyword' && CONSTANTS.test(text.slice(start, end)) ? 'number' : INKS[color];
    return ink ? mark(start, end, ink) : [];
  }));
  const rows = rowsOf(text, spans, painted.head);
  // On the frame, whose own marks stay while the block in it grows (Markdown.tsx).
  setStyle(frame, '--code-rows', rows); setStyle(frame, '--code-head', painted.head ? `${painted.head}` : '');
  if (frame.classList.contains('has-head') !== painted.head > 0) frame.classList.toggle('has-head');
}

function countMarks(box: Element) {
  const text = box.textContent ?? '';
  if (!COUNT.test(text)) return [];
  const mark = marker(box, () => 0);
  return [...text.matchAll(SIGNED)].map(({ 0: found, 1: sign, 2: digits, index }) =>
    mark(index, index + found.length, !/[1-9]/.test(digits) ? 'none' : sign === '+' ? 'more' : 'fewer'));
}

/** The painter of one reply: plain before a node of it is changed, paint after each layout of it (what reads as before keeps its marks), look when its blocks are folded or opened, clear when it
    leaves the page. */
export function replyPainter() {
  const painted = new Map<Element, Painted>(), whole: Whole = { boxes: painted, near: true };
  let watchedReply: Element | null = null;
  const drop = (box: Element, own: Painted) => {
    setTall(box, own, false); own.shown = false; settle(own); unfollow(box);
    watcher?.unobserve(box); watched.delete(box); painted.delete(box);
  };
  const paintedAt = (box: Element) => {
    let own = painted.get(box);
    if (own) return own;
    own = { marks: [], shown: whole.near, near: ALL, rows: 1, head: 0, written: false, growing: false, small: false, inked: [], cuts: new Map() };
    painted.set(box, own); watched.set(box, own);
    if (whole.near) watch().observe(box);
    return own;
  };
  return {
    // writing: words still come to the reply, and its last block may be one they come to.
    paint(reply: Element, writing = false) {
      if (typeof Highlight === 'undefined') return;
      const found = new Set<Element>(), last = writing ? reply.lastElementChild : null;
      for (const code of reply.querySelectorAll('.reading-code > pre > code')) {
        if (!codeLanguage(code)) continue;
        const block = code.parentElement!;
        const own = paintedAt(block);
        own.growing = writing;
        if (!blocks.has(block)) follow(block, own);
        found.add(block); paintBlock(block, code, own, !last?.contains(block));
      }
      for (const box of reply.querySelectorAll('td, th, :not(pre, td, th) > code')) {
        const marks = countMarks(box);
        if (marks.length) { found.add(box); repaint(paintedAt(box), marks); }
      }
      for (const [box, own] of painted) if (!found.has(box)) drop(box, own);
      if (!watchedReply && painted.size > FEW) { watchedReply = reply; wholes.set(reply, whole); watch().observe(reply); }
    },
    /** Takes the elements of the colors out of a node's code, before that is compared or changed: the next paint colors it again. */
    plain(node: ChildNode) {
      if (node.nodeType !== 1) return;
      for (const block of (node as Element).querySelectorAll('.reading-code > pre')) {
        const own = painted.get(block);
        if (own?.inked.length) { takeInk(own); own.written = false; }
      }
    },
    look() { if (tall.size) lookSoon(); },
    clear() {
      for (const [box, own] of painted) drop(box, own);
      if (watchedReply) { watcher?.unobserve(watchedReply); wholes.delete(watchedReply); }
      watchedReply = null; whole.near = true;
    },
  };
}
