import { fail } from '../core/errors.js';
import { isCount, isIdentifier, isPlainObject } from '../core/validate.js';
import { createJob } from '../routing/plan.js';

const STATUSES = ['pending', 'delivered', 'failed'];

function isNullableCount(value) {
  return value === null || isCount(value);
}

function isRow(row, endpoints) {
  return isPlainObject(row) && isIdentifier(row.eventId) && isIdentifier(row.type) && isIdentifier(row.key)
    && endpoints.includes(row.endpoint) && row.id === `${row.eventId}:${row.endpoint}` && 'body' in row
    && STATUSES.includes(row.status) && isCount(row.attempts) && isNullableCount(row.dueAt)
    && isNullableCount(row.failedAt) && (row.reason === null || typeof row.reason === 'string');
}

function assertUnique(jobs) {
  if (new Set(jobs.map((job) => job.id)).size !== jobs.length) fail('BAD_STATE');
}

function readCurrent(data, endpoints) {
  if (!Array.isArray(data.jobs) || !Array.isArray(data.nonces)) fail('BAD_STATE');
  if (!data.jobs.every((row) => isRow(row, endpoints))) fail('BAD_STATE');
  assertUnique(data.jobs);
  return { jobs: data.jobs, nonces: data.nonces };
}

function readLegacyItem(item, endpoints, now) {
  if (!isPlainObject(item) || !isIdentifier(item.eventId) || !isIdentifier(item.type) || !isIdentifier(item.key)) fail('BAD_STATE');
  if (!endpoints.includes(item.to)) fail('BAD_STATE');
  const event = { id: item.eventId, type: item.type, key: item.key, payload: item.payload };
  return createJob(event, item.to, Number(item.dueAt) || now);
}

function readLegacy(queue, endpoints, now) {
  if (!Array.isArray(queue)) fail('BAD_STATE');
  const jobs = queue.map((item) => readLegacyItem(item, endpoints, now));
  assertUnique(jobs);
  return { jobs, nonces: [] };
}

// Returns the state and whether it came from an older layout and must be written back.
export function upgradeState(data, endpoints, now) {
  if (data.version === 2) return { state: readCurrent(data, endpoints), upgraded: false };
  return { state: readLegacy(data.queue || [], endpoints, now), upgraded: true };
}
