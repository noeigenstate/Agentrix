import { GalleyError } from './errors.js';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const FORBIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const SPACE = ' ';
const BREAK = '\n';
const SOFT = '\u00ad';
const OVERFULL_COST = 10_000_000_000;
const LIMITS = { maxRuns: 100000, maxRows: 10000, maxBlocks: 100000, maxOps: 1000 };

const fail = (code, message) => { throw new GalleyError(code, message); };
const invalid = (message) => fail('INVALID', message);

// ---------------------------------------------------------------- reading what the caller wrote

const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

function plain(value) {
  if (value === null || typeof value !== 'object') invalid('an object is needed');
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) invalid('a plain object is needed');
  return value;
}

// Every reader returns its own copy, so nothing the caller keeps is shared with the galley.
const whole = (min, max) => (value) => (
  Number.isInteger(value) && value >= min && value <= max ? value + 0 : invalid(`a whole number from ${min} to ${max} is needed`)
);
const oneOf = (...values) => (value) => (values.includes(value) ? value : invalid(`one of ${values.join(', ')} is needed`));
const flag = oneOf(true, false);
const name = (value) => (typeof value === 'string' && NAME.test(value) ? value : invalid('a name is needed'));
const nameOrNull = (value) => (value === null ? null : name(value));
const words = (value) => (typeof value === 'string' && !FORBIDDEN.test(value) ? value : invalid('plain text is needed'));

function list(read, min, max) {
  return (value) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) invalid(`a list of ${min} to ${max} is needed`);
    return Array.from(value, read);
  };
}

function record(required, optional = {}) {
  return (value) => {
    const copy = {};
    for (const key of Object.keys(plain(value))) {
      if (value[key] === undefined) continue;
      const read = own(required, key) ?? own(optional, key) ?? invalid(`unknown field ${key}`);
      copy[key] = read(value[key]);
    }
    for (const key of Object.keys(required)) if (!Object.hasOwn(copy, key)) invalid(`${key} is missing`);
    return copy;
  };
}

const plainRuns = {
  text: record({ text: words }, { font: name }),
  ref: record({ ref: name }, { font: name }),
};
const noteRuns = list((run) => readRun(run, plainRuns), 0, LIMITS.maxRuns);
const bodyRuns = { ...plainRuns, note: record({ note: noteRuns }, { font: name }) };
const readRuns = list((run) => readRun(run, bodyRuns), 0, LIMITS.maxRuns);

function readRun(run, kinds) {
  const kind = Object.keys(kinds).find((key) => own(plain(run), key) !== undefined) ?? invalid('a run needs text, a note or a ref');
  return kinds[kind](run);
}

const alignment = oneOf('justify', 'left', 'right', 'center');
const size = whole(1, 10000);
const blank = whole(0, 10000);
const small = whole(0, 1000);
const cost = whole(0, 100000000);

const readPage = record({ width: size, height: size, font: name }, {
  noteFont: name, noteGap: small, noteIndent: blank, noteAlign: alignment, hyphenCost: cost, clashCost: cost,
});

function readWidths(value) {
  const widths = {};
  for (const [key, width] of Object.entries(plain(value))) {
    if (width === undefined) continue;
    if ([...key].length !== 1 || key === SPACE || key === BREAK || key === SOFT) invalid('a width belongs to one character');
    widths[key] = small(width);
  }
  return widths;
}

const fontFields = record({ lead: whole(1, 1000), space: small, shrink: small, other: small }, { widths: readWidths });

function readFont(value) {
  const font = fontFields(value);
  return font.shrink <= font.space ? font : invalid('a space cannot shrink by more than its width');
}

function readFonts(value) {
  const names = Object.keys(plain(value)).filter((key) => value[key] !== undefined);
  if (!names.length) invalid('a font is needed');
  return Object.fromEntries(names.map((key) => [name(key), readFont(value[key])]));
}

const shared = { font: name, before: blank, after: blank, newPage: flag };
const atLeast = whole(1, 100);
const readCell = record({ runs: readRuns }, { font: name, align: alignment, span: whole(1, 20), down: whole(1, 10000) });
const readRows = (min) => list(record({ cells: list(readCell, 0, 20) }), min, LIMITS.maxRows);
const fixedColumn = record({ width: size });
const shareColumn = record({ share: whole(1, 100) });
const readColumn = (column) => (own(plain(column), 'width') === undefined ? shareColumn : fixedColumn)(column);

const blockReaders = {
  para: record({ kind: oneOf('para'), id: name, runs: readRuns }, {
    ...shared, align: alignment, left: blank, right: blank, first: whole(-10000, 10000), orphans: atLeast, widows: atLeast,
    keep: flag, keepNext: flag,
  }),
  head: record({ kind: oneOf('head'), id: name, runs: readRuns, level: whole(1, 4) }, { ...shared, numbered: flag, align: alignment }),
  table: record({ kind: oneOf('table'), id: name, cols: list(readColumn, 1, 20), rows: readRows(1) }, {
    ...shared, head: whole(0, LIMITS.maxRows), gap: small, pad: small, keep: flag, keepNext: flag,
  }),
};

function readBlock(value) {
  const read = own(blockReaders, own(plain(value), 'kind')) ?? invalid('a block is para, head or table');
  const block = read(value);
  if (block.kind === 'para' && (block.first ?? 0) < -(block.left ?? 0)) invalid('first reaches past the left edge');
  return block;
}

const readDoc = record({ page: readPage, fonts: readFonts, blocks: list(readBlock, 0, LIMITS.maxBlocks) });

// ---------------------------------------------------------------- what a block holds, before any measuring

// The places of a block that hold runs, in the order notes are numbered: the block itself or the cells of a table.
function holders(block) {
  return block.kind === 'table' ? block.rows.flatMap((row) => row.cells) : [block];
}

function fontsUsed(block) {
  const used = new Set(block.font ? [block.font] : []);
  const visit = (runs) => {
    for (const run of runs) {
      if (run.font) used.add(run.font);
      if (run.note) visit(run.note);
    }
  };
  for (const holder of holders(block)) {
    if (holder.font) used.add(holder.font);
    visit(holder.runs);
  }
  return used;
}

// Puts every cell in its column. The result holds {row, col, span, down, cell} in row order.
function placeCells({ cols, rows, head = 0 }) {
  if (head >= rows.length) invalid('a table needs a row below its head');
  const freeFrom = cols.map(() => 0);
  const placed = [];
  rows.forEach(({ cells }, row) => {
    const limit = row < head ? head : rows.length;
    for (const cell of cells) {
      const { span = 1, down = 1 } = cell;
      const col = freeFrom.findIndex((next) => next <= row);
      if (col < 0 || col + span > cols.length || row + down > limit) invalid('a cell does not fit its table');
      for (let at = col; at < col + span; at += 1) {
        if (freeFrom[at] > row) invalid('two cells meet');
        freeFrom[at] = row + down;
      }
      placed.push({ row, col, span, down, cell });
    }
    if (freeFrom.some((next) => next <= row)) invalid('a row leaves a column empty');
  });
  return placed;
}

// What the engine keeps for each block: its source, the facts numbering needs, and its last finished build.
function entryOf(block, fonts) {
  const fontNames = fontsUsed(block);
  for (const font of fontNames) if (!Object.hasOwn(fonts, font)) invalid(`there is no font ${font}`);
  const refs = [];
  let notes = 0;
  for (const { runs } of holders(block)) {
    for (const run of runs) {
      if (run.ref) refs.push(run.ref);
      if (!run.note) continue;
      notes += 1;
      for (const inner of run.note) if (inner.ref) refs.push(inner.ref);
    }
  }
  const placed = block.kind === 'table' ? placeCells(block) : null;
  return { id: block.id, block, placed, refs, notes, numbered: block.kind === 'head' && block.numbered !== false, key: null, setting: null, built: null };
}

function checkPage(page, fonts) {
  for (const font of [page.font, page.noteFont ?? page.font]) if (!Object.hasOwn(fonts, font)) invalid(`there is no font ${font}`);
}

// ---------------------------------------------------------------- characters

// A strand is the tidied text of one place: characters, their fonts, and the notes whose markers stand in it.
class Strand {
  constructor() {
    this.chars = [];
    this.fonts = [];
    this.marks = new Map();
  }

  add(text, font) {
    for (const char of text) {
      this.chars.push(char);
      this.fonts.push(font);
    }
  }

  mark(number, font) {
    this.marks.set(this.chars.length, number);
    this.add(`[${number}]`, font);
  }
}

const isVisible = (char) => char !== undefined && char !== SPACE && char !== BREAK && char !== SOFT;

// Soft hyphens go first, all judged by their original neighbours; then spaces.
function tidy(raw) {
  const clean = new Strand();
  const { chars, fonts, marks } = raw;
  let waiting = null;
  for (let at = 0; at < chars.length; at += 1) {
    const char = chars[at];
    if (char === SOFT && !(isVisible(chars[at - 1]) && isVisible(chars[at + 1]) && !marks.has(at + 1))) continue;
    if (char === SPACE) {
      waiting ??= fonts[at];
      continue;
    }
    const last = clean.chars.at(-1);
    if (waiting && char !== BREAK && last !== undefined && last !== BREAK) {
      clean.chars.push(SPACE);
      clean.fonts.push(waiting);
    }
    waiting = null;
    if (marks.has(at)) clean.marks.set(clean.chars.length, marks.get(at));
    clean.chars.push(char);
    clean.fonts.push(fonts[at]);
  }
  return clean;
}

const charWidth = (font, char) => own(font.widths ?? {}, char) ?? font.other;

// Each stop says where a line ending there ends, where the next one starts, and what it adds.
function findStops({ chars, fonts, marks }) {
  const stops = [];
  const stop = (end, next, { final = false, soft = false, extra = 0 } = {}) => stops.push({ end, next, final, soft, extra });
  chars.forEach((char, at) => {
    if (char === SPACE) stop(at, at + 1);
    else if (char === BREAK) stop(at, at + 1, { final: true });
    else if (char === SOFT) stop(at, at + 1, { soft: true, extra: charWidth(fonts[at], '-') });
    else if (char === '-' && isVisible(chars[at - 1]) && isVisible(chars[at + 1]) && chars[at + 1] !== '-' && !marks.has(at + 1)) {
      stop(at + 1, at + 1);
    }
  });
  stop(chars.length, chars.length, { final: true });
  return stops;
}

// ---------------------------------------------------------------- lines

const TIGHT = 0;
const EVEN = 1;
const LOOSE = 2;
const MOODS = [TIGHT, EVEN, LOOSE];
const clashes = (one, other) => one + other === TIGHT + LOOSE && one !== other;

// Running sums over the strand: the width and the possible shrinking before each character.
function sumsOf({ chars, fonts }, justify) {
  const width = new Float64Array(chars.length + 1);
  const give = new Float64Array(chars.length + 1);
  chars.forEach((char, at) => {
    const font = fonts[at];
    const isSpace = char === SPACE;
    const plainWidth = isVisible(char) ? charWidth(font, char) : 0;
    width[at + 1] = width[at] + (isSpace ? font.space : plainWidth);
    give[at + 1] = give[at] + (isSpace && justify ? font.shrink : 0);
  });
  return { width, give };
}

// Chooses the stops from the end backwards. The best rest of a paragraph depends on where it starts and on the mood of the
// line above, so each start keeps one answer per mood. Ties go to fewer lines, then to the later stop, which makes the
// whole choice the one whose first differing line is longest.
function chooseStops(stops, sums, room, costs) {
  const count = stops.length;
  const bestCost = new Float64Array((count + 1) * 3);
  const bestLines = new Int32Array((count + 1) * 3);
  const choice = new Int32Array((count + 1) * 3);
  const choiceMood = new Uint8Array((count + 1) * 3);
  for (let from = count - 1; from >= 0; from -= 1) {
    const start = from ? stops[from - 1].next : 0;
    const afterSoft = from > 0 && stops[from - 1].soft;
    const width = from ? room.rest : room.first;
    for (const mood of MOODS) bestCost[from * 3 + mood] = Infinity;
    for (let to = from; to < count; to += 1) {
      const stop = stops[to];
      const least = sums.width[stop.end] - sums.width[start] - (sums.give[stop.end] - sums.give[start]);
      const fits = least + stop.extra <= width;
      if (fits || to === from) {
        const spare = width - (sums.width[stop.end] - sums.width[start] + stop.extra);
        let price = fits ? lineCost(spare, stop.final) : OVERFULL_COST;
        if (stop.soft) price += costs.hyphen * (afterSoft ? 2 : 1);
        const mood = moodOf(spare, width, stop.final);
        const below = (to + 1) * 3 + mood;
        for (const above of MOODS) {
          const slot = from * 3 + above;
          const total = price + bestCost[below] + (from && clashes(above, mood) ? costs.clash : 0);
          const lines = bestLines[below] + 1;
          if (total > bestCost[slot] || (total === bestCost[slot] && lines > bestLines[slot])) continue;
          bestCost[slot] = total;
          bestLines[slot] = lines;
          choice[slot] = to;
          choiceMood[slot] = mood;
        }
      }
      if (stop.final || least > width) break;
    }
  }
  const chosen = [];
  for (let from = 0, mood = EVEN; from < count;) {
    const slot = from * 3 + mood;
    chosen.push(choice[slot]);
    mood = choiceMood[slot];
    from = choice[slot] + 1;
  }
  return chosen;
}

function lineCost(spare, final) {
  if (spare < 0) return 9 * spare * spare;
  return final ? 0 : spare * spare;
}

function moodOf(spare, width, final) {
  if (spare < 0) return TIGHT;
  return !final && 4 * spare > width ? LOOSE : EVEN;
}

// Widens or narrows the spaces one unit at a time, left to right, round after round.
function fitGaps(gaps, limits, spare) {
  let left = Math.abs(spare);
  if (spare > 0) {
    const each = Math.floor(left / gaps.length);
    return gaps.map((gap, at) => gap + each + (at < left % gaps.length ? 1 : 0));
  }
  const taken = gaps.map(() => 0);
  while (left > 0) {
    for (let at = 0; at < gaps.length && left > 0; at += 1) {
      if (taken[at] === limits[at]) continue;
      taken[at] += 1;
      left -= 1;
    }
  }
  return gaps.map((gap, at) => gap - taken[at]);
}

// shape: {align, first, rest, firstLeft, restLeft, font}; `font` gives an empty line its height.
function setLine(strand, start, stop, isFirst, shape) {
  const { chars, fonts, marks } = strand;
  const room = isFirst ? shape.first : shape.rest;
  const gaps = [];
  const limits = [];
  const notes = [];
  let text = '';
  let width = stop.extra;
  let height = stop.soft ? fonts[stop.end].lead : 0;
  for (let at = start; at < stop.end; at += 1) {
    const char = chars[at];
    if (char === SOFT) continue;
    const font = fonts[at];
    if (char === SPACE) {
      gaps.push(font.space);
      limits.push(font.shrink);
    }
    if (marks.has(at)) notes.push(marks.get(at));
    text += char;
    width += char === SPACE ? font.space : charWidth(font, char);
    height = Math.max(height, font.lead);
  }
  const spare = room - width;
  const stretches = shape.align === 'justify' && gaps.length > 0 && (spare < 0 || !stop.final);
  let x = isFirst ? shape.firstLeft : shape.restLeft;
  if (spare > 0 && shape.align === 'right') x += spare;
  if (spare > 0 && shape.align === 'center') x += Math.floor(spare / 2);
  return {
    x, width: stretches ? room : width, height: height || shape.font.lead, text: stop.soft ? `${text}-` : text,
    gaps: stretches ? fitGaps(gaps, limits, spare) : gaps, notes, soft: stop.soft,
  };
}

function breakLines(raw, shape, costs) {
  const strand = tidy(raw);
  const stops = findStops(strand);
  let from = 0;
  return chooseStops(stops, sumsOf(strand, shape.align === 'justify'), shape, costs).map((to) => {
    const line = setLine(strand, from ? stops[from - 1].next : 0, stops[to], from === 0, shape);
    from = to + 1;
    return line;
  });
}

// ---------------------------------------------------------------- building one block

const sumUp = (values) => {
  const sums = [0];
  for (const value of values) sums.push(sums.at(-1) + value);
  return sums;
};
const heightsOf = (lines) => sumUp(lines.map((line) => line.height));

// Everything about the document that decides how a block's lines break; the page height is not part of it.
function makeSetting(page, fonts) {
  return {
    page, fonts, noteFont: fonts[page.noteFont ?? page.font], costs: { hyphen: page.hyphenCost ?? 1000, clash: page.clashCost ?? 1000 },
  };
}

class Builder {
  constructor(setting, firstNote, headNumbers) {
    this.setting = setting;
    this.nextNote = firstNote;
    this.headNumbers = headNumbers;
    this.notes = new Map();
  }

  strandOf(runs, font, prefix = '') {
    const strand = new Strand();
    strand.add(prefix, font);
    for (const run of runs) {
      const runFont = run.font ? this.setting.fonts[run.font] : font;
      if (run.note) strand.mark(this.addNote(run.note), runFont);
      else strand.add(run.ref ? this.headNumbers.get(run.ref) : run.text, runFont);
    }
    return strand;
  }

  addNote(runs) {
    const { page, noteFont, costs } = this.setting;
    const number = this.nextNote;
    this.nextNote += 1;
    const indent = page.noteIndent ?? 0;
    const shape = {
      align: page.noteAlign ?? 'left', first: page.width, rest: Math.max(1, page.width - indent), firstLeft: 0, restLeft: indent, font: noteFont,
    };
    const lines = breakLines(this.strandOf(runs, noteFont, `[${number}] `), shape, costs);
    this.notes.set(number, { number, lines, tops: heightsOf(lines) });
    return number;
  }

  notesOn(lines) {
    return lines.flatMap((line) => line.notes.map((number) => this.notes.get(number)));
  }

  lines(holder, font, { width, left = 0, right = 0, first = 0, align, prefix }) {
    const shape = {
      align, first: Math.max(1, width - left - right - first), rest: Math.max(1, width - left - right),
      firstLeft: left + first, restLeft: left, font,
    };
    return breakLines(this.strandOf(holder.runs, font, prefix), shape, this.setting.costs);
  }

  build({ block, placed, numbered }) {
    const font = this.setting.fonts[block.font ?? this.setting.page.font];
    const base = { id: block.id, before: block.before ?? 0, after: block.after ?? 0, newPage: block.newPage ?? false };
    if (block.kind === 'table') return { ...base, keepNext: block.keepNext ?? false, ...this.buildTable(block, placed, font) };
    const isHead = block.kind === 'head';
    const lines = this.lines(block, font, {
      ...block, width: this.setting.page.width, align: block.align ?? (isHead ? 'left' : 'justify'),
      prefix: numbered ? `${this.headNumbers.get(block.id)} ` : '',
    });
    const { orphans = 2, widows = 2, keep = isHead, keepNext = isHead } = block;
    const units = lines.map((line, at) => ({
      notes: this.notesOn([line]), legal: !keep && at + 1 >= orphans && lines.length - at - 1 >= widows && !line.soft,
    }));
    return { ...base, keepNext, units, shape: new TextShape(block.id, lines) };
  }

  buildTable(block, placed, font) {
    const { rows, head = 0, gap = 0, pad = 0, keep = false } = block;
    const columns = columnPlaces(block, this.setting.page.width);
    const cells = placed.map(({ row, col, span, down, cell }) => {
      const width = columns[col + span - 1].end - columns[col].start - 2 * pad;
      const lines = this.lines(cell, cell.font ? this.setting.fonts[cell.font] : font, { width, align: cell.align ?? 'left' });
      return { row, col, down, x: columns[col].start + pad, lines, tops: heightsOf(lines) };
    });
    const byRow = rows.map(() => []);
    for (const cell of cells) byRow[cell.row].push(cell);
    const heights = rowHeights(rows.length, cells, gap, pad);
    const groups = groupRows(byRow, head);
    const units = [];
    groups.forEach((group, at) => {
      const isJoined = group.end - group.first > 1;
      const inside = byRow.slice(group.first, group.end).flat();
      group.firstUnit = units.length;
      group.size = isJoined ? 1 : Math.max(...inside.map((cell) => cell.lines.length));
      for (let k = 0; k < group.size; k += 1) {
        const lines = inside.flatMap((cell) => (isJoined ? cell.lines : cell.lines.slice(k, k + 1)));
        units.push({ notes: this.notesOn(lines), legal: !keep && k === group.size - 1, group: at, k });
      }
    });
    units[0].notes.unshift(...this.notesOn(byRow.slice(0, head).flat().flatMap((cell) => cell.lines)));
    return { units, shape: new TableShape(block.id, { byRow, heights, groups, units, head, gap, pad }) };
  }
}

function columnPlaces({ cols, gap = 0 }, width) {
  const fixed = cols.reduce((sum, col) => sum + (col.width ?? 0), 0);
  const shares = cols.reduce((sum, col) => sum + (col.share ?? 0), 0);
  const rest = Math.max(0, width - fixed - gap * (cols.length - 1));
  const sizes = cols.map((col) => col.width ?? Math.floor(rest * col.share / shares));
  let over = shares ? rest - cols.reduce((sum, col, at) => sum + (col.share ? sizes[at] : 0), 0) : 0;
  let start = 0;
  return cols.map((col, at) => {
    let size = sizes[at];
    if (col.share && over > 0) {
      size += 1;
      over -= 1;
    }
    const place = { start, end: start + Math.max(1, size) };
    start = place.end + gap;
    return place;
  });
}

function rowHeights(count, cells, gap, pad) {
  const heights = new Array(count).fill(0);
  const need = (cell) => cell.tops.at(-1) + 2 * pad;
  for (const cell of cells) if (cell.down === 1) heights[cell.row] = Math.max(heights[cell.row], need(cell));
  const tall = cells.filter((cell) => cell.down > 1).sort((a, b) => a.row + a.down - b.row - b.down);
  for (const cell of tall) {
    const last = cell.row + cell.down - 1;
    const has = heights.slice(cell.row, last + 1).reduce((sum, height) => sum + height, gap * (cell.down - 1));
    heights[last] += Math.max(0, need(cell) - has);
  }
  return heights;
}

// Rows joined by a cell that reaches over them form one group. A group is {first, end}, end not included.
function groupRows(byRow, head) {
  const groups = [];
  let end = head;
  for (let row = head; row < byRow.length; row += 1) {
    if (row === end) groups.push({ first: row, end: row + 1 });
    for (const cell of byRow[row]) end = Math.max(end, row + cell.down);
    end = Math.max(end, row + 1);
    groups.at(-1).end = end;
  }
  return groups;
}

// ---------------------------------------------------------------- heights and printed lines of a part of a block

const printed = (place, line, at, x, y) => ({ ...place, line: at, x, y, width: line.width, height: line.height, text: line.text, gaps: line.gaps });

class TextShape {
  constructor(id, lines) {
    this.id = id;
    this.lines = lines;
    this.tops = heightsOf(lines);
  }

  height(from, to) {
    return this.tops[to] - this.tops[from];
  }

  print(from, to, y, out) {
    for (let at = from; at < to; at += 1) {
      const line = this.lines[at];
      out.push(printed({ block: this.id, row: null, col: null }, line, at, line.x, y + this.tops[at] - this.tops[from]));
    }
  }
}

class TableShape {
  constructor(id, parts) {
    Object.assign(this, parts, { id });
    this.headHeight = this.head ? this.spanHeight(0, this.head) : 0;
    for (const group of this.groups) group.height = this.spanHeight(group.first, group.end);
    this.groupTops = sumUp(this.groups.map((group) => group.height + this.gap));
  }

  spanHeight(first, end) {
    return this.heights.slice(first, end).reduce((sum, height) => sum + height, this.gap * (end - first - 1));
  }

  // The head stands above the first unit, and again on each later page unless it would take more than half of it.
  headSpace(from, pageHeight) {
    return this.head && (from === 0 || 2 * this.headHeight <= pageHeight) ? this.headHeight + this.gap : 0;
  }

  pieceHeight(group, k, end) {
    if (k === 0 && end === group.size) return group.height;
    return 2 * this.pad + Math.max(...this.byRow[group.first].map(({ tops }) => (
      tops[Math.min(end, tops.length - 1)] - tops[Math.min(k, tops.length - 1)]
    )));
  }

  height(from, to, pageHeight) {
    const [first, last] = [this.units[from], this.units[to - 1]];
    const space = this.headSpace(from, pageHeight);
    const firstGroup = this.groups[first.group];
    if (first.group === last.group) return space + this.pieceHeight(firstGroup, first.k, last.k + 1);
    return space + this.pieceHeight(firstGroup, first.k, firstGroup.size) + this.gap
      + this.groupTops[last.group] - this.groupTops[first.group + 1] + this.pieceHeight(this.groups[last.group], 0, last.k + 1);
  }

  print(from, to, y, out, pageHeight) {
    const space = this.headSpace(from, pageHeight);
    if (space) this.printRows(0, this.head, y, out);
    let top = y + space;
    for (let unit = from; unit < to;) {
      const { group: at, k } = this.units[unit];
      const group = this.groups[at];
      const end = Math.min(group.size, k + to - unit);
      if (group.end - group.first > 1) this.printRows(group.first, group.end, top, out);
      else this.printRow(group.first, top, out, k, end);
      top += this.pieceHeight(group, k, end) + this.gap;
      unit += end - k;
    }
  }

  printRows(first, end, y, out) {
    let top = y;
    for (let row = first; row < end; row += 1) {
      this.printRow(row, top, out);
      top += this.heights[row] + this.gap;
    }
  }

  printRow(row, y, out, from = 0, to = Infinity) {
    for (const { col, x, lines, tops } of this.byRow[row]) {
      for (let at = from; at < Math.min(to, lines.length); at += 1) {
        out.push(printed({ block: this.id, row, col }, lines[at], at, x + lines[at].x, y + this.pad + tops[at] - tops[from]));
      }
    }
  }
}

// ---------------------------------------------------------------- pages

// The notes a page would have to hold: whatever is left from the page before, plus those its own units bring.
class NoteDemand {
  constructor(carried, gap) {
    this.fixed = carried.reduce((sum, { note, from }) => sum + note.tops.at(-1) - note.tops[from], 0);
    this.any = carried.length > 0;
    this.gap = gap;
    this.total = 0;
    this.last = null;
  }

  add(notes) {
    for (const note of notes) {
      this.total += note.tops.at(-1);
      if (!this.last || note.number > this.last.number) this.last = note;
    }
  }

  // The last note may start here and go on overleaf; all others must be complete.
  least() {
    if (!this.any && !this.last) return 0;
    return this.gap + this.fixed + (this.last ? this.total - this.last.tops.at(-1) + this.last.tops[1] : 0);
  }
}

class Paginator {
  constructor(blocks, page) {
    this.blocks = blocks;
    this.height = page.height;
    this.noteGap = page.noteGap ?? 0;
  }

  isLegal(at, end) {
    const block = this.blocks[at];
    if (end < block.units.length) return block.units[end - 1].legal;
    return at + 1 === this.blocks.length || this.blocks[at + 1].newPage || !block.keepNext;
  }

  // Walks on from the page's start and returns the last allowed end that still fits, or null. `reach` is the last block
  // whose content had a say in that.
  findEnd(start, carried, anywhere) {
    const demand = new NoteDemand(carried, this.noteGap);
    let best = null;
    let top = 0;
    let at = start.block;
    for (; at < this.blocks.length; at += 1) {
      const block = this.blocks[at];
      const isFirst = at === start.block;
      if (!isFirst && block.newPage) break;
      const from = isFirst ? start.unit : 0;
      if (!isFirst) top += Math.max(this.blocks[at - 1].after, block.before);
      for (let end = from + 1; end <= block.units.length; end += 1) {
        demand.add(block.units[end - 1].notes);
        const height = top + block.shape.height(from, end, this.height);
        if (height + demand.least() > this.height) return { best, reach: at };
        if (anywhere || this.isLegal(at, end)) best = { block: at, unit: end, height };
      }
      top += block.shape.height(from, block.units.length, this.height);
    }
    return { best, reach: at };
  }

  // Puts waiting note lines on the page in order until the next one does not fit.
  placeNotes(waiting, room, atLeastOne) {
    const placed = [];
    const left = [];
    let used = 0;
    let full = false;
    for (const { note, from } of waiting) {
      let at = from;
      while (!full && at < note.lines.length) {
        const { height } = note.lines[at];
        full = used + height > room && !(atLeastOne && placed.length === 0);
        if (full) break;
        placed.push({ note, at, top: used });
        used += height;
        at += 1;
      }
      if (at < note.lines.length) left.push({ note, from: at });
    }
    const y = Math.max(this.noteGap, this.height - used);
    return { left, lines: placed.map(({ note, at, top }) => printed({ note: note.number }, note.lines[at], at, note.lines[at].x, y + top)) };
  }

  freshNotes(start, end) {
    const notes = [];
    for (let at = start.block; at <= end.block; at += 1) {
      const { units } = this.blocks[at];
      const stop = at === end.block ? end.unit : units.length;
      for (let unit = at === start.block ? start.unit : 0; unit < stop; unit += 1) notes.push(...units[unit].notes);
    }
    return notes.sort((a, b) => a.number - b.number).map((note) => ({ note, from: 0 }));
  }

  printBody(start, end) {
    const body = [];
    let top = 0;
    for (let at = start.block; at <= end.block; at += 1) {
      const { shape, units, before } = this.blocks[at];
      const from = at === start.block ? start.unit : 0;
      const to = at === end.block ? end.unit : units.length;
      if (at > start.block) top += Math.max(this.blocks[at - 1].after, before);
      shape.print(from, to, top, body, this.height);
      top += shape.height(from, to, this.height);
    }
    return body;
  }

  fill(start, carried) {
    let { best: end, reach } = this.findEnd(start, carried, false);
    if (!end && carried.length) {
      const { lines, left } = this.placeNotes(carried, this.height - this.noteGap, true);
      return { start, carried, reach, body: [], notes: lines, next: start, left };
    }
    if (!end) {
      const loose = this.findEnd(start, carried, true);
      reach = Math.max(reach, loose.reach);
      end = loose.best ?? { block: start.block, unit: start.unit + 1, height: this.blocks[start.block].shape.height(start.unit, start.unit + 1, this.height) };
    }
    const { lines, left } = this.placeNotes([...carried, ...this.freshNotes(start, end)], this.height - this.noteGap - end.height, false);
    const isBlockDone = end.unit === this.blocks[end.block].units.length;
    const next = isBlockDone ? { block: end.block + 1, unit: 0 } : { block: end.block, unit: end.unit };
    return { start, carried, reach: Math.max(reach, next.block), body: this.printBody(start, end), notes: lines, next, left };
  }

  // Continues after the pages already given. `known` may offer old pages that can follow from a given point.
  run(pages, known) {
    let start = pages.at(-1)?.next ?? { block: 0, unit: 0 };
    let carried = pages.at(-1)?.left ?? [];
    while (start.block < this.blocks.length || carried.length) {
      const rest = known?.(start, carried);
      if (rest) return [...pages, ...rest];
      const page = this.fill(start, carried);
      pages.push(page);
      ({ next: start, left: carried } = page);
    }
    return pages;
  }
}

const sameCarried = (one, other) => one.length === other.length
  && one.every(({ note, from }, at) => note === other[at].note && from === other[at].from);

// Pages before the first changed block stay; once a new page starts where an old one did, with nothing changed from there
// on, the old pages follow. Blocks are compared by identity: an unchanged block keeps its build.
function repaginate(old, blocks, page) {
  const paginator = new Paginator(blocks, page);
  if (!old || old.page.height !== page.height || (old.page.noteGap ?? 0) !== (page.noteGap ?? 0)) return paginator.run([]);
  const shortest = Math.min(old.blocks.length, blocks.length);
  let same = 0;
  while (same < shortest && old.blocks[same] === blocks[same]) same += 1;
  let tail = 0;
  while (tail < shortest - same && old.blocks.at(-1 - tail) === blocks.at(-1 - tail)) tail += 1;
  if (same === old.blocks.length && same === blocks.length) return old.pages;
  const firstTail = old.blocks.length - tail;
  const shift = blocks.length - old.blocks.length;
  const firstChanged = old.pages.findIndex((done) => done.reach >= same);
  const kept = firstChanged < 0 ? [...old.pages] : old.pages.slice(0, firstChanged);
  const starts = new Map();
  old.pages.forEach(({ start }, at) => {
    const key = `${start.block + shift}:${start.unit}`;
    if (start.block >= firstTail) starts.set(key, [...(starts.get(key) ?? []), at]);
  });
  const move = (place) => ({ block: place.block + shift, unit: place.unit });
  return paginator.run(kept, (start, carried) => {
    const at = starts.get(`${start.block}:${start.unit}`)?.find((index) => sameCarried(old.pages[index].carried, carried));
    if (at === undefined) return null;
    const rest = old.pages.slice(at);
    return shift ? rest.map((done) => ({ ...done, start: move(done.start), next: move(done.next), reach: done.reach + shift })) : rest;
  });
}

// ---------------------------------------------------------------- the document as a whole

function numberHeads(entries) {
  const numbers = new Map();
  const counts = [0, 0, 0, 0];
  for (const { id, block, numbered } of entries) {
    if (!numbered) continue;
    counts[block.level - 1] += 1;
    counts.fill(0, block.level);
    numbers.set(id, counts.slice(0, block.level).join('.'));
  }
  return numbers;
}

function buildBlocks({ entries, setting }) {
  const headNumbers = numberHeads(entries);
  for (const { refs } of entries) for (const ref of refs) if (!headNumbers.has(ref)) fail('REF', `${ref} is not a numbered heading`);
  let firstNote = 1;
  return entries.map((entry) => {
    const parts = [entry.notes ? firstNote : 0, headNumbers.get(entry.id), ...entry.refs.map((ref) => headNumbers.get(ref))];
    const key = parts.join('|');
    if (entry.key !== key || entry.setting !== setting) {
      const built = new Builder(setting, firstNote, headNumbers).build(entry);
      Object.assign(entry, { key, setting, built });
    }
    firstNote += entry.notes;
    return entry.built;
  });
}

function readState(value) {
  const { page, fonts, blocks } = readDoc(value);
  checkPage(page, fonts);
  const entries = blocks.map((block) => entryOf(block, fonts));
  if (new Set(entries.map(({ id }) => id)).size < entries.length) fail('EXISTS', 'two blocks share an id');
  return { page, fonts, entries, setting: makeSetting(page, fonts) };
}

function arrange(state, old) {
  const blocks = buildBlocks(state);
  return { page: state.page, blocks, pages: repaginate(old, blocks, state.page) };
}

const copyLine = (line) => ({ ...line, gaps: [...line.gaps] });
const showPage = ({ body, notes }, at) => ({ number: at + 1, body: body.map(copyLine), notes: notes.map(copyLine) });

const sameLine = (one, other) => Object.keys(one).every((key) => (
  key === 'gaps' ? one.gaps.length === other.gaps.length && one.gaps.every((gap, at) => gap === other.gaps[at]) : one[key] === other[key]
));
const sameLines = (one, other) => one === other || (one.length === other.length && one.every((line, at) => sameLine(line, other[at])));
const samePage = (one, other) => one === other || (sameLines(one.body, other.body) && sameLines(one.notes, other.notes));

// ---------------------------------------------------------------- changes

const count = whole(0, Number.MAX_SAFE_INTEGER);
const readOps = {
  insert: { block: readBlock, before: nameOrNull },
  remove: { id: name },
  move: { id: name, before: nameOrNull },
  replace: { id: name, block: readBlock },
  splice: { id: name, run: count, at: count, remove: count, insert: words },
  cell: { id: name, row: count, cell: count, runs: readRuns },
  rows: { id: name, at: count, remove: count, insert: readRows(0) },
  font: { name, font: readFont },
  page: { page: readPage },
};
for (const op of Object.keys(readOps)) readOps[op] = record({ op: oneOf(op), ...readOps[op] });

function indexOf(entries, id) {
  const at = entries.findIndex((entry) => entry.id === id);
  return at < 0 ? fail('NOT_FOUND', `there is no block ${id}`) : at;
}

const placeBefore = (entries, before) => (before === null ? entries.length : indexOf(entries, before));

function refuseTaken(entries, id) {
  if (entries.some((entry) => entry.id === id)) fail('EXISTS', `${id} is taken`);
}

// Each step takes the state and returns the parts it changes.
const steps = {
  insert({ entries, fonts }, { block, before }) {
    const entry = entryOf(block, fonts);
    const at = placeBefore(entries, before);
    if (entries.length === LIMITS.maxBlocks) invalid('the document is full');
    refuseTaken(entries, entry.id);
    return { entries: [...entries.slice(0, at), entry, ...entries.slice(at)] };
  },
  remove({ entries }, { id }) {
    const at = indexOf(entries, id);
    return { entries: entries.filter((_, index) => index !== at) };
  },
  move({ entries }, { id, before }) {
    if (id === before) invalid('a block cannot go before itself');
    const entry = entries[indexOf(entries, id)];
    placeBefore(entries, before);
    const others = entries.filter((other) => other !== entry);
    others.splice(placeBefore(others, before), 0, entry);
    return { entries: others };
  },
  replace({ entries, fonts }, { id, block }) {
    const entry = entryOf(block, fonts);
    const at = indexOf(entries, id);
    if (entry.id !== id) refuseTaken(entries, entry.id);
    return { entries: entries.with(at, entry) };
  },
  splice({ entries, fonts }, { id, run, at, remove, insert }) {
    const index = indexOf(entries, id);
    const { block } = entries[index];
    const target = block.runs?.[run];
    if (target?.text === undefined || at + remove > target.text.length) invalid('there is no such text');
    const text = target.text.slice(0, at) + insert + target.text.slice(at + remove);
    const runs = block.runs.with(run, { ...target, text });
    return { entries: entries.with(index, entryOf({ ...block, runs }, fonts)) };
  },
  cell({ entries, fonts }, { id, row, cell, runs }) {
    checkRunFonts(runs, fonts);
    const index = indexOf(entries, id);
    const { block } = entries[index];
    const target = block.rows?.[row]?.cells[cell] ?? invalid('there is no such cell');
    const cells = block.rows[row].cells.with(cell, { ...target, runs });
    const rows = block.rows.with(row, { ...block.rows[row], cells });
    return { entries: entries.with(index, entryOf({ ...block, rows }, fonts)) };
  },
  rows({ entries, fonts }, { id, at, remove, insert }) {
    for (const { cells } of insert) for (const { font, runs } of cells) checkRunFonts([{ font }, ...runs], fonts);
    const index = indexOf(entries, id);
    const { block } = entries[index];
    if (!block.rows || at + remove > block.rows.length) invalid('there are no such rows');
    const rows = [...block.rows.slice(0, at), ...insert, ...block.rows.slice(at + remove)];
    if (!rows.length || rows.length > LIMITS.maxRows) invalid('a table has 1 to 10000 rows');
    return { entries: entries.with(index, entryOf({ ...block, rows }, fonts)) };
  },
  font({ fonts, page }, { name: changed, font }) {
    const next = { ...fonts, [changed]: font };
    return { fonts: next, setting: makeSetting(page, next) };
  },
  page({ fonts, setting }, { page }) {
    checkPage(page, fonts);
    const { height, noteGap } = page;
    const isSameMeasure = sameFields({ ...setting.page, height, noteGap }, { ...page, noteGap });
    return { page, setting: isSameMeasure ? setting : makeSetting(page, fonts) };
  },
};

const sameFields = (one, other) => [one, other].every((side) => Object.keys(side).every((key) => one[key] === other[key]));

// Fonts named by runs alone, for steps that bring runs without a block of their own.
function checkRunFonts(runs, fonts) {
  for (const { font, note = [] } of runs) {
    if (font !== undefined && !Object.hasOwn(fonts, font)) invalid(`there is no font ${font}`);
    checkRunFonts(note, fonts);
  }
}

function applyOps(state, ops) {
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > LIMITS.maxOps) invalid('1 to 1000 steps are needed');
  return Array.from(ops).reduce((now, op) => {
    const read = own(readOps, own(plain(op), 'op')) ?? invalid('there is no such step');
    const step = read(op);
    return { ...now, ...steps[step.op](now, step) };
  }, state);
}

export function layout(doc) {
  return { pages: arrange(readState(doc), null).pages.map(showPage) };
}

export function openGalley(doc) {
  let state = readState(doc);
  let now = arrange(state, null);
  return {
    layout: () => ({ pages: now.pages.map(showPage) }),
    page(n) {
      if (!Number.isInteger(n) || n < 1) invalid('pages count from 1');
      return n <= now.pages.length ? showPage(now.pages[n - 1], n - 1) : fail('NOT_FOUND', `there is no page ${n}`);
    },
    doc: () => structuredClone({ page: state.page, fonts: state.fonts, blocks: state.entries.map(({ block }) => block) }),
    edit(ops) {
      const nextState = applyOps(state, ops);
      const next = arrange(nextState, now);
      const changed = [];
      next.pages.forEach((page, at) => {
        if (at >= now.pages.length || !samePage(page, now.pages[at])) changed.push(at + 1);
      });
      state = nextState;
      now = next;
      return { pages: next.pages.length, changed };
    },
  };
}
