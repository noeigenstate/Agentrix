import { fail } from '../core/errors.js';
import { isIdentifier } from '../core/validate.js';

const TIME = /^(0|[1-9][0-9]*)$/;
const SIGNATURE = /^v1=([0-9a-f]{64})$/;

// Header objects from Node HTTP have a null prototype, so only own string values count.
function readHeader(headers, name) {
  const value = Object.hasOwn(headers, name) ? headers[name] : undefined;
  if (typeof value !== 'string') fail('AUTH');
  return value;
}

export function readSignatureHeaders(headers) {
  if (headers === null || typeof headers !== 'object') fail('AUTH');
  const timeText = readHeader(headers, 'x-time');
  const nonce = readHeader(headers, 'x-nonce');
  const signature = SIGNATURE.exec(readHeader(headers, 'x-signature'));
  const time = Number(timeText);
  if (!TIME.test(timeText) || !Number.isSafeInteger(time) || !isIdentifier(nonce) || !signature) fail('AUTH');
  return { timeText, time, nonce, digest: Buffer.from(signature[1], 'hex') };
}
