// Rules of section 10 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTiles } from '../src/services/tiles.js';

const code = (wanted) => (error) => error.code === wanted;
const places = (tiles) => tiles.tiles().map(({ id, x, y }) => `${id} ${x},${y}`);

function board(columns, ...sizes) {
  const tiles = createTiles({ columns });
  for (const [id, w, h, x, y, pinned] of sizes) tiles.add({ id, w, h, x, y, pinned });
  return tiles;
}

test('10.2 10.3 loose tiles fall through to the gap above a pinned one', () => {
  const tiles = board(2, ['p', 2, 1, 0, 1, true], ['tall', 1, 2, 0, 0], ['low', 1, 1, 0, 9]);
  assert.deepEqual(places(tiles), ['low 0,0', 'p 0,1', 'tall 0,2']);
  assert.throws(() => tiles.add({ id: 'q', w: 1, h: 1, x: 1, y: 1, pinned: true }), code('TAKEN'));
  assert.throws(() => tiles.add({ id: 'q', w: 3, h: 1 }), code('WIDE'));
});

test('10.2 10.4 the moved tile goes first in its row, a swap moves both', () => {
  const tiles = board(3, ['a', 1, 1], ['b', 1, 2], ['c', 1, 1]);
  tiles.move({ id: 'c', x: 0, y: 0 });
  assert.deepEqual(places(tiles), ['c 0,0', 'b 1,0', 'a 0,1']);
  tiles.swap({ first: 'a', second: 'b' });
  assert.deepEqual(places(tiles), ['c 0,0', 'a 1,0', 'b 0,1']);
});

test('10.6 10.7 10.8 narrower, packed, and back again', () => {
  const tiles = board(4, ['a', 3, 1], ['b', 1, 1], ['c', 2, 2]);
  tiles.setColumns({ columns: 2 });
  assert.deepEqual(tiles.tiles().map(({ id, x, y, w }) => [id, x, y, w]), [['a', 0, 0, 2], ['b', 1, 1, 1], ['c', 0, 2, 2]]);
  tiles.pack();
  assert.deepEqual(places(tiles), ['c 0,0', 'a 0,2', 'b 0,3']);
  tiles.undo();
  tiles.undo();
  tiles.rename({ id: 'a', title: '' });
  tiles.redo();
  tiles.redo();
  assert.deepEqual(places(tiles), ['c 0,0', 'a 0,2', 'b 0,3']);
  assert.throws(() => tiles.redo(), code('STATE'));
});

test('10.9 10.10 neighbours touch, and a screen cuts only what it must', () => {
  const tiles = board(2, ['a', 1, 3], ['b', 1, 1], ['c', 1, 4]);
  assert.deepEqual(tiles.near({ id: 'a' }), { left: [], right: ['b', 'c'], above: [], below: [] });
  assert.deepEqual(tiles.screens({ rows: 2 }).map(({ from, to, tiles: shown }) => `${from}-${to} ${shown}`), ['0-2 a,b,c', '2-4 a,c', '4-5 c']);
  assert.deepEqual(tiles.size(), { columns: 2, rows: 5, used: 8, empty: 2 });
});

test('10.11 a low box has no title, a narrow one a dot', () => {
  const tiles = board(3, ['abc', 1, 1], ['d', 2, 2]);
  assert.deepEqual(tiles.render({ wide: 3, high: 2 }), ['+-++----+', '+-+|d   |', '   |    |', '   +----+']);
  assert.equal(tiles.render({ wide: 3, high: 3 })[1], '|…||d   |');
});
