import { codeSpans, type CodeColor, type CodeSpan } from './code-colors.ts';
import { headRows } from './code-frame.ts';

// Puts the colors of a reply's code, and of a count of changed lines (+12 −3), on the page as CSS custom highlights: ranges over the words as they
// stand, so no element is put in for a word, and what is copied, selected or grown in place is the text it was. A diff's rows are its frame's ground, their
// signs in the counts' colors and its heads as quiet as a comment.
type Ink = 'keyword' | 'string' | 'number' | 'comment' | 'more' | 'fewer' | 'none';
// Where a colored word stands: its text nodes, and its lines in the block. held: its range is among the page's highlights.
type Mark = { ink: Ink; from: Text; start: number; to: Text; end: number; line: number; last: number; range?: StaticRange; held: boolean };
// What is painted in one code block, or in one cell or code span that is a count. near: the lines whose marks are held while it is in view.
// head: its first lines not shown (code-frame.ts). read: what of a block its marks were made from.
type Painted = { marks: Mark[]; shown: boolean; near: [first: number, last: number]; rows: number; head: number;
  read?: { first: Node | null; pieces: number; text: string; language: string } };

const INKS: Partial<Record<CodeColor, Ink>> = { keyword: 'keyword', string: 'string', number: 'number', comment: 'comment', hunk: 'comment' };
const CONSTANTS = /^(?:true|false|null|undefined|nil|none|nullptr|iota)$/i;
const COUNT = /^\s*\+\d[\d,]*\s*[/,，、]?\s*[−–-]\d[\d,]*\s*$/, SIGNED = /([+−–-])(\d[\d,]*)/g;
// A diff of more runs of changed rows than this keeps its plain ground: each run is a layer of it.
const RUNS = 400;
// The page paints the words of every range held again whenever anything on it changes, so only blocks within REACH of the view hold theirs, and one of
// more than TALL lines only those of its lines in view and NEAR it.
const REACH = 600, NEAR = 300, TALL = 120, ALL: Painted['near'] = [0, Infinity], NONE: Painted['near'] = [Infinity, -1];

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
const settle = ({ marks, shown, near: [first, last] }: Painted) => { for (const mark of marks) hold(mark, shown && mark.last >= first && mark.line <= last); };

// A new block is taken as in view until the observer has looked, so its words never show plain first.
const watched = new WeakMap<Element, Painted>();
let watcher: IntersectionObserver | undefined;
const watch = () => watcher ??= new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    const painted = watched.get(target);
    if (!painted || painted.shown === isIntersecting) continue;
    painted.shown = isIntersecting;
    settle(painted);
    if (tall.has(target)) lookSoon();
  }
}, { scrollMargin: `${REACH}px` } as IntersectionObserverInit);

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
function paintBlock(block: Element, code: Element, painted: Painted) {
  const first = code.firstChild, pieces = code.childNodes.length, text = code.textContent ?? '', language = codeLanguage(code), { read } = painted;
  if (read?.first === first && read?.pieces === pieces && read.text === text && read.language === language) return;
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

/** The painter of one reply: paint after each layout of it (what reads as before keeps its marks), look when its blocks are folded or opened, clear when it
    leaves the page. */
export function replyPainter() {
  const painted = new Map<Element, Painted>();
  const drop = (box: Element, own: Painted) => {
    setTall(box, own, false); own.shown = false; settle(own);
    watcher?.unobserve(box); watched.delete(box); painted.delete(box);
  };
  const paintedAt = (box: Element) => {
    let own = painted.get(box);
    if (!own) { own = { marks: [], shown: true, near: ALL, rows: 1, head: 0 }; painted.set(box, own); watched.set(box, own); watch().observe(box); }
    return own;
  };
  return {
    paint(reply: Element) {
      if (typeof Highlight === 'undefined') return;
      const found = new Set<Element>();
      for (const code of reply.querySelectorAll('.reading-code > pre > code')) {
        if (!codeLanguage(code)) continue;
        const block = code.parentElement!;
        found.add(block); paintBlock(block, code, paintedAt(block));
      }
      for (const box of reply.querySelectorAll('td, th, :not(pre, td, th) > code')) {
        const marks = countMarks(box);
        if (marks.length) { found.add(box); repaint(paintedAt(box), marks); }
      }
      for (const [box, own] of painted) if (!found.has(box)) drop(box, own);
    },
    look() { if (tall.size) lookSoon(); },
    clear() { for (const [box, own] of painted) drop(box, own); },
  };
}
