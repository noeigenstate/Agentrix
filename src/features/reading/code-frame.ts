import { codeSpans, languageName } from './code-colors.ts';
import { DIAGRAM_SOURCE } from './markdown-marks.ts';

// What stands around a reply's code: the title over it (its language and lines, or a diff's file and its counts), and the folding of a long block to its
// first lines. The words come from the caller (Markdown.tsx), in the window's language.
export type CodeWords = { rows: (count: number) => string; more: (count: number) => string; less: string };

// A block of more lines than LONG shows its first SHOWN (code-frame.css draws the same number).
const LONG = 12, SHOWN = 8;
const rowsIn = (source: string) => source ? source.replace(/\n$/, '').split('\n').length : 0;

// The files a diff's heads name: --- and +++ are one file, by its new name unless it was deleted; a patch written for an agent names its own.
const NAMED = /^(---|\+\+\+|\*\*\* (?:Update|Add|Delete) File:) ([^\t\r\n]+)/gm;
function filesIn(heads: string) {
  const files: string[] = [];
  let old = false;
  for (const [, mark, name] of heads.matchAll(NAMED)) {
    const file = name.trim().replace(/^[ab]\//, '');
    if (file === '/dev/null') continue;
    if (mark === '+++' && old) files[files.length - 1] = file; else files.push(file);
    old = mark === '---';
  }
  return new Set(files);
}
/** A diff's one file (none where it names several, or no file) and its added and removed lines, counted as they are colored; null for other code. */
export function diffOf(source: string, language: string) {
  const spans = languageName(language) === 'Diff' && codeSpans(source, language);
  if (!spans) return null;
  const files = filesIn(spans.filter(({ color }) => color === 'hunk').map(({ start, end }) => source.slice(start, end)).join('\n'));
  const count = (color: string) => spans.filter(span => span.color === color).length;
  return { file: files.size === 1 ? [...files][0] : '', added: count('added'), removed: count('removed') };
}

const part = (className: string, text: string) => {
  const span = document.createElement('span');
  span.className = className; span.textContent = text;
  return span;
};
/** The words at the left of a block's bar. A single line has no count. */
export function codeTitle(source: string, language: string, words: CodeWords) {
  const title = document.createElement('span'), diff = diffOf(source, language), rows = rowsIn(source);
  title.className = 'reading-code-title';
  const name = part(diff?.file ? 'is-file' : 'is-language', diff?.file || languageName(language));
  // The whole path on hover where it is cut short; it opens as a path in the words does.
  if (diff?.file) { name.title = diff.file; name.dataset.readingPath = diff.file; }
  if (name.textContent) title.append(name);
  if (diff) title.append(part(diff.added ? 'is-added' : 'is-none', `+${diff.added}`), part(diff.removed ? 'is-removed' : 'is-none', `−${diff.removed}`));
  else if (rows > 1) title.append(part('is-rows', words.rows(rows)));
  return title;
}

const moreOf = (frame: Element) => frame.querySelector<HTMLElement>('[data-code-more]');
function setOpen(frame: Element, more: HTMLElement, rows: number, open: boolean, words: CodeWords) {
  if (frame.classList.contains('is-folded') === open) frame.classList.toggle('is-folded', !open);
  more.setAttribute('aria-expanded', String(open));
  more.textContent = open ? words.less : words.more(rows - SHOWN);
}

// What a diff opens with to name its file: git's own lines, then --- and +++.
const GIT = 'diff --git|index|(?:old|new|new file|deleted file) mode|(?:dis)?similarity index|(?:rename|copy) (?:from|to)';
const HEAD = new RegExp(`^(?:(?:${GIT}) [^\\n]*\\n)*--- [^\\n]*(?:\\n\\+\\+\\+ [^\\n]*)?`);
/** How many of a block's first lines are not shown, as its bar names the one file they are about. */
export const headRows = (frame: Element, source: string) =>
  frame.querySelector(':scope > .reading-code-bar .is-file') ? rowsIn(HEAD.exec(source)?.[0] ?? '') : 0;
const shownRows = (frame: Element, source: string) => rowsIn(source) - headRows(frame, source);

type Long = { frame: Element; rows: number; index: number };
// The long blocks of a reply by their place among all its blocks: no document (nor what stands in one) and no diagram.
function longBlocks(reply: Element) {
  return [...reply.querySelectorAll('.reading-code')].flatMap((frame, index): Long[] => {
    const pre = frame.querySelector(':scope > pre');
    if (!pre || frame.classList.contains('is-document') || pre.classList.contains(DIAGRAM_SOURCE) || frame.parentElement?.closest('.reading-code')) return [];
    const rows = shownRows(frame, pre.textContent ?? '');
    return rows > LONG ? [{ frame, rows, index }] : [];
  });
}

/** What changes above the view as a reply ends (a block folded, the conclusion set apart) moves nothing for a reader who has scrolled up: the browser holds
 * the words in view while the page is laid out. The conversation does without that otherwise (overflow-anchor, reading.css), as it follows its own end. */
export function holdView(scroller: HTMLElement | null) {
  if (!scroller) return;
  scroller.style.overflowAnchor = 'auto';
  requestAnimationFrame(() => requestAnimationFrame(() => { scroller.style.overflowAnchor = ''; }));
}
// As a reply ends, in one reading of the page: a block in view or with selected words in it stays open (opened).
function lookAround(reply: Element, blocks: Long[], opened: Set<number>) {
  const scroller = reply.closest<HTMLElement>('.reading-scroll');
  holdView(scroller);
  if (!blocks.length) return;
  const view = scroller?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight }, selection = getSelection();
  for (const { frame, index } of blocks) {
    const { top, bottom } = frame.getBoundingClientRect();
    if (bottom > view.top && top < view.bottom || selection && !selection.isCollapsed && selection.containsNode(frame, true)) opened.add(index);
  }
}

/** Folds the long blocks of a reply that is written out, but those the reader has opened (by their place); ending: it was being written until now. */
export function foldCode(reply: Element, opened: Set<number>, ending: boolean, words: CodeWords) {
  const blocks = longBlocks(reply), fresh = blocks.filter(({ frame }) => !moreOf(frame));
  if (ending) lookAround(reply, fresh, opened);
  for (const { frame, rows, index } of blocks) {
    let more = moreOf(frame);
    if (!more) {
      more = document.createElement('button');
      more.setAttribute('type', 'button'); more.setAttribute('data-code-more', '');
      frame.append(more); frame.classList.add('is-long');
    }
    setOpen(frame, more, rows, opened.has(index), words);
  }
}
/** Takes the folding away: a reply being written shows all of its code. */
export function unfoldCode(reply: Element) {
  for (const more of reply.querySelectorAll('[data-code-more]')) { more.parentElement!.classList.remove('is-long', 'is-folded'); more.remove(); }
}
/** A press on a block's own button; false where the press was on anything else. */
export function toggleCode(target: Element, words: CodeWords) {
  const more = target.closest<HTMLElement>('[data-code-more]'), frame = more?.parentElement;
  if (!more || !frame) return false;
  setOpen(frame, more, shownRows(frame, frame.querySelector(':scope > pre')?.textContent ?? ''), frame.classList.contains('is-folded'), words);
  return true;
}
/** The blocks the reader has open, by their place; a block without its button (laid out again) is as it was. */
export function readOpened(frame: Element, index: number, opened: Set<number>) {
  if (!moreOf(frame)) return;
  if (frame.classList.contains('is-folded')) opened.delete(index); else opened.add(index);
}
