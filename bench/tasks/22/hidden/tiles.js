import assert from 'node:assert/strict';
import { play, refused, service } from './kit.js';
import { createTiles as createModel } from './models/tiles.js';

const point = service('tiles', 'createTiles');
const places = (board) => board.tiles().map(({ id, x, y }) => `${id} ${x},${y}`).join(' | ');
// 'a 2x1' finds its own place, 'a 2x1 0,3' stands there, 'p 2x1 0,3 pin' is pinned.
function put(board, ...texts) {
  for (const text of texts) {
    const [id, size, place, pinned] = text.split(' '), [w, h] = size.split('x').map(Number), [x, y] = place ? place.split(',').map(Number) : [];
    board.add({ id, w, h, ...(place && { x, y }), ...(pinned && { pinned: true }) });
  }
  return board;
}
const at = (id, x, y) => ({ id, x, y }), sized = (id, w, h) => ({ id, w, h });

const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], TITLES = ['', 'Lights', 'a longer title', '🌙 night', ' x'];
const CALLS = {
  add(r) {
    const pinned = r.chance(0.2), placed = pinned || r.chance(0.5);
    return { id: r.pick(IDS), w: r.int(1, 4), h: r.int(1, 3), ...(placed && { x: r.int(0, 4), y: r.int(0, 7) }), ...(pinned && { pinned }), ...(r.chance(0.3) && { title: r.pick(TITLES) }) };
  },
  remove: (r) => ({ id: r.pick(IDS) }),
  move: (r) => ({ id: r.pick(IDS), x: r.int(0, 4), y: r.int(0, 7) }),
  resize: (r) => ({ id: r.pick(IDS), w: r.int(1, 4), h: r.int(1, 3) }),
  swap: (r) => { const [first, second] = r.some(IDS, 2, 2); return { first, second }; },
  pin: (r) => ({ id: r.pick(IDS), pinned: r.chance(0.6) }),
  rename: (r) => ({ id: r.pick(IDS), title: r.pick(TITLES) }),
  setColumns: (r) => ({ columns: r.int(3, 7) }),
  pack: () => ({}), undo: () => ({}), redo: () => ({}),
};
const ASKS = {
  tiles: () => ({}), size: () => ({}),
  find: (r) => ({ x: r.int(0, 6), y: r.int(0, 8) }),
  near: (r) => ({ id: r.pick(IDS) }),
  screens: (r) => ({ rows: r.int(1, 7) }),
  render: (r) => ({ wide: r.int(3, 6), high: r.int(2, 4) }),
};
function story(r, weights, asks) {
  const calls = r.times(5, (nth) => ['add', { ...CALLS.add(r), id: IDS[nth] }]);
  for (let round = 0; round < 30; round += 1) {
    const name = r.weighed(weights);
    calls.push([name, CALLS[name](r)], ...asks.map((ask) => [ask, ASKS[ask](r)]));
  }
  return calls;
}
function tell(create, stories, weights, asks, more) {
  stories((r, note) => {
    const columns = r.int(4, 6);
    play(create({ columns }), createModel({ columns }), story(r, weights, asks), note, more);
  });
}

point('[1.5, 10.1, 10.2, 10.3, 10.4] tiles make room for the one just touched and rise into every gap, pinned ones stand', ({ create, stories }) => {
  const board = put(create({ columns: 4 }), 'a 2x2', 'b 2x1', 'c 2x1');
  board.move(at('c', 0, 0));
  assert.equal(places(board), 'c 0,0 | b 2,0 | a 0,1');
  board.resize(sized('b', 1, 3));
  put(board, 'p 4x1 0,4 pin', 'q 1x1 3,9');
  assert.equal(places(board), 'c 0,0 | b 2,0 | q 3,0 | a 0,1 | p 0,4');
  board.move(at('a', 1, 2));
  assert.equal(places(board), 'c 0,0 | b 2,0 | q 3,0 | p 0,4 | a 1,5');
  put(board, 'n 1x3', 'm 2x1');
  assert.equal(places(board), 'c 0,0 | b 2,0 | q 3,0 | n 0,1 | m 1,3 | p 0,4 | a 1,5');
  board.swap({ first: 'q', second: 'n' });
  assert.equal(places(board), 'c 0,0 | b 2,0 | n 3,0 | q 0,1 | m 1,3 | p 0,4 | a 1,5');
  assert.equal(places(put(create({ columns: 3 }), 'x 1x1', 'y 1x1', 'z 1x1 0,0')), 'z 0,0 | y 1,0 | x 0,1');
  const wide = put(create({ columns: 4 }), 'u 3x1', 'v 1x1', 'w 1x2', 'pin 1x1 3,1 pin');
  refused('WIDE', () => wide.swap({ first: 'u', second: 'v' }), () => wide.move(at('u', 2, 0)), () => put(wide, 'k 5x1'), () => put(wide, 'k 2x1 3,0'), () => put(wide,
    'k 2x1 3,1 pin'), () => wide.resize(sized('v', 2, 1)));
  refused('STATE', () => wide.move(at('pin', 4, 0)), () => wide.resize(sized('pin', 9, 1)), () => wide.swap({ first: 'u', second: 'pin' }));
  refused('TAKEN', () => put(wide, 'k 2x1 2,1 pin'));
  refused('EXISTS', () => put(wide, 'u 5x1'));
  refused('NOT_FOUND', () => wide.swap({ first: 'pin', second: 'none' }));
  assert.equal(places(wide), 'u 0,0 | v 3,0 | w 0,1 | pin 3,1');
  tell(create, stories, { add: 4, move: 4, resize: 3, swap: 3, remove: 1 }, ['tiles']);
});

point('[10.2, 10.5, 10.6, 10.7] pinning, fewer columns and packing all end in the same settling', ({ create, stories }) => {
  const board = put(create({ columns: 6 }), 'a 2x1', 'b 2x1', 'c 2x1', 'd 6x1', 'e 2x1');
  board.pin({ id: 'e', pinned: true });
  board.remove({ id: 'd' });
  assert.equal(places(board), 'a 0,0 | b 2,0 | c 4,0 | e 0,2');
  put(board, 'd 6x1 0,1');
  board.setColumns({ columns: 3 });
  assert.equal(places(board), 'a 0,0 | b 1,1 | e 0,2 | c 1,3 | d 0,4');
  refused('WIDE', () => board.setColumns({ columns: 1 }));
  board.setColumns({ columns: 6 });
  assert.deepEqual([board.tiles().find(({ id }) => id === 'd').w, places(board)], [3, 'a 0,0 | b 1,1 | e 0,2 | c 1,3 | d 0,4']);
  board.pin({ id: 'e', pinned: false });
  assert.equal(places(board), 'a 0,0 | b 1,1 | e 0,2 | c 1,3 | d 0,4');
  const loose = put(create({ columns: 5 }), 'a 1x2', 'b 2x1', 'c 1x1', 'd 2x2', 'e 3x1', 'f 1x3', 'p 1x1 1,0 pin');
  loose.pack();
  assert.equal(places(loose), 'c 0,0 | p 1,0 | d 2,0 | f 4,0 | b 0,1 | e 0,2 | a 3,2');
  tell(create, stories, { add: 4, pin: 4, setColumns: 3, pack: 2, move: 1, remove: 1 }, ['tiles', 'size']);
});

point('[1.3, 1.8, 10.5, 10.8] every real change can be taken back and done again, a hundred deep', ({ create, stories }) => {
  const board = put(create({ columns: 4 }), 'a 2x1', 'b 2x1');
  refused('STATE', () => board.redo());
  board.setColumns({ columns: 3 });
  board.pack();
  assert.equal(places(board), 'a 0,0 | b 0,1');
  board.rename({ id: 'a', title: 'one' });
  board.undo();
  for (const nothing of [() => board.rename({ id: 'a', title: '' }), () => board.move(at('b', 0, 9)), () => board.pin({ id: 'a', pinned: false }),
    () => board.setColumns({ columns: 3 }), () => board.pack(), () => board.resize(sized('a', 2, 1))]) nothing();
  refused('WIDE', () => board.move(at('b', 2, 0)));
  board.redo();
  assert.equal(board.tiles()[0].title, 'one');
  [0, 1, 2].forEach(() => board.undo());
  assert.deepEqual([board.size().columns, places(board)], [4, 'a 0,0 | b 2,0']);
  board.pin({ id: 'b', pinned: true });
  refused('STATE', () => board.redo(), () => board.move(at('b', 0, 0)));
  for (let nth = 0; nth <= 100; nth += 1) board.rename({ id: 'b', title: `${nth}` });
  for (let nth = 0; nth < 100; nth += 1) board.undo();
  assert.deepEqual([board.tiles()[1].title, board.tiles()[1].pinned], ['0', true]);
  refused('STATE', () => board.undo());
  for (let nth = 0; nth < 100; nth += 1) board.redo();
  assert.equal(board.tiles()[1].title, '100');
  refused('INVALID', () => board.rename({ id: 'a', title: 'a\nb' }), () => board.rename({ id: 'a', title: 'x'.repeat(41) }), () => board.swap({ first: 'a',
    second: 'a' }), () => board.add({ id: 'z', w: 1, h: 1, x: 1 }),
    () => board.add({ id: 'z', w: 1, h: 1, pinned: true }), () => board.add({ id: 'z', w: 25, h: 1 }), () => board.undo({ steps: 2 }), () => board.render({ wide: 2,
      high: 2 }), () => create({ columns: 25 }));
  tell(create, stories, { undo: 5, redo: 4, move: 2, add: 2, rename: 2, pin: 1, setColumns: 1, pack: 1 }, ['tiles', 'size'], { wrecking: true });
});

point('[10.1, 10.9, 10.10, 10.11] what touches a tile, how the board is cut into screens, and how it is drawn', ({ create, stories }) => {
  const board = put(create({ columns: 5 }), 'a 2x2', 'b 2x3', 'c 1x1', 'd 2x3', 'e 1x1', 'p 1x1 4,9 pin');
  assert.equal(places(board), 'a 0,0 | b 2,0 | c 4,0 | e 4,1 | d 0,2 | p 4,9');
  assert.deepEqual([board.near({ id: 'b' }), board.near({ id: 'a' })], [{ left: ['a', 'd'], right: ['c', 'e'], above: [], below: [] }, { left: [], right: ['b'], above: [], below: ['d'] }]);
  assert.deepEqual(board.size(), { columns: 5, rows: 10, used: 19, empty: 31 });
  assert.deepEqual([[3, 2], [4, 2], [0, 99]].map(([x, y]) => board.find({ x, y }).id), ['b', null, null]);
  assert.deepEqual(board.screens({ rows: 4 }), [{ from: 0, to: 4, tiles: ['a', 'b', 'c', 'e', 'd'] }, { from: 4, to: 8, tiles: ['d'] }, { from: 8, to: 10, tiles: ['p'] }]);
  assert.deepEqual(board.screens({ rows: 9 }).map(({ from, to }) => [from, to]), [[0, 9], [9, 10]]);
  const small = create({ columns: 3 });
  small.add({ id: 'moon', w: 1, h: 1, title: '🌙🌙🌙🌙' });
  small.add({ id: 'long-name', w: 1, h: 1 });
  small.add({ id: 'x', w: 1, h: 2, x: 2, y: 0, title: 'ok' });
  assert.deepEqual(small.render({ wide: 5, high: 2 }), ['+---++---++---+', '+---++---+|ok |', `${' '.repeat(10)}|   |`, `${' '.repeat(10)}+---+`]);
  assert.deepEqual(small.render({ wide: 5, high: 3 }).slice(0, 4), ['+---++---++---+', '|🌙🌙…||lo…||ok |', '+---++---+|   |', `${' '.repeat(10)}|   |`]);
  small.remove({ id: 'x' });
  small.add({ id: 'low', w: 1, h: 1, x: 0, y: 2, pinned: true });
  assert.deepEqual(small.render({ wide: 3, high: 2 }).slice(2), ['', '', '+-+', '+-+']);
  assert.deepEqual([create({ columns: 2 }).screens({ rows: 3 }), create({ columns: 2 }).render({ wide: 3, high: 2 }), create({ columns: 2 }).size().rows], [[], [], 0]);
  tell(create, stories, { add: 4, move: 3, pin: 2, resize: 2, rename: 2, remove: 1 }, ['near', 'screens', 'render', 'find']);
});
