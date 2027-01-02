import test from 'node:test';
import assert from 'node:assert/strict';
import { createUptime } from '../src/services/uptime.js';

const DAY = 86_400;
const code = (wanted) => (error) => error.code === wanted;

function monitored(more = {}) {
  const uptime = createUptime();
  uptime.addService({ id: 'mail', since: 0, target: 99_000, ...more });
  return uptime;
}

test('down time is set against the promise', () => {
  const uptime = monitored();
  assert.deepEqual(uptime.addOutage({ service: 'mail', start: 1000, end: 1432, level: 'down' }), { id: 'O1' });
  assert.deepEqual(uptime.figure({ service: 'mail', from: 0, to: DAY }), {
    before: 0, planned: 0, blind: 0, down: 432, slow: 0, good: 85_968, counted: 86_400,
    availability: 99_500, allowed: 864, spent: 432, left: 432, outages: 1, longest: 432,
  });
});

test('planned work does not count', () => {
  const uptime = monitored();
  uptime.addOutage({ service: 'mail', start: 1000, end: 2000, level: 'down' });
  uptime.addPause({ kind: 'planned', services: null, start: 0, end: 2000 });
  const { planned, down, availability } = uptime.figure({ service: 'mail', from: 0, to: DAY });
  assert.deepEqual([planned, down, availability], [2000, 0, 100_000]);
});

test('each day has its row', () => {
  const uptime = monitored({ slowWeight: 50 });
  uptime.addOutage({ service: 'mail', start: DAY, end: DAY + 8640, level: 'slow' });
  assert.deepEqual(uptime.days({ service: 'mail', first: '1970-01-01', count: 2 }), [
    { day: '1970-01-01', counted: DAY, down: 0, slow: 0, availability: 100_000 },
    { day: '1970-01-02', counted: DAY, down: 0, slow: 8640, availability: 95_000 },
  ]);
});

test('two of three are enough', () => {
  const uptime = createUptime();
  for (const id of ['a', 'b', 'c']) uptime.addService({ id, since: 0, target: 99_000 });
  uptime.addOutage({ service: 'a', start: 0, end: 200, level: 'down' });
  uptime.addOutage({ service: 'b', start: 100, end: 300, level: 'down' });
  const { down, good } = uptime.together({ services: ['a', 'b', 'c'], need: 2, from: 0, to: 1000 });
  assert.deepEqual([down, good], [100, 900]);
});

test('the moment the promise broke is found', () => {
  const uptime = monitored();
  uptime.addOutage({ service: 'mail', start: 100, level: 'down' });
  assert.deepEqual(uptime.exhausted({ service: 'mail', from: 0, to: 1000 }), { at: 111 });
  uptime.endOutage({ id: 'O1', end: 110 });
  assert.deepEqual(uptime.exhausted({ service: 'mail', from: 0, to: 1000 }), { at: null });
  assert.throws(() => uptime.endOutage({ id: 'O1', end: 120 }), code('STATE'));
});
