// Line diffs and unified patches: create, parse, apply and reverse.

export class PatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PatchError';
  }
}

const NO_NEWLINE = '\\ No newline at end of file';
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/;
const PREFIX = { ' ': 'equal', '-': 'delete', '+': 'insert' };
const MARK = { equal: ' ', delete: '-', insert: '+' };

function checkText(text, name) {
  if (typeof text !== 'string') throw new TypeError(`${name} must be a string`);
}

function splitLines(text) {
  if (text === '') return { lines: [], newline: false };
  const newline = text.endsWith('\n');
  return { lines: (newline ? text.slice(0, -1) : text).split('\n'), newline };
}

// Within each run of changes between equal lines, deletions come before insertions.
function deletesFirst(ops) {
  const out = [];
  let deletes = [], inserts = [];
  const flush = () => { out.push(...deletes, ...inserts); deletes = []; inserts = []; };
  for (const op of ops) {
    if (op.type === 'delete') deletes.push(op);
    else if (op.type === 'insert') inserts.push(op);
    else { flush(); out.push(op); }
  }
  flush();
  return out;
}

function lineDiff(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ type: 'equal', line: a[i++], oldIndex: i - 1, newIndex: j++ });
    else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) ops.push({ type: 'delete', line: a[i], oldIndex: i++ });
    else ops.push({ type: 'insert', line: b[j], newIndex: j++ });
  }
  return deletesFirst(ops);
}

export function diffLines(oldText, newText) {
  checkText(oldText, 'oldText');
  checkText(newText, 'newText');
  return lineDiff(splitLines(oldText).lines, splitLines(newText).lines).map(({ type, line }) => ({ type, line }));
}

// Patch lines with their no-newline flag; an equal line whose newline differs between the sides becomes delete + insert.
function patchLines(oldSide, newSide) {
  const oldBare = index => index === oldSide.lines.length - 1 && !oldSide.newline;
  const newBare = index => index === newSide.lines.length - 1 && !newSide.newline;
  const ops = lineDiff(oldSide.lines, newSide.lines).flatMap(op => {
    if (op.type !== 'equal' || oldBare(op.oldIndex) === newBare(op.newIndex)) return [op];
    return [{ type: 'delete', line: op.line, oldIndex: op.oldIndex }, { type: 'insert', line: op.line, newIndex: op.newIndex }];
  });
  return deletesFirst(ops).map(op => ({
    type: op.type, line: op.line, noNewline: op.type === 'insert' ? newBare(op.newIndex) : oldBare(op.oldIndex),
  }));
}

function hunkFrom(lines, first, last, oldBefore, newBefore) {
  const slice = lines.slice(first, last + 1);
  const oldCount = slice.filter(line => line.type !== 'insert').length;
  const newCount = slice.filter(line => line.type !== 'delete').length;
  return {
    oldStart: oldCount ? oldBefore + 1 : oldBefore, oldCount,
    newStart: newCount ? newBefore + 1 : newBefore, newCount, lines: slice,
  };
}

function groupHunks(lines, context) {
  const changes = lines.flatMap((line, index) => (line.type === 'equal' ? [] : [index]));
  const groups = [];
  for (const index of changes) {
    const group = groups[groups.length - 1];
    if (group && index - group.last - 1 <= 2 * context) group.last = index;
    else groups.push({ first: index, last: index });
  }
  return groups.map(({ first, last }) => {
    const start = Math.max(0, first - context), end = Math.min(lines.length - 1, last + context);
    const before = lines.slice(0, start);
    return hunkFrom(lines, start, end, before.filter(line => line.type !== 'insert').length, before.filter(line => line.type !== 'delete').length);
  });
}

function formatPatch({ oldName, newName, hunks }) {
  const out = [`--- ${oldName}`, `+++ ${newName}`];
  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`);
    for (const line of hunk.lines) {
      out.push(MARK[line.type] + line.line);
      if (line.noNewline) out.push(NO_NEWLINE);
    }
  }
  return `${out.join('\n')}\n`;
}

export function createPatch(oldText, newText, { oldName = 'a', newName = 'b', context = 3 } = {}) {
  checkText(oldText, 'oldText');
  checkText(newText, 'newText');
  if (!Number.isInteger(context) || context < 0) throw new RangeError('context must be a non-negative integer');
  if (oldText === newText) return '';
  const lines = patchLines(splitLines(oldText), splitLines(newText));
  return formatPatch({ oldName, newName, hunks: groupHunks(lines, context) });
}

function parseHunkLines(rows, from, hunk) {
  let index = from;
  while (index < rows.length && !rows[index].startsWith('@@')) {
    const row = rows[index++];
    if (row === NO_NEWLINE) {
      const previous = hunk.lines[hunk.lines.length - 1];
      if (!previous || previous.noNewline) throw new PatchError('misplaced no-newline marker');
      previous.noNewline = true;
    } else if (Object.hasOwn(PREFIX, row[0] ?? '')) hunk.lines.push({ type: PREFIX[row[0]], line: row.slice(1), noNewline: false });
    else throw new PatchError(`invalid patch line ${JSON.stringify(row)}`);
  }
  const oldCount = hunk.lines.filter(line => line.type !== 'insert').length;
  const newCount = hunk.lines.filter(line => line.type !== 'delete').length;
  if (oldCount !== hunk.oldCount || newCount !== hunk.newCount) throw new PatchError('hunk line counts do not match its header');
  return index;
}

export function parsePatch(patchText) {
  checkText(patchText, 'patchText');
  if (patchText === '') return { oldName: '', newName: '', hunks: [] };
  const rows = patchText.split('\n');
  if (rows[rows.length - 1] === '') rows.pop();
  if (!rows[0]?.startsWith('--- ') || !rows[1]?.startsWith('+++ ')) throw new PatchError('missing ---/+++ header');
  const patch = { oldName: rows[0].slice(4), newName: rows[1].slice(4), hunks: [] };
  let index = 2;
  while (index < rows.length) {
    const match = HUNK_HEADER.exec(rows[index]);
    if (!match) throw new PatchError(`invalid hunk header ${JSON.stringify(rows[index])}`);
    const hunk = { oldStart: Number(match[1]), oldCount: Number(match[2] ?? 1), newStart: Number(match[3]), newCount: Number(match[4] ?? 1), lines: [] };
    index = parseHunkLines(rows, index + 1, hunk);
    patch.hunks.push(hunk);
  }
  if (!patch.hunks.length) throw new PatchError('patch has no hunks');
  return patch;
}

// Each line carries its own newline flag; only the very last line of a text may lack one.
function joinLines(lines) {
  if (lines.slice(0, -1).some(line => !line.newline)) throw new PatchError('a line without a newline is not the last line');
  return lines.map(line => line.line + (line.newline ? '\n' : '')).join('');
}

function applyHunk(source, hunk, cursor, out) {
  const at = hunk.oldCount ? hunk.oldStart - 1 : hunk.oldStart;
  if (at < cursor || at + hunk.oldCount > source.length || (hunk.oldCount && hunk.oldStart < 1)) {
    throw new PatchError('hunk is out of range or overlaps the previous one');
  }
  out.push(...source.slice(cursor, at));
  let index = at;
  for (const line of hunk.lines) {
    if (line.type !== 'insert') {
      const actual = source[index++];
      if (actual.line !== line.line || actual.newline === line.noNewline) throw new PatchError(`line ${index} does not match the patch`);
    }
    if (line.type !== 'delete') out.push({ line: line.line, newline: !line.noNewline });
  }
  return index;
}

export function applyPatch(oldText, patchText) {
  checkText(oldText, 'oldText');
  const patch = parsePatch(patchText);
  if (!patch.hunks.length) return oldText;
  const { lines, newline } = splitLines(oldText);
  const source = lines.map((line, index) => ({ line, newline: index < lines.length - 1 || newline }));
  const out = [];
  let cursor = 0;
  for (const hunk of patch.hunks) cursor = applyHunk(source, hunk, cursor, out);
  out.push(...source.slice(cursor));
  return joinLines(out);
}

export function reversePatch(patchText) {
  const patch = parsePatch(patchText);
  if (!patch.hunks.length) return '';
  const flip = { equal: 'equal', delete: 'insert', insert: 'delete' };
  return formatPatch({
    oldName: patch.newName, newName: patch.oldName,
    hunks: patch.hunks.map(hunk => ({
      oldStart: hunk.newStart, oldCount: hunk.newCount, newStart: hunk.oldStart, newCount: hunk.oldCount,
      lines: deletesFirst(hunk.lines.map(line => ({ ...line, type: flip[line.type] }))),
    })),
  });
}
