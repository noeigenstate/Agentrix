import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import createDOMPurify, { type Config } from 'dompurify';
import { readingMarked } from './markdown-escape';
import { mayContainMath } from './markdown-math.ts';
import { allowReadingMath, mathDisplayClass, mathSourceAttribute, readingMathAttributes } from './markdown-math-sanitize.ts';
import { DOCUMENTS, QUICK, parsedDocument, useLongMarkdown } from './useLongMarkdown';
import { currentLanguage, t } from '../../shared/i18n';
import { FILE_POSITION, markReadingPaths } from './reading-paths';
import { PathText } from './PathText';
import { ownerAskParts } from '../../shared/owner-mention.ts';
import { subscribeTheme } from '../../shared/themes.ts';
import { SHOWN } from './diagram-guard.ts';
import { drawDiagrams, hasDiagrams, keepFont, leaveDiagrams } from './markdown-diagram.ts';
import './owner-ask.css';
import './reading-marks.css';

// How a path in the words is shown: as written, or by its file's short name.
type PathNames = 'full' | 'short';
const purifier = createDOMPurify(window);
let mathPurifier: typeof purifier | undefined;
// What the agent wrote, laid out as Markdown. Only plain structure survives: no raw HTML, no images (an
// answer has no business loading anything), and links open outside through the window's link handler.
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
// Markdown blocks stay source.
const parseDocument = (source: string) => readingMarked.parse(source, undefined, false) as string;
const readDocument = (source: string) => parsedDocument(source) ?? parseDocument(source);
function finish(parsed: string, paths: PathNames, documents: ((source: string) => string) | null): string {
  const html = sanitizeReadingHtml(parsed);
  const root = document.createElement('div'); root.innerHTML = html;
  for (const box of root.querySelectorAll('input')) { box.type = 'checkbox'; box.disabled = true; }
  // Each code block gets a copy button over its top right corner, named by the block's place in the reply, which says aloud that it copied.
  for (const pre of root.querySelectorAll('pre')) {
    const frame = document.createElement('div'); frame.className = 'reading-code';
    const language = pre.querySelector('code')?.className.match(/language-([\w+-]+)/)?.[1];
    const bar = document.createElement('div'); bar.className = 'reading-code-bar';
    bar.innerHTML = `<span></span><button type="button" data-copy-code aria-live="polite">${t('复制')}</button>`;
    bar.querySelector('span')!.textContent = language || '';
    pre.replaceWith(frame); frame.append(bar, pre);
    const source = pre.textContent || '';
    if (!documents || !language || !DOCUMENTS.language.test(language) || !source.trim() || source.length > DOCUMENTS.limit) continue;
    const doc = document.createElement('div'); doc.className = 'reading-code-doc';
    doc.innerHTML = finish(documents(source), 'full', null);
    // Named for the source and pressed while it shows (the feed's click switches the frame; Markdown keeps aria-pressed in step).
    const toggle = document.createElement('button'); toggle.type = 'button'; toggle.dataset.codeSource = ''; toggle.textContent = t('源码');
    toggle.setAttribute('aria-label', t('源码')); toggle.setAttribute('aria-pressed', 'false');
    bar.querySelector('span')!.textContent = 'Markdown';
    bar.insertBefore(toggle, bar.querySelector('[data-copy-code]'));
    frame.classList.add('is-document'); frame.insertBefore(doc, pre);
  }
  if (documents) root.querySelectorAll('[data-copy-code]').forEach((button, index) => button.setAttribute('aria-label', t('复制第 {n} 个代码块', { n: index + 1 })));
  markAlerts(root);
  markShortColumns(root);
  markReadingPaths(root, paths === 'short');
  return root.innerHTML;
}

// A table's short columns, none of whose cells is longer than SHORT em (a CJK character an em, any other about half), never wrap
// (reading.css), so the long ones take the width left.
const SHORT = 12;
function isShort(text: string) {
  let ems = 0;
  for (const char of text) if ((ems += char.codePointAt(0)! > 0x2e7f ? 1 : .55) > SHORT) return false;
  return true;
}
function markShortColumns(root: ParentNode) {
  for (const table of root.querySelectorAll('table')) {
    const rows = [...table.rows].map(row => [...row.cells]), columns = rows.reduce((most, row) => Math.max(most, row.length), 0);
    for (let column = 0; column < columns; column++) {
      const cells = rows.flatMap(row => row[column] ?? []);
      if (cells.every(cell => isShort(cell.textContent ?? ''))) for (const cell of cells) cell.classList.add('is-short');
    }
  }
}

// A callout's title (markdown-marks.ts marks the quote), in the window's language.
function markAlerts(root: HTMLElement) {
  const titles: Record<string, string> = { note: t('说明'), tip: t('建议'), important: t('重要'), warning: t('注意'), caution: t('警告') };
  for (const [kind, text] of Object.entries(titles)) {
    for (const title of root.querySelectorAll(`blockquote.reading-alert.is-${kind} > .reading-alert-title`)) title.textContent = text;
  }
}

const safely = (make: () => string) => { try { return make(); } catch { return null; } };

// A growing reply is parsed by its blocks: those no later words can change are parsed once, and each layout parses only from the last of
// them on, which gives what parsing the whole reply gives. Not where something reaches across blocks: a link's definition or a formula.
export function growingLayout() {
  let laid = { softBreaks: false, done: '', html: '' };
  return (text: string, softBreaks: boolean) => {
    const parse = (part: string) => readingMarked.parse(part, { breaks: !softBreaks }) as string;
    if (text.includes(']:') || mayContainMath(text)) return parse(text);
    if (laid.softBreaks !== softBreaks || !text.startsWith(laid.done)) laid = { softBreaks, done: '', html: '' };
    const end = settledEnd(text, laid.done.length);
    if (end > laid.done.length) laid = { softBreaks, done: text.slice(0, end), html: laid.html + parse(text.slice(laid.done.length, end)) };
    return laid.html + parse(text.slice(end));
  };
}
// Where the blocks from `from` on that no later words can change end: at a line after a blank one that opens a block of its own (not
// indented, no list item, no HTML), outside a fence. HTML can run on past blank lines, so nothing after a line that opens with it is settled.
const FENCE = /^ {0,3}(`{3,}|~{3,})/, OPENS = /^[^\s<*+\-\d]/, HTML = /^ {0,3}</;
function settledEnd(text: string, from: number) {
  let end = from, fence: RegExp | null = null, blank = false;
  for (let at = from; at < text.length;) {
    const next = text.indexOf('\n', at), line = text.slice(at, next < 0 ? text.length : next);
    if (fence) {
      if (fence.test(line)) fence = null;
    } else {
      if (HTML.test(line)) break;
      if (blank && OPENS.test(line)) end = at;
      // A fence closes as marked closes it: its own run of marks, then only more marks and spaces.
      const open = FENCE.exec(line)?.[1];
      if (open) fence = new RegExp(`^ {0,3}${open}[~\`]* *$`);
    }
    blank = line === '';
    if (next < 0) break;
    at = next + 1;
  }
  return end;
}

// While an answer is still being written, its words are laid out again at most this often (ms), as a terminal's screen is read.
export const PACE = 100;
// The text to lay out: while growing, the newest words wait until PACE has passed since the last layout, and the latest text then goes in one layout;
// once the answer stops growing, all of it at once, so its last words are never left out. That takes no render of its own: the pace only
// remembers the text, so an answer that grows again goes on from what was shown.
export function usePaced(text: string, growing: boolean) {
  const paced = useRef({ text, at: Date.now() }), [, laidOut] = useState(0);
  useLayoutEffect(() => { if (!growing) paced.current = { text, at: paced.current.at }; }, [text, growing]);
  useEffect(() => {
    if (!growing || paced.current.text === text) return;
    const timer = setTimeout(() => { paced.current = { text, at: Date.now() }; laidOut(count => count + 1); }, Math.max(0, paced.current.at + PACE - Date.now()));
    return () => clearTimeout(timer);
  }, [text, growing]);
  return growing ? paced.current.text : text;
}
// ownerAsk: main marked the message as calling the owner (mentionsOwner); its paragraph that opens with the owner's @ is set apart, the @ drawn as
// the members' @ is in a message, and the rest of the message reads as before. growing: an answer still being written, laid out at usePaced's pace.
// The parts stay in one box: handed to a row as siblings, they became its columns, the owner's paragraph took the width and the others were
// laid out zero wide, a tall blank their paint containment clipped to nothing. paths: 'short' shows each path in the words by its file's name, the
// full path on hover and kept for the modifier click (a role's report in the room); the words themselves are unchanged.
export function Markdown({ text: whole, softBreaks = false, ownerAsk = false, growing = false, paths = 'full' }: {
  text: string; softBreaks?: boolean; ownerAsk?: boolean; growing?: boolean; paths?: PathNames;
}) {
  const text = usePaced(whole, growing);
  const parts = useMemo(() => ownerAsk ? ownerAskParts(text) : null, [text, ownerAsk]);
  if (!parts?.some(part => part.token)) return <MarkdownText text={text} softBreaks={softBreaks} paths={paths} />;
  return <div className="reading-owner-parts">{parts.filter(part => part.token || part.text.trim()).map((part, index) => part.token
    ? <div key={index} className="reading-owner-ask"><span className="reading-room-mark">{part.token}</span><MarkdownText text={part.text} softBreaks={softBreaks} paths={paths} /></div>
    : <MarkdownText key={index} text={part.text} softBreaks={softBreaks} paths={paths} />)}</div>;
}

// The reader's choices on a reply's code blocks, by the block's place in it: those switched to their source (the feed's click), and copy
// buttons still saying they copied. Laid out again, a reply's blocks are new; the choices go back on them, and on a diagram's button as it is
// drawn (markdown-diagram.ts). Read whenever the feed changes a block, which also keeps each source button's aria-pressed in step.
type CodeChoices = { source: Set<number>; copied: Map<number, Element> };
function readChoices(reply: Element, { source, copied }: CodeChoices) {
  source.clear(); copied.clear();
  reply.querySelectorAll('.reading-code').forEach((frame, index) => {
    const shown = frame.classList.contains('is-source'), copy = frame.querySelector('[data-copy-code]');
    if (shown) source.add(index);
    if (copy?.getAttribute('data-copied') === 'true') copied.set(index, copy);
    frame.querySelector('[data-code-source]')?.setAttribute('aria-pressed', String(shown));
  });
}
function restoreChoices(reply: Element, { source, copied }: CodeChoices) {
  reply.querySelectorAll('.reading-code').forEach((frame, index) => {
    const toggle = frame.querySelector('[data-code-source]'), copy = frame.querySelector('[data-copy-code]'), kept = copied.get(index);
    if (source.has(index)) {
      frame.classList.add('is-source');
      if (toggle) { toggle.textContent = t('预览'); toggle.setAttribute('aria-pressed', 'true'); }
    }
    // The button itself goes back: its own timer still turns it back to 复制, and its animation does not play again.
    if (kept && copy && kept !== copy) copy.replaceWith(kept);
  });
}

function MarkdownText({ text, softBreaks, paths }: { text: string; softBreaks: boolean; paths: PathNames }) {
  const language = currentLanguage(), short = text.length <= QUICK, [layOut] = useState(growingLayout);
  const quick = useMemo(() => short ? safely(() => finish(layOut(text, softBreaks), paths, parseDocument)) : undefined, [text, language, short, softBreaks, paths]);
  const long = useLongMarkdown(text, short, softBreaks);
  // undefined while a long version is still being parsed, null when the reply cannot be laid out.
  const laid = useMemo(() => short ? quick : long === null ? undefined : long === false ? null : safely(() => finish(long, paths, readDocument)),
    [short, quick, long, language, paths]);
  // Meanwhile what was shown stays, the quick version before it included: only a reply never laid out shows plain until then.
  const mode = `${softBreaks} ${paths} ${language}`, last = useRef({ html: null as string | null, mode });
  const html = laid !== undefined ? laid : last.current.mode === mode ? last.current.html : null, plain = html == null;
  // Diagrams go in before the paint, so a reply growing under a drawn one never shows its source in between; the reader's choices on its
  // code blocks go back before them.
  const reply = useRef<HTMLDivElement>(null), choices = useRef<CodeChoices>({ source: new Set(), copied: new Map() }), diagrams = hasDiagrams(html);
  if (diagrams) keepFont();
  const draw = () => drawDiagrams(reply.current!, { source: t('源码'), preview: t('预览'), heavy: t('这张图太大或太复杂，按源码显示'),
    kind: t('这种图不在这里绘制，按源码显示'), more: t('一条回复最多画 {count} 张图，这张按源码显示', { count: SHOWN }) });
  useLayoutEffect(() => { last.current = { html, mode }; if (!plain) restoreChoices(reply.current!, choices.current); }, [html, mode]);
  useLayoutEffect(() => { if (diagrams) draw(); }, [html, diagrams]);
  useEffect(() => {
    if (plain) return;
    const shown = reply.current!, observer = new MutationObserver(() => readChoices(shown, choices.current));
    observer.observe(shown, { subtree: true, attributes: true, attributeFilter: ['class', 'data-copied'] });
    return () => observer.disconnect();
  }, [plain]);
  useEffect(() => {
    if (!diagrams) return;
    const shown = reply.current!, stop = subscribeTheme(draw);
    return () => { stop(); leaveDiagrams(shown); };
  }, [diagrams]);
  if (html == null) return <p className="reading-plain"><PathText text={text} /></p>;
  return <div ref={reply} className="reading-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
