// What the editor marks in its text: Git changes per line, merge-conflict regions and the edit each conflict
// choice makes. Only a type import, so tests load it directly.
import type { GitDiff } from '../../shared/types';

// Git marks per 0-based line, read from the diff's hunks: lines that came in where none went away are added,
// lines that replaced others are modified, and lines that went away leave a mark at the edge where they were.
export function lineMarks(diff: GitDiff | null, count: number) {
  const marks = new Map<number, string>();
  for (const hunk of diff?.hunks || []) {
    // A hunk with no new lines starts after the line it names; every other hunk starts on it.
    let line = (hunk.newLines ? hunk.newStart : hunk.newStart + 1) - 1, added = 0, removed = 0;
    const flush = () => {
      if (added) for (let at = line - added; at < Math.min(line, count); at++) marks.set(at, removed ? 'git-modified' : 'git-added');
      else if (removed) { const at = Math.max(0, line - 1); marks.set(at, (marks.get(at) || '') + (line ? ' git-deleted-after' : ' git-deleted-before')); }
      added = removed = 0;
    };
    for (const { type } of hunk.lines) {
      if (type === '+') { added++; line++; }
      else if (type === '-') { if (added) flush(); removed++; }
      else if (type === ' ') { flush(); line++; }
    }
    flush();
  }
  return marks;
}

// Merge conflicts in the text: <<<<<<< current, optional ||||||| base, ======= , incoming >>>>>>>. A side may hold such lines of its own (a heading
// underlined with seven =, a sample of a conflict), and Git does not tell them from its markers. unsure: more than one reading of the lines is
// possible, so no choice may be offered; it reaches from the first line that may start it to the last that may end it.
export type Conflict = { start: number; base: number | null; middle: number; end: number; current: string; incoming: string; unsure?: true };
type Marker = { kind: string; line: number; label: string };
const MARKER = /^(?:([<|>])\1{6}(?:\s|$)|={7}\s*$)/;
// The kinds of the lines between the start and the last end that can be read in one way only. An end before any separator is text of the current
// side, and so is a separator before the base; a base with no separator after it is text of the incoming side.
const PLAIN = /^>*=\|*$/, WITH_BASE = /^>*(?:=*\||\|>+)=\|*$/;
// The names Git gives a base. Under any other, the line may as well be text of the current side (a table row of empty cells).
const GIT_BASE = /^(?:(?:parent of )?[0-9a-f]{4,64}\b|(?:merged common ancestors|constructed (?:fake ancestor|merge base)|empty tree|Stash base|base)(?::|$))/;

export function findConflicts(text: string): Conflict[] {
  const groups: Marker[][] = [];
  // Conflicts that start inside one another stay together until as many have ended.
  let depth = 0, divided = false;
  text.split('\n').forEach((content, line) => {
    if (!MARKER.test(content)) return;
    const kind = content[0];
    if (kind === '<' && !depth++) { groups.push([]); divided = false; }
    else if (kind === '=') divided = true;
    else if (kind === '>' && divided && depth) depth--;
    groups.at(-1)?.push({ kind, line, label: content.slice(7).trim() });
  });
  return groups.flatMap(readConflict);
}

function readConflict([start, ...rest]: Marker[]): Conflict[] {
  const kinds = rest.map(marker => marker.kind).join(''), last = kinds.lastIndexOf('>'), inside = kinds.slice(0, Math.max(0, last));
  if (!inside.includes('=')) return [];
  const base = rest[inside.indexOf('|')], hasBase = WITH_BASE.test(inside) && GIT_BASE.test(base.label);
  return [{ start: start.line, base: hasBase ? base.line : null, middle: rest[inside.lastIndexOf('=')].line, end: rest[last].line,
    current: start.label, incoming: rest[last].label, ...(hasBase || PLAIN.test(inside) ? {} : { unsure: true }) }];
}

// The text that replaces a conflict for each choice; the user decides, nothing is chosen automatically.
export function resolveConflict(text: string, conflict: Conflict, choice: 'current' | 'incoming' | 'both') {
  const lines = text.split('\n');
  const current = lines.slice(conflict.start + 1, conflict.base ?? conflict.middle), incoming = lines.slice(conflict.middle + 1, conflict.end);
  const kept = choice === 'current' ? current : choice === 'incoming' ? incoming : [...current, ...incoming];
  let from = 0; for (let line = 0; line < conflict.start; line++) from += lines[line].length + 1;
  let to = from; for (let line = conflict.start; line <= conflict.end; line++) to += lines[line].length + 1;
  const atEnd = to > text.length;
  return { from, to: Math.min(to, text.length), replacement: kept.map(line => line + '\n').join('').replace(atEnd ? /\r?\n$/ : '', '') };
}
