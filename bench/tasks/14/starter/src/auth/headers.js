import { fail } from '../core/errors.js';

export function readSignatureHeaders(headers) {
  const time = Number(headers?.['x-time']);
  const nonce = headers?.['x-nonce'];
  const signature = headers?.['x-signature'];
  if (!time || typeof nonce !== 'string' || typeof signature !== 'string') fail('AUTH');
  if (!signature.startsWith('v1=')) fail('AUTH');
  return { time, nonce, signature };
}
