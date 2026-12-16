import { ValidationError } from './errors.js';

const table = new Uint32Array(256);
for (let i = 0; i < table.length; i++) {
  let value = i;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xEDB88320 : 0);
  }
  table[i] = value;
}

export function crc32(input, previous = 0) {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  if (!(bytes instanceof Uint8Array)) {
    throw new ValidationError('Expected a string or byte array', { details: { field: 'input' } });
  }
  let crc = previous ^ 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export function crc32Hex(input) {
  return crc32(input).toString(16).padStart(8, '0');
}
