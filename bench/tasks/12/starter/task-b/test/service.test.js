import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimeService } from '../src/service/timeService.js';

function memoryRepo() {
  const entries = [];
  return {
    add: entry => { const saved = { id: entries.length + 1, ...entry }; entries.push(saved); return { ...saved }; },
    get: id => entries.find(entry => entry.id === id) ?? null,
    list: () => entries.map(entry => ({ ...entry })),
    remove: () => false,
  };
}

test('the service logs time and sums it per project', () => {
  const service = createTimeService(memoryRepo(), { now: () => new Date('2024-03-01T12:00:00Z') });
  const entry = service.logTime({ project: 'web', minutes: 30 });
  assert.deepEqual(entry, { id: 1, project: 'web', minutes: 30, date: '2024-03-01', note: '' });
  assert.equal(service.summary().totalMinutes, 30);
});
