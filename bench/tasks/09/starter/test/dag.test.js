import test from 'node:test';
import assert from 'node:assert/strict';
import { createDag } from '../src/dag.js';

function build(edges, durations = {}) {
  const dag = createDag();
  for (const id of new Set(edges.flat())) dag.addNode(id, { duration: durations[id] ?? 0 });
  for (const [from, to] of edges) dag.addEdge(from, to);
  return dag;
}

test('orders tasks so every edge points forward', () => {
  const dag = build([['fetch', 'build'], ['build', 'test'], ['fetch', 'lint']]);
  assert.deepEqual(dag.topologicalSort(), ['fetch', 'build', 'lint', 'test']);
});

test('groups tasks into levels that can run together', () => {
  const dag = build([['a', 'c'], ['b', 'c'], ['c', 'd']]);
  assert.deepEqual(dag.parallelLevels(), [['a', 'b'], ['c'], ['d']]);
});

test('finds the critical path of a chain', () => {
  const dag = build([['plan', 'code'], ['code', 'ship']], { plan: 2, code: 5, ship: 1 });
  const result = dag.criticalPath();
  assert.equal(result.duration, 8);
  assert.deepEqual(result.path, ['plan', 'code', 'ship']);
  assert.equal(result.schedule.code.es, 2);
});
