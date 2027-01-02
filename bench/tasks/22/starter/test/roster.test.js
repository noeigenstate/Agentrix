import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoster } from '../src/services/roster.js';

const HOUR = 3600, DAY = 24 * HOUR;
const code = (wanted) => (error) => error.code === wanted;

function nights() {
  const roster = createRoster();
  roster.setRotation({ id: 'main', level: 1, start: 0, turn: DAY, people: ['ann', 'bob'] });
  return roster;
}

test('people take turns', () => {
  assert.deepEqual(nights().schedule({ from: 0, to: 3 * DAY }), [
    { start: 0, end: DAY, person: 'ann', source: 'main' },
    { start: DAY, end: 2 * DAY, person: 'bob', source: 'main' },
    { start: 2 * DAY, end: 3 * DAY, person: 'ann', source: 'main' },
  ]);
});

test('an override goes before the rotation, and somebody away is replaced', () => {
  const roster = nights();
  assert.deepEqual(roster.addOverride({ person: 'cid', start: 0, end: HOUR }), { id: 'O1' });
  assert.deepEqual(roster.addAway({ person: 'bob', start: DAY, end: 2 * DAY }), { id: 'A1' });
  assert.deepEqual(roster.duty({ at: 0 }), { person: 'cid', source: 'O1' });
  assert.deepEqual(roster.duty({ at: DAY }), { person: 'ann', source: 'main' });
});

test('hours leave gaps', () => {
  const roster = createRoster();
  roster.setRotation({ id: 'day', level: 1, start: 0, turn: DAY, people: ['ann'], hours: { from: 8 * HOUR, to: 20 * HOUR } });
  assert.deepEqual(roster.gaps({ from: 0, to: DAY }), [{ start: 0, end: 8 * HOUR }, { start: 20 * HOUR, end: DAY }]);
  assert.deepEqual(roster.next({ person: 'ann', at: 0 }), { start: 8 * HOUR, end: 20 * HOUR });
});

test('the load is counted per person', () => {
  assert.deepEqual(nights().load({ from: 0, to: 3 * DAY }), [
    { person: 'ann', seconds: 2 * DAY, night: 16 * HOUR, weekend: DAY, stretches: 2, longest: DAY },
    { person: 'bob', seconds: DAY, night: 8 * HOUR, weekend: 0, stretches: 1, longest: DAY },
  ]);
});

test('covering turns somebody\'s duty into overrides', () => {
  const roster = nights();
  assert.deepEqual(roster.cover({ person: 'bob', by: 'cid', from: 0, to: 4 * DAY }), { overrides: ['O1', 'O2'] });
  assert.equal(roster.duty({ at: 3 * DAY }).person, 'cid');
  assert.throws(() => roster.removeOverride({ id: 'O9' }), code('NOT_FOUND'));
});
