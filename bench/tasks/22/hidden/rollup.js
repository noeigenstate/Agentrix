import assert from 'node:assert/strict';
import { play, refused, same, service } from './kit.js';
import { createRollup as createModel } from './models/rollup.js';

const point = service('rollup', 'createRollup');
const OPTIONS = { late: 30, levels: [{ size: 10, keep: 100 }, { size: 50, keep: 1000 }] };
const points = (...pairs) => pairs.map(([at, value]) => ({ at, value }));
function filled(create, kind, ...pairs) {
  const rollup = create(OPTIONS);
  rollup.addSeries({ id: 's', kind });
  if (pairs.length) rollup.add({ series: 's', points: points(...pairs) });
  return rollup;
}
const brief = ({ size, buckets }) => [size, ...buckets.map(({ start, count, sum, min, max, first, last, rise }) => `${start}: ${[count, sum, min, max, first, last, rise]}`)];

const IDS = ['s', 't', 'u'], FIGURES = ['sum', 'min', 'max', 'first', 'last', 'rise', 'count'];
const options = (r) => ({
  late: r.pick([0, 15, 30]), levels: [{ size: 10, keep: r.pick([40, 100]) }, { size: r.pick([20, 50]), keep: r.pick([100, 150]) }, { size: 100, keep: 300 }].slice(0, r.int(1, 3)),
});
function asks(r, now, levels) {
  const from = Math.max(0, now - r.int(0, 260)), span = { from, to: from + r.int(1, 220) }, size = r.pick(levels).size, sized = r.chance(0.6) ? { size } : {};
  const one = { series: r.pick(IDS), ...span, ...sized };
  return {
    series: {}, query: { ...one, ...(r.chance(0.8) && { fill: r.pick(['none', 'zero', 'hold']) }) }, stats: one,
    percentile: { ...one, of: r.pick(['min', 'max', 'last']), per: r.pick([0, 1, 25, 33, 50, 75, 99, 100]) }, peaks: { ...one, least: r.pick([-5, 3, 8, 20]) },
    align: { series: r.some(IDS, 1, 3), ...span, size, of: r.pick(FIGURES), how: r.pick(['sum', 'min', 'max']) },
  };
}
function story(r, { levels }, names) {
  const kinds = { s: r.pick(['gauge', 'counter']), t: 'counter', u: 'gauge' }, calls = IDS.map((id) => ['addSeries', { id, kind: kinds[id] }]), now = { s: 0, t: 0, u: 0 };
  for (let round = 0; round < 12; round += 1) {
    const id = r.pick(IDS), batch = r.times(r.int(1, 6), () => {
      now[id] += r.pick([0, 1, 5, 10, 25, 25, 90]);
      return { at: Math.max(0, now[id] - r.pick([0, 0, 0, 7, 15, 30, 31])), value: r.int(kinds[id] === 'gauge' || r.chance(0.04) ? -9 : 0, 20) };
    });
    calls.push(['add', { series: id, points: batch }], ...names.flatMap((name) => r.times(2, () => [name, asks(r, Math.max(...Object.values(now)), levels)[name]])));
  }
  return calls;
}
function tell(create, stories, names, more) {
  stories((r, note) => {
    const chosen = options(r);
    play(create(chosen), createModel(chosen), story(r, chosen, names), note, more);
  });
}

point('[7.1, 7.2, 7.3, 7.4] points come late, replace each other, fall into buckets, and a counter only ever rises', ({ create, stories }) => {
  const rollup = filled(create, 'counter'), add = (...pairs) => rollup.add({ series: 's', points: points(...pairs) });
  assert.deepEqual(add([100, 5], [95, 3], [70, 9], [69, 1], [100, 7], [131, 2], [100, 1]), { added: 4, replaced: 1, late: 2 });
  const before = [10, '70: 1,9,9,9,9,9,0', '90: 1,3,3,3,3,3,3', '100: 1,7,7,7,7,7,4', '130: 1,2,2,2,2,2,2'], ask = { series: 's', from: 70, to: 140 };
  assert.deepEqual(brief(rollup.query(ask)), before);
  refused('CONFLICT', () => add([132, 4], [1, -1]), () => add([200, -1]));
  assert.deepEqual(brief(rollup.query(ask)), before);
  add([139, 6], [133, 4], [138, 4]);
  assert.deepEqual(brief(rollup.query({ ...ask, size: 50 })), [50, '50: 2,12,3,9,9,3,3', '100: 5,23,2,7,7,6,10']);
  assert.deepEqual(rollup.series(), [{ id: 's', kind: 'counter', points: 7, newest: 139 }]);
  const gauge = filled(create, 'gauge', [25, 4], [21, -6], [29, 1]);
  assert.deepEqual(brief(gauge.query({ series: 's', from: 29, to: 30 })), [10, '20: 3,-1,-6,4,-6,1,']);
  refused('EXISTS', () => gauge.addSeries({ id: 's', kind: 'counter' }));
  refused('NOT_FOUND', () => gauge.add({ series: 'x', points: points([1, 1]) }), () => gauge.removeSeries({ id: 'x' }));
  tell(create, stories, ['query', 'series']);
});

point('[1.4, 7.5, 7.6, 7.7] which buckets are still kept at which size, and what stands in the empty ones', ({ create, stories }) => {
  const rollup = filled(create, 'counter', [0, 1], [55, 2], [160, 4]), ask = (from, to, more) => brief(rollup.query({ series: 's', from, to, ...more }));
  assert.deepEqual([ask(60, 70), ask(59, 70)], [[10], [50, '50: 1,2,2,2,2,2,1']]);
  assert.deepEqual(ask(45, 90, { size: 10, fill: 'hold' }), [10, '60: 0,0,2,2,2,2,0', '70: 0,0,2,2,2,2,0', '80: 0,0,2,2,2,2,0']);
  assert.deepEqual(ask(155, 171, { fill: 'hold' }), [10, '150: 0,0,2,2,2,2,0', '160: 1,4,4,4,4,4,2', '170: 0,0,4,4,4,4,0']);
  assert.deepEqual(ask(150, 180, { fill: 'zero' }), [10, '150: 0,0,,,,,0', '160: 1,4,4,4,4,4,2', '170: 0,0,,,,,0']);
  rollup.add({ series: 's', points: points([5000, 1]) });
  assert.deepEqual([ask(0, 200), ask(4000, 4060, { fill: 'hold' })], [[50], [50, '4000: 0,0,4,4,4,4,0', '4050: 0,0,4,4,4,4,0']]);
  refused('LIMIT', () => ask(0, 100_001, { size: 10 }), () => ask(9, 100_005, { size: 10 }));
  assert.equal(ask(5, 100_000, { size: 10 }).length, 2);
  const empty = filled(create, 'gauge');
  assert.deepEqual(brief(empty.query({ series: 's', from: 0, to: 11, fill: 'hold' })), [10, '0: 0,0,,,,,', '10: 0,0,,,,,']);
  const made = (levels, late = 0) => () => create({ late, levels });
  refused('INVALID', () => ask(0, 9, { size: 20 }), () => ask(9, 9), made([]), made([{ size: 10, keep: 50 }, { size: 15, keep: 50 }]), made([{ size: 10, keep: 50 }, { size: 10, keep: 50 }]),
    made([{ size: 10, keep: 50 }, { size: 20, keep: 49 }]), made([{ size: 10, keep: 50 }], 51));
  refused('NOT_FOUND', () => rollup.query({ series: 'x', from: 0, to: 1_000_000 }));
  tell(create, stories, ['query', 'query'], { wrecking: true });
});

point('[1.11, 7.8, 7.9] figures over whole buckets, rounded away from zero, and the peaks between them', ({ create, stories }) => {
  const sixteen = (value) => filled(create, 'gauge', ...Array.from({ length: 16 }, (_, at) => [at, at ? 0 : value])), span = { series: 's', from: 0, to: 9 };
  assert.deepEqual([1, -1, 3].map((value) => sixteen(value).stats({ ...span, size: 50 }).average), [63, -63, 188]);
  same(sixteen(7).stats(span), { size: 10, count: 10, sum: 7, min: 0, max: 7, average: 700, rise: null, hourly: null });
  const counter = filled(create, 'counter', [0, 4], [12, 5], [13, 9], [41, 8]);
  same(counter.stats({ ...span, to: 65 }), { size: 10, count: 4, sum: 26, min: 4, max: 9, average: 6500, rise: 13, hourly: 668_571 });
  same(counter.stats({ ...span, from: 60, to: 61 }), { size: 10, count: 0, sum: 0, min: null, max: null, average: null, rise: 0, hourly: 0 });
  counter.add({ series: 's', points: points([9000, 1]) });
  same(counter.stats(span), { size: 50, count: 0, sum: 0, min: null, max: null, average: null, rise: 0, hourly: null });
  const gauge = filled(create, 'gauge', [0, 9], [5, 1], [10, 5], [30, 20], [41, 9], [49, 10]), per = (share, of) => gauge.percentile({ ...span, to: 60, per: share, of }).value;
  assert.deepEqual([per(0, 'min'), per(25, 'min'), per(26, 'min'), per(75, 'max'), per(76, 'max'), per(100, 'last')], [1, 1, 5, 10, 20, 20]);
  assert.deepEqual(gauge.percentile({ ...span, from: 50, to: 60, per: 50, of: 'max' }), { buckets: 0, value: null });
  assert.deepEqual(gauge.peaks({ ...span, to: 60, least: 5 }), [{ start: 0, end: 20, max: 9, buckets: 2 }, { start: 30, end: 50, max: 20, buckets: 2 }]);
  assert.deepEqual(gauge.peaks({ ...span, to: 60, least: 10 }), [{ start: 30, end: 50, max: 20, buckets: 2 }]);
  tell(create, stories, ['stats', 'percentile', 'peaks']);
});

point('[1.5, 7.5, 7.6, 7.10] several series side by side, each with its own old buckets, and who has nothing to say', ({ create, stories }) => {
  const rollup = filled(create, 'gauge', [0, 5], [12, 7], [14, -2]);
  for (const [id, kind] of [['c', 'counter'], ['b', 'gauge']]) rollup.addSeries({ id, kind });
  rollup.add({ series: 'c', points: points([0, 3], [11, 4], [115, 6]) });
  const align = (more) => rollup.align({ series: ['s', 'c', 'b'], from: 5, to: 30, size: 10, of: 'last', how: 'sum', ...more }).map(({ start, value, missing }) => `${start}: ${value} ${missing}`);
  assert.deepEqual(align(), ['0: 5 b,c', '10: 2 b', '20: null b,c,s']);
  assert.deepEqual([align({ of: 'max', how: 'min', to: 20 }), align({ of: 'count', how: 'max', to: 20 })], [['0: 5 b,c', '10: 4 b'], ['0: 1 b,c', '10: 2 b']]);
  assert.deepEqual(align({ series: ['c'], of: 'rise', from: 0, to: 120, size: 50 }), ['0: 1 ', '50: null c', '100: 2 ']);
  refused('CONFLICT', () => align({ of: 'rise' }), () => align({ of: 'rise', to: 1_000_000 }));
  refused('NOT_FOUND', () => align({ series: ['s', 'x'], of: 'rise' }));
  refused('LIMIT', () => align({ to: 1_000_000 }));
  refused('INVALID', () => align({ series: ['s', 's'] }), () => align({ series: [] }), () => align({ size: 20 }), () => align({ size: undefined }), () => align({ how: 'last' }));
  rollup.removeSeries({ id: 'c' });
  rollup.addSeries({ id: 'c', kind: 'gauge' });
  assert.deepEqual(align({ series: ['c'], to: 9 }), ['0: null c']);
  tell(create, stories, ['align', 'align', 'align']);
});
