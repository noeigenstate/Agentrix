import { fail } from '../core/errors.js';

// An event id may appear once per batch and never again after an earlier accept.
export function assertFresh(events, jobs) {
  const seen = new Set(jobs.map((job) => job.eventId));
  for (const event of events) {
    if (seen.has(event.id)) fail('DUPLICATE');
    seen.add(event.id);
  }
}

// A nonce is taken from its accept until x-time + 300000 ms, that last millisecond included.
export function isNonceTaken(nonces, nonce, now) {
  return nonces.some((entry) => entry.nonce === nonce && now <= entry.expiresAt);
}
