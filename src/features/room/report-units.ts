// A role's report split into the pieces the room shows one under another and folds after the first few: a paragraph, a heading, one top-level list
// item with everything nested under it, a code block, a quote or a table. The words are never changed: joined again they are the report, and each
// piece is laid out as Markdown on its own. Pure, so the view and its tests share it.
export type ReportUnitKind = 'text' | 'heading' | 'item' | 'code' | 'rule';
export type ReportUnit = { kind: ReportUnitKind; text: string };
// lead: the report's opening sentence (its first paragraph or heading), drawn larger; folded: hidden until the owner opens the whole report.
export type ShownUnit = ReportUnit & { lead: boolean; folded: boolean };
export type ReportFold = { units: ShownUnit[]; hidden: number };

const FENCE = /^ {0,3}(`{3,}|~{3,})/, HEADING = /^ {0,3}#{1,6}(?:\s|$)/, ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/, SETEXT = /^ {0,3}(?:=+|-+) *$/;
// The points shown before the fold, after the opening sentence; a report with fewer hidden than this many is shown whole.
export const SHOWN_POINTS = 3, FOLD_AT_LEAST = 2;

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

// The report as the room shows it: the opening sentence, then the first points, the rest folded until opened. A piece that calls the owner is never
// folded, nor its options, nor the piece a heading shown last introduces; a rule is no point and is not counted.
export function foldReport(units: readonly ReportUnit[], asks: (text: string) => boolean = () => false): ReportFold {
  const lead = units[0] && (units[0].kind === 'text' || units[0].kind === 'heading') ? 1 : 0, asking = askingUnits(units, asks);
  let shownTo = lead, points = 0;
  while (shownTo < units.length && (points < SHOWN_POINTS || units[shownTo - 1]?.kind === 'heading')) {
    if (units[shownTo].kind !== 'rule') points += 1;
    shownTo += 1;
  }
  const folds = units.map((_, index) => index >= shownTo && !asking[index]);
  const hidden = units.filter((unit, index) => folds[index] && unit.kind !== 'rule').length;
  const fold = hidden >= FOLD_AT_LEAST;
  return { units: units.map((unit, index) => ({ ...unit, lead: index < lead, folded: fold && folds[index] })), hidden: fold ? hidden : 0 };
}
