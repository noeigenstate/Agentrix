import { fail } from '../core/errors.js';
import { upgradeState } from './migrate.js';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// A sending row is stored as the pending record it was before this send; only persistent fields reach the disk.
function persistRow(row) {
  const { id, eventId, type, key, endpoint, body, attempts, dueAt, reason, failedAt, replays, quarantined } = row;
  const status = row.status === 'sending' ? 'pending' : row.status;
  return { id, eventId, type, key, endpoint, body, status, attempts, dueAt, reason, failedAt, replays, quarantined };
}

export function encodeState(state) {
  return Buffer.from(JSON.stringify({
    version: 2,
    jobs: state.jobs.map(persistRow),
    nonces: state.nonces.map(({ nonce, expiresAt }) => ({ nonce, expiresAt })),
    audit: state.audit.map(({ seq, at, action, id }) => ({ seq, at, action, id })),
  }));
}

export function decodeState(bytes, endpoints, now) {
  let data;
  try {
    data = JSON.parse(UTF8.decode(bytes));
  } catch {
    fail('BAD_STATE');
  }
  return upgradeState(data, endpoints, now);
}

export function emptyState() {
  return { version: 2, jobs: [], nonces: [], audit: [], nextAuditSeq: 1 };
}
