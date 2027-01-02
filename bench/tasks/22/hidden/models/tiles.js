import { guarded, refuse, sorted, total } from './shared.js';

const shares = (a, sizeA, b, sizeB) => a < b + sizeB && b < a + sizeA;
const overlap = (a, b) => shares(a.x, a.w, b.x, b.w) && shares(a.y, a.h, b.y, b.h);
const reading = (tiles) => sorted(tiles, ({ x, y, id }) => [y, x, id]);

export function createTiles({ columns }) {
  const s = { board: { columns, tiles: [] }, past: [], future: [] };
  const find = (id) => s.board.tiles.find((tile) => tile.id === id) ?? refuse('NOT_FOUND');
  const free = (id) => (find(id).pinned ? refuse('STATE') : find(id));
  const inside = ({ x, w }) => x + w <= s.board.columns || refuse('WIDE');
  const height = () => Math.max(0, ...s.board.tiles.map(({ y, h }) => y + h));

  function firstPlace(size, others) {
    for (let y = 0; ; y += 1) {
      for (let x = 0; x + size.w <= s.board.columns; x += 1) if (!others.some((other) => overlap({ ...size, x, y }, other))) return { x, y };
    }
  }
  function settle(moved) {
    const placed = s.board.tiles.filter(({ pinned }) => pinned);
    for (const tile of sorted(s.board.tiles.filter(({ pinned }) => !pinned), ({ id, x, y }) => [y, moved.includes(id) ? 0 : 1, x, id])) {
      tile.y = 0;
      while (placed.some((other) => overlap(tile, other))) tile.y += 1;
      placed.push(tile);
    }
  }
  // One change: what it does, then settling with the named tiles first, then a note of it if anything is different.
  function change(work, moved = []) {
    const before = structuredClone(s.board), text = () => JSON.stringify([s.board.columns, reading(s.board.tiles)]), was = text();
    work();
    settle(moved);
    if (text() === was) return {};
    s.past = [...s.past, before].slice(-100);
    s.future = [];
    return {};
  }
  const step = (from, to) => () => {
    if (!s[from].length) refuse('STATE');
    s[to].push(s.board);
    s.board = s[from].pop();
    return {};
  };

  return guarded(s, {
    add({ id, w, h, x, y, pinned = false, title = '' }) {
      if (s.board.tiles.some((tile) => tile.id === id)) refuse('EXISTS');
      inside({ x: x ?? 0, w });
      const tile = { id, x, y, w, h, pinned, title };
      if (x === undefined) Object.assign(tile, firstPlace(tile, s.board.tiles));
      if (pinned && s.board.tiles.some((other) => other.pinned && overlap(tile, other))) refuse('TAKEN');
      return change(() => s.board.tiles.push(tile), [id]);
    },
    remove({ id }) {
      find(id);
      return change(() => { s.board.tiles = s.board.tiles.filter((tile) => tile.id !== id); });
    },
    move({ id, x, y }) {
      inside({ ...free(id), x });
      return change(() => Object.assign(find(id), { x, y }), [id]);
    },
    resize({ id, w, h }) {
      inside({ ...free(id), w });
      return change(() => Object.assign(find(id), { w, h }), [id]);
    },
    swap({ first, second }) {
      [first, second].forEach(find);
      const [a, b] = [first, second].map((id) => ({ ...free(id) }));
      inside({ x: a.x, w: b.w });
      inside({ x: b.x, w: a.w });
      return change(() => {
        Object.assign(find(first), { x: b.x, y: b.y });
        Object.assign(find(second), { x: a.x, y: a.y });
      }, [first, second]);
    },
    pin: ({ id, pinned }) => change(() => Object.assign(find(id), { pinned })),
    rename: ({ id, title }) => change(() => Object.assign(find(id), { title })),
    setColumns({ columns: wanted }) {
      if (s.board.tiles.some(({ pinned, x, w }) => pinned && x + w > wanted)) refuse('WIDE');
      return change(() => {
        s.board.columns = wanted;
        for (const tile of s.board.tiles.filter(({ pinned }) => !pinned)) {
          tile.w = Math.min(tile.w, wanted);
          tile.x = Math.min(tile.x, wanted - tile.w);
        }
      });
    },
    pack: () => change(() => {
      const done = s.board.tiles.filter(({ pinned }) => pinned);
      for (const tile of sorted(s.board.tiles.filter(({ pinned }) => !pinned), ({ id, w, h }) => [-w * h, -w, id])) {
        done.push(Object.assign(tile, firstPlace(tile, done)));
      }
    }),
    undo: step('past', 'future'),
    redo: step('future', 'past'),
    tiles: () => reading(s.board.tiles),
    size() {
      const used = total(s.board.tiles.map(({ w, h }) => w * h));
      return { columns: s.board.columns, rows: height(), used, empty: s.board.columns * height() - used };
    },
    find: ({ x, y }) => ({ id: s.board.tiles.find((tile) => overlap(tile, { x, y, w: 1, h: 1 }))?.id ?? null }),
    near({ id }) {
      const own = find(id), beside = (touches) => s.board.tiles.filter(touches).map((tile) => tile.id).sort();
      const rows = (tile) => shares(tile.y, tile.h, own.y, own.h), cols = (tile) => shares(tile.x, tile.w, own.x, own.w);
      return {
        left: beside((tile) => tile.x + tile.w === own.x && rows(tile)), right: beside((tile) => tile.x === own.x + own.w && rows(tile)),
        above: beside((tile) => tile.y + tile.h === own.y && cols(tile)), below: beside((tile) => tile.y === own.y + own.h && cols(tile)),
      };
    },
    screens({ rows }) {
      const found = [];
      for (let from = 0; from < height();) {
        let to = Math.min(from + rows, height());
        if (height() - from > rows) {
          while (to > from && s.board.tiles.some(({ y, h }) => y < to && to < y + h)) to -= 1;
          if (to === from) to = from + rows;
        }
        found.push({ from, to, tiles: reading(s.board.tiles.filter(({ y, h }) => shares(y, h, from, to - from))).map(({ id }) => id) });
        from = to;
      }
      return found;
    },
    render({ wide, high }) {
      const sheet = Array.from({ length: height() * high }, () => Array(s.board.columns * wide).fill(' '));
      for (const { id, x, y, w, h, title } of s.board.tiles) {
        const [left, top, right, bottom] = [x * wide, y * high, (x + w) * wide - 1, (y + h) * high - 1], width = right - left - 1;
        for (let row = top; row <= bottom; row += 1) {
          for (let column = left; column <= right; column += 1) {
            const side = column === left || column === right, edge = row === top || row === bottom;
            sheet[row][column] = side && edge ? '+' : side ? '|' : edge ? '-' : ' ';
          }
        }
        const letters = [...(title || id)], shown = letters.length > width ? [...letters.slice(0, width - 1), '…'] : letters;
        if (bottom - top > 1) shown.forEach((letter, index) => { sheet[top + 1][left + 1 + index] = letter; });
      }
      return sheet.map((row) => row.join('').trimEnd());
    },
  });
}
