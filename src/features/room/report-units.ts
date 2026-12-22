// A role's report split into the pieces the room shows one under another: a paragraph, a heading, one top-level list item with everything nested
// under it, a code block, a quote or a table. The words are never changed: joined again they are the report (only the space between two pieces
// differs), and each piece is laid out as Markdown on its own. Pure, so the view and its tests share it.
import { wholePieces } from '../reading/markdown-escape.ts';

export type ReportUnitKind = 'text' | 'heading' | 'item' | 'code' | 'rule';
export type ReportUnit = { kind: ReportUnitKind; text: string };
// lead: the report's opening (its first sentence or that sentence's short conclusion, or its heading; never a quote or a table), drawn larger; the
// pieces after it are drawn whole under it. One too long for a line is no lead: it is drawn in the normal size.
export type ShownUnit = ReportUnit & { lead: boolean };

// A run of backticks with another backtick later on its line is code within the line and opens no block.
const FENCE = /^( {0,3})(`{3,}(?!.*`)|~{3,})/, HEADING = /^ {0,3}#{1,6}(?:\s|$)/, ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/, SETEXT = /^ {0,3}(?:=+|-+) *$/;
// The line that closes a fence (CommonMark): the same mark, at least as many, and nothing after them.
const closing = ([, indent, run]: RegExpMatchArray) => new RegExp(`^ {0,${indent.length + 3}}${run[0]}{${run.length},}[ \\t]*$`);
// The opening is at most this many sentences of the first paragraph's first line: the rest of the report follows it in the normal size.
export const LEAD_SENTENCES = 1;
// The widest opening drawn large, in columns: a character beyond ASCII takes two, so about 40 Chinese characters or 80 English ones.
export const LEAD_WIDTH = 80;
// A sentence ends at a full stop, question or exclamation mark (with the closing quotes after it), or at an English one before a space.
const SENTENCE_END = /[。！？!?]+[」』”’"）)]*|\.(?=\s|\*\*(?:\s|$))/g;
// Where a sentence too long to lead may end its short conclusion, and how wide that may be: at its first colon, else its first semicolon.
const CLAUSES = [{ mark: /：|:(?=\s|\*\*\s)/g, least: 6, most: 60 }, { mark: /[；;]/g, least: 12, most: LEAD_WIDTH }];
// Inside a bracket or a quotation still open.
const ENCLOSED = /[（(「『“《【][^）)」』”》】]*$/;
const cover = (text: string) => '-'.repeat(text.length);
// The line with the Markdown a cut would break covered before the sentences are looked for, so a mark's own !! or ?? ends none. A mark whose
// words end their sentence ends it too, as closing quotes do; at an English full stop, only before a space or the line's end ("==Done.== Next").
function covered(line: string) {
  let words = '';
  for (const { at, text, mark } of wholePieces(line)) {
    const ends = mark && (/[。！？!?]..$/.test(text) || /\...$/.test(text) && /^(?:\s|$)/.test(line.slice(at + text.length)));
    words += line.slice(words.length, at) + (ends ? `${cover(text.slice(3))}。””` : cover(text));
  }
  return words + line.slice(words.length);
}
// Nor inside a bold run, or after code that is still open.
const balanced = (text: string) => (text.match(/`/g)?.length ?? 0) % 2 === 0 && (text.match(/\*\*/g)?.length ?? 0) % 2 === 0;

// The words as they are read: a colour mark, bold, code and a link without their symbols and address.
function plain(line: string): string {
  let words = '', from = 0;
  for (const { at, text, mark } of wholePieces(line)) {
    words += line.slice(from, at) + (mark ? plain(text.slice(2, -2)) : text.replace(/^!?\[(.*)\]\(.*\)$/, '$1'));
    from = at + text.length;
  }
  return (words + line.slice(from)).replace(/\*\*|~~|`/g, '');
}
const widthOf = (line: string) => [...plain(line)].reduce((width, char) => width + (char > '\x7f' ? 2 : 1), 0);

// The ends of a line's sentences or clauses where a cut breaks no Markdown; bold that closes right after the mark stays with it ("**Done.** Next").
function* safeCuts(words: string, mark: RegExp) {
  for (const match of words.matchAll(mark)) {
    const at = match.index + match[0].length;
    if (balanced(words.slice(0, at))) yield at;
    else if (words.startsWith('**', at) && balanced(words.slice(0, at + 2))) yield at + 2;
  }
}
function sentenceCut(words: string, sentences: number) {
  let count = 0;
  for (const at of safeCuts(words, SENTENCE_END)) if (++count === sentences) return at;
  return words.length;
}
function clauseCut(line: string, words: string) {
  for (const { mark, least, most } of CLAUSES) {
    for (const at of safeCuts(words, mark)) {
      const width = widthOf(line.slice(0, at));
      if (width > most) break;
      if (width >= least && !ENCLOSED.test(words.slice(0, at))) return at;
    }
  }
  return 0;
}

const firstLine = (text: string) => /^.*/.exec(text)![0];
// Where the opening of a paragraph ends: after its first sentence, or at its first line break when that comes earlier. A sentence too wide to lead
// ends it at its short conclusion instead ("Review passed: ..."); 0 when it has none, so nothing leads.
export function leadCut(text: string, sentences = LEAD_SENTENCES): number {
  const line = firstLine(text), words = covered(line), end = sentenceCut(words, sentences);
  return widthOf(line.slice(0, end)) <= LEAD_WIDTH ? end : clauseCut(line, words.slice(0, end));
}

export function reportUnits(text: string): ReportUnit[] {
  const units: ReportUnit[] = [];
  let current: ReportUnit | null = null, blank = 0, fence: RegExp | null = null;
  const start = (kind: ReportUnitKind, line: string) => { current = { kind, text: line }; units.push(current); blank = 0; };
  const extend = (line: string) => { current!.text += '\n'.repeat(blank + 1) + line; blank = 0; };
  for (const line of text.split(/\r?\n/)) {
    const unit = current as ReportUnit | null;
    if (fence) { extend(line); if (fence.test(line)) fence = null; continue; }
    if (!line.trim()) { if (unit) blank += 1; continue; }
    const indented = /^\s/.test(line), opened = line.match(FENCE);
    // Anything indented under a list item belongs to it, across blank lines (a loose item, a nested list, its code).
    if (unit?.kind === 'item' && indented) { extend(line); if (opened) fence = closing(opened); continue; }
    if (opened) { start('code', line); fence = closing(opened); continue; }
    if (HEADING.test(line)) { start('heading', line); continue; }
    // "Title" over "---" is one heading; a line of dashes alone is a rule between the pieces.
    if (unit?.kind === 'text' && !blank && SETEXT.test(line)) { extend(line); unit.kind = 'heading'; continue; }
    if (RULE.test(line)) { start('rule', line); continue; }
    if (ITEM.test(line)) { start('item', line); continue; }
    // A line straight after a paragraph or an item goes on with it; after a blank line, or after a heading, it begins a paragraph.
    if (unit && !blank && (unit.kind === 'text' || unit.kind === 'item')) extend(line);
    else start('text', line);
  }
  return units;
}

// An opening quote, callout or table never leads, however short: it is drawn whole in the normal size, with its own edge or cells. A table may
// have no pipe at its lines' ends: the row of dashes under its first line tells it.
const WHOLE = /^ {0,3}[>|]|^[^\n]*\|[^\n]*\n {0,3}(?::?-+:? *\| *)+(?::?-+:? *)?(?:\n|$)/;

// The report as the room shows it: its opening, then every other piece in order, none folded or dropped. A first paragraph longer than the opening is
// cut after it (never inside a word), its rest the next piece; an opening or a heading too wide to lead stays whole in the normal size.
export function leadReport(units: readonly ReportUnit[]): ShownUnit[] {
  const [first] = units, shown = units.map(unit => ({ ...unit, lead: false }));
  if (!first || WHOLE.test(first.text)) return shown;
  if (first.kind === 'heading') {
    shown[0].lead = widthOf(firstLine(first.text).replace(/^ {0,3}#+\s*/, '')) <= LEAD_WIDTH;
    return shown;
  }
  const cut = first.kind === 'text' ? leadCut(first.text) : 0, rest = first.text.slice(cut).trim();
  if (!cut) return shown;
  const opening: ShownUnit[] = [{ kind: 'text', text: first.text.slice(0, cut).trimEnd(), lead: true }];
  if (rest) opening.push({ kind: 'text', text: rest, lead: false });
  return [...opening, ...shown.slice(1)];
}
