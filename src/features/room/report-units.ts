// A role's report split into the pieces the room shows one under another: a paragraph, a heading, one top-level list item with everything nested
// under it, a code block, a quote or a table. The words are never changed: joined again they are the report (only the space between two pieces
// differs), and each piece is laid out as Markdown on its own. Pure, so the view and its tests share it.
export type ReportUnitKind = 'text' | 'heading' | 'item' | 'code' | 'rule';
export type ReportUnit = { kind: ReportUnitKind; text: string };
// lead: the report's opening (its first one or two sentences, or its heading), drawn larger; folded: inside the report's 详细说明 until the owner opens it.
export type ShownUnit = ReportUnit & { lead: boolean; folded: boolean };
export type ReportFold = { units: ShownUnit[]; hidden: number };

const FENCE = /^ {0,3}(`{3,}|~{3,})/, HEADING = /^ {0,3}#{1,6}(?:\s|$)/, ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/, SETEXT = /^ {0,3}(?:=+|-+) *$/;
// The opening is at most this many sentences of the first paragraph's first line: the rest of the report goes under 详细说明.
export const LEAD_SENTENCES = 2;
// A sentence ends at a full stop, question or exclamation mark (with the closing quotes after it), or at an English one before a space.
const SENTENCE_END = /[。！？!?]+[」』”’"）)]*|\.(?=\s)/g;
// A cut never falls inside inline code or a bold run, which would break the Markdown on both sides of it.
const balanced = (text: string) => (text.match(/`/g)?.length ?? 0) % 2 === 0 && (text.match(/\*\*/g)?.length ?? 0) % 2 === 0;

// Where the opening of a paragraph ends: after its second sentence, or at its first line break when that comes earlier.
export function leadCut(text: string, sentences = LEAD_SENTENCES): number {
  const line = text.indexOf('\n'), end = line < 0 ? text.length : line;
  let count = 0;
  for (const match of text.slice(0, end).matchAll(SENTENCE_END)) {
    const at = match.index + match[0].length;
    if (balanced(text.slice(0, at)) && ++count === sentences) return at;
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

// The pieces that call the owner (by main's rule), each with the list items straight after it: its options stay with its question.
function askingUnits(units: readonly ReportUnit[], asks: (text: string) => boolean) {
  let asking = false;
  return units.map(unit => asking = asks(unit.text) || asking && unit.kind === 'item');
}

// The report as the room shows it: its opening, then everything else under 详细说明, folded until the owner opens it. A first paragraph longer
// than the opening is cut after it (between sentences, never inside a word), its rest the first piece folded. A piece that calls the owner is never
// folded, nor the options straight after it; a rule is no point and is not counted.
export function foldReport(units: readonly ReportUnit[], asks: (text: string) => boolean = () => false): ReportFold {
  let list = [...units];
  const first = units[0];
  if (first?.kind === 'text') {
    const cut = leadCut(first.text), rest = first.text.slice(cut).trim();
    if (rest) list = [{ kind: 'text', text: first.text.slice(0, cut).trimEnd() }, { kind: 'text', text: rest }, ...units.slice(1)];
  }
  const lead = list[0] && (list[0].kind === 'text' || list[0].kind === 'heading') ? 1 : 0, asking = askingUnits(list, asks);
  const shown = list.map((unit, index) => ({ ...unit, lead: index < lead, folded: index >= lead && !asking[index] }));
  return { units: shown, hidden: shown.filter(unit => unit.folded && unit.kind !== 'rule').length };
}
