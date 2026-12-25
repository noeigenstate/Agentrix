// The words that changed inside a line, for the changes view: a removed line beside the line that took its place.
// Only a type import, so tests load it directly.
import type { GitHunk } from '../../shared/types';

export type Span = [from: number, to: number];
// A longer line (minified code, data) is left without marks, and a changed stretch of more word pairs than this is marked whole: 2000 lines cost about 30 ms at worst.
const LINE_LIMIT = 400, PAIR_LIMIT = 4096;
const words = (text: string) => text.match(/[A-Za-z0-9_]+|\s+|[^\s]/gu) || [];

// Which words of each side the other has not, by their longest common sequence.
function unmatched(before: string[], after: string[]): [boolean[], boolean[]] {
  const lost = before.map(() => true), came = after.map(() => true), width = after.length + 1;
  if (before.length * after.length > PAIR_LIMIT) return [lost, came];
  const common = new Uint16Array((before.length + 1) * width);
  for (let a = before.length - 1; a >= 0; a--) for (let b = after.length - 1; b >= 0; b--) {
    common[a * width + b] = before[a] === after[b] ? common[(a + 1) * width + b + 1] + 1 : Math.max(common[(a + 1) * width + b], common[a * width + b + 1]);
  }
  for (let a = 0, b = 0; a < before.length && b < after.length;) {
    if (before[a] === after[b]) lost[a++] = came[b++] = false;
    else if (common[(a + 1) * width + b] >= common[a * width + b + 1]) a++;
    else b++;
  }
  return [lost, came];
}

// The marked words as spans of the line; a space between two of them is marked with them.
function spans(all: string[], start: number, marked: boolean[]): Span[] {
  const found: Span[] = [];
  let at = all.slice(0, start).join('').length;
  marked.forEach((mark, index) => {
    const word = all[start + index], from = at, last = found.at(-1);
    at += word.length;
    if (!mark && !(marked[index - 1] && marked[index + 1] && !word.trim())) return;
    if (last?.[1] === from) last[1] = at; else found.push([from, at]);
  });
  return found;
}

// Null where marks would say nothing: the same line, a very long one, or two lines that share less than a third of their text.
export function changedWords(before: string, after: string): [Span[], Span[]] | null {
  if (before === after || Math.max(before.length, after.length) > LINE_LIMIT) return null;
  const a = words(before), b = words(after), shorter = Math.min(a.length, b.length);
  let head = 0, tail = 0;
  while (head < shorter && a[head] === b[head]) head++;
  while (tail < shorter - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const [lost, came] = unmatched(a.slice(head, a.length - tail), b.slice(head, b.length - tail));
  const size = (list: string[]) => list.join('').replace(/\s/g, '').length;
  const kept = size(a.filter((_, index) => !lost[index - head]));
  if (kept * 3 < Math.max(size(a), size(b))) return null;
  return [spans(a, head, lost), spans(b, head, came)];
}

export const shownText = (text: string) => text.replace(/\r$/, '');

// The spans to mark by line index, for the first `count` lines: in each run of removed lines followed by added ones, the first goes with the first.
export function wordMarks(lines: GitHunk['lines'], count: number) {
  const marks = new Map<number, Span[]>(), end = Math.min(count, lines.length);
  const run = (from: number, type: string) => { let at = from; while (at < end && lines[at].type === type) at++; return at; };
  for (let at = 0; at < end;) {
    const added = run(run(at, '-'), '\\'), removed = run(at, '-') - at, next = run(added, '+');
    for (let pair = 0; pair < Math.min(removed, next - added); pair++) {
      const changed = changedWords(shownText(lines[at + pair].text), shownText(lines[added + pair].text));
      if (changed) { marks.set(at + pair, changed[0]); marks.set(added + pair, changed[1]); }
    }
    at = Math.max(next, at + 1);
  }
  return marks;
}
