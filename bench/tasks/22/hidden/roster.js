import assert from 'node:assert/strict';
import { DAY, HOUR, LAST, play, refused, same, service } from './kit.js';
import { createRoster as createModel } from './models/roster.js';

const point = service('roster', 'createRoster');
const PEOPLE = ['ann', 'bob', 'cid', 'dan'], HALF = HOUR / 2;
const turns = (roster, id, people, more = {}) => roster.setRotation({ id, level: 1, start: 0, turn: DAY, people, ...more });
const lines = (parts) => parts.map(({ start, end, person, source }) => `${start / HOUR}-${end / HOUR} ${person} ${source}`);
const row = (person, seconds, night, weekend, stretches, longest) => ({ person, seconds, night, weekend, stretches, longest });

const moment = (r) => r.int(0, 12 * 48) * HALF;
const range = (r, most = 6 * 48) => {
  const from = moment(r);
  return { from, to: from + r.int(1, most) * HALF };
};
function hours(r) {
  const [from, to] = r.some([0, 5400, 6 * HOUR, 8 * HOUR, 20 * HOUR, 22 * HOUR, DAY - 1], 2, 2);
  return { from, to };
}
const CHANGES = {
  setRotation(r) {
    const start = moment(r), people = r.some(PEOPLE, 1, 3);
    return {
      id: r.pick(['day', 'late', 'main']), level: r.int(1, 3), start, turn: r.pick([7 * HOUR, 12 * HOUR, DAY, 30 * HOUR]),
      people: r.chance(0.4) ? [...people, r.pick(people)] : people,
      ...(r.chance(0.4) && { end: start + r.int(1, 200) * HALF }), ...(r.chance(0.5) && { hours: hours(r) }),
    };
  },
  removeRotation: (r) => ({ id: r.pick(['day', 'late', 'main']) }),
  addAway: (r) => { const { from, to } = range(r, 150); return { person: r.pick(PEOPLE), start: from, end: to }; },
  removeAway: (r) => ({ id: `A${r.int(1, 6)}` }),
  addOverride: (r) => { const { from, to } = range(r, 60); return { person: r.pick(PEOPLE), start: from, end: to }; },
  removeOverride: (r) => ({ id: `O${r.int(1, 12)}` }),
  cover: (r) => { const [person, by] = r.some(PEOPLE, 2, 2); return { person, by, ...range(r, 200) }; },
  trade: (r) => { const [first, second] = r.some(PEOPLE, 2, 2); return { first, second, ...range(r, 200) }; },
};
const ASKS = {
  duty: (r) => ({ at: moment(r) + r.pick([0, 0, 1, 1799]) }),
  schedule: (r) => range(r),
  gaps: (r) => ({ ...range(r), ...(r.chance(0.6) && { least: r.pick([HOUR, 6 * HOUR, 12 * HOUR]) }) }),
  handovers: (r) => range(r),
  load: (r) => { const { from, to } = range(r); return { from: from + r.int(0, 900), to: to + r.int(0, 9999) }; },
  tight: (r) => ({ ...range(r, 400), rest: r.pick([12 * HOUR, DAY, 2 * DAY]) }),
  next: (r) => ({ person: r.pick(PEOPLE), at: moment(r) }),
  entries: () => ({}),
};
// A roster grows by random changes; after every few the questions of the point are asked.
function story(r, changes, asks) {
  const calls = r.times(2, () => ['setRotation', CHANGES.setRotation(r)]);
  for (let round = 0; round < 5; round += 1) {
    calls.push(...r.times(3, () => r.weighed(changes)).map((name) => [name, CHANGES[name](r)]));
    calls.push(...asks.flatMap((name) => r.times(2, () => [name, ASKS[name](r)])));
  }
  return calls;
}

point('[2.1, 2.2, 2.3, 2.4, 2.5] who is on duty: turns run on outside the hours, the next one present steps in, the latest override wins', ({ create, stories }) => {
  const roster = create();
  turns(roster, 'low', ['ann', 'bob', 'ann', 'cid']);
  roster.addAway({ person: 'ann', start: 0, end: 60 * HOUR });
  assert.deepEqual(lines(roster.schedule({ from: 0, to: 4 * DAY })), ['0-48 bob low', '48-60 cid low', '60-72 ann low', '72-96 cid low']);
  turns(roster, 'top', ['eve', 'fay'], { level: 5, start: 47 * HOUR, end: 3 * DAY, turn: 12 * HOUR, hours: { from: 22 * HOUR, to: 6 * HOUR } });
  assert.deepEqual(lines(roster.schedule({ from: DAY, to: 3 * DAY })),
    ['24-47 bob low', '47-54 eve top', '54-60 cid low', '60-70 ann low', '70-71 fay top', '71-72 eve top']);
  for (const person of ['eve', 'fay']) roster.addAway({ person, start: 71 * HOUR, end: 72 * HOUR });
  assert.deepEqual(roster.duty({ at: 71 * HOUR }), { person: 'ann', source: 'low' });
  for (const person of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'gus', 'ann']) roster.addOverride({ person, start: 1000, end: 2000 });
  assert.deepEqual([1999, 2000].map((at) => roster.duty({ at })), [{ person: 'ann', source: 'O10' }, { person: 'bob', source: 'low' }]);
  roster.removeOverride({ id: 'O10' });
  assert.equal(roster.duty({ at: 1000 }).source, 'O9');
  turns(roster, 'lo', ['zed'], { end: HOUR });
  assert.deepEqual([0, HOUR, 5 * DAY].map((at) => roster.duty({ at }).source), ['lo', 'low', 'low']);
  assert.deepEqual(create().duty({ at: 5 }), { person: null, source: null });
  stories((r, note) => play(create(), createModel(), story(r, { setRotation: 2, addAway: 3, addOverride: 2, removeAway: 1, removeRotation: 1 }, ['duty', 'schedule']), note));
});

point('[2.6, 2.7, 2.8] one stretch of duty may come from several sources; its gaps, its handovers and the load of each person', ({ create, stories }) => {
  const roster = create();
  turns(roster, 'noon', ['ann'], { level: 2, hours: { from: 0, to: 12 * HOUR } });
  turns(roster, 'any', ['ann', 'bob']);
  assert.deepEqual(roster.load({ from: 0, to: 4 * DAY }), [
    row('ann', 3 * DAY, 28 * HOUR, 36 * HOUR, 2, 36 * HOUR), row('bob', DAY, 4 * HOUR, 12 * HOUR, 2, 12 * HOUR),
  ]);
  const changes = [{ at: 36 * HOUR, from: 'ann', to: 'bob' }, { at: 48 * HOUR, from: 'bob', to: 'ann' }, { at: 84 * HOUR, from: 'ann', to: 'bob' }];
  assert.deepEqual(roster.handovers({ from: 0, to: 4 * DAY }), changes);
  assert.deepEqual(roster.handovers({ from: 36 * HOUR, to: 84 * HOUR }), changes.slice(1, 2));
  const day = create();
  turns(day, 'day', ['bob', 'ann'], { turn: 2 * DAY, hours: { from: 8 * HOUR, to: 20 * HOUR } });
  assert.deepEqual(day.gaps({ from: 0, to: 2 * DAY, least: 12 * HOUR }), [{ start: 20 * HOUR, end: 32 * HOUR }]);
  assert.equal(day.gaps({ from: 0, to: 2 * DAY, least: 12 * HOUR + 1 }).length, 0);
  assert.deepEqual(day.handovers({ from: 0, to: DAY }), [{ at: 8 * HOUR, from: null, to: 'bob' }, { at: 20 * HOUR, from: 'bob', to: null }]);
  assert.deepEqual(day.load({ from: 0, to: 4 * DAY }), [row('ann', DAY, 0, DAY, 2, 12 * HOUR), row('bob', DAY, 0, 0, 2, 12 * HOUR)]);
  stories((r, note) => play(create(), createModel(), story(r, { setRotation: 2, addAway: 2, addOverride: 3, removeRotation: 1 }, ['gaps', 'handovers', 'load']), note));
});

point('[2.4, 2.5, 2.9] covering and trading write down one override for each piece, which stay when the rotation changes', ({ create, stories }) => {
  const roster = create();
  turns(roster, 'main', ['ann', 'bob']);
  roster.addOverride({ person: 'bob', start: 30 * HOUR, end: 36 * HOUR });
  refused('STATE', () => roster.cover({ person: 'bob', by: 'cid', from: 0, to: DAY }), () => roster.trade({ first: 'ann', second: 'bob', from: DAY, to: 2 * DAY }));
  assert.deepEqual(roster.cover({ person: 'bob', by: 'cid', from: 0, to: 47 * HOUR }), { overrides: ['O2', 'O3', 'O4'] });
  assert.deepEqual(roster.entries().overrides.slice(1), [[24, 30], [30, 36], [36, 47]]
    .map(([start, end], index) => ({ id: `O${index + 2}`, person: 'cid', start: start * HOUR, end: end * HOUR })));
  assert.deepEqual(roster.trade({ first: 'bob', second: 'ann', from: 46 * HOUR, to: 75 * HOUR }), { overrides: ['O5', 'O6', 'O7'] });
  turns(roster, 'main', ['zed']);
  assert.deepEqual(lines(roster.schedule({ from: DAY, to: 76 * HOUR })),
    ['24-30 cid O2', '30-36 cid O3', '36-47 cid O4', '47-48 ann O5', '48-72 bob O6', '72-75 ann O7', '75-76 zed main']);
  roster.removeOverride({ id: 'O7' });
  assert.deepEqual(roster.addOverride({ person: 'ann', start: 0, end: 1 }), { id: 'O8' });
  refused('NOT_FOUND', () => roster.removeOverride({ id: 'O7' }));
  stories((r, note) => play(create(), createModel(), story(r, { cover: 3, trade: 3, addOverride: 1, addAway: 1, removeOverride: 1, setRotation: 1 }, ['schedule', 'entries']), note));
});

point('[1.4, 1.8, 2.10, 2.11] too little rest, the next stretch within 400 days, and what is entered, kept apart from the caller', ({ create, stories }) => {
  const roster = create();
  turns(roster, 'main', ['ann', 'bob'], { start: 10 });
  assert.deepEqual(roster.next({ person: 'bob', at: 0 }), { start: 10 + DAY, end: 10 + 2 * DAY });
  assert.deepEqual(roster.next({ person: 'ann', at: 99 }), { start: 99, end: 10 + DAY });
  assert.deepEqual(roster.tight({ from: 0, to: 4 * DAY, rest: DAY }), []);
  roster.addOverride({ person: 'ann', start: 2 * DAY - 5, end: 2 * DAY });
  assert.deepEqual(roster.tight({ from: 0, to: 4 * DAY, rest: DAY }), [
    { person: 'ann', off: 10 + DAY, on: 2 * DAY - 5, rest: DAY - 15 }, { person: 'bob', off: 2 * DAY - 5, on: 2 * DAY, rest: 5 },
    { person: 'ann', off: 2 * DAY, on: 2 * DAY + 10, rest: 10 },
  ]);
  const alone = create(), window = 400 * DAY;
  turns(alone, 'one', ['ann'], { turn: 28 * DAY });
  assert.deepEqual([5, LAST - 7, LAST].map((at) => alone.next({ person: 'ann', at })), [{ start: 5, end: 5 + window }, { start: LAST - 7, end: LAST }, null]);
  turns(alone, 'one', ['ann'], { start: window + 9 });
  assert.deepEqual([8, 9, 10].map((at) => alone.next({ person: 'ann', at })), [null, null, { start: window + 9, end: window + 10 }]);
  same(alone.entries().rotations, [{ id: 'one', level: 1, start: window + 9, end: null, turn: DAY, people: ['ann'], hours: null }]);
  const entry = { id: 'x', level: 1, start: 5, turn: DAY, people: ['ann'] };
  refused('INVALID', () => roster.setRotation({ ...entry, end: 5 }), () => roster.setRotation({ ...entry, hours: { from: 7, to: 7 } }),
    () => roster.setRotation({ ...entry, people: [] }), () => roster.setRotation({ ...entry, turn: 3599 }), () => roster.setRotation({ ...entry, more: 1 }),
    () => roster.removeAway({ id: 'O1' }), () => roster.removeOverride({ id: 'O01' }), () => roster.addAway({ person: 'ann', start: 5, end: 5 }),
    () => roster.cover({ person: 'ann', by: 'ann', from: 0, to: 9 }), () => roster.load({ from: 0, to: window + 1 }), () => roster.gaps({ from: 0, to: 9, least: 0 }));
  stories((r, note) => play(create(), createModel(), story(r, { addOverride: 2, setRotation: 1, addAway: 1, removeAway: 1 }, ['tight', 'next', 'entries']), note, { wrecking: true }));
});
