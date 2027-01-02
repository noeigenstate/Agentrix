import test from 'node:test';
import assert from 'node:assert/strict';
import { createRollup } from '../src/services/rollup.js';

const LEVELS = [{ size: 60, keep: 3600 }, { size: 600, keep: 86_400 }];
const code = (wanted) => (error) => error.code === wanted;
const points = (...pairs) => pairs.map(([at, value]) => ({ at, value }));

function stored(kind, ...pairs) {
  const rollup = createRollup({ late: 300, levels: LEVELS });
  rollup.addSeries({ id: 'load', kind });
  rollup.add({ series: 'load', points: points(...pairs) });
  return rollup;
}

test('points fall into buckets', () => {
  const rollup = stored('gauge', [0, 5], [30, 9], [60, 4]);
  assert.deepEqual(rollup.query({ series: 'load', from: 0, to: 120 }), { size: 60, buckets: [
    { start: 0, end: 60, count: 2, sum: 14, min: 5, max: 9, first: 5, last: 9, rise: null },
    { start: 60, end: 120, count: 1, sum: 4, min: 4, max: 4, first: 4, last: 4, rise: null },
  ] });
});

test('old points are late, the same moment is replaced', () => {
  const rollup = stored('gauge', [1000, 1]);
  assert.deepEqual(rollup.add({ series: 'load', points: points([699, 1], [1000, 2], [1010, 3]) }), { added: 1, replaced: 1, late: 1 });
  assert.deepEqual(rollup.series(), [{ id: 'load', kind: 'gauge', points: 2, newest: 1010 }]);
});

test('a counter that starts again still only rises', () => {
  const rollup = stored('counter', [0, 10], [30, 15], [60, 4]);
  assert.deepEqual(rollup.query({ series: 'load', from: 0, to: 120 }).buckets.map(({ rise }) => rise), [5, 4]);
});

test('figures over a period', () => {
  const rollup = stored('gauge', [0, 1], [60, 2], [120, 2]);
  const { count, sum, average } = rollup.stats({ series: 'load', from: 0, to: 180 });
  assert.deepEqual([count, sum, average], [3, 5, 1667]);
  assert.deepEqual(rollup.percentile({ series: 'load', from: 0, to: 180, of: 'max', per: 50 }), { buckets: 3, value: 2 });
  assert.deepEqual(rollup.peaks({ series: 'load', from: 0, to: 180, least: 2 }), [{ start: 60, end: 180, max: 2, buckets: 2 }]);
});

test('series are lined up', () => {
  const rollup = stored('gauge', [0, 1], [60, 2]);
  rollup.addSeries({ id: 'heat', kind: 'gauge' });
  rollup.add({ series: 'heat', points: points([0, 10]) });
  assert.deepEqual(rollup.align({ series: ['load', 'heat'], from: 0, to: 120, size: 60, of: 'max', how: 'sum' }), [
    { start: 0, value: 11, missing: [] }, { start: 60, value: 2, missing: ['heat'] },
  ]);
  assert.throws(() => rollup.query({ series: 'none', from: 0, to: 60 }), code('NOT_FOUND'));
});
