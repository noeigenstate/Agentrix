// Node leases with fencing epochs, expiry reclaim, completion and failure. Draft: nothing works yet.

export const LEASE_STATUSES = [];

export function createLeaseManager({ engine, maxConcurrentWorkers = 16, defaultLeaseTtlMs = 10000 }) {
  throw new Error('not implemented');
}
