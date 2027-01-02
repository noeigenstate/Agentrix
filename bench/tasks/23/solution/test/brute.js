// A slow second reading of the rules for small documents: it tries every way to break a paragraph and, for each page,
// every place to end it, and measures each try from nothing. It shares no code with the engine and expects valid input.
const visible = (char) => char !== undefined && ![' ', '\n', '\u00ad'].includes(char.ch);
const total = (items, pick) => items.reduce((sum, item) => sum + pick(item), 0);

function letters(runs, font, facts, prefix) {
  const out = [...prefix].map((ch) => ({ ch, font }));
  for (const run of runs) {
    const own = run.font ?? font;
    if (run.note) {
      const note = facts.addNote(run.note);
      [...`[${note.number}]`].forEach((ch, at) => out.push({ ch, font: own, mark: at === 0 ? note : null }));
    } else out.push(...[...(run.text ?? facts.heads[run.ref])].map((ch) => ({ ch, font: own })));
  }
  const kept = out.filter(({ ch }, at) => ch !== '\u00ad' || (visible(out[at - 1]) && visible(out[at + 1]) && !out[at + 1].mark));
  const single = kept.filter(({ ch }, at) => ch !== ' ' || kept[at - 1]?.ch !== ' ');
  return single.filter(({ ch }, at) => ch !== ' ' || ![undefined, '\n'].includes(single[at - 1]?.ch) && ![undefined, '\n'].includes(single[at + 1]?.ch));
}

const widthOf = ({ ch, font }, fonts) => (ch === ' ' ? fonts[font].space : fonts[font].widths?.[ch] ?? fonts[font].other);

// How the text may be cut after character `at`: null, or what the line above keeps and gains.
function cutAfter(chars, at) {
  const { ch, font } = chars[at];
  if (ch === '\n') return { must: true };
  if (ch === ' ') return {};
  if (ch === '\u00ad') return { hyphen: { ch: '-', font } };
  const next = chars[at + 1];
  return ch === '-' && visible(chars[at - 1]) && visible(next) && next.ch !== '-' && !next.mark ? { keeps: true } : null;
}

function everyBreaking(chars, from = 0) {
  const all = [];
  for (let at = from; at < chars.length; at += 1) {
    const cut = cutAfter(chars, at);
    if (!cut) continue;
    const content = chars.slice(from, cut.keeps ? at + 1 : at);
    const line = { chars: cut.hyphen ? [...content, cut.hyphen] : content, soft: Boolean(cut.hyphen), final: Boolean(cut.must), end: at + 1 };
    for (const rest of everyBreaking(chars, at + 1)) all.push([line, ...rest]);
    if (cut.must) return all;
  }
  return [...all, [{ chars: chars.slice(from), soft: false, final: true, end: chars.length + 1 }]];
}

const shownOf = (line) => line.chars.filter(({ ch }) => ch !== '\u00ad');

function measureLine(line, room, justify, fonts) {
  const shown = shownOf(line);
  const spare = room - total(shown, (char) => widthOf(char, fonts));
  const give = justify ? total(shown.filter(({ ch }) => ch === ' '), ({ font }) => fonts[font].shrink) : 0;
  const inner = line.chars.slice(0, line.soft ? -1 : undefined);
  // A dash that ends the line has nothing after it here, so only cuts inside the line are found.
  return { shown, spare, over: -spare > give, divisible: inner.some((_, at) => cutAfter(inner, at)) };
}

// The price of one breaking, or null when a rule forbids it.
function priceOf(lines, shape, page, fonts) {
  let price = 0;
  let before = null;
  for (const [at, line] of lines.entries()) {
    const room = at ? shape.rest : shape.first;
    const { spare, over, divisible } = measureLine(line, room, shape.align === 'justify', fonts);
    if (over && divisible) return null;
    if (over) price += 1e10;
    else if (spare < 0) price += 9 * spare ** 2;
    else if (!line.final) price += spare ** 2;
    if (line.soft) price += page.hyphenCost ?? 1000;
    if (line.soft && before?.soft) price += page.hyphenCost ?? 1000;
    const now = { soft: line.soft, tight: spare < 0, loose: !line.final && 4 * spare > room };
    if (before && ((before.tight && now.loose) || (before.loose && now.tight))) price += page.clashCost ?? 1000;
    before = now;
  }
  return price;
}

function isBetter(one, other) {
  if (!other || one.price !== other.price) return !other || one.price < other.price;
  if (one.lines.length !== other.lines.length) return one.lines.length < other.lines.length;
  const at = one.lines.findIndex((line, index) => line.end !== other.lines[index].end);
  return at >= 0 && one.lines[at].end > other.lines[at].end;
}

function setLines(chars, shape, page, fonts) {
  let best = null;
  for (const lines of everyBreaking(chars)) {
    const price = priceOf(lines, shape, page, fonts);
    const candidate = { price, lines };
    if (price !== null && isBetter(candidate, best)) best = candidate;
  }
  return best.lines.map((line, at) => {
    const { shown, spare, over } = measureLine(line, at ? shape.rest : shape.first, shape.align === 'justify', fonts);
    const spaces = shown.filter(({ ch }) => ch === ' ');
    const gaps = spaces.map(({ font }) => fonts[font].space);
    if (shape.align === 'justify' && gaps.length && !over && (spare < 0 || !line.final)) {
      const step = Math.sign(spare);
      for (let left = Math.abs(spare), turn = 0; left > 0; turn += 1) {
        const space = turn % gaps.length;
        const { space: natural, shrink } = fonts[spaces[space].font];
        if (step < 0 && natural - gaps[space] === shrink) continue;
        gaps[space] += step;
        left -= 1;
      }
    }
    const move = spare > 0 ? { right: spare, center: Math.floor(spare / 2) }[shape.align] ?? 0 : 0;
    return {
      x: (at ? shape.restLeft : shape.firstLeft) + move, line: at, text: shown.map(({ ch }) => ch).join(''), gaps, soft: line.soft,
      width: total(shown.filter(({ ch }) => ch !== ' '), (char) => widthOf(char, fonts)) + total(gaps, (gap) => gap),
      height: shown.length ? Math.max(...shown.map(({ font }) => fonts[font].lead)) : fonts[shape.font].lead,
      notes: line.chars.flatMap(({ mark }) => mark ?? []),
    };
  });
}

function headNumbers(blocks) {
  const numbers = {};
  blocks.forEach((block, at) => {
    if (block.kind !== 'head' || block.numbered === false) return;
    const above = blocks.slice(0, at + 1).filter((other) => other.kind === 'head' && other.numbered !== false);
    const parts = [];
    for (let level = 1; level <= block.level; level += 1) {
      const reset = above.findLastIndex((other) => other.level < level);
      parts.push(above.slice(reset + 1).filter((other) => other.level === level).length);
    }
    numbers[block.id] = parts.join('.');
  });
  return numbers;
}

function gridOf(block, page, set) {
  const gap = block.gap ?? 0;
  const pad = block.pad ?? 0;
  const shares = total(block.cols, (col) => col.share ?? 0);
  const rest = Math.max(0, page.width - total(block.cols, (col) => col.width ?? 0) - gap * (block.cols.length - 1));
  const widths = block.cols.map((col) => col.width ?? Math.floor((rest * col.share) / shares));
  const shared = block.cols.flatMap((col, at) => (col.share ? [at] : []));
  const over = shared.length ? rest - total(shared, (at) => widths[at]) : 0;
  shared.slice(0, over).forEach((at) => { widths[at] += 1; });
  const sizes = widths.map((width) => Math.max(1, width));
  const taken = new Set();
  const cells = block.rows.flatMap((row, r) => row.cells.map((cell) => {
    const col = sizes.findIndex((_, c) => !taken.has(`${r},${c}`));
    const { span = 1, down = 1 } = cell;
    for (let y = r; y < r + down; y += 1) for (let x = col; x < col + span; x += 1) taken.add(`${y},${x}`);
    const width = total(sizes.slice(col, col + span), (size) => size) + gap * (span - 1) - 2 * pad;
    const x = total(sizes.slice(0, col), (size) => size + gap) + pad;
    return { row: r, col, down, x, lines: set(cell, { align: cell.align ?? 'left', font: cell.font ?? block.font ?? page.font, width }) };
  }));
  const need = (cell) => total(cell.lines, (line) => line.height) + 2 * pad;
  const heights = [];
  block.rows.forEach((_, r) => {
    heights.push(Math.max(0, ...cells.filter((cell) => cell.row === r && cell.down === 1).map(need)));
    for (const cell of cells.filter(({ row, down }) => down > 1 && row + down - 1 === r)) {
      heights[r] += Math.max(0, need(cell) - total(heights.slice(cell.row), (height) => height) - gap * (cell.down - 1));
    }
  });
  const joined = (r) => cells.some((cell) => cell.row < r && cell.row + cell.down > r);
  return { block, gap, pad, cells, heights, joined, head: block.head ?? 0 };
}

// Units carry what the page rules ask about them. A table unit is {rows, k}; k is null for rows that stay together.
function unitsOf(blocks, page, fonts, facts) {
  const units = [];
  blocks.forEach((block, index) => {
    const font = block.font ?? page.font;
    const common = { block, index };
    const first = units.length;
    const set = (holder, { align, font: own, width, left = 0, indent = 0, prefix = '' }) => setLines(letters(holder.runs, own, facts, prefix), {
      align, font: own, first: Math.max(1, width - indent), rest: Math.max(1, width), firstLeft: left + indent, restLeft: left,
    }, page, fonts);
    if (block.kind === 'table') {
      const grid = gridOf(block, page, set);
      for (let r = grid.head; r < block.rows.length;) {
        let end = r + 1;
        while (end < block.rows.length && grid.joined(end)) end += 1;
        const inside = grid.cells.filter(({ row }) => row >= r && row < end);
        const count = end - r > 1 ? 1 : Math.max(...inside.map(({ lines }) => lines.length));
        for (let k = 0; k < count; k += 1) {
          const notes = inside.flatMap(({ lines }) => (end - r > 1 ? lines : lines.slice(k, k + 1))).flatMap((line) => line.notes);
          units.push({ ...common, grid, rows: [r, end], k: end - r > 1 ? null : k, notes, legal: !block.keep && k === count - 1 });
        }
        r = end;
      }
      units[first].notes.push(...grid.cells.filter(({ row }) => row < grid.head).flatMap(({ lines }) => lines.flatMap((line) => line.notes)));
    } else {
      const isHead = block.kind === 'head';
      const { left = 0, right = 0, orphans = 2, widows = 2 } = block;
      const prefix = facts.heads[block.id] ? `${facts.heads[block.id]} ` : '';
      const lines = set(block, { align: block.align ?? (isHead ? 'left' : 'justify'), font, width: page.width - left - right, left, indent: block.first ?? 0, prefix });
      lines.forEach((line, at) => units.push({
        ...common, line, notes: line.notes,
        legal: !isHead && !block.keep && at + 1 >= orphans && lines.length - at - 1 >= widows && !line.soft,
      }));
    }
    units[first].opens = true;
    units.at(-1).legal = index === blocks.length - 1 || Boolean(blocks[index + 1].newPage) || !(block.kind === 'head' || block.keepNext);
  });
  return units;
}

const entry = (place, { line, width, height, text, gaps }, x, y) => ({ ...place, line, x, y, width, height, text, gaps });

function drawRows(grid, first, end, y, body) {
  for (let r = first; r < end; r += 1) {
    const top = y + total(grid.heights.slice(first, r), (height) => height + grid.gap);
    for (const { row, col, x, lines } of grid.cells.filter((cell) => cell.row === r)) {
      lines.forEach((line, at) => body.push(entry({ block: grid.block.id, row, col }, line, x + line.x, top + grid.pad + total(lines.slice(0, at), ({ height }) => height))));
    }
  }
  return total(grid.heights.slice(first, end), (height) => height + grid.gap) - grid.gap;
}

// Draws units one after another from the top of a page and says how high they stand.
function drawBody(units, page) {
  const body = [];
  let y = 0;
  for (let at = 0; at < units.length; at += 1) {
    const unit = units[at];
    const before = units[at - 1];
    const isNew = before?.index !== unit.index;
    if (before && isNew) y += Math.max(before.block.after ?? 0, unit.block.before ?? 0);
    if (unit.line) {
      body.push(entry({ block: unit.block.id, row: null, col: null }, unit.line, unit.line.x, y));
      y += unit.line.height;
      continue;
    }
    const { grid, rows: [first, end] } = unit;
    if (!isNew) y += grid.gap;
    else if (grid.head) {
      const height = total(grid.heights.slice(0, grid.head), (value) => value + grid.gap) - grid.gap;
      if (unit.opens || 2 * height <= page.height) y += drawRows(grid, 0, grid.head, y, body) + grid.gap;
    }
    if (unit.k === null) {
      y += drawRows(grid, first, end, y, body);
      continue;
    }
    let last = at;
    while (units[last + 1]?.index === unit.index && units[last + 1].rows[0] === first) last += 1;
    const heights = grid.cells.filter(({ row }) => row === first).map(({ row, col, x, lines }) => {
      let top = y + grid.pad;
      for (const line of lines.slice(unit.k, units[last].k + 1)) {
        body.push(entry({ block: unit.block.id, row, col }, line, x + line.x, top));
        top += line.height;
      }
      return top + grid.pad - y;
    });
    y += Math.max(...heights);
    at = last;
  }
  return { body, height: y };
}

export function bruteLayout({ page, fonts, blocks }) {
  const notes = [];
  const facts = {
    heads: headNumbers(blocks),
    addNote(runs) {
      const note = { number: notes.length + 1 };
      notes.push(note);
      const font = page.noteFont ?? page.font;
      const indent = page.noteIndent ?? 0;
      note.lines = setLines(letters(runs, font, facts, `[${note.number}] `), {
        align: page.noteAlign ?? 'left', font, first: page.width, rest: Math.max(1, page.width - indent), firstLeft: 0, restLeft: indent,
      }, page, fonts).map((line) => ({ ...line, note: note.number }));
      return note;
    },
  };
  const units = unitsOf(blocks, page, fonts, facts);
  const noteGap = page.noteGap ?? 0;
  const areaOf = (lines) => (lines.length ? noteGap + total(lines, ({ height }) => height) : 0);
  const pages = [];
  let start = 0;
  let carried = [];
  while (start < units.length || carried.length) {
    const limit = units.findIndex((unit, at) => at > start && unit.opens && unit.block.newPage);
    const ends = [];
    for (let end = start + 1; end <= (limit < 0 ? units.length : limit); end += 1) ends.unshift(end);
    const own = (end) => units.slice(start, end).flatMap((unit) => unit.notes).sort((a, b) => a.number - b.number);
    const fits = (end) => {
      const fresh = own(end);
      const least = [...carried, ...fresh.slice(0, -1).flatMap(({ lines }) => lines), ...fresh.slice(-1).map(({ lines }) => lines[0])];
      return drawBody(units.slice(start, end), page).height + areaOf(least) <= page.height;
    };
    let end = ends.find((at) => units[at - 1].legal && fits(at));
    if (!end && carried.length) end = start;
    end ??= ends.find(fits) ?? start + 1;
    const { body, height } = drawBody(units.slice(start, end), page);
    const waiting = [...carried, ...own(end).flatMap(({ lines }) => lines)];
    let count = waiting.length;
    while (count > 0 && height + areaOf(waiting.slice(0, count)) > page.height) count -= 1;
    if (end === start) count = Math.max(1, count);
    const shown = waiting.slice(0, count);
    const top = Math.max(noteGap, page.height - total(shown, (line) => line.height));
    pages.push({
      number: pages.length + 1, body,
      notes: shown.map((line, at) => entry({ note: line.note }, line, line.x, top + total(shown.slice(0, at), (above) => above.height))),
    });
    start = end;
    carried = waiting.slice(count);
  }
  return { pages };
}
