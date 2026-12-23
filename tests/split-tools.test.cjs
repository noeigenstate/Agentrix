const { test } = require('node:test');
const assert = require('node:assert/strict');
const { watchSplitEdges } = require('../src/features/terminal/split-tools.ts');

// Two splits side by side, 100px down the window; every write of a mark is counted.
function gridOf() {
  const listeners = new Map(), writes = [];
  const split = id => {
    const dataset = new Proxy({}, {
      set: (marks, name, value) => { writes.push(`+${id}`); marks[name] = value; return true; },
      deleteProperty: (marks, name) => { writes.push(`-${id}`); return delete marks[name]; },
    });
    const element = { dataset, getBoundingClientRect: () => ({ top: 100 }) };
    return { element, inside: { closest: selector => selector === '.terminal-split' ? element : null } };
  };
  const grid = { closest: () => null, addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: (name, listener) => { if (listeners.get(name) === listener) listeners.delete(name); } };
  const stop = watchSplitEdges(grid), a = split('a'), b = split('b');
  const move = (target, clientY, buttons = 0) => listeners.get('pointermove')({ target, clientY, buttons });
  return { grid, a, b, writes, listeners, stop, move, leave: () => listeners.get('pointerleave')(), shown: () => [a, b].map(({ element }) => 'toolsNear' in element.dataset) };
}

test('a split is marked within 44px of its top only, and the mark is written only as the pointer comes to the edge or leaves it', () => {
  const { a, b, writes, move, leave, shown } = gridOf();
  move(a.inside, 400); move(a.inside, 145);
  assert.deepEqual([shown(), writes], [[false, false], []], 'over the conversation nothing shows');
  for (const y of [144, 130, 101]) move(a.inside, y);
  assert.deepEqual([shown(), writes], [[true, false], ['+a']], 'moving along the edge writes once');
  move(b.inside, 110);
  assert.deepEqual(shown(), [false, true], 'one split at a time');
  move(b.inside, 300); move(b.inside, 301);
  move(b.inside, 110); leave(); leave();
  assert.deepEqual([shown(), writes], [[false, false], ['+a', '-a', '+b', '-b', '+b', '-b']]);
});

test('a pressed pointer brings no tools out but keeps those it pressed; a drag the grid holds and the end of the watch clear the mark', () => {
  const { grid, a, listeners, stop, move, shown } = gridOf();
  move(a.inside, 110, 1);
  assert.deepEqual(shown(), [false, false], 'a selection dragged up to the first lines stays on the words');
  move(a.inside, 110); move(a.inside, 112, 1);
  assert.deepEqual(shown(), [true, false], 'the grip stays under the pointer that pressed it');
  move(grid, 110, 1);
  assert.deepEqual(shown(), [false, false]);
  move(a.inside, 110); stop();
  assert.deepEqual([shown(), listeners.size], [[false, false], 0]);
});
