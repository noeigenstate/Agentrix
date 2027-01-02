import assert from 'node:assert/strict';
import { play, refused, same, service } from './kit.js';
import { createAlarms as createModel } from './models/alarms.js';

const point = service('alarms', 'createAlarms');
const HEAT = { id: 'heat', at: 0, sensor: 'hall', side: 'above', limit: 80, clear: 70, hold: 0, ease: 0 };
const lines = (events) => events.map(({ at, id, from, to, value, loud }) => `${at} ${id} ${from} ${to} ${value}${loud ? ' !' : ''}`);
const reader = (alarms, sensor = 'hall') => (at, value) => lines(alarms.read({ sensor, at, value }).events);

const IDS = ['a', 'b', 'c'], WAITS = [0, 10, 20, 30];
const optional = (r, share, name, values) => (r.chance(share) ? { [name]: r.pick(values) } : {});
const CALLS = {
  addRule(r, at) {
    const side = r.pick(['above', 'above', 'below']);
    return {
      id: r.pick(IDS), at, sensor: r.pick(['hall', 'hall', 'roof']), side, ...(side === 'above' ? { limit: 80, clear: 70 } : { limit: 20, clear: 30 }),
      hold: r.pick(WAITS), ease: r.pick(WAITS), ...optional(r, 0.6, 'quiet', [30, 50, null]), ...optional(r, 0.5, 'severity', [1, 3, 5]),
    };
  },
  changeRule(r, at) {
    const change = { ...optional(r, 0.3, 'hold', WAITS), ...optional(r, 0.3, 'ease', WAITS), ...optional(r, 0.3, 'quiet', [null, 20, 40]), ...optional(r, 0.2, 'limit', [20, 65, 90]) };
    return { id: r.pick(IDS), at, ...change, ...(Object.keys(change).length ? {} : { severity: 2 }) };
  },
  removeRule: (r, at) => ({ id: r.pick(IDS), at }),
  read: (r, at) => ({ sensor: r.pick(['hall', 'hall', 'roof']), at, value: r.pick([0, 25, 30, 70, 75, 80, 90, 90, 100]) }),
  mute: (r, at) => ({ id: r.pick(IDS), at, until: r.pick([null, at + 10, at + 40]) }),
  tick: (r, at) => ({ at }),
};
const ASKS = {
  rule: (r) => ({ id: r.pick(IDS) }),
  rules: (r) => ({ ...optional(r, 0.3, 'sensor', ['hall', 'roof']), ...optional(r, 0.3, 'state', ['firing', 'calm', 'silent']) }),
  summary: () => ({}),
  events: (r) => optional(r, 0.5, 'after', [0, 3, 9]),
  burned: (r, now) => { const from = r.int(0, now); return { id: r.pick(IDS), from, to: from + r.int(1, 90) }; },
  timeline: (r, now) => { const from = r.int(0, now); return { id: r.pick(IDS), from, to: from + r.int(1, 90) }; },
};
function story(r, weights, asks) {
  const calls = IDS.slice(0, 2).map((id) => ['addRule', { ...CALLS.addRule(r, 0), id }]);
  for (let at = 0, nth = 0; nth < 40; nth += 1) {
    const name = r.weighed(weights);
    at += r.pick([0, 0, 5, 10, 10, 10, 20, 60]);
    calls.push([name, CALLS[name](r, r.chance(0.03) ? Math.max(0, at - 15) : at)], ...(nth % 4 ? [] : asks.map((ask) => [ask, ASKS[ask](r, at)])));
  }
  return calls;
}
const flaps = (r) => (r.chance(0.7) ? { flap: { count: r.int(1, 2), within: r.pick([30, 60, 100]) } } : {});

point('[1.9, 3.1, 3.2, 3.3, 3.4, 3.7] readings move a rule through its states, and what is due comes before the reading of that moment', ({ create, stories }) => {
  const alarms = create(), read = reader(alarms);
  alarms.addRule({ ...HEAT, hold: 60, ease: 30 });
  alarms.addRule({ ...HEAT, id: 'cold', side: 'below', limit: 10, clear: 20 });
  assert.deepEqual([read(10, 80), read(20, 81), read(50, 80), read(60, 90)], [[], ['20 heat calm pending 81'], ['50 heat pending calm 80'], ['60 heat calm pending 90']]);
  assert.deepEqual([read(120, 75), read(130, 70), read(150, 71)],
    [['120 heat pending firing 90 !'], ['130 heat firing easing 70'], ['150 heat easing firing 71']]);
  assert.deepEqual(read(160, 5), ['160 cold calm firing 5 !', '160 heat firing easing 5']);
  assert.deepEqual([read(195, 10), read(200, 20)], [['190 heat easing calm 5 !'], ['200 cold firing calm 20 !']]);
  same(alarms.rule({ id: 'cold' }), { id: 'cold', sensor: 'hall', severity: 3, state: 'calm', since: 200, value: 20, readAt: 200, muted: false, flapping: false });
  assert.deepEqual(alarms.read({ sensor: 'nobody', at: 210, value: 1 }), { events: [] });
  alarms.addRule({ ...HEAT, id: 'late', at: 220 });
  same(alarms.rules({})[2], { id: 'late', sensor: 'hall', severity: 3, state: 'calm', since: 220, value: null, readAt: null, muted: false, flapping: false });
  refused('LATE', () => alarms.tick({ at: 219 }), () => alarms.addRule({ ...HEAT, at: 219 }));
  stories((r, note) => play(create(), createModel(), story(r, { read: 6, tick: 1, addRule: 1 }, ['rule', 'rules']), note));
});

point('[3.5, 3.6, 3.8, 3.9] silence, muting and flapping decide which alarms are loud, and an end is as loud as its beginning', ({ create, stories }) => {
  const options = { flap: { count: 2, within: 100 } }, alarms = create(options), read = reader(alarms);
  alarms.addRule({ ...HEAT, quiet: 50 });
  assert.deepEqual([[10, 90], [20, 60], [30, 90], [40, 60], [50, 90]].flatMap(([at, value]) => read(at, value)),
    ['10 heat calm firing 90 !', '20 heat firing calm 60 !', '30 heat calm firing 90 !', '40 heat firing calm 60 !', '50 heat calm firing 90']);
  assert.equal(alarms.rule({ id: 'heat' }).flapping, true);
  assert.deepEqual([read(110, 90), read(111, 60), read(130, 90)],
    [['100 heat firing silent 90', '110 heat silent firing 90'], ['111 heat firing calm 60'], ['130 heat calm firing 90 !']]);
  alarms.mute({ id: 'heat', at: 140, until: 200 });
  assert.deepEqual([read(150, 60), read(160, 90), read(200, 60), read(231, 90)],
    [['150 heat firing calm 60 !'], ['160 heat calm firing 90'], ['200 heat firing calm 60'], ['231 heat calm firing 90 !']]);
  assert.deepEqual([read(290, 60), read(350, 60)], [['281 heat firing silent 90', '290 heat silent calm 60 !'], ['340 heat calm silent 60', '350 heat silent calm 60']]);
  alarms.addRule({ ...HEAT, id: 'tie', at: 400, sensor: 'roof', hold: 50, quiet: 50 });
  const roof = reader(alarms, 'roof');
  roof(400, 90);
  assert.deepEqual(roof(460, 90).filter((line) => line.includes('tie')), ['450 tie pending silent 90', '460 tie silent pending 90']);
  alarms.mute({ id: 'tie', at: 461, until: 900 });
  alarms.mute({ id: 'tie', at: 462, until: null });
  assert.equal(alarms.rule({ id: 'tie' }).muted, false);
  stories((r, note) => {
    const chosen = flaps(r);
    play(create(chosen), createModel(chosen), story(r, { read: 7, mute: 2, tick: 1, addRule: 1 }, ['rule', 'events']), note);
  });
});

point('[1.3, 1.5, 3.10, 3.11] a changed wait is counted again, a removed rule leaves its events, and a refused call leaves everything', ({ create, stories }) => {
  const alarms = create(), read = reader(alarms), change = (at, more) => lines(alarms.changeRule({ id: 'heat', at, ...more }).events);
  alarms.addRule({ ...HEAT, hold: 100, ease: 100, quiet: 500 });
  read(10, 90);
  assert.deepEqual(change(60, { hold: 40 }), ['60 heat pending firing 90 !']);
  read(70, 60);
  assert.deepEqual(change(105, { ease: 20, quiet: 30 }), ['105 heat easing silent 60']);
  assert.deepEqual(read(110, 60), ['110 heat silent easing 60']);
  assert.deepEqual(change(111, { limit: 50, clear: 40, quiet: null }), []);
  refused('CONFLICT', () => alarms.changeRule({ id: 'heat', at: 1000, limit: 30 }));
  refused('NOT_FOUND', () => alarms.changeRule({ id: 'cold', at: 1000, limit: 30 }), () => alarms.removeRule({ id: 'cold', at: 1000 }));
  refused('EXISTS', () => alarms.addRule({ ...HEAT, at: 1000 }));
  refused('LATE', () => alarms.changeRule({ id: 'cold', at: 110, limit: 30 }));
  assert.equal(alarms.events({}).length, 5);
  assert.deepEqual(lines(alarms.removeRule({ id: 'heat', at: 125 }).events), ['125 heat easing removed 60 !']);
  alarms.addRule({ ...HEAT, at: 126, hold: 5 });
  refused('CONFLICT', () => alarms.burned({ id: 'heat', from: 0, to: 127 }));
  assert.deepEqual(alarms.burned({ id: 'heat', from: 0, to: 126 }), { seconds: 0, longest: 0, times: 0 });
  assert.deepEqual(alarms.events({ id: 'heat', after: 5 }).map(({ seq, to }) => [seq, to]), [[6, 'removed']]);
  stories((r, note) => {
    const chosen = flaps(r);
    play(create(chosen), createModel(chosen), story(r, { read: 5, changeRule: 4, removeRule: 1, addRule: 2 }, ['rule', 'events']), note);
  });
});

point('[1.4, 1.8, 3.8, 3.12, 3.13] the time a rule burned and its timeline are cut at both ends, and the board counts the silent ones', ({ create, stories }) => {
  const alarms = create(), read = reader(alarms);
  alarms.addRule({ ...HEAT, at: 100, hold: 20, ease: 20, severity: 5 });
  for (const [at, value] of [[110, 90], [150, 60], [160, 90], [200, 60], [310, 90], [340, 60], [340, 90]]) read(at, value);
  alarms.tick({ at: 350 });
  const parts = (from, to) => alarms.timeline({ id: 'heat', from, to }).map(({ start, end, state }) => `${start}-${end} ${state}`);
  assert.deepEqual(parts(0, 205), ['100-110 calm', '110-130 pending', '130-150 firing', '150-160 easing', '160-200 firing', '200-205 easing']);
  assert.deepEqual([parts(330, 350), parts(0, 100)], [['330-350 firing'], []]);
  const burned = (from, to) => Object.values(alarms.burned({ id: 'heat', from, to })).join(' ');
  assert.deepEqual([burned(0, 300), burned(140, 150), burned(130, 350), burned(220, 330)], ['90 90 1', '10 10 0', '110 90 2', '0 0 0']);
  alarms.addRule({ ...HEAT, id: 'dull', at: 350, severity: 1, quiet: 10 });
  alarms.addRule({ ...HEAT, id: 'big', at: 350, sensor: 'roof', severity: 5 });
  read(351, 90);
  alarms.tick({ at: 361 });
  assert.deepEqual(alarms.summary(), { calm: 1, pending: 0, firing: 1, easing: 0, silent: 1, burning: 2, worst: 5 });
  assert.deepEqual([alarms.rules(), alarms.rules({ sensor: 'hall', state: 'silent' })].map((list) => list.map(({ id }) => id)), [['heat', 'big', 'dull'], ['dull']]);
  assert.equal(create().summary().worst, null);
  const add = (more) => () => alarms.addRule({ ...HEAT, id: 'new', at: 400, ...more }), one = { id: 'heat', at: 400 };
  refused('INVALID', add({ clear: 81 }), add({ side: 'below', clear: 79 }), add({ quiet: 0 }), add({ severity: null }), add({ hold: 1.5 }), add({ more: 1 }),
    () => alarms.changeRule(one), () => alarms.changeRule({ ...one, hold: undefined }), () => alarms.mute({ ...one, until: 400 }), () => alarms.mute(one),
    () => alarms.burned({ id: 'heat', from: 9, to: 9 }), () => alarms.read({ sensor: 'hall', at: 400, value: '90' }), () => create({ flap: { count: 0, within: 9 } }));
  stories((r, note) => play(create(), createModel(), story(r, { read: 7, tick: 2, removeRule: 1, addRule: 1 }, ['burned', 'timeline', 'timeline', 'summary', 'rules']), note, { wrecking: true }));
});
