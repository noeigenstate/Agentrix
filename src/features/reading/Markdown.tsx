import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import createDOMPurify, { type Config } from 'dompurify';
import { linkPictures, readingMarked } from './markdown-escape';
import { allowReadingMath, mathDisplayClass, mathSourceAttribute, readingMathAttributes } from './markdown-math-sanitize.ts';
import { DOCUMENTS, QUICK, parsedDocument, parsedMarkdown, useLongMarkdown } from './useLongMarkdown';
import { currentLanguage, t } from '../../shared/i18n';
import { FILE_POSITION, markReadingPaths } from './reading-paths';
import { PathText } from './PathText';
import { ownerAskParts, type OwnerAskPart } from '../../shared/owner-mention.ts';
import { cutAtSlots } from './option-place.ts';
import { motionReduced } from '../../shared/motion.ts';
import { SHOWN } from './diagram-guard.ts';
import { drawDiagrams, hasDiagrams, keepFont, leaveDiagrams } from './markdown-diagram.ts';
import { codeTitle, foldCode, holdView, readOpened, toggleCode, unfoldCode, type CodeWords } from './code-frame.ts';
import { codeLanguage, replyPainter } from './code-paint.ts';
import { missingIn, NO_PICTURES, onMissing, pastCards } from './reply-files.ts';
import { leadText, placeLead } from './reply-lead.ts';
import { brighten } from './quiet-ink.ts';
import { coveredCard, joinTurns, leaveTurns, opened, PACE, smallCard, takeTurn } from './card-turns.ts';
import { openedBy, type PlainNames } from './member-names.ts';
import './code-frame.css';
import './code-paint.css';
import './owner-ask.css';
import './reading-marks.css';

// How a path in the words is shown: as written, or by its file's short name.
type PathNames = 'full' | 'short';
const purifier = createDOMPurify(window);
let mathPurifier: typeof purifier | undefined;
// What the agent wrote, laid out as Markdown. Only plain structure survives: no raw HTML, no images (an
// answer has no business loading anything; one without a card is a link by then, linkPictures), and links open outside through the window's link handler.
export function sanitizeReadingHtml(parsed: string) {
  const options: Config = {
    ALLOWED_TAGS: ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'hr', 'br', 'em', 'strong', 's', 'del', 'input', 'kbd', 'mark'],
    ALLOWED_ATTR: ['href', 'class', 'type', 'checked', 'disabled', 'start', 'align'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    // Preserve file/drive references and a file with its line (README.md:10) as well as DOMPurify's usual safe links; scripts remain disallowed.
    ALLOWED_URI_REGEXP: new RegExp(`${/^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|matrix):|[a-z]:(?:[\\/]|%5c|%2f)|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/.source}|${FILE_POSITION.source}`, 'i'),
  };
  const containsMath = parsed.includes(mathSourceAttribute + '="') || parsed.includes('class="' + mathDisplayClass + '"');
  if (!containsMath || !purifier.isSupported) return purifier.sanitize(parsed, options);
  if (!mathPurifier) {
    mathPurifier = createDOMPurify(window);
    allowReadingMath(mathPurifier);
  }
  options.ALLOWED_ATTR!.push(...readingMathAttributes);
  return mathPurifier.sanitize(parsed, options);
}

// A Markdown block the agent shows (a file's content, a draft) is laid out like the answer around it (DOCUMENTS), its source a click away.
// documents gives its HTML: a short answer's is parsed here, a long answer's comes from the worker with it. Inside it (no documents),
// Markdown blocks stay source. A reply laid out block by block (growingBlocks) counts on through its blocks: before is the one above, and
// copies and paths are how many copy buttons and marked paths there are down to this one's end.
type Laid = { html: string; copies: number; paths: number };
const codeWords = (): CodeWords => ({ rows: count => t('{count} 行', { count }), more: count => t('展开其余 {count} 行', { count }), less: t('收起') });
const parseDocument = (source: string) => readingMarked.parse(source, undefined, false) as string;
const readDocument = (source: string) => parsedDocument(source) ?? parseDocument(source);
// names: the team's, whose marks open a paragraph or an item of the reply's own words (member-names.ts), never of a document it shows.
// open: its last line is still being written.
function finish(parsed: string, paths: PathNames, documents: ((source: string) => string) | null, before?: Laid, names?: PlainNames, open = false): Laid {
  const clean = sanitizeReadingHtml(parsed), html = names ? names.marked(clean) : clean;
  const root = document.createElement('div'); root.innerHTML = html;
  for (const box of root.querySelectorAll('input')) {
    box.type = 'checkbox'; box.disabled = true;
    if (box.matches('li > input, li > p > input')) box.closest('li')!.classList.add('is-task');
  }
  // Each code block gets a bar: what it is (code-frame.ts) and a copy button, named by the block's place in the reply, which says aloud that it copied.
  for (const pre of root.querySelectorAll('pre')) {
    const frame = document.createElement('div'); frame.className = 'reading-code';
    const language = codeLanguage(pre.querySelector('code')), source = pre.textContent || '';
    const bar = document.createElement('div'); bar.className = 'reading-code-bar';
    bar.innerHTML = `<span></span><button type="button" data-copy-code aria-live="polite">${t('复制')}</button>`;
    bar.querySelector('span')!.replaceWith(codeTitle(source, language, codeWords()));
    pre.replaceWith(frame); frame.append(bar, pre);
    if (!documents || !language || !DOCUMENTS.language.test(language) || !source.trim() || source.length > DOCUMENTS.limit) continue;
    const doc = document.createElement('div'); doc.className = 'reading-code-doc';
    doc.innerHTML = finish(documents(source), 'full', null).html;
    // Named for the source and pressed while it shows (the feed's click switches the frame; Markdown keeps aria-pressed in step).
    const toggle = document.createElement('button'); toggle.type = 'button'; toggle.dataset.codeSource = ''; toggle.textContent = t('源码');
    toggle.setAttribute('aria-label', t('源码')); toggle.setAttribute('aria-pressed', 'false');
    bar.querySelector('span')!.textContent = 'Markdown';
    bar.insertBefore(toggle, bar.querySelector('[data-copy-code]'));
    frame.classList.add('is-document'); frame.insertBefore(doc, pre);
  }
  const buttons = root.querySelectorAll('[data-copy-code]'), above = before?.copies ?? 0;
  if (documents) buttons.forEach((button, index) => button.setAttribute('aria-label', t('复制第 {n} 个代码块', { n: above + index + 1 })));
  markAlerts(root);
  markTables(root, open);
  markLists(root);
  markUnheld(root);
  const marked = markPaths(root, paths === 'short', before?.paths ?? 0);
  return { html: root.innerHTML, copies: above + buttons.length, paths: marked };
}

// markReadingPaths marks at most PATHS paths each time; a reply laid out block by block marks no more than that in all.
const PATHS = 2000;
function markPaths(root: HTMLElement, short: boolean, above: number) {
  if (above >= PATHS) return above;
  markReadingPaths(root, short);
  const marked = [...root.querySelectorAll<HTMLElement>('[data-reading-path]')];
  if (!above) return marked.length;
  for (const path of marked.slice(PATHS - above)) {
    if (path.tagName === 'A') { delete path.dataset.readingPath; path.removeAttribute('title'); }
    else path.replaceWith(path.classList.contains('reading-path-short') ? /^.*/.exec(path.title)![0] : path.textContent ?? '');
  }
  return Math.min(PATHS, above + marked.length);
}

// A table's short columns, none of whose cells is longer than SHORT em (a CJK character an em, any other about half), never wrap
// (reading.css), so the long ones take the width left.
const SHORT = 12;
// How many em the words are wide; past SHORT it does not matter how many.
function emsOf(text: string) {
  let ems = 0;
  for (const char of text) if ((ems += char.codePointAt(0)! > 0x2e7f ? 1 : .55) > SHORT) return Infinity;
  return ems;
}
const isShort = (text: string) => emsOf(text) <= SHORT;
// Of a table with short columns alone, the one whose words may wrap all the same: the longest past WRAPS em (a wrapping column's least width, reading.css)
// that says something in letters. A table a little too wide then breaks that phrase instead of scrolling. -1 for none.
const WRAPS = 8;
function wrappingColumn(rows: HTMLTableCellElement[][], ems: number[]) {
  if (ems.some(length => length > SHORT)) return -1;
  const worded = (column: number) => rows.some(row => row[column]?.tagName === 'TD' && /\p{L}/u.test(row[column].textContent ?? ''));
  return ems.reduce((found, length, column) => length > WRAPS && length > (ems[found] ?? 0) && worded(column) ? column : found, -1);
}
// Whether a column's cells are all numbers, each with at most a sign, a currency and a short unit; empty cells and dashes say nothing. The first column
// names its rows and is never asked.
const NUMBER = /^[+\-−±≈~<>≤≥]?\s?[$¥€£]?\d[\d,]*(?:\.\d+)?\s?(?:[%‰×°]|[A-Za-zµ]{1,3}(?:\/s)?|[秒分时天次个条行项倍])?$/, BLANK = /^[-–—]?$/;
export function isNumbers(cells: string[]) {
  const said = cells.map(cell => cell.trim()).filter(cell => !BLANK.test(cell));
  return said.length > 0 && said.every(cell => NUMBER.test(cell));
}
// A cell that is all one name or path in code, or one short state (==, !!, ++ or ??), is marked whole: that is drawn as the cell's words, or as a tag.
// open: the reply's last line is still being written; a row it stands in says nothing of its columns' numbers yet, or they would change sides with its words.
export function markTables(root: ParentNode, open = false) {
  const writing = open ? lastRow(root) : null;
  for (const table of root.querySelectorAll('table')) {
    for (const cell of table.querySelectorAll('td')) {
      const words = cell.childNodes.length === 1 ? cell.firstElementChild : null;
      if (words?.tagName === 'CODE' || words?.tagName === 'MARK' && isShort(words.textContent ?? '')) cell.classList.add('is-whole');
    }
    const rows = [...table.rows].map(row => [...row.cells]), columns = rows.reduce((most, row) => Math.max(most, row.length), 0);
    const written = [...table.rows].filter(row => row !== writing);
    const ems = Array.from({ length: columns }, (_, column) => Math.max(0, ...rows.map(row => emsOf(row[column]?.textContent ?? '')))), wraps = wrappingColumn(rows, ems);
    for (let column = 0; column < columns; column++) {
      const cells = rows.flatMap(row => row[column] ?? []);
      if (ems[column] <= SHORT && column !== wraps) for (const cell of cells) cell.classList.add('is-short');
      const said = written.flatMap(row => row.cells[column] ?? []).filter(cell => cell.tagName === 'TD');
      if (column && isNumbers(said.map(cell => cell.textContent ?? ''))) for (const cell of cells) cell.classList.add('is-number');
    }
  }
}
// The table row the words end in, or null.
function lastRow(root: ParentNode) {
  let last = root.lastElementChild;
  while (last?.lastElementChild) last = last.lastElementChild;
  return last?.closest('tr') ?? null;
}

// An ordered list whose last number has more than two digits, and how many, so its numbers have room (reading.css).
export function markLists(root: ParentNode) {
  for (const list of root.querySelectorAll('ol')) {
    const digits = String(Number(list.getAttribute('start') ?? 1) + list.childElementCount - 1).length;
    if (digits > 2) { list.classList.add('is-wide'); list.style.setProperty('--digits', String(digits)); }
  }
}

// The reply's own blocks that held-blocks.css never holds. Marked here, as the reply is laid out: a :has() for them was asked again at each new block.
const UNHELD = ':scope > :is(p:has(> .reading-math-display), :is(ul, ol):has(table, blockquote, hr, h1, h2, .reading-code, .reading-math-display))';
export function markUnheld(root: ParentNode) {
  for (const block of root.querySelectorAll(UNHELD)) block.classList.add('is-unheld');
}

// A callout's title (markdown-marks.ts marks the quote), in the window's language.
function markAlerts(root: HTMLElement) {
  const titles: Record<string, string> = { note: t('说明'), tip: t('建议'), important: t('重要'), warning: t('注意'), caution: t('警告') };
  for (const [kind, text] of Object.entries(titles)) {
    for (const title of root.querySelectorAll(`blockquote.reading-alert.is-${kind} > .reading-alert-title`)) title.textContent = text;
  }
}

const safely = <T,>(make: () => T) => { try { return make(); } catch { return null; } };

// A growing reply is laid out by its blocks: those no later words can change (pieces, each at most QUICK characters unless one block is longer)
// are parsed and finished once, and each layout does only the last of them on (tail) again, which gives what the whole reply gives. Not where
// a link's definition reaches across blocks: that reply is one tail. mode: what else its look depends on; another one begins anew.
type Piece = { text: string; laid?: Laid };
// open: the tail's last line is still being written.
type Blocks = { pieces: Piece[]; tail: string; open?: boolean };
export function growingBlocks() {
  let kept = { mode: '', done: '', pieces: [] as Piece[] };
  return (text: string, mode: string, growing = false): Blocks => {
    if (kept.mode !== mode || !text.startsWith(kept.done)) kept = { mode, done: '', pieces: [] };
    const read = settledEnds(text, kept.done.length);
    const open = growing && !text.endsWith('\n');
    if (!read) { kept = { mode, done: '', pieces: [] }; return { pieces: [], tail: text, open }; }
    const pieces = [...kept.pieces];
    let start = kept.done.length;
    read.ends.forEach((end, index) => {
      if (read.ends[index + 1] - start <= QUICK) return;
      pieces.push({ text: text.slice(start, end) }); start = end;
    });
    kept = { mode, done: text.slice(0, start), pieces };
    const tail = growing ? steady(text.slice(start), read.fence) : text.slice(start);
    return { pieces, tail, open: open && !tail.endsWith('\n') };
  };
}

// Where the blocks from `from` on that no later words can change end: at a line after a blank one that opens a block of its own (not
// indented, no list item, no HTML), outside a fence and a formula; and the marks of a fence still open at the end. Null where a line defines a
// link, in a list or a quote too, or ends a definition's name. HTML can run on past blank lines, so nothing after a line that opens with it is settled.
// MARKS may close a fence, and end a formula. FENCE opens one: after its backticks no other may follow on the line (that is code in the words).
const MARKS = /^ {0,3}(`{3,}|~{3,})/, FENCE = /^ {0,3}(?:`{3,}[^`]*$|~{3,})/, OPENS = /^[^\s<*+\-\d]/, HTML = /^ {0,3}</;
const DEFINES = /^(?:[\s>*+\-\d.)]*\[(?:\\.|[^[\]\\])+|[^[\]]*(?<!\\))\]:/;
// A line that opens a display formula, as markdown-math.ts reads it. One in a list, a quote or a table, or after another in its paragraph,
// may belong to that instead (loose): it is followed only to the next blank line, past which nothing is settled.
const FORMULA = /^( {0,3})(\\\[(?!!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\\?\])|\$\$(?!\$))/i;
const WORDS = /^(?:\*\*|[^\s<>*+\-\d])(?!.*(?:\||\$\$|\\\[))/;
function settledEnds(text: string, from: number) {
  const ends: number[] = [];
  let fence = '', formula: { closer: string; loose: boolean } | null = null, blank = false, held = false, mixed = false;
  for (let at = from; at < text.length;) {
    const next = text.indexOf('\n', at), line = text.slice(at, next < 0 ? text.length : next);
    const marks = MARKS.exec(line)?.[1];
    if (fence) {
      // A fence closes as marked closes it: its own run of marks, then only more marks and spaces.
      if (marks?.startsWith(fence) && /^[~`]* *$/.test(line.trimStart())) fence = '';
    } else {
      if (DEFINES.test(line)) return null;
      const inside: boolean = !!formula && !marks, opens: RegExpExecArray | null = inside ? null : FORMULA.exec(line);
      if (formula?.loose && (marks || !line.trim())) held = true;
      if (!inside) {
        formula = null;
        if (HTML.test(line)) held = true;
        if (!held && blank && OPENS.test(line)) ends.push(at);
        if (marks && FENCE.test(line)) { fence = marks; mixed ||= line[0] === ' '; }
        else if (!line) mixed = false;
        else if (opens) formula = { closer: opens[2] === '$$' ? '$$' : '\\]', loose: mixed || !!opens[1] };
        else mixed ||= !WORDS.test(line);
      }
      const rest: string | null = formula && afterFormula(line.slice(opens?.[0].length ?? 0), formula.closer);
      if (formula && rest !== null) {
        if (/\$\$|\\\[/.test(rest)) held = true;
        mixed = formula.loose || !!rest.trim(); formula = null;
      }
    }
    blank = line === '';
    if (next < 0) break;
    at = next + 1;
  }
  return { ends, fence };
}
// What follows a formula's closer on a line, null where the line does not close it.
function afterFormula(line: string, closer: string) {
  for (const { 0: found, index } of line.matchAll(/\\.|\$\$/g)) {
    if (found === closer && (closer !== '$$' || line[index + 2] !== '$')) return line.slice(index + 2);
  }
  return null;
}

// The words a growing reply ends with, without a last line that would read as something else until the rest of it is there: "-" or "=" under a
// paragraph (a heading), part of a fence's marks (a line of code), and a table's head until the row of dashes under it is whole (bare pipes).
const TICKS = /^ {0,3}(`+|~+)$/, DASHES = /^[\s>]*(?:-+|=+)[ \t]*$/, ROW = /^\s*\|/, RULE = /^[\s|:-]+$/;
const columns = (head: string) => head.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).length;
function steady(tail: string, fence: string) {
  const cut = tail.lastIndexOf('\n') + 1, ticks = TICKS.exec(tail.slice(cut))?.[1];
  if (fence) return ticks && ticks[0] === fence[0] && ticks.length < fence.length ? tail.slice(0, cut) : tail;
  if (ticks && ticks.length < 3 || DASHES.test(tail.slice(cut))) return tail.slice(0, cut);
  const lines = tail.split('\n');
  if (!lines.at(-1)) lines.pop();
  const row = lines.length - 1, line = lines[row] ?? '', head = lines[row - 1] ?? '';
  const partial = !tail.endsWith('\n') && RULE.test(line) && (line.match(/-+/g)?.length ?? 0) < columns(head);
  let from = row + 1;
  if (ROW.test(line) && !ROW.test(head)) from = row;
  else if (partial && ROW.test(head) && !ROW.test(lines[row - 2] ?? '')) from = row - 1;
  else if (partial && !ROW.test(head) && head.includes('|')) from = row;
  return from > row ? tail : lines.slice(0, from).map(kept => `${kept}\n`).join('');
}

// A reply as laid out: what React writes where it lays the reply out itself (html), and its blocks where a growing one is put in place (placeBlocks).
type Layout = { pieces: Piece[]; tail: string; html: string };
// The part of a growing reply too long to parse here, which the worker is asked for: its first long block not yet parsed, or its long tail.
function longPart({ pieces, tail }: Blocks, softBreaks: boolean) {
  const block = pieces.find(({ text, laid }) => !laid && text.length > QUICK && parsedMarkdown(text, softBreaks) === undefined);
  return block?.text ?? (tail.length > QUICK ? tail : '');
}
// The HTML of a reply's words, and of a document in them, with a link for each picture past the cards.
const linkedBy = (past: ReadonlySet<string>) => (html: string) => past.size ? linkPictures(html, past) : html;
// long: what the worker has of that part (useLongMarkdown). Undefined while it is still awaited, null when it cannot be laid out.
function layBlocks({ pieces, tail, open }: Blocks, long: string | null | false, softBreaks: boolean, paths: PathNames, past: ReadonlySet<string>, names?: PlainNames)
  : Layout | null | undefined {
  const linked = linkedBy(past), documents = (isLong: boolean) => (source: string) => linked((isLong ? readDocument : parseDocument)(source));
  const parse = (text: string) => readingMarked.parse(text, { breaks: !softBreaks }) as string, waits = long === false ? null : undefined;
  let before: Laid | undefined;
  for (const piece of pieces) {
    if (!piece.laid) {
      const isLong = piece.text.length > QUICK, parsed = isLong ? parsedMarkdown(piece.text, softBreaks) : parse(piece.text);
      if (parsed === undefined) return waits;
      piece.laid = finish(linked(parsed), paths, documents(isLong), before, names);
    }
    before = piece.laid;
  }
  const isLong = tail.length > QUICK;
  if (isLong && typeof long !== 'string') return waits;
  const last = finish(linked(isLong ? long as string : parse(tail)), paths, documents(isLong), before, names, open).html;
  return { pieces, tail: last, html: pieces.map(({ laid }) => laid!.html).join('') + last };
}

// The nodes of a growing reply on the page with the HTML each was made from, and how many of them its first `count` pieces take, up to `last`.
type Shown = { node: ChildNode; html: string };
export type Placed = { box: HTMLElement | null; nodes: Shown[]; count: number; last?: Piece; settled: number };
const nodesOf = (html: string): Shown[] => {
  const holder = document.createElement('div'); holder.innerHTML = html;
  return [...holder.childNodes].map(node => ({ node, html: (node as Element).outerHTML ?? node.nodeValue }));
};
// What a layout took off the page and what it put there.
type Change = Record<'gone' | 'fresh', ChildNode[]>;
const isFrame = (node: ChildNode) => node.nodeType === 1 && (node as Element).classList.contains('reading-code');
// The block's own source, under its document's preview: a code block in that document has a <pre> too, and stands before it.
const sourceOf = (frame: Element) => frame.querySelector(':scope > pre')!;
// Makes a node on the page read as the one laid out now by changing only what differs, and gives the node that stands there. An element put in anew costs
// more than its words: the page checks its :has() rules for each one, and so the style of every message drawn; and the reader's selection in it is lost.
function grow(node: ChildNode, next: ChildNode, change: Change): ChildNode {
  if (node.isEqualNode(next)) return node;
  if (node.nodeType === 3 && next.nodeType === 3) { growWords(node as Text, (next as Text).data); return node; }
  const framed = isFrame(node);
  if (node.nodeType === 1 && node.nodeName === next.nodeName && framed === isFrame(next) && (!framed || frameStays(node as Element, next as Element))) {
    (framed ? growFrame : growElement)(node as Element, next as Element, change);
    return node;
  }
  node.replaceWith(next); change.gone.push(node); change.fresh.push(next);
  return next;
}
function growWords(words: Text, text: string) {
  let same = 0;
  while (same < text.length && words.data[same] === text[same]) same++;
  words.replaceData(same, words.data.length - same, text.slice(same));
}
function growElement(node: Element, next: Element, change: Change) {
  for (const name of node.getAttributeNames()) if (next.getAttribute(name) === null) node.removeAttribute(name);
  for (const name of next.getAttributeNames()) growAttribute(node, next, name);
  growChildren(node, [...node.childNodes], [...next.childNodes], change);
}
function growAttribute(node: Element, next: Element, name: string) {
  const value = next.getAttribute(name)!;
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
// before: what stands after them, where they are not the last in the box.
function growChildren(box: Element, nodes: ChildNode[], next: ChildNode[], change: Change, before?: ChildNode) {
  for (const node of nodes.slice(next.length)) { node.remove(); change.gone.push(node); }
  return next.map((child, index) => {
    if (nodes[index]) return grow(nodes[index], child, change);
    if (before) before.before(child); else box.append(child);
    change.fresh.push(child);
    return child;
  });
}
// A code block's frame holds what the reader and its drawing did to it (its source shown, 已复制, a picture), so its parts grow and its own marks stay.
// One whose source is the same stays as it is, its picture with it; one that is another kind of block now, or whose drawn source changed, is made anew.
const frameStays = (frame: Element, next: Element) => sourceOf(frame).isEqualNode(sourceOf(next))
  || !frame.classList.contains('is-diagram') && frame.childNodes.length === next.childNodes.length;
const COPY = '[data-copy-code]';
const say = (node: Element, words: string) => { if (node.textContent !== words) node.textContent = words; };
function growFrame(frame: Element, next: Element, change: Change) {
  const made = [...next.childNodes];
  if (!sourceOf(frame).isEqualNode(sourceOf(next))) [...frame.childNodes].slice(1).forEach((part, index) => grow(part, made[index + 1], change));
  // A document from the same source reads otherwise in another language: its code's buttons, its callouts' titles.
  else if (frame.classList.contains('is-document') && !frame.classList.contains('is-diagram')) grow(frame.childNodes[1], made[1], change);
  grow(frame.querySelector('span')!, next.querySelector('span')!, change);
  // The copy button's name and words, which are another language's after a switch; one that says it copied turns back by itself.
  const copy = frame.querySelector(COPY)!, laid = next.querySelector(COPY)!;
  growAttribute(copy, laid, 'aria-label');
  if (copy.getAttribute('data-copied') !== 'true') say(copy, laid.textContent!);
  // The line above a diagram that is not drawn is written again as the diagrams are put in (markdown-diagram.ts).
  if (frame.querySelector(':scope > .reading-diagram-note')) frame.removeAttribute('data-drawn');
}
// Puts a growing reply on the page: every node before the first that reads otherwise, and every one after the last, stays the very one it was, with the
// reader's selection, focus and scroll and its drawn diagram; those between grow into what they read now. They stay the reply's own children, as its styles expect.
// Gives the nodes taken away and those put in. plain: takes out of a node what its drawing put in, before it is compared (code-paint.ts).
export function placeBlocks(box: HTMLElement, placed: Placed, { pieces, tail }: Pick<Layout, 'pieces' | 'tail'>, plain?: (node: ChildNode) => void): Change {
  if (placed.box !== box) { box.replaceChildren(); Object.assign(placed, { box, nodes: [], count: 0, last: undefined, settled: 0 }); }
  const goesOn = placed.count > 0 && pieces[placed.count - 1] === placed.last, at = goesOn ? placed.settled : 0;
  const made = pieces.slice(goesOn ? placed.count : 0).flatMap(({ laid }) => nodesOf(laid!.html)), settled = at + made.length;
  made.push(...nodesOf(tail));
  let same = 0;
  while (same < made.length && placed.nodes[at + same]?.html === made[same].html) same++;
  const change: Change = { gone: [], fresh: [] }, old = placed.nodes.splice(at + same), next = made.slice(same);
  let after = 0;
  while (after < Math.min(old.length, next.length) && old.at(-1 - after)!.html === next.at(-1 - after)!.html) after++;
  const kept = old.splice(old.length - after);
  next.length -= after;
  if (plain) for (const { node } of old) plain(node);
  const now = growChildren(box, old.map(({ node }) => node), next.map(({ node }) => node), change, kept[0]?.node);
  placed.nodes.push(...next.map(({ html }, index) => ({ node: now[index], html })), ...kept);
  Object.assign(placed, { count: pieces.length, last: pieces.at(-1), settled });
  return change;
}
// A paragraph that joins a reply already on the page fades in, once; the blocks before it (the first `shown`) are not touched, so nothing the reader has
// moves or blinks. Played from here and not by a mark on the block: the next layout would take that away, and a card shown again would play it again.
// The same time and curve as --motion-enter and --ease-out (themes.css).
export const FADE = { duration: 160, easing: 'cubic-bezier(.2, .8, .2, 1)' };
export function fadeIn(reply: Element, shown: number) {
  if (!shown || reply.childElementCount <= shown || motionReduced()) return;
  const fresh = [...reply.children].slice(shown), asked = performance.now();
  // Only those in view play it: each one that plays has its style worked out again and a layer of its own in every frame. Told by the observer, after
  // the frame's layout and before its paint, once the view has followed the end (useStickToBottom, whose observer is older); a card hidden until later plays none.
  const laidOut = new ResizeObserver(() => {
    laidOut.disconnect();
    if (performance.now() - asked > FADE.duration) return;
    const view = (reply.closest('.reading-scroll') ?? document.documentElement).getBoundingClientRect();
    const seen = fresh.filter(block => {
      const { top, bottom } = block.getBoundingClientRect();
      return bottom > view.top && top < view.bottom;
    });
    if (seen.length > 1 && reply.closest('.reading-view')) unveil(reply as HTMLElement, seen[0].getBoundingClientRect().top - reply.getBoundingClientRect().top);
    else for (const block of seen) block.animate([{ opacity: 0 }, { opacity: 1 }], FADE);
  });
  laidOut.observe(fresh[0]);
}
// Several blocks that come together appear from under one sheet of the conversation's own ground (reading-motion.css), which reads the same as each of them
// fading in. The page works out the style of every element that fades again in each frame: with six replies being written that was most of its style work.
// The mark that makes the sheet stays while the reply is written: put on and taken off for each fade, it had the page styled and painted twice more every time.
const veils = new WeakMap<Element, Animation>();
function unveil(reply: HTMLElement, top: number) {
  // The sheet before it is all but gone: the next words come PACE later at the earliest.
  veils.get(reply)?.cancel();
  // Its place is a transform of its own: a value on the reply had every word of it styled again.
  const transform = `translateY(${top}px)`;
  if (!('fresh' in reply.dataset)) reply.dataset.fresh = '';
  const veil = reply.animate([{ opacity: 1, transform }, { opacity: 0, transform }], { ...FADE, pseudoElement: '::after' });
  veils.set(reply, veil);
}
// The reply is written: the sheet goes, once the last fade has ended.
export function dropVeil(reply: HTMLElement) {
  const veil = veils.get(reply), drop = () => { delete reply.dataset.fresh; };
  if (veil?.playState === 'running') veil.onfinish = drop; else if (veil) drop();
}
// How far the reader has scrolled the boxes in a reply sideways, noted as they scroll: read while the reply is laid out, it would lay the page
// out. A box made anew goes back to where the one it replaces was; nothing is touched for a reader who scrolled none.
type Scrolls = WeakMap<Element, number>;
const SCROLLERS = 'pre, table, .reading-math-display';
const scrollersIn = (nodes: ChildNode[]) => nodes.flatMap(node => node.nodeType !== 1 ? []
  : [...(node as Element).matches(SCROLLERS) ? [node as Element] : [], ...(node as Element).querySelectorAll(SCROLLERS)]);
export function keepScroll({ gone, fresh }: Change, scrolls: Scrolls) {
  const before = scrollersIn(gone);
  if (!before.some(box => scrolls.get(box))) return;
  const after = scrollersIn(fresh);
  before.forEach((box, index) => {
    const left = scrolls.get(box), now = after[index];
    if (left && now) { now.scrollLeft = left; scrolls.set(now, left); }
  });
}

// The text to lay out: while growing, the newest words wait until PACE has passed since the last layout, and the latest text then goes in one layout;
// once the answer stops growing, all of it at once, so its last words are never left out. That takes no render of its own: the pace only
// remembers the text, so an answer that grows again goes on from what was shown. box: the element the reply is in. In one of the overview's small cards
// it takes turns with the other cards, at a slower pace (card-turns.ts). In an opened project words that come once the pace has passed are drawn with the commit that
// brings them, and so are the first ones after it was opened, however soon: they are what was held back for a card (behind), and one opened from behind
// another shows all it has at once.
export function usePaced(text: string, growing: boolean, box?: RefObject<HTMLElement | null>) {
  const paced = useRef({ text, at: performance.now() }), card = useRef<HTMLElement | null>(null), behind = useRef(false), [, laidOut] = useState(0);
  const draw = () => { paced.current = { text, at: performance.now() }; laidOut(count => count + 1); };
  const waits = () => growing && paced.current.text !== text;
  useLayoutEffect(() => {
    const inOpened = opened(box?.current);
    if (!growing) paced.current = { text, at: paced.current.at };
    else if (waits() && inOpened && (behind.current || paced.current.at + PACE <= performance.now())) draw();
    behind.current = !inOpened;
  }, [text, growing]);
  useEffect(() => {
    if (!waits()) return;
    const small = smallCard(box?.current), own = small ?? coveredCard(box?.current);
    if (own && card.current !== own) { leaveTurns(card.current); card.current = own; joinTurns(own); }
    // A covered card has no turn until it is opened, and until then a pace of its own, so opening it has little left to draw.
    const leave = own && takeTurn(own, paced.current.at, draw);
    if (small) return leave!;
    const timer = setTimeout(draw, Math.max(0, paced.current.at + PACE - performance.now()));
    return () => { clearTimeout(timer); leave?.(); };
  }, [text, growing]);
  useEffect(() => growing ? () => { leaveTurns(card.current); card.current = null; } : undefined, [growing]);
  return growing ? paced.current.text : text;
}
// ownerAsk: main marked the message as calling the owner (mentionsOwner); its paragraph that opens with the owner's @ is set apart, the @ drawn as
// the members' @ is in a message, and the rest of the message reads as before. growing: an answer still being written, laid out at usePaced's pace.
// The parts stay in one box: handed to a row as siblings, they became its columns, the owner's paragraph took the width and the others were
// laid out zero wide, a tall blank their paint containment clipped to nothing. paths: 'short' shows each path in the words by its file's name, the
// full path on hover and kept for the modifier click (a role's report in the room); the words themselves are unchanged. lead: the answer is led by its
// conclusion where it has one, with this row of tags under it, null for none (reply-lead.ts); one without a conclusion, or that calls the owner, has the
// row under its words. quiet: the words are drawn in the quieter ink of those said on the way (quiet-ink.ts).
// whole: where the text is a part of a message, all of it, which its file cards are counted by; '' while that is still written, as it has no cards yet.
// cards: false in a view that draws no file cards, where every picture is a link by its words.
// names: the team's, for the marks of members its paragraphs and items open with (its text has been through them already). to: whom
// a written message goes to, its "@" mark opening the first line; above a paragraph that calls the owner it has a line of its own.
// slots: what stands in the text's slots, by their number (option-place.ts): the buttons of an open question.
export function Markdown({ text: latest, softBreaks = false, ownerAsk = false, growing = false, paths = 'full', lead, names, to, quiet = false, whole: said, cards = true, slots }: {
  text: string; whole?: string; cards?: boolean; softBreaks?: boolean; ownerAsk?: boolean; growing?: boolean; paths?: PathNames; lead?: ReactNode; names?: PlainNames; to?: string; quiet?: boolean; slots?: readonly ReactNode[];
}) {
  const box = useRef<HTMLDivElement>(null), text = usePaced(latest, growing, box);
  const slotted = !!slots, parts = useMemo((): (OwnerAskPart & { slot?: number })[] | null => !ownerAsk ? null : !slotted ? ownerAskParts(text)
    : ownerAskParts(text).flatMap(part => part.token ? [part] : cutAtSlots(part.text).map(cut => ({ ...cut, token: null }))), [text, ownerAsk, slotted]);
  if (!parts?.some(part => part.token || part.slot !== undefined)) return <MarkdownText text={text} said={said} cards={cards} softBreaks={softBreaks} paths={paths} growing={growing} writing={growing}
    lead={lead} names={names} to={to} quiet={quiet} box={box} />;
  const written = parts.filter(part => part.token || part.slot !== undefined || part.text.trim()), last = written.length - 1;
  return <div className="reading-owner-parts" ref={box}>{to && written[0].token && <p className="reading-plain"><ToMark name={to} /></p>}{written.map((part, index) => {
    if (part.slot !== undefined) return <Fragment key={index}>{slots?.[part.slot]}</Fragment>;
    const words = <MarkdownText key={index} text={part.text} said={said ?? text} cards={cards} softBreaks={softBreaks} paths={paths} growing={growing && index === last} writing={growing} names={names}
      to={index || part.token ? undefined : to} quiet={quiet} />;
    return part.token ? <div key={index} className="reading-owner-ask"><span className="reading-room-mark">{part.token}</span>{words}</div> : words;
  })}{lead && !growing && <div className="reading-proof">{lead}</div>}</div>;
}

const ToMark = ({ name }: { name: string }) => <span className="reading-room-to"><span className="reading-room-mark">@{name}</span></span>;

// The reader's choices on a reply's code blocks, by the block's place in it: those switched to their source (the feed's click), long ones opened, and
// copy buttons still saying they copied. Laid out again, a reply's blocks are new; the choices go back on them, and on a diagram's button as it is
// drawn (markdown-diagram.ts). Read whenever the feed changes a block, which also keeps each source button's aria-pressed in step.
type CodeChoices = { source: Set<number>; opened: Set<number>; copied: Map<number, Element> };
// How a diagram in layers is turned, on its picture.
const turnHint = () => t('拖动可转动，双击复位；也可用方向键转动、Home 键复位');
function readChoices(reply: Element, { source, opened, copied }: CodeChoices) {
  source.clear(); copied.clear();
  reply.querySelectorAll('.reading-code').forEach((frame, index) => {
    const shown = frame.classList.contains('is-source'), copy = frame.querySelector('[data-copy-code]');
    if (shown) source.add(index);
    readOpened(frame, index, opened);
    if (copy?.getAttribute('data-copied') === 'true') copied.set(index, copy);
    frame.querySelector('[data-code-source]')?.setAttribute('aria-pressed', String(shown));
  });
}
export function restoreChoices(reply: Element, { source, copied }: CodeChoices) {
  reply.querySelectorAll('.reading-code').forEach((frame, index) => {
    const toggle = frame.querySelector('[data-code-source]'), copy = frame.querySelector('[data-copy-code]'), kept = copied.get(index);
    const shown = source.has(index);
    if (shown) frame.classList.add('is-source');
    // A drawn diagram's button stays on the page with it: it is named here in the language of now.
    if (toggle) { say(toggle, t(shown ? '预览' : '源码')); toggle.setAttribute('aria-label', t('源码')); toggle.setAttribute('aria-pressed', String(shown)); }
    frame.querySelector('.reading-diagram.is-layered')?.setAttribute('title', turnHint());
    // The button itself goes back: its own timer still turns it back to 复制, and its animation does not play again. Its name is the new one's.
    if (kept && copy && kept !== copy) {
      const name = copy.getAttribute('aria-label');
      if (name) kept.setAttribute('aria-label', name);
      copy.replaceWith(kept);
    }
  });
}

// The row of tags: under a conclusion it is drawn into one element for the reply's life, which goes back into each new layout (placeLead); else it stands
// under all the words.
function rowElement() {
  const row = document.createElement('div');
  row.className = 'reading-proof';
  return row;
}
const withRow = (words: ReactElement, lead: ReactNode, row: HTMLElement | null, under: boolean) => row ? <>{words}{createPortal(lead, row)}</>
  : under ? <>{words}<div className="reading-proof">{lead}</div></> : words;

// What a reply's end puts into its words (its opening set apart, links for the pictures past the cards) cuts the text they stand in, and with it what the
// reader has selected there. So where changes comes under a selection in the reply it waits, true, until that is gone: not during a press, which may begin
// the next one. The selection is asked for once, as the reply ends, and then only as it moves.
const selectedIn = (reply: Element | null) => {
  const selection = reply && getSelection();
  return !!selection && !selection.isCollapsed && selection.containsNode(reply, true);
};
// Runs once what the reader has selected in the reply is let go, with the words in view held; what it gives stops the wait.
function onceLeft(reply: RefObject<HTMLElement | null>, run: () => void) {
  let pressed = false;
  const moved = () => {
    if (pressed || selectedIn(reply.current)) return;
    stop();
    holdWords(reply.current);
    run();
  };
  const press = () => { pressed = true; }, lift = () => { pressed = false; moved(); };
  const heard = [['selectionchange', moved], ['pointerdown', press], ['pointerup', lift], ['pointercancel', lift]] as const;
  const stop = () => { for (const [type, hear] of heard) document.removeEventListener(type, hear, true); };
  for (const [type, hear] of heard) document.addEventListener(type, hear, true);
  return stop;
}
const holdWords = (reply: HTMLElement | null) => holdView(reply?.closest<HTMLElement>('.reading-scroll') ?? null);
function useHeldEnd(changes: boolean, reply: RefObject<HTMLElement | null>) {
  const end = useRef<'none' | 'held' | 'made'>('none'), [, look] = useState(0);
  if (!changes) end.current = 'none';
  else if (end.current === 'none') end.current = selectedIn(reply.current) ? 'held' : 'made';
  const held = end.current === 'held';
  useEffect(() => held ? onceLeft(reply, () => { end.current = 'made'; look(count => count + 1); }) : undefined, [held]);
  return held;
}
// The pictures whose cards could not be made, as the cards beside a written reply tell (reply-files.ts); under a selection they wait as its end does.
function useMissing(asks: boolean, reply: RefObject<HTMLElement | null>, take: (keys: ReadonlySet<string>) => void) {
  useEffect(() => {
    if (!asks) return;
    let stop: (() => void) | undefined, taken = NO_PICTURES;
    const make = () => { stop = undefined; take(taken = missingIn(reply.current!)); };
    const hear = () => {
      stop?.(); stop = undefined;
      if (missingIn(reply.current!) === taken) return;
      if (selectedIn(reply.current)) { stop = onceLeft(reply, make); return; }
      holdWords(reply.current); make();
    };
    take(taken); hear();
    const leave = onMissing(hear);
    return () => { leave(); stop?.(); };
  }, [asks]);
}

// growing: once the reply has been seen growing, it is laid out block by block at any length, and its new words are put beside the blocks already
// on the page (placeBlocks). Any other reply is laid out whole: here, or in the worker when it is long. writing: words are still to come, here or in
// another part of the message, so its code stays unfolded. said: the whole message, where text is a part of it (Markdown's whole).
function MarkdownText({ text: words, said = words, cards, softBreaks, paths, growing, writing, lead, names, to, quiet, box }: {
  text: string; said?: string; cards: boolean; softBreaks: boolean; paths: PathNames; growing: boolean; writing: boolean; lead?: ReactNode; names?: PlainNames; to?: string; quiet: boolean;
  box?: RefObject<HTMLDivElement | null>;
}) {
  const own = useRef<HTMLDivElement>(null), reply = box ?? own, over = lead !== undefined && !growing;
  const cut = useMemo(() => over ? leadText(words) : null, [words, over]);
  const pictured = useMemo(() => !writing && words.includes('!['), [words, writing]), past = useMemo(() => pictured ? pastCards(said, cards) : NO_PICTURES, [said, pictured, cards]);
  // Held, the reply keeps the look it had: no opening set apart, no row of tags, no links for pictures.
  const held = useHeldEnd(cut !== null && cut !== words || past.size > 0, reply), ends = over && !held, led = held ? null : cut, text = led ?? words;
  const [missing, setMissing] = useState(NO_PICTURES);
  const pictures = useMemo(() => {
    const linked = held ? NO_PICTURES : past;
    return pictured && missing.size ? new Set([...linked, ...missing]) : linked;
  }, [held, past, pictured, missing]);
  const grew = useRef(false), ending = useRef(false);
  if (growing && typeof parsedMarkdown === 'function') grew.current = true;
  if (writing) ending.current = true;
  const language = currentLanguage(), mode = `${softBreaks} ${paths} ${language} ${names?.key ?? ''}`, inBlocks = text.length <= QUICK || grew.current;
  const [split] = useState(growingBlocks);
  const blocks = useMemo(() => inBlocks ? split(text, `${mode} ${[...pictures].join('\n')}`, growing) : null, [text, mode, inBlocks, growing, pictures]);
  const asked = blocks ? longPart(blocks, softBreaks) : text, long = useLongMarkdown(asked, asked.length <= QUICK, softBreaks);
  // undefined while a long version is still being parsed, null when the reply cannot be laid out. A long block the worker has done is read from
  // its cache, and long is null again for the part asked for next: that part being another one is what tells that there is more to lay out.
  const laid = useMemo(() => safely((): Layout | null | undefined => {
    if (blocks) return layBlocks(blocks, long, softBreaks, paths, pictures, names);
    if (typeof long !== 'string') return long === false ? null : undefined;
    const linked = linkedBy(pictures), { html } = finish(linked(long), paths, source => linked(readDocument(source)), undefined, names);
    return { pieces: [], tail: html, html };
  }), [blocks, asked, long, mode, pictures]);
  // Meanwhile what was shown stays, the quick version before it included: only a reply never laid out shows plain until then.
  const last = useRef({ laid: null as Layout | null, mode }), shown = laid !== undefined ? laid : last.current.mode === mode ? last.current.laid : null;
  const html = shown && (to ? openedBy(shown.html, to) : shown.html), plain = html == null;
  useMissing(pictured && !plain, reply, setMissing);
  // Diagrams go in before the paint, so a reply growing under a drawn one never shows its source in between; the reader's choices on its
  // code blocks go back before them, and its scrolled boxes after them; its code is painted last, on the words that stand.
  const choices = useRef<CodeChoices>({ source: new Set(), opened: new Set(), copied: new Map() }), diagrams = hasDiagrams(html);
  const placed = useRef<Placed>({ box: null, nodes: [], count: 0, settled: 0 }), scrolls = useRef<Scrolls>(new WeakMap());
  // React writes the HTML it is given again whenever this object is another one, so one reply keeps one, and a growing one on the page the one it had.
  const given = useRef({ __html: '' });
  if (html != null && given.current.__html !== html && !(grew.current && reply.current)) given.current = { __html: html };
  const [painter] = useState(replyPainter), leads = useRef(false);
  useLayoutEffect(() => () => painter.clear(), [plain]);
  // Before the effects that read the page.
  const wasQuiet = useRef(quiet);
  useLayoutEffect(() => {
    const brightens = wasQuiet.current && !quiet;
    wasQuiet.current = quiet;
    return brightens && reply.current ? brighten(reply.current) : undefined;
  }, [quiet]);
  if (diagrams) keepFont();
  const draw = () => drawDiagrams(reply.current!, { source: t('源码'), preview: t('预览'), heavy: t('这张图太大或太复杂，按源码显示'),
    kind: t('这种图不在这里绘制，按源码显示'), turn: turnHint(), more: t('一条回复最多画 {count} 张图，这张按源码显示', { count: SHOWN }) });
  useLayoutEffect(() => {
    last.current = { laid: shown, mode };
    if (!shown) return;
    if (leads.current) placeLead(reply.current!, undefined);
    leads.current = false;
    if (writing) unfoldCode(reply.current!);
    const before = reply.current!.childElementCount, changed = grew.current ? placeBlocks(reply.current!, placed.current, shown, painter.plain) : null;
    restoreChoices(reply.current!, choices.current);
    if (diagrams) draw();
    if (changed) { keepScroll(changed, scrolls.current); if (writing) fadeIn(reply.current!, before); }
    if (!writing) dropVeil(reply.current!);
    painter.paint(reply.current!, writing);
  }, [html, mode, writing]);
  // Once the words shown are the latest: until the worker has them, an answer keeps the look it had.
  const ready = laid != null, leading = led !== null && ready, tagged = !!lead;
  const made = useRef<HTMLElement | null>(null), row = leading && tagged ? made.current ??= rowElement() : null;
  useLayoutEffect(() => {
    if (!leading && !leads.current) return;
    leads.current = leading;
    placeLead(reply.current!, leading ? row : undefined);
  }, [html, mode, writing, leading, tagged]);
  useLayoutEffect(() => {
    if (!ready || writing) return;
    foldCode(reply.current!, choices.current.opened, ending.current, codeWords());
    ending.current = false;
    painter.look();
  }, [html, mode, writing, ready]);
  useEffect(() => {
    if (plain) return;
    const box = reply.current!, observer = new MutationObserver(() => readChoices(box, choices.current));
    observer.observe(box, { subtree: true, attributes: true, attributeFilter: ['class', 'data-copied'] });
    // A scroll does not bubble; it is seen on its way down.
    const scrolled = ({ target }: Event) => { if (target !== box) scrolls.current.set(target as Element, (target as Element).scrollLeft); };
    box.addEventListener('scroll', scrolled, true);
    return () => { observer.disconnect(); box.removeEventListener('scroll', scrolled, true); };
  }, [plain]);
  useEffect(() => {
    if (!diagrams) return;
    const box = reply.current!;
    return () => leaveDiagrams(box);
  }, [diagrams]);
  const under = ends && tagged && laid !== undefined;
  if (html == null) return withRow(<p className="reading-plain">{to ? <><ToMark name={to} /> <PathText text={words} /></> : <PathText text={words} />}</p>, lead, null, under);
  const pressed = (event: MouseEvent) => { if (toggleCode(event.target as Element, codeWords())) painter.look(); };
  return withRow(<div ref={reply} className="reading-markdown" onClick={pressed} dangerouslySetInnerHTML={given.current} />, lead, row, under);
}
