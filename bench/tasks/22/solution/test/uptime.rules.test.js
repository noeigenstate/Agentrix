// Rules of section 6 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUptime } from '../src/services/uptime.js';

const code = (wanted) => (error) => error.code === wanted;
const DAY = 86_400;

function monitored(outages = [], more = {}) {
  const uptime = createUptime();
  uptime.addService({ id: 's', since: 0, target: 90_000, slowWeight: 30, ...more });
  for (const [start, end, level = 'down'] of outages) uptime.addOutage({ service: 's', start, end, level });
  return uptime;
}

test('6.1 6.5 time that does not count bridges an outage, good time ends it', () => {
  const uptime = monitored([[10, 50], [40, 60, 'slow'], [70, 80, 'slow']], { since: 5 });
  uptime.addPause({ kind: 'blind', services: ['s'], start: 20, end: 30 });
  uptime.addPause({ kind: 'planned', services: null, start: 25, end: 30 });
  assert.deepEqual(uptime.figure({ service: 's', from: 0, to: 105 }), {
    before: 5, planned: 5, blind: 5, down: 30, slow: 20, good: 40, counted: 90, availability: 60_000, allowed: 9, spent: 36, left: -27, outages: 2, longest: 40,
  });
});

test('6.3 one bad second never shows as all good, also over a century', () => {
  const { availability } = monitored([[7, 8]]).figure({ service: 's', from: 0, to: 4_102_444_800 });
  assert.equal(availability, 99_999);
  assert.equal(monitored().figure({ service: 's', from: 0, to: 4_102_444_800 }).availability, 100_000);
});

test('6.6 local days begin earlier in the east', () => {
  const rows = monitored([[DAY - 480 * 60, DAY]]).days({ service: 's', first: '1970-01-01', count: 2, offset: 480 });
  assert.deepEqual(rows.map(({ counted, down }) => [counted, down]), [[DAY - 28_800, 0], [DAY, 28_800]]);
  assert.throws(() => monitored().days({ service: 's', first: '1970-02-29', count: 1 }), code('INVALID'));
});

test('6.7 members that do not count leave the vote', () => {
  const uptime = monitored([[0, 20], [20, 40, 'slow']]);
  uptime.addService({ id: 't', since: 10, target: 0 });
  const { uncounted, down, slow, good } = uptime.together({ services: ['s', 't'], need: 2, from: 0, to: 50 });
  assert.deepEqual([uncounted, down, slow, good], [10, 10, 20, 10]);
});

test('6.8 6.9 burning fast, and the second it is used up', () => {
  const uptime = monitored([[0, 100, 'slow']]);
  assert.deepEqual(uptime.burn({ service: 's', at: 200, long: 200, short: 50, rate: 1 }), { long: 150, short: 0, alarm: false });
  assert.deepEqual(uptime.burn({ service: 's', at: 100, long: 200, short: 50, rate: 300 }), { long: 300, short: 300, alarm: true });
  assert.deepEqual(uptime.exhausted({ service: 's', from: 0, to: 200 }), { at: 67 });
  assert.deepEqual(uptime.exhausted({ service: 's', from: 0, to: 300 }), { at: null });
});
