import { createHmac } from 'node:crypto';
import { fail } from '../core/errors.js';
import { readSignatureHeaders } from './headers.js';

const WINDOW_MS = 300000;

// Senders may pretty-print JSON, so the signature covers the compact form of the document.
function signedText(raw) {
  const text = raw.toString('utf8');
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

export function verifySignature({ secret, raw, headers, now }) {
  const { time, nonce, signature } = readSignatureHeaders(headers);
  if (now - time > WINDOW_MS) fail('AUTH');
  const digest = createHmac('sha256', secret).update(`${time}.${nonce}.${signedText(raw)}`).digest('hex');
  if (signature !== `v1=${digest}`) fail('AUTH');
}
