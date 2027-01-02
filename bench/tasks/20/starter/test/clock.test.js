import test from 'node:test';
import assert from 'node:assert/strict';
import { createStampClock } from '../src/clock/stamp-clock.js';
import { formatStamp, isLater, isStamp, parseStamp } from '../src/clock/stamps.js';
import { addDays, dayOf, daysBetween, requireDay, spanOf } from '../src/time/day.js';
import { formatMinute, formatSpan, parseSpan, parseTime } from '../src/time/format.js';
import { MINUTE, START, createTime, stampAt } from '../sim/kit.js';

const code = expected => error => error.code === expected;

test('a stamp is text and comes back as its parts', () => {
  const parts = { wall: START + 123, count: 7, node: 'n03' };
  assert.equal(formatStamp(parts), '20260306T120000123Z.0007.n03');
  assert.deepEqual(parseStamp(formatStamp(parts)), parts);
  for (const bad of ['', '20260306T120000123Z.7.n03', null, 5]) {
    assert.equal(isStamp(bad), false);
    assert.throws(() => parseStamp(bad), code('INVALID'));
  }
});

test('stamps order by time, then count, then notebook', () => {
  const ordered = [stampAt(1, 'n02'), stampAt(1, 'n03'), stampAt(1, 'n01', 1), stampAt(2, 'n01')];
  assert.deepEqual([...ordered].reverse().sort(), ordered);
  assert.ok(isLater(ordered[1], ordered[0]));
  assert.ok(!isLater(ordered[0], ordered[0]));
  assert.ok(isLater(ordered[0], null));
});

test('own stamps rise while the clock runs, stands still or is set back', () => {
  const time = createTime(), clock = createStampClock({ node: 'n01', now: time.now });
  const stamps = [clock.next()];
  time.pass(MINUTE);
  stamps.push(clock.next(), clock.next());
  time.pass(-90 * MINUTE);
  stamps.push(clock.next(), clock.next());
  assert.deepEqual([...stamps].sort(), stamps);
  assert.equal(new Set(stamps).size, stamps.length);
  assert.equal(clock.ahead(), 90 * MINUTE);
});

test('a stamp seen from a notebook whose clock is fast is topped by the next own one', () => {
  const time = createTime(), clock = createStampClock({ node: 'n01', now: time.now });
  clock.next();
  clock.observe(stampAt(200, 'n02', 4));
  const own = clock.next();
  assert.ok(own > stampAt(200, 'n02', 4));
  assert.equal(parseStamp(own).wall, START + 200 * MINUTE);
});

test('a stamp seen from a slow notebook changes nothing', () => {
  const time = createTime(), clock = createStampClock({ node: 'n01', now: time.now });
  const before = clock.next();
  clock.observe(stampAt(-200, 'n02', 9));
  time.pass(1);
  const after = clock.next();
  assert.ok(after > before);
  assert.deepEqual(parseStamp(after), { wall: START + 1, count: 0, node: 'n01' });
});

test('the count moves on to the next millisecond when it is full', () => {
  const clock = createStampClock({ node: 'n01', now: createTime().now });
  clock.observe(stampAt(5, 'n02', 9999));
  assert.deepEqual(parseStamp(clock.next()), { wall: START + 5 * MINUTE + 1, count: 0, node: 'n01' });
});

test('a station day runs from six to six', () => {
  assert.equal(dayOf(Date.UTC(2026, 2, 7, 5, 59)), '2026-03-06');
  assert.equal(dayOf(Date.UTC(2026, 2, 7, 6)), '2026-03-07');
  const { from, to } = spanOf('2026-03-07');
  assert.equal(from, Date.UTC(2026, 2, 7, 6));
  assert.equal(dayOf(to - 1), '2026-03-07');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.deepEqual(daysBetween('2026-03-30', '2026-04-01'), ['2026-03-30', '2026-03-31', '2026-04-01']);
  assert.throws(() => requireDay('2026-02-30'), code('INVALID'));
});

test('times and spans are read and written', () => {
  assert.equal(parseTime('2026-03-06T17:20Z'), Date.UTC(2026, 2, 6, 17, 20));
  assert.throws(() => parseTime('2026-03-06 17:20'), code('INVALID'));
  assert.equal(formatMinute(Date.UTC(2026, 2, 6, 17, 20, 59)), '2026-03-06 17:20');
  assert.equal(parseSpan('12h'), 12 * 60 * MINUTE);
  assert.throws(() => parseSpan('half a day'), code('INVALID'));
  assert.deepEqual([45_000, 12 * MINUTE, 185 * MINUTE, 52 * 60 * MINUTE].map(formatSpan), ['45 s', '12 min', '3 h 05 min', '2 d 4 h']);
});
