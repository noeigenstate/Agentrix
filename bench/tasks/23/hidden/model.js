// A second engine, written from the statement alone: slow, without input checks, each rule spelled out where it is used.
const SPACE = ' ', BREAK = '\n', SOFT = '\u00ad';
const sum = (list) => list.reduce((total, one) => total + one, 0);
const isSeen = (one) => one !== undefined && ![SPACE, BREAK, SOFT].includes(one.c);

// 3.4: the number of each numbered heading.
export function headNumbers(blocks) {
  const counts = [0, 0, 0, 0], numbers = new Map();
  for (const { kind, id, level, numbered } of blocks) {
    if (kind !== 'head' || numbered === false) continue;
    counts[level - 1] += 1;
    counts.fill(0, level);
    numbers.set(id, counts.slice(0, level).join('.'));
  }
  return numbers;
}

// 3.1 to 3.7: the characters of some runs, tidied. A marker's characters know their note, and new notes join `world.notes`.
function spell(runs, home, world, before = '') {
  const letters = (text, font = home, note = null) => [...text].map((c) => ({ c, font, note }));
  const raw = [...letters(before), ...runs.flatMap(({ text, note, ref, font }) => {
    if (text !== undefined) return letters(text, font);
    if (ref !== undefined) return letters(world.numbers.get(ref), font);
    const number = world.notes.push(note);
    return letters(`[${number}]`, font, number);
  })];
  return raw
    .filter((one, index) => one.c !== SOFT || (isSeen(raw[index - 1]) && isSeen(raw[index + 1]) && raw[index + 1].note === null))
    .filter((one, index, all) => one.c !== SPACE || all[index - 1]?.c !== SPACE)
    .filter((one, index, all) => one.c !== SPACE || [all[index - 1], all[index + 1]].every((next) => next && next.c !== BREAK));
}

// 4.1: every place a line may end; the next line starts at `next`.
function stopsOf(text) {
  const stops = text.flatMap(({ c, font }, at) => {
    if (c === SPACE) return [{ kind: 'space', end: at, next: at + 1 }];
    if (c === SOFT) return [{ kind: 'soft', end: at, next: at + 1, font }];
    if (c === BREAK) return [{ kind: 'break', end: at, next: at + 1 }];
    const after = text[at + 1], isStop = c === '-' && isSeen(text[at - 1]) && isSeen(after) && after.c !== '-' && after.note === null;
    return isStop ? [{ kind: 'dash', end: at + 1, next: at + 1 }] : [];
  });
  return [...stops, { kind: 'end', end: text.length, next: null }];
}

const widthOf = ({ space, widths = {}, other }, c) => (c === SPACE ? space : Object.hasOwn(widths, c) ? widths[c] : other);

// What all characters before each place measure together.
function running(text, measureOf) {
  const totals = [0];
  for (const one of text) totals.push(totals.at(-1) + (one.c === SOFT ? 0 : measureOf(one)));
  return totals;
}

// 4.2, 4.3: one possible line; `wide` and `give` are the running widths and what spaces can lose.
function measure({ wide, give, fonts }, from, stop, room) {
  const plain = wide[stop.end] - wide[from], natural = plain + (stop.kind === 'soft' ? widthOf(fonts[stop.font], '-') : 0), less = give[stop.end] - give[from];
  return { from, stop, natural, rest: room - natural, fits: natural - less <= room, isFull: plain - less > room, isClosed: stop.kind === 'end' || stop.kind === 'break' };
}

// 4.4 to 4.7: what a line costs after the line before it.
function priceOf({ rest, fits, isClosed }, stop, room, last, { hyphenCost = 1000, clashCost = 1000 }) {
  const tone = rest < 0 ? 'tight' : 4 * rest > room && !isClosed ? 'loose' : 'even', isSoft = stop.kind === 'soft';
  const base = !fits ? 1e10 : rest < 0 ? 9 * rest ** 2 : isClosed ? 0 : rest ** 2;
  const isClash = [tone, last.tone].toSorted().join() === 'loose,tight';
  return { tone, isSoft, cost: base + (isSoft ? hyphenCost : 0) + (isSoft && last.isSoft ? hyphenCost : 0) + (isClash ? clashCost : 0) };
}

// 4.8: from the last start to the first, the best way on after each kind of line before.
function breakText(text, { first, rest, align }, world) {
  const { fonts } = world, wide = running(text, ({ c, font }) => widthOf(fonts[font], c));
  const give = running(text, ({ c, font }) => (align === 'justify' && c === SPACE ? fonts[font].shrink : 0));
  const stops = stopsOf(text), best = new Map(), key = (index, { tone, isSoft }) => `${index} ${tone} ${isSoft}`;
  const befores = ['even', 'tight', 'loose'].flatMap((tone) => [true, false].map((isSoft) => ({ tone, isSoft })));
  for (let index = stops.length - 1; index >= 0; index -= 1) {
    const from = index ? stops[index - 1].next : 0, { room } = index ? rest : first, lines = [];
    for (let at = index; at < stops.length; at += 1) {
      const line = measure({ wide, give, fonts }, from, stops[at], room);
      if (line.isFull && at > index) break;
      if (line.fits || at === index) lines.push({ line, at });
      if (line.isClosed) break;
    }
    for (const before of index ? befores : [befores[1]]) {
      const ways = lines.map(({ line, at }) => {
        const price = priceOf(line, stops[at], room, before, world.page), on = at + 1 < stops.length ? best.get(key(at + 1, price)) : null;
        return { at, line, on, cost: price.cost + (on?.cost ?? 0), count: 1 + (on?.count ?? 0), isSoft: price.isSoft };
      });
      best.set(key(index, before), ways.reduce((one, two) => ((two.cost - one.cost || two.count - one.count || one.at - two.at) < 0 ? two : one)));
    }
  }
  const chosen = [];
  for (let way = best.get(key(0, befores[1])); way; way = way.on) chosen.push(way);
  return chosen;
}

// 4.9: the spaces of a line, one unit after the other.
function gapsOf(shown, { rest, isClosed }, align, { fonts }) {
  const spaces = shown.filter(({ c }) => c === SPACE).map(({ font }) => fonts[font]), gaps = spaces.map(({ space }) => space);
  if (align !== 'justify' || !gaps.length || (rest > 0 && isClosed)) return gaps;
  const step = Math.sign(rest);
  for (let left = Math.abs(rest), at = 0; left > 0; at = (at + 1) % gaps.length) {
    if (step < 0 && gaps[at] === spaces[at].space - spaces[at].shrink) continue;
    gaps[at] += step;
    left -= 1;
  }
  return gaps;
}

// Chapter 4: `way` is { home, first, rest, align }, the last but one and two being { indent, room }.
function linesOf(text, way, world) {
  return breakText(text, way, world).map(({ line, isSoft }, index) => {
    const { from, stop, rest, natural } = line, shown = text.slice(from, stop.end).filter(({ c }) => c !== SOFT);
    if (isSoft) shown.push({ c: '-', font: stop.font, note: null });
    const gaps = gapsOf(shown, line, way.align, world), spare = Math.max(0, rest);
    const shift = { right: spare, center: Math.floor(spare / 2) }[way.align] ?? 0;
    return {
      line: index, isSoft, gaps, text: shown.map(({ c }) => c).join(''), x: (index ? way.rest : way.first).indent + shift,
      width: natural + sum(gaps) - sum(shown.filter(({ c }) => c === SPACE).map(({ font }) => world.fonts[font].space)),
      height: Math.max(...(shown.length ? shown : [{ font: way.home }]).map(({ font }) => world.fonts[font].lead)),
      notes: [...new Set(shown.map(({ note }) => note).filter(Boolean))],
    };
  });
}

const room = (width) => Math.max(1, width);

// 7.3: the widths of the columns.
export function columnWidths({ cols, gap = 0 }, width) {
  const left = Math.max(0, width - gap * (cols.length - 1) - sum(cols.map((col) => col.width ?? 0))), all = sum(cols.map(({ share = 0 }) => share));
  const widths = cols.map((col) => col.width ?? Math.floor((left * col.share) / all));
  let over = all ? left - sum(widths.filter((_, index) => cols[index].share)) : 0;
  return widths.map((own, index) => Math.max(1, cols[index].share && over-- > 0 ? own + 1 : own));
}

// 7.2: where the cells of a table go, or null when they do not fill it exactly.
export function tile({ cols, rows, head = 0 }) {
  const taken = rows.map(() => cols.map(() => false)), cells = [];
  for (const [row, { cells: list }] of rows.entries()) {
    for (const [index, cell] of list.entries()) {
      const { span = 1, down = 1 } = cell, col = taken[row].indexOf(false), end = row < head ? head : rows.length;
      if (col < 0 || col + span > cols.length || row + down > end) return null;
      for (let r = row; r < row + down; r += 1) {
        for (let c = col; c < col + span; c += 1) {
          if (taken[r][c]) return null;
          taken[r][c] = true;
        }
      }
      cells.push({ row, col, span, down, index, cell });
    }
  }
  return taken.flat().every(Boolean) ? cells : null;
}

// 7.4: rows from `from` to before `to`, put down from `y` on.
function putRows(cells, from, to, y, { gap = 0, pad = 0 }) {
  const own = cells.filter(({ row }) => row >= from && row < to), need = ({ lines }) => sum(lines.map(({ height }) => height)) + 2 * pad;
  const heights = Array.from({ length: to - from }, (_, index) => Math.max(0, ...own.filter(({ row, down }) => row === from + index && down === 1).map(need)));
  for (const cell of own.filter(({ down }) => down > 1).toSorted((a, b) => a.row + a.down - b.row - b.down)) {
    const top = cell.row - from, last = top + cell.down - 1;
    heights[last] += Math.max(0, need(cell) - sum(heights.slice(top, last + 1)) - gap * (cell.down - 1));
  }
  const items = own.toSorted((a, b) => a.row - b.row || a.col - b.col).flatMap(({ row, col, lines }) => {
    const top = y + sum(heights.slice(0, row - from)) + gap * (row - from) + pad;
    return lines.map((line, index) => ({ ...line, row, col, y: top + sum(lines.slice(0, index).map(({ height }) => height)) }));
  });
  return { items, bottom: y + sum(heights) + gap * (to - from - 1) };
}

// 7.5, 7.9: a table as units; each knows its rows, its row's piece and its notes.
function tableOf(block, world) {
  const { page } = world, { gap = 0, pad = 0, head = 0, rows, font = page.font } = block, widths = columnWidths(block, page.width);
  const cells = tile(block).map(({ cell, ...place }) => {
    const { runs, font: home = font, align = 'left' } = cell, { col, span } = place, left = sum(widths.slice(0, col)) + gap * col + pad;
    const inner = { indent: 0, room: room(sum(widths.slice(col, col + span)) + gap * (span - 1) - 2 * pad) };
    return { ...place, lines: linesOf(spell(runs, home, world), { home, first: inner, rest: inner, align }, world).map((line) => ({ ...line, x: left + line.x })) };
  });
  const notesIn = (list, piece) => list.flatMap(({ lines }) => (piece === null ? lines : lines.slice(piece, piece + 1)).flatMap(({ notes }) => notes));
  const units = [];
  for (let from = head, to; from < rows.length; from = to) {
    for (to = from + 1; cells.some(({ row, down }) => row < to && row >= from && row + down > to);) to += 1;
    const own = cells.filter(({ row }) => row >= from && row < to), count = to - from > 1 ? 1 : Math.max(...own.map(({ lines }) => lines.length));
    for (let piece = 0; piece < count; piece += 1) units.push({ block, cells, from, to, piece: to - from > 1 ? null : piece, notes: notesIn(own, to - from > 1 ? null : piece) });
  }
  units[0].notes.unshift(...notesIn(cells.filter(({ row }) => row < head), null));
  return units;
}

// 5.1: the whole document as units, and its notes as lines.
function unitsOf(world) {
  const { page, blocks } = world;
  const units = blocks.flatMap((block) => {
    if (block.kind === 'table') return tableOf(block, world).map((unit, index, all) => ({ ...unit, index, count: all.length }));
    const { runs, kind, font: home = page.font, align = kind === 'para' ? 'justify' : 'left', left = 0, right = 0, first = 0 } = block;
    const before = world.numbers.has(block.id) ? `${world.numbers.get(block.id)} ` : '', width = page.width - left - right;
    const way = { home, align, first: { indent: left + first, room: room(width - first) }, rest: { indent: left, room: room(width) } };
    return linesOf(spell(runs, home, world, before), way, world).map((line, index, all) => ({ block, line, notes: line.notes, index, count: all.length }));
  });
  const { font, noteFont: home = font, noteIndent: indent = 0, noteAlign: align = 'left', width } = page;
  const way = { home, align, first: { indent: 0, room: width }, rest: { indent, room: room(width - indent) } };
  const notes = world.notes.map((runs, index) => linesOf(spell(runs, home, world, `[${index + 1}] `), way, world).map((line) => ({ ...line, note: index + 1 })));
  return { units, notes };
}

// 5.2, 7.4, 7.7, 7.8: some units in a row as a page shows them from its top.
function put(units, { height }) {
  const items = [];
  let y = 0;
  for (let at = 0, to; at < units.length; at = to) {
    const { block, index, cells } = units[at], isFirst = at === 0;
    for (to = at; units[to]?.block === block;) to += 1;
    if (!isFirst) y += Math.max(units[at - 1].block.after ?? 0, block.before ?? 0);
    const add = (placed) => { items.push(...placed.items.map((item) => ({ ...item, block: block.id }))); y = placed.bottom; };
    if (block.kind !== 'table') {
      for (const { line } of units.slice(at, to)) add({ items: [{ ...line, row: null, col: null, y }], bottom: y + line.height });
      continue;
    }
    const { head = 0, gap = 0 } = block, top = head ? putRows(cells, 0, head, y, block) : null;
    if (top && (index === 0 || 2 * (top.bottom - y) <= height)) add({ ...top, bottom: top.bottom + gap });
    units.slice(at, to).forEach(({ from, to: end, piece }, nth, all) => {
      if (all[nth - 1]?.from === from) return;
      const pieces = all.filter((unit) => unit.from === from).length, isWhole = piece === null;
      if (nth) y += gap;
      add(putRows(isWhole ? cells : cells.map((cell) => ({ ...cell, lines: cell.lines.slice(piece, piece + pieces) })), from, end, y, block));
    });
  }
  return { items, bottom: y };
}

// 5.4, 7.6: whether a page may end before unit `at`.
function isLegal(units, at) {
  if (at === units.length) return true;
  const last = units[at - 1], next = units[at], { block } = last;
  if (next.block !== block) return Boolean(next.block.newPage) || (block.kind !== 'head' && !block.keepNext);
  if (block.keep || block.kind === 'head') return false;
  if (block.kind === 'table') return next.from !== last.from;
  return next.index >= (block.orphans ?? 2) && next.count - next.index >= (block.widows ?? 2) && !last.line.isSoft;
}

const shownLine = ({ line, x, y, width, height, text, gaps }) => ({ line, x, y, width, height, text, gaps });

// Chapters 5 and 6: page after page, every possible end tried out.
export function layoutOf({ page, fonts, blocks }) {
  const world = { page, fonts, blocks, numbers: headNumbers(blocks), notes: [] }, { units, notes } = unitsOf(world), { height, noteGap = 0 } = page;
  const area = (lines) => (lines.length ? noteGap + sum(lines.map((line) => line.height)) : 0);
  const pages = [];
  let at = 0, carried = [];
  const show = (body, shown) => {
    let y = Math.max(noteGap, height - area(shown) + noteGap);
    pages.push({
      number: pages.length + 1,
      body: body.map(({ block, row, col, ...line }) => ({ block, row, col, ...shownLine(line) })),
      notes: shown.map((line) => { y += line.height; return { note: line.note, ...shownLine({ ...line, y: y - line.height }) }; }),
    });
  };
  const most = (lines, least, used) => {
    let count = least;
    while (count < lines.length && used + area(lines.slice(0, count + 1)) <= height) count += 1;
    return count;
  };
  const notesOf = (end) => units.slice(at, end).flatMap((unit) => unit.notes).toSorted((a, b) => a - b);
  const asked = (end) => {
    const own = notesOf(end).map((number) => notes[number - 1]);
    return { lines: [...carried, ...own.flat()], least: carried.length + sum(own.map(({ length }) => length)) - (own.length ? own.at(-1).length - 1 : 0) };
  };
  while (at < units.length || carried.length) {
    const forced = units.findIndex(({ block, index }, each) => each > at && index === 0 && block.newPage), limit = forced < 0 ? units.length : forced, fitting = [];
    for (let end = at + 1, bottom = 0; end <= limit && bottom <= height; end += 1) {
      const { lines, least } = asked(end);
      ({ bottom } = put(units.slice(at, end), page));
      if (bottom + area(lines.slice(0, least)) <= height) fitting.push(end);
    }
    const legal = fitting.findLast((end) => isLegal(units, end));
    if (carried.length && legal === undefined) {
      const count = most(carried, 1, 0);
      show([], carried.slice(0, count));
      carried = carried.slice(count);
      continue;
    }
    const end = legal ?? fitting.at(-1) ?? at + 1, { lines, least } = asked(end), { items, bottom } = put(units.slice(at, end), page);
    const count = most(lines, fitting.length ? least : 0, bottom);
    show(items, lines.slice(0, count));
    carried = lines.slice(count);
    at = end;
  }
  return { pages };
}

// 9.4: one step on a plain document, without checks.
export function applied(doc, step) {
  const { page, fonts, blocks } = structuredClone(doc), { op, id, before, block, ...more } = structuredClone(step), place = (name) => blocks.findIndex((one) => one.id === name);
  const own = blocks[place(id)], put = (one) => blocks.splice(before === null ? blocks.length : place(before), 0, one);
  if (op === 'page') return { page: more.page, fonts, blocks };
  if (op === 'font') return { page, fonts: { ...fonts, [more.name]: more.font }, blocks };
  if (op === 'insert') put(block);
  if (op === 'remove') blocks.splice(place(id), 1);
  if (op === 'move') put(...blocks.splice(place(id), 1));
  if (op === 'replace') blocks[place(id)] = block;
  if (op === 'cell') own.rows[more.row].cells[more.cell].runs = more.runs;
  if (op === 'rows') own.rows.splice(more.at, more.remove, ...more.insert);
  if (op === 'splice') {
    const run = own.runs[more.run];
    run.text = run.text.slice(0, more.at) + more.insert + run.text.slice(more.at + more.remove);
  }
  return { page, fonts, blocks };
}

// 9.2: the numbers of the pages that are not as they were.
export const changedPages = (before, after) => after.pages.filter((page, index) => JSON.stringify(page) !== JSON.stringify(before.pages[index])).map(({ number }) => number);
