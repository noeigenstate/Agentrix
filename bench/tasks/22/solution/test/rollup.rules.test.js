// Rules of section 7 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRollup } from '../src/services/rollup.js';

const code = (wanted) => (error) => error.code === wanted;
const FINE = { size: 10, keep: 100 }, COARSE = { size: 50, keep: 1000 };

function stored(kind, ...pairs) {
  const rollup = createRollup({ late: 50, levels: [FINE, COARSE] });
  rollup.addSeries({ id: 's', kind });
  rollup.add({ series: 's', points: pairs.map(([at, value]) => ({ at, value })) });
  return rollup;
}
const ask = (rollup, from, to, more = {}) => rollup.query({ series: 's', from, to, ...more });

test('7.1 7.2 the newest point moves within one call, and a negative counter refuses all', () => {
  const rollup = stored('counter', [0, 1]), points = [{ at: 0, value: 1 }, { at: 100, value: 2 }, { at: 50, value: 3 }, { at: 49, value: 4 }];
  assert.deepEqual(rollup.add({ series: 's', points }), { added: 2, replaced: 1, late: 1 });
  assert.throws(() => rollup.add({ series: 's', points: [{ at: 200, value: 1 }, { at: 0, value: -1 }] }), code('CONFLICT'));
  assert.equal(rollup.series()[0].newest, 100);
});

test('7.4 7.5 an expired bucket is gone, yet the rise still knows it', () => {
  const rollup = stored('counter', [5, 10], [12, 30], [110, 40]);
  assert.deepEqual(ask(rollup, 10, 20).buckets.map(({ start, rise }) => [start, rise]), [[10, 20]]);
  assert.deepEqual(ask(rollup, 0, 20, { size: 10, fill: 'zero' }).buckets.map(({ start }) => start), [10]);
  assert.equal(ask(rollup, 9, 20).size, 50);
  assert.deepEqual(ask(rollup, 20, 120).buckets.map(({ start, rise }) => [start, rise]), [[110, 10]]);
  assert.deepEqual(ask(rollup, 20, 30, { fill: 'hold' }).buckets, [{ start: 20, end: 30, count: 0, sum: 0, min: 30, max: 30, first: 30, last: 30, rise: 0 }]);
});

test('7.6 whole buckets count, and not too many', () => {
  const rollup = stored('gauge', [0, 1], [9, 2], [10, 5]);
  assert.equal(rollup.stats({ series: 's', from: 9, to: 10 }).count, 2);
  ask(rollup, 9, 100_000);
  assert.throws(() => ask(rollup, 9, 100_001), code('LIMIT'));
});

test('7.8 halves go away from zero, and the hour counts empty buckets', () => {
  assert.equal(stored('gauge', [0, -1], [1, 0], ...Array.from({ length: 14 }, (_, index) => [index + 2, 0])).stats({ series: 's', from: 0, to: 20 }).average, -63);
  assert.equal(stored('counter', [0, 0], [25, 7]).stats({ series: 's', from: 0, to: 40 }).hourly, 630_000);
  const { value } = stored('gauge', [0, 4], [10, 1], [20, 3], [30, 2]).percentile({ series: 's', from: 0, to: 40, of: 'last', per: 51 });
  assert.equal(value, 3);
});

test('7.9 7.10 holes break a peak, and an expired bucket is a missing one', () => {
  const rollup = stored('gauge', [0, 5], [10, 6], [30, 7], [110, 1]);
  assert.deepEqual(rollup.peaks({ series: 's', from: 6, to: 100, size: 10, least: 5 }), [{ start: 10, end: 20, max: 6, buckets: 1 }, { start: 30, end: 40, max: 7, buckets: 1 }]);
  assert.deepEqual(rollup.align({ series: ['s'], from: 0, to: 12, size: 10, of: 'max', how: 'min' }), [
    { start: 0, value: null, missing: ['s'] }, { start: 10, value: 6, missing: [] },
  ]);
  assert.throws(() => rollup.align({ series: ['s'], from: 0, to: 12, size: 10, of: 'rise', how: 'sum' }), code('CONFLICT'));
});
