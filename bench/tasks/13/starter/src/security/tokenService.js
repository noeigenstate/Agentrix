// HMAC-SHA256 signed tokens with key rotation and persisted revocation. Draft: nothing works yet.
import { systemClock } from '../core/clock.js';

export function createTokenService({ engine, keys, activeKid, clock = systemClock }) {
  throw new Error('not implemented');
}
