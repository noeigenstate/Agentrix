const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ENCODER = new TextEncoder();

export const utf8 = (text) => ENCODER.encode(text);

// The text of UTF-8 bytes, or null when they are not valid UTF-8.
export function fromUtf8(bytes) {
  try {
    return DECODER.decode(bytes);
  } catch {
    return null;
  }
}

// One character U+0000 to U+00FF for each byte.
export const latin1 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');

// Joins pieces into a new Uint8Array: a number is one byte, a string is one byte per character, the rest are bytes.
export function join(pieces) {
  const parts = pieces.map((piece) => {
    if (typeof piece === 'number') return [piece];
    return typeof piece === 'string' ? Buffer.from(piece, 'latin1') : piece;
  });
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
