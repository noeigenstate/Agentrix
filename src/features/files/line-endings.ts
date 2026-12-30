// The line breaks of a file under edit. The editor holds every break as \n; each line gets its own back from origin: the text last written, and for a
// line that one lacks the text first read, so a line taken out, saved and put back by undo has its break again. Before any save the two are one text.
export type Origin = string | { first: string; last: string };
const firstOf = (origin: Origin) => typeof origin === 'string' ? origin : origin.first;
const lastOf = (origin: Origin) => typeof origin === 'string' ? origin : origin.last;
const BREAK = /\r\n|\r|\n/g;
export const editorBreaks = (text: string) => text.includes('\r') ? text.replace(BREAK, '\n') : text;

function readLines(text: string) {
  const lines: string[] = [], breaks: string[] = [];
  let from = 0;
  for (const match of text.matchAll(BREAK)) { lines.push(text.slice(from, match.index)); breaks.push(match[0]); from = match.index + match[0].length; }
  lines.push(text.slice(from));
  return { lines, breaks };
}

// Neither \n throughout nor \r\n throughout: the only files that need their lines looked at.
const isMixed = (text: string) => /\r(?!\n)/.test(text) || text.includes('\r\n') && /(?:^|[^\r])\n/.test(text);

// from: for each new line, the old line it is, or -1. Only a stretch with more changes than this is looked at by the lines that stand in it once.
const CHANGES = 1000;
type Sides = { old: Int32Array; now: Int32Array; from: Int32Array };

// The fewest lines taken out and put in (Myers); false when there are too many.
function fewestChanges({ old, now, from }: Sides, oldStart: number, oldEnd: number, start: number, end: number) {
  const height = oldEnd - oldStart, width = end - start, limit = Math.min(height + width, CHANGES), zero = limit + 1;
  if (Math.abs(height - width) > limit) return false;
  const reach = new Int32Array(2 * limit + 3), steps: Int32Array[] = [];
  const down = (row: Int32Array, middle: number, k: number, d: number) => k === -d || k !== d && row[middle + k - 1] < row[middle + k + 1];
  for (let d = 0; d <= limit; d++) {
    steps.push(reach.slice(zero - d - 1, zero + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = down(reach, zero, k, d) ? reach[zero + k + 1] : reach[zero + k - 1] + 1;
      while (x < height && x - k < width && old[oldStart + x] === now[start + x - k]) x++;
      reach[zero + k] = x;
      if (x < height || x - k < width) continue;
      for (let at = height, to = width, back = d; back >= 0; back--) {
        const was = at - to, before = down(steps[back], back + 1, was, back) ? was + 1 : was - 1;
        const oldAt = back ? steps[back][back + 1 + before] : 0, newAt = back ? oldAt - before : 0;
        while (at > oldAt && to > newAt) from[start + --to] = oldStart + --at;
        at = oldAt; to = newAt;
      }
      return true;
    }
  }
  return false;
}

// The lines that stand once on both sides, in the longest order they share.
function anchors({ old, now }: Sides, oldStart: number, oldEnd: number, start: number, end: number) {
  const seen = new Map<number, { old: number; now: number }>();
  for (let at = oldStart; at < oldEnd; at++) seen.set(old[at], { old: seen.has(old[at]) ? -1 : at, now: -1 });
  for (let at = start; at < end; at++) { const line = seen.get(now[at]); if (line) line.now = line.now === -1 ? at : -2; }
  type Anchor = { old: number; now: number; before: Anchor | null };
  const ends: Anchor[] = [];
  for (const line of seen.values()) {
    if (line.old < 0 || line.now < 0) continue;
    let low = 0, high = ends.length;
    while (low < high) { const middle = (low + high) >> 1; if (ends[middle].now < line.now) low = middle + 1; else high = middle; }
    ends[low] = { ...line, before: ends[low - 1] ?? null };
  }
  const found: Anchor[] = [];
  for (let at: Anchor | null = ends.at(-1) ?? null; at; at = at.before) found.push(at);
  return found.reverse();
}

function match(sides: Sides, oldStart: number, oldEnd: number, start: number, end: number) {
  const { old, now, from } = sides;
  while (oldStart < oldEnd && start < end && old[oldStart] === now[start]) from[start++] = oldStart++;
  while (oldStart < oldEnd && start < end && old[oldEnd - 1] === now[end - 1]) from[--end] = --oldEnd;
  if (oldStart === oldEnd || start === end || fewestChanges(sides, oldStart, oldEnd, start, end)) return;
  const once = anchors(sides, oldStart, oldEnd, start, end);
  for (const anchor of once) {
    match(sides, oldStart, anchor.old, start, anchor.now);
    from[anchor.now] = anchor.old; oldStart = anchor.old + 1; start = anchor.now + 1;
  }
  if (once.length) match(sides, oldStart, oldEnd, start, end);
}

// same: for each new line the old one with its words, or -1. near: also the old one whose place it has.
function matchedLines(before: string[], after: string[]) {
  const ids = new Map<string, number>(), idOf = (line: string) => { let id = ids.get(line); if (id === undefined) ids.set(line, id = ids.size); return id; };
  const sides = { old: Int32Array.from(before, idOf), now: Int32Array.from(after, idOf), from: new Int32Array(after.length).fill(-1) }, { from } = sides;
  match(sides, 0, before.length, 0, after.length);
  const same = from.slice();
  // A line whose words changed keeps its break too: within a changed stretch the last new line goes with the last old one, as in a line split or joined.
  for (let at = after.length - 1, old = before.length - 1; at >= 0; at--) {
    if (from[at] !== -1) { old = from[at] - 1; continue; }
    let above = at; while (above >= 0 && from[above] === -1) above--;
    for (const first = above < 0 ? 0 : from[above] + 1; at > above && old >= first;) from[at--] = old--;
    at = above + 1;
  }
  return { same, near: from };
}

// The draft with the breaks origin has; a new line gets the one most lines there have.
function withBreaks(origin: Origin, draft: string) {
  const first = firstOf(origin);
  if (draft === editorBreaks(first)) return first;
  const written = readLines(lastOf(origin)), read = readLines(first), next = draft.split('\n');
  const now = matchedLines(written.lines, next), back = matchedLines(read.lines, next), before = matchedLines(read.lines, written.lines);
  // The lines first read that the draft still has as last written: their breaks are no other line's.
  const standing = new Set<number>();
  for (const line of now.same) if (written.breaks[line]) standing.add(before.near[line]);
  const firstRead = (line: number) => standing.has(line) ? undefined : read.breaks[line];
  const counts: Record<string, number> = { '\r\n': 0, '\n': 0, '\r': 0 };
  for (const kind of written.breaks.length ? written.breaks : read.breaks) counts[kind]++;
  const usual = Object.keys(counts).reduce((best, kind) => counts[kind] > counts[best] ? kind : best);
  const parts: string[] = [];
  let last = '';
  for (let at = 0; at < next.length - 1; at++) {
    const own = written.breaks[now.same[at]] ?? firstRead(back.same[at]) ?? written.breaks[now.near[at]] ?? firstRead(back.near[at]) ?? usual;
    // \r, an empty line and \n would read as one \r\n.
    last = last === '\r' && !next[at] && own === '\n' ? '\r\n' : own;
    parts.push(next[at], last);
  }
  return parts.join('') + next[next.length - 1];
}

// The draft to send to be written. exact: it has the file's own breaks; else each \n in it stands for the one kind the file has.
export const writtenText = (origin: Origin, draft: string) =>
  isMixed(firstOf(origin)) ? { content: withBreaks(origin, draft), exact: true } : { content: draft, exact: false };

// What a later draft is held against once the file holds content: the text first read stays while origin accounts for every break, so an undo that goes
// back past a save or a conflict finds the lines it brings back.
export const nextOrigin = (origin: Origin, content: string): Origin =>
  isMixed(firstOf(origin)) && withBreaks(origin, editorBreaks(content)) === content ? { first: firstOf(origin), last: content } : content;

// The revision a save names, for text to be written exactly as sent (its last figure, in electron/project-files.cjs).
export const exactRevision = (revision: string) => revision.replace(/(#\d+-\d+)-1$/, '$1-0');
