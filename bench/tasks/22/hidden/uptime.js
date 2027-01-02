import assert from 'node:assert/strict';
import { DAY, HOUR, LAST, play, refused, same, service } from './kit.js';
import { createUptime as createModel } from './models/uptime.js';

const point = service('uptime', 'createUptime');
const IDS = ['a', 'b', 'c', 'd'];
const serve = (uptime, id = 'a', more = {}) => uptime.addService({ id, since: 0, target: 99_000, ...more });
const broken = (uptime, service, start, end, level = 'down') => uptime.addOutage({ service, start, ...(end !== null && { end }), level });

const CHANGES = {
  addService: (r) => ({ id: r.pick(IDS), since: r.pick([0, 0, 500, 2000]), target: r.pick([0, 50_000, 95_000, 99_000, 99_999]), ...(r.chance(0.7) && { slowWeight: r.pick([0, 1, 33, 50, 100]) }) }),
  addOutage(r, scale) {
    const start = r.int(0, 50) * scale;
    return { service: r.pick(IDS), start, level: r.pick(['down', 'slow']), ...(r.chance(0.8) && { end: start + r.int(1, 15) * scale + r.int(0, 3) }) };
  },
  endOutage: (r, scale) => ({ id: `O${r.int(1, 14)}`, end: r.int(0, 70) * scale + 1 }),
  dropOutage: (r) => ({ id: `O${r.int(1, 14)}` }),
  addPause(r, scale) {
    const start = r.int(0, 50) * scale;
    return { kind: r.pick(['planned', 'blind']), services: r.chance(0.3) ? null : r.some(IDS, 1, 3), start, end: start + r.int(1, 12) * scale };
  },
  dropPause: (r) => ({ id: `P${r.int(1, 6)}` }),
};
const range = (r, scale) => { const from = r.int(0, 40) * scale; return { from, to: from + r.int(1, 30) * scale + r.int(0, 7) }; };
const ASKS = {
  figure: (r, scale) => ({ service: r.pick(IDS), ...range(r, scale) }),
  outages: (r) => ({ service: r.pick(IDS), ...(r.chance(0.6) && { ongoing: r.chance(0.5) }) }),
  days: (r) => ({ service: r.pick(IDS), first: '1970-01-01', count: r.int(1, 4), ...(r.chance(0.8) && { offset: r.pick([-840, -330, 60, 480, 840]) }) }),
  together: (r, scale) => { const services = r.some(IDS, 1, 4); return { services, need: r.int(1, services.length), ...range(r, scale) }; },
  burn(r, scale) {
    const unit = Math.min(scale, 190_000), short = r.int(1, 10) * unit;
    return { service: r.pick(IDS), at: r.int(0, 60) * scale, short, long: short + r.int(1, 30) * unit, rate: r.pick([1, 100, 500, 2000]) };
  },
  exhausted: (r, scale) => ({ service: r.pick(IDS), ...range(r, scale) }),
  worst: (r, scale) => ({ ...range(r, scale), ...(r.chance(0.5) && { limit: r.int(1, 3) }) }),
};
// The scale is the length of a step: seconds, hours, or so long that plain numbers are no longer exact.
function story(r, asks, scales = [10, 100, 7_000_000]) {
  const scale = r.pick(scales), calls = IDS.slice(0, 3).map((id) => ['addService', { ...CHANGES.addService(r), id }]);
  for (let round = 0; round < 7; round += 1) {
    const names = r.times(3, () => r.weighed({ addOutage: 5, addPause: 2, endOutage: 2, dropOutage: 1, dropPause: 1, addService: 1 }));
    calls.push(...names.map((name) => [name, CHANGES[name](r, scale)]), ...asks.flatMap((name) => r.times(2, () => [name, ASKS[name](r, scale)])));
  }
  return calls;
}

point('[1.11, 6.1, 6.2, 6.3, 6.4, 6.5] every second is of one kind, and the figures of a period follow from them without loss', ({ create, stories }) => {
  const uptime = create();
  serve(uptime, 'a', { since: 100, slowWeight: 50 });
  broken(uptime, 'a', 150, 200);
  broken(uptime, 'a', 180, 260, 'slow');
  broken(uptime, 'a', 300, null);
  uptime.addPause({ kind: 'blind', services: null, start: 220, end: 320 });
  uptime.addPause({ kind: 'planned', services: ['a'], start: 190, end: 210 });
  const all = { before: 100, planned: 20, blind: 100, down: 120, slow: 10, good: 50, counted: 180, availability: 30_555, allowed: 1, spent: 125, left: -124, outages: 1, longest: 130 };
  same(uptime.figure({ service: 'a', from: 0, to: 400 }), all);
  same(uptime.figure({ service: 'a', from: 0, to: 120 }), { ...all, planned: 0, blind: 0, down: 0, slow: 0, good: 20, counted: 20, availability: 100_000, allowed: 0,
    spent: 0, left: 0, outages: 0, longest: 0 });
  assert.equal(uptime.figure({ service: 'a', from: 0, to: 100 }).availability, null);
  serve(uptime, 'b', { target: 99_999, slowWeight: 1 });
  broken(uptime, 'b', 400, 401, 'slow');
  broken(uptime, 'b', 410, 411, 'slow');
  const { availability, allowed, spent, left, outages } = uptime.figure({ service: 'b', from: 400, to: 400 + DAY });
  assert.deepEqual([availability, allowed, spent, left, outages], [99_999, 0, 1, -1, 2]);
  const whole = uptime.figure({ service: 'b', from: 400, to: LAST });
  assert.deepEqual([whole.allowed, whole.left], [41_024, 41_023]);
  stories((r, note) => play(create(), createModel(), story(r, ['figure']), note));
});

point('[1.3, 1.5, 6.1, 6.6, 6.11] the days of a place, and outages and pauses that end, go or hold for services still to come', ({ create, stories }) => {
  const uptime = create(), rows = (more) => uptime.days({ service: 'a', first: '1970-01-01', count: 2, ...more }).map((one) => Object.values(one).join(' '));
  serve(uptime);
  broken(uptime, 'a', 57_500, 57_650);
  assert.deepEqual(rows({ offset: 480 }), ['1970-01-01 57600 100 0 99826', '1970-01-02 86400 50 0 99942']);
  assert.deepEqual(rows({ offset: -60, count: 1 }), ['1970-01-01 86400 150 0 99826']);
  assert.deepEqual(uptime.days({ service: 'a', first: '2024-02-28', count: 3 }).map(({ day }) => day), ['2024-02-28', '2024-02-29', '2024-03-01']);
  for (let nth = 2; nth <= 10; nth += 1) broken(uptime, 'a', nth, nth === 2 ? null : nth + 1);
  refused('NOT_FOUND', () => broken(uptime, 'zed', 5, 6), () => uptime.endOutage({ id: 'O11', end: 7 }), () => uptime.addPause({ kind: 'blind', services: ['a', 'zed'], start: 5, end: 6 }));
  refused('STATE', () => uptime.endOutage({ id: 'O3', end: 1 }));
  refused('CONFLICT', () => uptime.endOutage({ id: 'O2', end: 2 }));
  assert.deepEqual(uptime.outages({ service: 'a', ongoing: true }), [{ id: 'O2', start: 2, end: null, level: 'down' }]);
  uptime.endOutage({ id: 'O2', end: 4 });
  uptime.dropOutage({ id: 'O10' });
  assert.deepEqual(broken(uptime, 'a', 20, 21), { id: 'O11' });
  assert.deepEqual(uptime.outages({ service: 'a', ongoing: false }).map(({ id }) => id).join(), 'O1,O2,O3,O4,O5,O6,O7,O8,O9,O11');
  assert.deepEqual(uptime.addPause({ kind: 'planned', services: null, start: 0, end: HOUR }), { id: 'P1' });
  serve(uptime, 'new');
  assert.equal(uptime.figure({ service: 'new', from: 0, to: DAY }).planned, HOUR);
  uptime.dropPause({ id: 'P1' });
  assert.equal(uptime.figure({ service: 'new', from: 0, to: DAY }).planned, 0);
  const days = (more) => () => uptime.days({ service: 'a', first: '2024-01-01', count: 1, ...more });
  refused('INVALID', days({ first: '2023-02-29' }), days({ first: '1969-12-31' }), days({ first: '2024-1-01' }), days({ count: 0 }), days({ offset: 841 }), () => uptime.dropOutage({ id: 'P1' }),
    () => broken(uptime, 'a', 5, 5), () => uptime.addPause({ kind: 'blind', start: 1, end: 2 }), () => uptime.addPause({ kind: 'blind', services: ['a', 'a'], start: 1, end: 2 }));
  stories((r, note) => play(create(), createModel(), story(r, ['days', 'outages'], [HOUR, 2 * HOUR]), note, { wrecking: true }));
});

point('[6.1, 6.7, 6.10] a group lives while enough of its counted members do, and the worst services come first against their promise', ({ create, stories }) => {
  const uptime = create();
  for (const id of ['a', 'b', 'c']) serve(uptime, id, { since: id === 'b' ? 100 : 0, slowWeight: 100 });
  broken(uptime, 'a', 50, 150);
  broken(uptime, 'c', 120, 200, 'slow');
  uptime.addPause({ kind: 'blind', services: ['b', 'c'], start: 250, end: 280 });
  const span = { from: 0, to: 300 }, group = (need) => uptime.together({ services: ['c', 'a', 'b'], need, ...span });
  same(group(2), { down: 50, slow: 30, good: 190, uncounted: 30, counted: 270, availability: 81_481 });
  same(group(1), { down: 0, slow: 0, good: 300, uncounted: 0, counted: 300, availability: 100_000 });
  same(group(3), { down: 50, slow: 50, good: 70, uncounted: 130, counted: 170, availability: 70_588 });
  const list = (more) => uptime.worst({ ...span, ...more }).map(({ service, availability, kept }) => `${service} ${availability} ${kept}`);
  assert.deepEqual(list(), ['a 66666 false', 'c 70370 false', 'b 100000 true']);
  serve(uptime, 'easy', { target: 66_666 });
  broken(uptime, 'easy', 0, 100);
  serve(uptime, 'aim', { target: 99_999 });
  serve(uptime, 'later', { since: 300 });
  assert.deepEqual(list({ limit: 4 }), ['a 66666 false', 'c 70370 false', 'easy 66666 true', 'aim 100000 true']);
  refused('NOT_FOUND', () => uptime.together({ services: ['a', 'zed'], need: 1, ...span }));
  refused('INVALID', () => uptime.together({ services: ['a', 'b'], need: 3, ...span }), () => uptime.together({ services: ['a', 'a'], need: 1, ...span }),
    () => list({ limit: 0 }), () => list({ to: 0 }));
  stories((r, note) => play(create(), createModel(), story(r, ['together', 'worst']), note));
});

point('[1.11, 6.4, 6.8, 6.9] how fast the allowance is spent, and the first moment it is overspent', ({ create, stories }) => {
  const uptime = create(), burn = (at, more) => Object.values(uptime.burn({ service: 'a', at, long: 1000, short: 100, rate: 1000, ...more })).map(String).join(' ');
  serve(uptime, 'a', { target: 99_900, slowWeight: 30 });
  broken(uptime, 'a', 990, 1000);
  assert.deepEqual([burn(1000), burn(1000, { rate: 1001 }), burn(1099), burn(500), burn(0)], ['1000 10000 true', '1000 10000 false', '1000 1000 true', '0 0 false', 'null null false']);
  uptime.addPause({ kind: 'blind', services: ['a'], start: 1100, end: 1300 });
  assert.equal(burn(1300, { rate: 1 }), '1250 null false');
  serve(uptime, 'b', { slowWeight: 30 });
  broken(uptime, 'b', 0, 20, 'slow');
  broken(uptime, 'b', 100, 200);
  const over = (service, from, to) => uptime.exhausted({ service, from, to }).at;
  assert.deepEqual([over('b', 0, 1000), over('b', 0, 1099), over('b', 0, 200), over('b', 200, 1000), over('b', 199, 200)], [105, 105, 7, null, 200]);
  serve(uptime, 'c', { slowWeight: 30 });
  broken(uptime, 'c', 10, null, 'slow');
  assert.deepEqual([over('c', 0, 1000), over('c', 0, 11), over('c', 0, 10)], [44, 11, null]);
  const rate = { service: 'a', at: 10, rate: 5 };
  refused('INVALID', () => uptime.burn({ ...rate, long: 5, short: 5 }), () => uptime.burn({ ...rate, long: 5, short: 0 }), () => uptime.exhausted({ service: 'a', from: 5, to: 5 }));
  refused('NOT_FOUND', () => over('zed', 0, 5));
  stories((r, note) => play(create(), createModel(), story(r, ['burn', 'exhausted', 'exhausted']), note));
});
