import { systemClock } from '../core/clock.js';
import { RateLimitError, ValidationError } from '../core/errors.js';
import { isPlainObject, validateIntInRange } from '../core/validators.js';

export const DEFAULT_RATE_LIMITS = Object.freeze({
  api: Object.freeze({ capacity: 60, refillPerSec: 30 }),
  submit: Object.freeze({ capacity: 10, refillPerSec: 2 }),
});

export function createRateLimiter({ clock = systemClock, limits = DEFAULT_RATE_LIMITS } = {}) {
  if (!isPlainObject(limits)) throw new ValidationError('Invalid limits', { details: { field: 'limits' } });
  const buckets = new Map();
  for (const [name, config] of Object.entries(limits)) {
    const capacity = validateIntInRange(config?.capacity, 'limits', 1, 1000000);
    const refillPerSec = validateIntInRange(config?.refillPerSec, 'limits', 1, 1000000);
    buckets.set(name, { capacity, refillPerSec, states: new Map() });
  }

  function refill(key, bucket) {
    const config = buckets.get(bucket);
    if (!config) throw new ValidationError('Unknown bucket', { details: { field: 'bucket' } });
    const { capacity, refillPerSec, states } = config;
    const lastMs = clock.now();
    const full = capacity * 1000;
    const previous = states.get(key);
    const elapsed = previous ? Math.max(0, lastMs - previous.lastMs) : 0;
    const tokensMilli = previous ? Math.min(full, previous.tokensMilli + elapsed * refillPerSec) : full;
    return { limit: capacity, refillPerSec, states, lastMs, tokensMilli };
  }

  return {
    consume(key, bucket = 'api') {
      const { limit, refillPerSec, states, lastMs, tokensMilli } = refill(key, bucket);
      if (tokensMilli < 1000) {
        states.set(key, { lastMs, tokensMilli });
        const retryAfterMs = Math.ceil((1000 - tokensMilli) / refillPerSec);
        throw new RateLimitError('Rate limit reached', { details: { bucket, limit, remaining: 0, retryAfterMs } });
      }
      states.set(key, { lastMs, tokensMilli: tokensMilli - 1000 });
      return { limit, remaining: Math.floor((tokensMilli - 1000) / 1000), retryAfterMs: 0 };
    },
    peek(key, bucket = 'api') {
      const { limit, tokensMilli } = refill(key, bucket);
      return { limit, remaining: Math.floor(tokensMilli / 1000), tokensMilli };
    },
    reset() {
      for (const { states } of buckets.values()) states.clear();
    },
  };
}
