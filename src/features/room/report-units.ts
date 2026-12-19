// A role's report split into the pieces the room shows one under another: a paragraph, a heading, one top-level list item with everything nested
// under it, a code block, a quote or a table. The words are never changed: joined again they are the report (only the space between two pieces
// differs), and each piece is laid out as Markdown on its own. Pure, so the view and its tests share it.
import { wholePieces } from '../reading/markdown-escape.ts';

export type ReportUnitKind = 'text' | 'heading' | 'item' | 'code' | 'rule';
export type ReportUnit = { kind: ReportUnitKind; text: string };
// lead: the report's opening (its first one or two sentences, or its heading), drawn larger; the pieces after it are drawn whole under it.
export type ShownUnit = ReportUnit & { lead: boolean };

const FENCE = /^ {0,3}(`{3,}|~{3,})/, HEADING = /^ {0,3}#{1,6}(?:\s|$)/, ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/, SETEXT = /^ {0,3}(?:=+|-+) *$/;
// The opening is at most this many sentences of the first paragraph's first line: the rest of the report follows it in the normal size.
export const LEAD_SENTENCES = 2;
// A sentence ends at a full stop, question or exclamation mark (with the closing quotes after it), or at an English one before a space.
const SENTENCE_END = /[。！？!?]+[」』”’"）)]*|\.(?=\s)/g;
const cover = (text: string) => '-'.repeat(text.length);
// The line with the Markdown a cut would break covered before the sentences are looked for, so a mark's own !! or ?? ends none. A mark whose
// words end their sentence ends it too, as closing quotes do.
function covered(line: string) {
  let words = '';
  for (const { at, text, mark } of wholePieces(line)) {
    words += line.slice(words.length, at) + (mark && /[。！？!?]..$/.test(text) ? `${cover(text.slice(3))}。””` : cover(text));
  }
  return words + line.slice(words.length);
}
// Nor inside a bold run, or after code that is still open.
const balanced = (text: string) => (text.match(/`/g)?.length ?? 0) % 2 === 0 && (text.match(/\*\*/g)?.length ?? 0) % 2 === 0;

// Where the opening of a paragraph ends: after its second sentence, or at its first line break when that comes earlier.
export function leadCut(text: string, sentences = LEAD_SENTENCES): number {
  const line = text.indexOf('\n'), end = line < 0 ? text.length : line, words = covered(text.slice(0, end));
  let count = 0;
  for (const match of words.matchAll(SENTENCE_END)) {
    const at = match.index + match[0].length;
    if (balanced(words.slice(0, at)) && ++count === sentences) return at;
  }
  return end;
}

export function reportUnits(text: string): ReportUnit[] {
  const units: ReportUnit[] = [];
  let current: ReportUnit | null = null, blank = 0, fence: string | null = null;
  const start = (kind: ReportUnitKind, line: string) => { current = { kind, text: line }; units.push(current); blank = 0; };
  const extend = (line: string) => { current!.text += '\n'.repeat(blank + 1) + line; blank = 0; };
  for (const line of text.split(/\r?\n/)) {
    const unit = current as ReportUnit | null;
    if (fence) { extend(line); if (line.trim().startsWith(fence)) fence = null; continue; }
    if (!line.trim()) { if (unit) blank += 1; continue; }
    const indented = /^\s/.test(line), opened = line.match(FENCE)?.[1];
    // Anything indented under a list item belongs to it, across blank lines (a loose item, a nested list, its code).
    if (unit?.kind === 'item' && indented) { extend(line); if (opened) fence = opened.slice(0, 3); continue; }
    if (opened) { start('code', line); fence = opened.slice(0, 3); continue; }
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

// An opening quote (a callout with its marker line) or table is one piece: cut, its words would leave it. A quote no longer than an opening
// still leads; a longer one, like a table, is drawn whole in the normal size.
const WHOLE = /^ {0,3}[>|]/, QUOTE_MARKS = /^ {0,3}> ?(?:\[!\w+\][ \t]*$)?/gm;

// The report as the room shows it: its opening, then every other piece in order, none folded or dropped. A first paragraph longer than the opening is
// cut after it (between sentences, never inside a word), its rest the next piece.
export function leadReport(units: readonly ReportUnit[]): ShownUnit[] {
  let list = [...units], lead = units[0]?.kind === 'text' || units[0]?.kind === 'heading';
  if (units[0]?.kind === 'text') {
    const { text } = units[0], whole = WHOLE.test(text), words = whole ? text.replace(QUOTE_MARKS, '').trim() : text;
    const cut = leadCut(words), rest = words.slice(cut).trim();
    if (whole) lead = !rest;
    else if (rest) list = [{ kind: 'text', text: text.slice(0, cut).trimEnd() }, { kind: 'text', text: rest }, ...units.slice(1)];
  }
  return list.map((unit, index) => ({ ...unit, lead: lead && index === 0 }));
}
