import { fail } from '../core/errors.js';
import { isCount, isFiniteJsonValue, isIdentifier, isPlainObject, isReason } from '../core/validate.js';
import { createJob } from '../routing/plan.js';

const ACTIONS = new Set(['accepted', 'delivered', 'retry', 'dead', 'quarantined', 'replay']);

function check(ok) {
  if (!ok) fail('BAD_STATE');
}

// dueAt belongs to pending rows and failedAt to failed rows; a persisted row is never sending.
function hasStatusFields(row) {
  if (row.status === 'pending') return isCount(row.dueAt) && row.failedAt === null && (row.reason === null || isReason(row.reason));
  if (row.status === 'delivered') return row.dueAt === null && row.failedAt === null && row.reason === null;
  return row.status === 'failed' && row.dueAt === null && isCount(row.failedAt) && isReason(row.reason);
}

function readRow(row, endpoints) {
  check(isPlainObject(row) && isIdentifier(row.eventId) && isIdentifier(row.type) && isIdentifier(row.key));
  check(endpoints.includes(row.endpoint) && row.id === `${row.eventId}:${row.endpoint}`);
  check(Object.hasOwn(row, 'body') && isFiniteJsonValue(row.body) && isCount(row.attempts) && hasStatusFields(row));
  const replays = Object.hasOwn(row, 'replays') ? row.replays : 0;
  const quarantined = Object.hasOwn(row, 'quarantined') ? row.quarantined : false;
  check(isCount(replays) && typeof quarantined === 'boolean');
  const { id, eventId, type, key, endpoint, body, status, attempts, dueAt, reason, failedAt } = row;
  return { id, eventId, type, key, endpoint, body, status, attempts, dueAt, reason, failedAt, replays, quarantined };
}

function readNonce(entry) {
  check(isPlainObject(entry) && isIdentifier(entry.nonce) && isCount(entry.expiresAt));
  return { nonce: entry.nonce, expiresAt: entry.expiresAt };
}

function readAuditRow(entry, index) {
  check(isPlainObject(entry) && entry.seq === index + 1 && isCount(entry.at));
  check(ACTIONS.has(entry.action) && typeof entry.id === 'string' && entry.id !== '');
  return { seq: entry.seq, at: entry.at, action: entry.action, id: entry.id };
}

function assertUnique(jobs) {
  check(new Set(jobs.map((job) => job.id)).size === jobs.length);
}

function readCurrent(data, endpoints, now) {
  check(Array.isArray(data.jobs) && Array.isArray(data.nonces));
  const audit = Object.hasOwn(data, 'audit') ? data.audit : [];
  check(Array.isArray(audit));
  const jobs = data.jobs.map((row) => readRow(row, endpoints));
  assertUnique(jobs);
  const nonces = data.nonces.map(readNonce).filter((entry) => now <= entry.expiresAt);
  return { jobs, nonces, audit: audit.map(readAuditRow) };
}

// Version 1 values are kept as stored, including 0, false, "" and null payloads and a dueAt of 0.
function readLegacyItem(item, endpoints) {
  check(isPlainObject(item) && isIdentifier(item.eventId) && isIdentifier(item.type) && isIdentifier(item.key));
  check(isIdentifier(item.to) && endpoints.includes(item.to) && isCount(item.dueAt));
  check(Object.hasOwn(item, 'payload') && isFiniteJsonValue(item.payload));
  const event = { id: item.eventId, type: item.type, key: item.key };
  return createJob(event, item.to, item.payload, item.dueAt);
}

function readLegacy(data, endpoints) {
  check(Array.isArray(data.queue));
  const jobs = data.queue.map((item) => readLegacyItem(item, endpoints));
  assertUnique(jobs);
  return { jobs, nonces: [], audit: [] };
}

// Returns the normalised state and whether it came from version 1 and must be written back at once.
export function upgradeState(data, endpoints, now) {
  check(isPlainObject(data));
  const upgraded = data.version === 1;
  check(upgraded || data.version === 2);
  const state = upgraded ? readLegacy(data, endpoints) : readCurrent(data, endpoints, now);
  return { state: { version: 2, ...state, nextAuditSeq: state.audit.length + 1 }, upgraded };
}
