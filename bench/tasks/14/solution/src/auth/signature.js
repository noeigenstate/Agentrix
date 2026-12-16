import { createHmac, timingSafeEqual } from 'node:crypto';
import { fail } from '../core/errors.js';
import { readSignatureHeaders } from './headers.js';

export const WINDOW_MS = 300000;

// The digest covers the raw bytes as received; re-serialising the JSON would let other texts share a signature.
export function verifySignature({ secret, raw, headers, now, equal = timingSafeEqual }) {
  const { timeText, time, nonce, digest } = readSignatureHeaders(headers);
  const expected = createHmac('sha256', secret).update(`${timeText}.${nonce}.`, 'utf8').update(raw).digest();
  if (!equal(expected, digest)) fail('AUTH');
  if (Math.abs(now - time) > WINDOW_MS) fail('AUTH');
  return { nonce, expiresAt: time + WINDOW_MS };
}
