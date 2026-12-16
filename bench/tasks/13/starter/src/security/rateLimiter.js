// Integer milli-token buckets per tenant and bucket. Draft: nothing works yet.
import { systemClock } from '../core/clock.js';

export const DEFAULT_RATE_LIMITS = {};

export function createRateLimiter({ clock = systemClock, limits = DEFAULT_RATE_LIMITS } = {}) {
  throw new Error('not implemented');
}
