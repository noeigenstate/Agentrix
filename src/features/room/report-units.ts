// A role's report split into the pieces the room shows one under another: a paragraph, a heading, one top-level list item with everything nested
// under it, a code block, a quote or a table. The words are never changed: joined again they are the report (only the space between two pieces
// differs), and each piece is laid out as Markdown on its own. Pure, so the view and its tests share it.
import { firstLine, leadCut, LEAD_WIDTH, widthOf } from '../reading/lead-cut.ts';

export type ReportUnitKind = 'text' | 'heading' | 'item' | 'code' | 'rule';
export type ReportUnit = { kind: ReportUnitKind; text: string };
// lead: the report's opening (its first sentence or its heading; never a quote or a table), drawn larger; the
// pieces after it are drawn whole under it. One too long for a line is no lead: it is drawn in the normal size.
export type ShownUnit = ReportUnit & { lead: boolean };

// A run of backticks with another backtick later on its line is code within the line and opens no block.
const FENCE = /^( {0,3})(`{3,}(?!.*`)|~{3,})/, HEADING = /^ {0,3}#{1,6}(?:\s|$)/, ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/, SETEXT = /^ {0,3}(?:=+|-+) *$/;
// The line that closes a fence (CommonMark): the same mark, at least as many, and nothing after them.
const closing = ([, indent, run]: RegExpMatchArray) => new RegExp(`^ {0,${indent.length + 3}}${run[0]}{${run.length},}[ \\t]*$`);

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

// Where the opening and the rest are one piece of Markdown: a formula that opens in the one and closes in the other, or a reference whose definition is in
// the other. Code and whole formulas are no part of it.
const WHOLE_SPANS = /(`+)[^`]+\1|\$\$.+?\$\$|\\\[.+?\\\]/g, FORMULA_OPENS = /(?<!\\)(?:\$\$|\\\[)/;
const DEFINITIONS = /^[ \t>*+\-\d.)]*\[((?:\\.|[^[\]\\])+)\]:/gm, LABELS = /\[((?:\\.|[^[\]\\])+)\]/g;
const labels = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(([, label]) => label.trim().replace(/\s+/g, ' ').toLowerCase());
const refers = (words: string, others: string) => { const defined = new Set(labels(others, DEFINITIONS)); return defined.size > 0 && labels(words, LABELS).some(label => defined.has(label)); };
function crosses(lead: string, rest: string) {
  const [opens] = lead.replace(WHOLE_SPANS, '').match(FORMULA_OPENS) ?? [];
  return !!opens && rest.includes(opens === '$$' ? '$$' : '\\]') || refers(lead, rest) || refers(rest, lead);
}

// The report as its opening and the rest of its words, as written: the rest is one text, so its lists, gaps and blocks are Markdown's own. An opening that
// is one piece of Markdown with the rest is no opening: all of it is one text.
export function reportParts(text: string): { lead: string; rest: string } {
  const source = text.replace(/\r\n?/g, '\n').replace(/^(?:[^\S\n]*\n)+/, ''), [first] = leadReport(reportUnits(source));
  const opening = first?.lead ? first.text : '', lead = crosses(opening, source.slice(opening.length)) ? '' : opening;
  return { lead, rest: source.slice(lead.length).replace(/^[ \t]*(?=\S)|^(?:[ \t]*\n)+/, lead ? '' : '$&').trimEnd() };
}
