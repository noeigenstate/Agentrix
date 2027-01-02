import test from 'node:test';
import assert from 'node:assert/strict';
import { createTiles } from '../src/services/tiles.js';

const code = (wanted) => (error) => error.code === wanted;
const places = (tiles) => tiles.tiles().map(({ id, x, y }) => `${id} ${x},${y}`);

function board(...sizes) {
  const tiles = createTiles({ columns: 4 });
  for (const [id, w, h] of sizes) tiles.add({ id, w, h });
  return tiles;
}

test('a new tile goes to the first free place', () => {
  assert.deepEqual(places(board(['a', 2, 2], ['b', 2, 1], ['c', 2, 1], ['d', 4, 1])), ['a 0,0', 'b 2,0', 'c 2,1', 'd 0,2']);
});

test('a moved tile pushes the others down, and what is above it rises', () => {
  const tiles = board(['a', 2, 1], ['b', 2, 1], ['c', 2, 1]);
  tiles.move({ id: 'c', x: 2, y: 0 });
  assert.deepEqual(places(tiles), ['a 0,0', 'c 2,0', 'b 2,1']);
  tiles.undo();
  assert.deepEqual(places(tiles), ['a 0,0', 'b 2,0', 'c 0,1']);
});

test('a pinned tile keeps its place', () => {
  const tiles = board(['a', 2, 1]);
  tiles.add({ id: 'p', w: 2, h: 1, x: 0, y: 0, pinned: true });
  assert.deepEqual(places(tiles), ['p 0,0', 'a 0,1']);
  assert.throws(() => tiles.move({ id: 'p', x: 1, y: 1 }), code('STATE'));
});

test('tiles are drawn as boxes', () => {
  const tiles = createTiles({ columns: 2 });
  tiles.add({ id: 'a', w: 1, h: 1, title: 'Lights' });
  tiles.add({ id: 'b', w: 1, h: 1 });
  assert.deepEqual(tiles.render({ wide: 6, high: 3 }), ['+----++----+', '|Lig…||b   |', '+----++----+']);
});

test('a tall board is shown screen by screen', () => {
  const tiles = board(['a', 4, 2], ['b', 4, 2], ['c', 4, 1]);
  assert.deepEqual(tiles.screens({ rows: 3 }), [{ from: 0, to: 2, tiles: ['a'] }, { from: 2, to: 5, tiles: ['b', 'c'] }]);
  assert.throws(() => tiles.resize({ id: 'a', w: 5, h: 1 }), code('WIDE'));
});
