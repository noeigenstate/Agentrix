import assert from 'node:assert/strict';
import { HOUR, play, refused, same, service } from './kit.js';
import { createPaging as createModel } from './models/paging.js';

const point = service('paging', 'createPaging');
const lines = ({ pages }) => pages.map(({ at, id, kind, person, for: whom, step, round }) => `${at} ${id} ${kind} ${person}/${whom} ${step}.${round}`);
const step = (wait, ...people) => ({ wait, people });
const pager = (create, steps, more = {}) => {
  const paging = create();
  paging.setPolicy({ id: 'p', steps, ...more });
  return paging;
};
const high = { policy: 'p', urgency: 'high' }, low = { policy: 'p', urgency: 'low' };

const PEOPLE = ['ann', 'bob', 'cid', 'dan'], IDS = ['i1', 'i2', 'i3', 'i4'];
const CALLS = {
  setPolicy: (r) => ({
    id: r.pick(['p', 'q']), steps: r.times(r.int(1, 3), () => step(r.pick([0, 300, 600, 900]), ...r.some(PEOPLE, 1, 3))), ...(r.chance(0.5) && { rounds: r.int(1, 3) }),
  }),
  setContact(r) {
    const person = r.pick(PEOPLE), [from, to] = r.some([0, 600, 1800, 3600, 83_400, 85_200], 2, 2);
    return { person, ...(r.chance(0.8) && { quiet: { from, to } }), ...(r.chance(0.5) && { standIn: r.pick(PEOPLE.filter((one) => one !== person)) }) };
  },
  open: (r, at, { urgency }) => ({ id: r.pick(IDS), policy: r.pick(['p', 'p', 'q']), urgency: r.pick(urgency), at }),
  ack: (r, at) => ({ id: r.pick(IDS), person: r.pick([...PEOPLE, 'zed']), at, ...(r.chance(0.6) && { hold: r.pick([300, 600, 1200]) }) }),
  escalate: (r, at) => ({ id: r.pick(IDS), at }),
  resolve: (r, at) => ({ id: r.pick(IDS), at }),
  tick: (r, at) => ({ at }),
};
const ASKS = {
  incident: (r) => ({ id: r.pick(IDS) }),
  log: (r) => ({ ...(r.chance(0.5) && { after: r.int(0, 9) }), ...(r.chance(0.4) && { person: r.pick(PEOPLE) }) }),
  upcoming: () => ({}),
  response: (r) => ({ policy: r.pick(['p', 'q']) }),
};
// Around midnight, in steps of five minutes, so that waits, quiet hours and holds often end together.
function story(r, weights, asks, urgency = ['low', 'high']) {
  const calls = [['setPolicy', { ...CALLS.setPolicy(r), id: 'p' }], ...r.times(2, () => ['setContact', CALLS.setContact(r)])];
  for (let at = 82_800, nth = 0; nth < 36; nth += 1) {
    const name = r.weighed(weights);
    at += r.pick([0, 0, 300, 300, 600, 1500]);
    calls.push([name, CALLS[name](r, at, { urgency })], ...(nth % 3 ? [] : asks.map((ask) => [ask, ASKS[ask](r)])));
  }
  return calls;
}

point('[4.1, 4.2, 4.5, 4.11] the steps of the policy of the opening, round by round, nobody twice at one moment', ({ create, stories }) => {
  const paging = pager(create, [step(10, 'ann', 'bob'), step(0, 'bob', 'cid'), step(20, 'dan')], { rounds: 2 });
  paging.setPolicy({ id: 'quick', steps: [step(5, 'ann')] });
  paging.open({ id: 'i1', ...high, at: 100 });
  paging.setPolicy({ id: 'p', steps: [step(100, 'zed'), step(100, 'zed', 'yan')] });
  paging.open({ id: 'i0', policy: 'quick', urgency: 'high', at: 105 });
  assert.deepEqual(paging.incident({ id: 'i1' }).next, { at: 110, step: 1, round: 1 });
  assert.deepEqual(lines(paging.tick({ at: 110 })), ['110 i0 page ann/ann 1.1', '110 i1 page ann/ann 1.1', '110 i1 page bob/bob 1.1', '110 i1 page cid/cid 2.1']);
  assert.deepEqual(paging.incident({ id: 'i1' }).next, { at: 130, step: 3, round: 1 });
  assert.deepEqual(lines(paging.tick({ at: 999 })),
    ['130 i1 page dan/dan 3.1', '140 i1 page ann/ann 1.2', '140 i1 page bob/bob 1.2', '140 i1 page cid/cid 2.2', '160 i1 page dan/dan 3.2']);
  same(paging.incident({ id: 'i1' }), {
    id: 'i1', policy: 'p', urgency: 'high', state: 'spent', openedAt: 100, ackedBy: null, ackUntil: null, next: null, waiting: [], paged: ['ann', 'bob', 'cid', 'dan'],
  });
  paging.open({ id: 'i2', ...high, at: 1000 });
  assert.deepEqual([1010, 1010].map((at) => lines(paging.escalate({ id: 'i2', at }))), [['1010 i2 page zed/zed 1.1'], ['1010 i2 page yan/yan 2.1']]);
  assert.equal(paging.upcoming(), null);
  stories((r, note) => play(create(), createModel(), story(r, { open: 3, tick: 2, setPolicy: 1, escalate: 1 }, ['incident', 'upcoming'], ['high']), note));
});

point('[4.3, 4.4, 4.5] in quiet hours a low page goes to a stand-in who is awake, or waits for the morning, one a person', ({ create, stories }) => {
  const paging = pager(create, [step(0, 'ann', 'bob', 'cid'), step(1800, 'ann', 'cid'), step(1800, 'ann', 'dan')]);
  paging.setContact({ person: 'ann', quiet: { from: 22 * HOUR, to: 6 * HOUR }, standIn: 'bob' });
  paging.setContact({ person: 'bob', quiet: { from: 0, to: HOUR }, standIn: 'cid' });
  paging.setContact({ person: 'cid', quiet: { from: 0, to: 2 * HOUR } });
  assert.deepEqual(paging.open({ id: 'i1', ...low, at: 1800 }), { pages: [] });
  assert.deepEqual(paging.incident({ id: 'i1' }).waiting, [{ person: 'bob', at: 3600 }, { person: 'cid', at: 7200 }, { person: 'ann', at: 21_600 }]);
  assert.deepEqual(lines(paging.tick({ at: 3600 })), ['3600 i1 page bob/bob 1.1']);
  assert.deepEqual(lines(paging.tick({ at: 5500 })), ['5400 i1 page bob/ann 3.1', '5400 i1 page dan/dan 3.1']);
  paging.setContact({ person: 'ann' });
  paging.setContact({ person: 'cid', quiet: { from: 7000, to: 8000 } });
  const { state, waiting } = paging.incident({ id: 'i1' });
  assert.deepEqual([state, waiting], ['spent', [{ person: 'cid', at: 7200 }, { person: 'ann', at: 21_600 }]]);
  assert.deepEqual(lines(paging.tick({ at: 90_000 })), ['7200 i1 page cid/cid 1.1', '21600 i1 page ann/ann 1.1']);
  assert.deepEqual(paging.incident({ id: 'i1' }).paged, ['bob', 'dan', 'cid', 'ann']);
  assert.deepEqual(lines(paging.open({ id: 'i2', ...high, at: 93_500 })).length, 3);
  stories((r, note) => play(create(), createModel(), story(r, { open: 3, tick: 3, setContact: 2 }, ['incident', 'log'], ['low', 'low', 'high']), note));
});

point('[4.6, 4.7, 4.8] taking over stops the calls until the hold runs out or somebody escalates', ({ create, stories }) => {
  const paging = pager(create, [step(60, 'ann'), step(120, 'bob')]), look = () => paging.incident({ id: 'i1' });
  paging.open({ id: 'i1', ...high, at: 0 });
  assert.deepEqual(paging.ack({ id: 'i1', person: 'zed', at: 30 }), { pages: [] });
  assert.deepEqual(lines(paging.escalate({ id: 'i1', at: 1000 })), ['1000 i1 page ann/ann 1.1']);
  assert.deepEqual([look().ackedBy, look().next], [null, { at: 1120, step: 2, round: 1 }]);
  paging.ack({ id: 'i1', person: 'ann', at: 1050, hold: 100 });
  assert.deepEqual([look().next, look().ackUntil, paging.upcoming()], [null, 1150, { at: 1150, id: 'i1' }]);
  assert.deepEqual(lines(paging.ack({ id: 'i1', person: 'bob', at: 1150, hold: 60 })), ['1150 i1 page ann/ann 1.1']);
  paging.ack({ id: 'i1', person: 'cid', at: 1200 });
  assert.deepEqual([look().state, look().ackedBy, look().ackUntil, paging.upcoming()], ['acked', 'cid', null, null]);
  assert.deepEqual(lines(paging.escalate({ id: 'i1', at: 1300 })), ['1300 i1 page bob/bob 2.1']);
  refused('STATE', () => paging.escalate({ id: 'i1', at: 1300 }));
  paging.ack({ id: 'i1', person: 'dan', at: 1400, hold: 100 });
  refused('STATE', () => paging.escalate({ id: 'i1', at: 1499 }));
  assert.deepEqual(lines(paging.escalate({ id: 'i1', at: 1500 })), ['1500 i1 page ann/ann 1.1', '1500 i1 page bob/bob 2.1']);
  paging.setContact({ person: 'ann', quiet: { from: 0, to: 5000 } });
  paging.open({ id: 'i2', ...low, at: 2000 });
  assert.deepEqual(paging.tick({ at: 2060 }).pages.length + paging.incident({ id: 'i2' }).waiting.length, 1);
  paging.ack({ id: 'i2', person: 'bob', at: 2070 });
  assert.deepEqual([lines(paging.escalate({ id: 'i2', at: 2080 })), paging.tick({ at: 9999 }).pages], [['2080 i2 page bob/bob 2.1'], []]);
  stories((r, note) => play(create(), createModel(), story(r, { open: 2, ack: 3, escalate: 2, tick: 2, setContact: 1 }, ['incident', 'upcoming']), note));
});

point('[1.3, 1.5, 4.9, 4.10, 4.12] those who were called hear of the end, unless asleep; what is over stays over; how fast people answered', ({ create, stories }) => {
  const paging = pager(create, [step(0, 'bob', 'ann'), step(50, 'cid')]), end = (id, at) => lines(paging.resolve({ id, at }));
  for (const [id, at] of [['i1', 10], ['i2', 20], ['i3', 30]]) paging.open({ id, policy: 'p', urgency: id === 'i2' ? 'low' : 'high', at });
  paging.ack({ id: 'i1', person: 'zed', at: 35, hold: 600 });
  paging.ack({ id: 'i2', person: 'ann', at: 44 });
  paging.ack({ id: 'i1', person: 'ann', at: 45 });
  assert.deepEqual(paging.response({ policy: 'p' }), { opened: 3, unresolved: 3, acked: 2, average: 25, slowest: 25 });
  paging.escalate({ id: 'i2', at: 999 });
  refused('STATE', () => paging.escalate({ id: 'i2', at: 999 }));
  assert.deepEqual(lines({ pages: paging.log({ after: 6 }) }), ['80 i3 page cid/cid 2.1', '999 i2 page cid/cid 2.1']);
  for (const person of ['bob', 'zed']) paging.setContact({ person, quiet: { from: 0, to: 2000 }, standIn: 'dan' });
  assert.deepEqual([end('i1', 1000), end('i2', 1000)], [['1000 i1 done bob/bob null.null', '1000 i1 done ann/ann null.null'], ['1000 i2 done ann/ann null.null', '1000 i2 done cid/cid null.null']]);
  const { state, ackedBy, ackUntil, paged } = paging.incident({ id: 'i1' });
  assert.deepEqual([state, ackedBy, ackUntil, paged], ['resolved', 'ann', null, ['bob', 'ann']]);
  refused('STATE', () => end('i1', 1000), () => paging.ack({ id: 'i1', person: 'ann', at: 1000 }), () => paging.escalate({ id: 'i1', at: 1000 }));
  refused('EXISTS', () => paging.open({ id: 'i1', policy: 'none', urgency: 'low', at: 1000 }));
  refused('NOT_FOUND', () => paging.open({ id: 'i9', policy: 'none', urgency: 'low', at: 1000 }), () => paging.response({ policy: 'none' }), () => end('i9', 1000));
  refused('LATE', () => end('i9', 999));
  assert.deepEqual(paging.log({ person: 'bob', id: 'i1' }).map(({ seq, kind }) => [seq, kind]), [[1, 'page'], [9, 'done']]);
  const good = { id: 'x', steps: [step(0, 'ann')] };
  refused('INVALID', () => paging.setPolicy({ ...good, steps: [] }), () => paging.setPolicy({ ...good, steps: [step(0, 'ann', 'ann')] }), () => paging.setPolicy({ ...good, rounds: 0 }),
    () => paging.setContact({ person: 'ann', standIn: 'ann' }), () => paging.setContact({ person: 'ann', quiet: { from: 5, to: 5 } }),
    () => paging.ack({ id: 'i3', person: 'ann', at: 2000, hold: 59 }), () => paging.open({ id: 'i8', policy: 'p', urgency: 'mid', at: 2000 }));
  stories((r, note) => play(create(), createModel(), story(r, { open: 4, ack: 3, resolve: 2, tick: 1, setContact: 1 }, ['incident', 'log', 'response']), note, { wrecking: true }));
});
