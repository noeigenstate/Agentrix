// Rules of section 2 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoster } from '../src/services/roster.js';

const code = (wanted) => (error) => error.code === wanted;
const HOUR = 3600, DAY = 24 * HOUR;

function pair(more = {}) {
  const roster = createRoster();
  roster.setRotation({ id: 'main', level: 1, start: 0, turn: DAY, people: ['ann', 'bob'], ...more });
  return roster;
}

test('2.1 2.2 hours may pass midnight and never stop the turns', () => {
  const roster = pair({ hours: { from: 22 * HOUR, to: 6 * HOUR } });
  assert.deepEqual(roster.schedule({ from: 20 * HOUR, to: 2 * DAY }).map(({ start, person }) => [start / HOUR, person]),
    [[20, null], [22, 'ann'], [24, 'bob'], [30, null], [46, 'bob']]);
});

test('2.3 2.4 with everybody away the next rotation takes over, and an override ignores absence', () => {
  const roster = pair();
  roster.setRotation({ id: 'aid', level: 1, start: 0, turn: DAY, people: ['cid'] });
  assert.equal(roster.duty({ at: 0 }).source, 'aid');
  roster.addAway({ person: 'cid', start: 0, end: DAY });
  assert.deepEqual(roster.duty({ at: 0 }), { person: 'ann', source: 'main' });
  roster.addOverride({ person: 'cid', start: 0, end: 10 });
  roster.addOverride({ person: 'eva', start: 0, end: 5 });
  assert.deepEqual([0, 5, 10].map((at) => roster.duty({ at }).person), ['eva', 'cid', 'ann']);
});

test('2.6 2.8 2.10 stretches look at people only', () => {
  const roster = pair({ people: ['ann', 'ann', 'bob'] });
  roster.addOverride({ person: 'ann', start: 2 * DAY + HOUR, end: 2 * DAY + 2 * HOUR });
  assert.deepEqual(roster.load({ from: 0, to: 3 * DAY })[0], { person: 'ann', seconds: 49 * HOUR, night: 17 * HOUR, weekend: HOUR, stretches: 2, longest: 2 * DAY });
  assert.deepEqual(roster.tight({ from: 0, to: 3 * DAY, rest: HOUR + 1 }), [
    { person: 'ann', off: 2 * DAY, on: 2 * DAY + HOUR, rest: HOUR }, { person: 'bob', off: 2 * DAY + HOUR, on: 2 * DAY + 2 * HOUR, rest: HOUR },
  ]);
  assert.deepEqual(roster.tight({ from: 0, to: 3 * DAY, rest: HOUR }), []);
});

test('2.9 a trade swaps both people and fails whole', () => {
  const roster = pair();
  assert.throws(() => roster.trade({ first: 'ann', second: 'bob', from: 0, to: DAY }), code('STATE'));
  assert.deepEqual(roster.trade({ first: 'ann', second: 'bob', from: 10, to: 2 * DAY }), { overrides: ['O1', 'O2'] });
  assert.deepEqual(roster.handovers({ from: 0, to: 2 * DAY }), [{ at: 10, from: 'ann', to: 'bob' }, { at: DAY, from: 'bob', to: 'ann' }]);
});

test('2.11 the search ends after 400 days', () => {
  const roster = createRoster();
  roster.addOverride({ person: 'ann', start: 400 * DAY, end: 400 * DAY + 1 });
  assert.equal(roster.next({ person: 'ann', at: 0 }), null);
  assert.deepEqual(roster.next({ person: 'ann', at: 1 }), { start: 400 * DAY, end: 400 * DAY + 1 });
  assert.equal(roster.next({ person: 'ann', at: 4_102_444_800 }), null);
});
