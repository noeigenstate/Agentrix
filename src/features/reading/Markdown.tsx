import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import createDOMPurify, { type Config } from 'dompurify';
import { readingMarked } from './markdown-escape';
import { allowReadingMath, mathDisplayClass, mathSourceAttribute, readingMathAttributes } from './markdown-math-sanitize.ts';
import { QUICK, useLongMarkdown } from './useLongMarkdown';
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
// A Markdown block the agent shows (a file's content, a draft) is laid out like the answer around it, its source a
// click away; inside it, Markdown blocks stay source. A very long one stays source too: this runs on the window's thread.
const DOCUMENT = /^(?:markdown|md|mdx)$/i, DOCUMENT_LIMIT = 20000;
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

function finish(parsed: string, nested = false, paths: PathNames = 'full'): string {
  const html = sanitizeReadingHtml(parsed);
  const root = document.createElement('div'); root.innerHTML = html;
  for (const box of root.querySelectorAll('input')) { box.type = 'checkbox'; box.disabled = true; }
  // Each code block gets a copy button over its top right corner.
  for (const pre of root.querySelectorAll('pre')) {
    const frame = document.createElement('div'); frame.className = 'reading-code';
    const language = pre.querySelector('code')?.className.match(/language-([\w+-]+)/)?.[1];
    const bar = document.createElement('div'); bar.className = 'reading-code-bar';
    bar.innerHTML = `<span></span><button type="button" data-copy-code>${t('复制')}</button>`;
    bar.querySelector('span')!.textContent = language || '';
    pre.replaceWith(frame); frame.append(bar, pre);
    const source = pre.textContent || '';
    if (nested || !language || !DOCUMENT.test(language) || !source.trim() || source.length > DOCUMENT_LIMIT) continue;
    const doc = document.createElement('div'); doc.className = 'reading-code-doc';
    doc.innerHTML = finish(readingMarked.parse(source, undefined, false) as string, true);
    const toggle = document.createElement('button'); toggle.type = 'button'; toggle.dataset.codeSource = ''; toggle.textContent = t('源码');
    bar.querySelector('span')!.textContent = 'Markdown';
    bar.insertBefore(toggle, bar.querySelector('[data-copy-code]'));
    frame.classList.add('is-document'); frame.insertBefore(doc, pre);
  }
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

// While an answer is still being written, its words are laid out again at most this often (ms), as a terminal's screen is read.
export const PACE = 100;
// The text to lay out: while growing, the newest words wait until PACE has passed since the last layout, and the latest text then goes in one layout;
// once the answer stops growing, all of it at once, so its last words are never left out.
export function usePaced(text: string, growing: boolean) {
  const [paced, setPaced] = useState(() => ({ text, at: Date.now() }));
  useEffect(() => {
    if (paced.text === text) return;
    if (!growing) { setPaced({ text, at: paced.at }); return; }
    const timer = setTimeout(() => setPaced({ text, at: Date.now() }), Math.max(0, paced.at + PACE - Date.now()));
    return () => clearTimeout(timer);
  }, [text, growing, paced]);
  return growing ? paced.text : text;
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

function MarkdownText({ text, softBreaks, paths }: { text: string; softBreaks: boolean; paths: PathNames }) {
  const language = currentLanguage(), short = text.length <= QUICK;
  const quick = useMemo(() => short ? safely(() => finish(readingMarked.parse(text, { breaks: !softBreaks }) as string, false, paths)) : undefined,
    [text, language, short, softBreaks, paths]);
  const long = useLongMarkdown(text, short, softBreaks);
  const html = useMemo(() => short ? quick : long == null ? null : safely(() => finish(long, false, paths)), [short, quick, long, language, paths]);
  // Diagrams go in before the paint, so a reply growing under a drawn one never shows its source in between.
  const reply = useRef<HTMLDivElement>(null), diagrams = hasDiagrams(html);
  if (diagrams) keepFont();
  const draw = () => drawDiagrams(reply.current!, { source: t('源码'), heavy: t('这张图太大或太复杂，按源码显示'), kind: t('这种图不在这里绘制，按源码显示'),
    more: t('一条回复最多画 {count} 张图，这张按源码显示', { count: SHOWN }) });
  useLayoutEffect(() => { if (diagrams) draw(); }, [html, diagrams]);
  useEffect(() => {
    if (!diagrams) return;
    const shown = reply.current!, stop = subscribeTheme(draw);
    return () => { stop(); leaveDiagrams(shown); };
  }, [diagrams]);
  if (html == null) return <p className="reading-plain"><PathText text={text} /></p>;
  return <div ref={reply} className="reading-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
