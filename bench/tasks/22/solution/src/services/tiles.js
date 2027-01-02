// The board's layout: tiles on a grid of columns. Loose tiles always sink upwards; pinned ones stay where they are.
import { BoardError } from '../errors.js';
import { flag, id, int, invalid, optional, take, text } from '../input.js';
import { sortBy } from '../sort.js';

const UNDO_STEPS = 100;
const columnCount = int(1, 24), width = int(1, 24), height = int(1, 20), column = int(0, 23), row = int(0, 9999);
const shortText = text(0, 40);
const title = (value) => (/[\u0000-\u001f\u007f]/.test(shortText(value)) ? invalid('a title is one line') : value);

const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const shared = (from, length, otherFrom, otherLength) => Math.min(from + length, otherFrom + otherLength) > Math.max(from, otherFrom);
const inReadingOrder = (tiles) => sortBy(tiles, (tile) => tile.y, (tile) => tile.x, (tile) => tile.id);
const heightOf = (tiles) => Math.max(0, ...tiles.map((tile) => tile.y + tile.h));

export function createTiles(options) {
  let state = { columns: take(options, { columns: columnCount }).columns, tiles: new Map() };
  const past = [], future = [];
  const all = () => [...state.tiles.values()];

  function tileOf(key) {
    const tile = state.tiles.get(key);
    if (!tile) throw new BoardError('NOT_FOUND', `no tile ${key}`);
    return tile;
  }

  function looseTile(key) {
    const tile = tileOf(key);
    if (tile.pinned) throw new BoardError('STATE', `${key} is pinned`);
    return tile;
  }

  function mustFit({ id: key, x, w }) {
    if (x + w > state.columns) throw new BoardError('WIDE', `${key} is too wide there`);
  }

  // The loose tiles take the highest free place in their own columns, one after the other; `moved` ones go first in their row.
  function settle(moved) {
    const placed = all().filter((tile) => tile.pinned);
    const loose = sortBy(all().filter((tile) => !tile.pinned), (tile) => tile.y, (tile) => Number(!moved.includes(tile.id)), (tile) => tile.x, (tile) => tile.id);
    for (const tile of loose) {
      tile.y = 0;
      while (placed.some((other) => overlap(tile, other))) tile.y += 1;
      placed.push(tile);
    }
  }

  // The first place in reading order where the tile covers nothing.
  function firstFree(tile, others) {
    for (let y = 0; ; y += 1) {
      for (let x = 0; x + tile.w <= state.columns; x += 1) if (!others.some((other) => overlap({ ...tile, x, y }, other))) return { x, y };
    }
  }

  const picture = ({ columns, tiles }) => JSON.stringify([columns, sortBy(tiles, ([key]) => key)]);

  // Runs a change; `work` returns the ids that were moved. A refused one leaves no trace, one without effect is not remembered.
  function change(work) {
    const before = structuredClone(state);
    try {
      settle(work() ?? []);
    } catch (error) {
      state = before;
      throw error;
    }
    if (picture(before) === picture(state)) return {};
    past.push(before);
    if (past.length > UNDO_STEPS) past.shift();
    future.length = 0;
    return {};
  }

  function travel(from, to) {
    if (from.length === 0) throw new BoardError('STATE', 'nothing to go back to');
    to.push(state);
    state = from.pop();
    return {};
  }

  // The lowest line in (start, start + rows] that cuts no tile, or the full height when every line does.
  function cutAfter(start, rows, tiles) {
    for (let line = start + rows; line > start; line -= 1) if (!tiles.some((tile) => tile.y < line && line < tile.y + tile.h)) return line;
    return start + rows;
  }

  function draw(canvas, tile, wide, high) {
    const left = tile.x * wide, top = tile.y * high, right = left + tile.w * wide - 1, bottom = top + tile.h * high - 1;
    for (let at = left; at <= right; at += 1) canvas[top][at] = canvas[bottom][at] = '-';
    for (let line = top; line <= bottom; line += 1) canvas[line][left] = canvas[line][right] = line === top || line === bottom ? '+' : '|';
    if (bottom - top < 2) return;
    const letters = Array.from(tile.title || tile.id), room = right - left - 1;
    const shown = letters.length > room ? [...letters.slice(0, room - 1), '…'] : letters;
    shown.forEach((letter, index) => { canvas[top + 1][left + 1 + index] = letter; });
  }

  return {
    add(input) {
      const given = take(input, {
        id, w: width, h: height, x: optional(column), y: optional(row), pinned: optional(flag, false), title: optional(title, ''),
      });
      const isPlaced = given.x !== undefined;
      if (isPlaced !== (given.y !== undefined) || (given.pinned && !isPlaced)) invalid('x and y belong together, and a pinned tile needs them');
      if (state.tiles.has(given.id)) throw new BoardError('EXISTS');
      return change(() => {
        mustFit({ ...given, x: given.x ?? 0 });
        const tile = isPlaced ? given : { ...given, ...firstFree(given, all()) };
        if (tile.pinned && all().some((other) => other.pinned && overlap(tile, other))) throw new BoardError('TAKEN', 'a pinned tile is there');
        state.tiles.set(tile.id, tile);
        return [tile.id];
      });
    },

    remove(input) {
      const key = take(input, { id }).id;
      tileOf(key);
      return change(() => { state.tiles.delete(key); });
    },

    move(input) {
      const { id: key, x, y } = take(input, { id, x: column, y: row });
      return change(() => {
        mustFit(Object.assign(looseTile(key), { x, y }));
        return [key];
      });
    },

    resize(input) {
      const { id: key, w, h } = take(input, { id, w: width, h: height });
      return change(() => {
        mustFit(Object.assign(looseTile(key), { w, h }));
        return [key];
      });
    },

    swap(input) {
      const { first, second } = take(input, { first: id, second: id });
      if (first === second) invalid('two different tiles');
      return change(() => {
        tileOf(first);
        tileOf(second);
        const [a, b] = [looseTile(first), looseTile(second)], { x, y } = a;
        Object.assign(a, { x: b.x, y: b.y });
        Object.assign(b, { x, y });
        [a, b].forEach(mustFit);
        return [first, second];
      });
    },

    pin(input) {
      const { id: key, pinned } = take(input, { id, pinned: flag });
      tileOf(key);
      return change(() => { tileOf(key).pinned = pinned; });
    },

    rename(input) {
      const { id: key, title: name } = take(input, { id, title });
      tileOf(key);
      return change(() => { tileOf(key).title = name; });
    },

    setColumns(input) {
      const { columns } = take(input, { columns: columnCount });
      return change(() => {
        state.columns = columns;
        for (const tile of all()) {
          if (tile.pinned) mustFit(tile);
          else Object.assign(tile, { w: Math.min(tile.w, columns), x: Math.min(tile.x, columns - Math.min(tile.w, columns)) });
        }
      });
    },

    // Lays every loose tile out anew, the largest first.
    pack(input) {
      take(input);
      return change(() => {
        const placed = all().filter((tile) => tile.pinned);
        for (const tile of sortBy(all().filter((one) => !one.pinned), (one) => -one.w * one.h, (one) => -one.w, (one) => one.id)) {
          Object.assign(tile, firstFree(tile, placed));
          placed.push(tile);
        }
      });
    },

    undo(input) {
      take(input);
      return travel(past, future);
    },
    redo(input) {
      take(input);
      return travel(future, past);
    },

    tiles(input) {
      take(input);
      return inReadingOrder(all()).map(({ id: key, x, y, w, h, pinned, title: name }) => ({ id: key, x, y, w, h, pinned, title: name }));
    },

    size(input) {
      take(input);
      const used = all().reduce((sum, { w, h }) => sum + w * h, 0), rows = heightOf(all());
      return { columns: state.columns, rows, used, empty: rows * state.columns - used };
    },

    find(input) {
      const { x, y } = take(input, { x: column, y: row });
      return { id: all().find((tile) => overlap(tile, { x, y, w: 1, h: 1 }))?.id ?? null };
    },

    near(input) {
      const key = take(input, { id }).id, tile = tileOf(key), { x, y, w, h } = tile;
      const beside = (test) => all().filter(test).map((other) => other.id).sort();
      const sameRows = (other) => shared(y, h, other.y, other.h), sameColumns = (other) => shared(x, w, other.x, other.w);
      return {
        left: beside((other) => other.x + other.w === x && sameRows(other)), right: beside((other) => other.x === x + w && sameRows(other)),
        above: beside((other) => other.y + other.h === y && sameColumns(other)), below: beside((other) => other.y === y + h && sameColumns(other)),
      };
    },

    screens(input) {
      const { rows } = take(input, { rows: int(1, 100) }), tiles = inReadingOrder(all()), end = heightOf(tiles), found = [];
      for (let from = 0; from < end;) {
        const to = end - from <= rows ? end : cutAfter(from, rows, tiles), start = from;
        found.push({ from, to, tiles: tiles.filter((tile) => tile.y < to && tile.y + tile.h > start).map((tile) => tile.id) });
        from = to;
      }
      return found;
    },

    render(input) {
      const { wide, high } = take(input, { wide: int(3, 20), high: int(2, 6) });
      const canvas = Array.from({ length: heightOf(all()) * high }, () => Array(state.columns * wide).fill(' '));
      for (const tile of all()) draw(canvas, tile, wide, high);
      return canvas.map((line) => line.join('').trimEnd());
    },
  };
}
