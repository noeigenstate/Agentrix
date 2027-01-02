// The sizes both sides agree on. The hub refuses a request above `maxBytes`, counted in bytes of the whole request.
import { requireCount } from '../util/guard.js';

const DEFAULTS = { maxOps: 40, maxBytes: 16_384, pageSize: 100, attempts: 4, retryMs: 500, sessionMs: 12 * 3_600_000 };

// What a deliver request needs around its ops: type, session, key, range.
export const ENVELOPE_BYTES = 256;

export function readLimits(given = {}) {
  const limits = { ...DEFAULTS, ...given };
  for (const name of Object.keys(limits)) requireCount(limits[name], name, { min: 1 });
  requireCount(limits.maxBytes, 'maxBytes', { min: 2 * ENVELOPE_BYTES });
  return limits;
}
