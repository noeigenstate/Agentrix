import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, matchesCron, nextRuns } from '../src/cron.js';

test('parses five fields and the @daily alias', () => {
  const parsed = parseCron('30 9 * * 1-5');
  assert.deepEqual(parsed.minute, [30]);
  assert.deepEqual(parsed.hour, [9]);
  assert.deepEqual(parsed.dayOfWeek, [1, 2, 3, 4, 5]);
  assert.deepEqual(parseCron('@daily').hour, [0]);
});

test('matches a date in UTC', () => {
  assert.equal(matchesCron('30 9 * * *', new Date('2024-05-06T09:30:00Z')), true);
  assert.equal(matchesCron('30 9 * * *', new Date('2024-05-06T09:31:00Z')), false);
});

test('finds the next three runs', () => {
  const runs = nextRuns('0 */6 * * *', new Date('2024-05-06T01:00:00Z'), 3);
  assert.deepEqual(runs.map(date => date.toISOString()),
    ['2024-05-06T06:00:00.000Z', '2024-05-06T12:00:00.000Z', '2024-05-06T18:00:00.000Z']);
});
