// Base32, Base64URL, LEB128 varints, CRC-32 and checksummed TLV frames.

export class CodecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CodecError';
  }
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const MAGIC = [0x54, 0x4c, 0x56, 0x01];

function requireBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
}

function requireString(value) {
  if (typeof value !== 'string') throw new TypeError('str must be a string');
}

function readFlag(options, name, fallback) {
  if (options === undefined) return fallback;
  if (options === null || typeof options !== 'object') throw new TypeError('options must be an object');
  const value = options[name] === undefined ? fallback : options[name];
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean`);
  return value;
}

// Packs bytes into groups of `bits` bits, most significant first, padding the last group with zero bits.
function toDigits(bytes, bits, alphabet) {
  let out = '';
  let buffer = 0;
  let count = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    count += 8;
    while (count >= bits) {
      count -= bits;
      out += alphabet[(buffer >> count) & ((1 << bits) - 1)];
    }
    buffer &= (1 << count) - 1;
  }
  if (count > 0) out += alphabet[(buffer << (bits - count)) & ((1 << bits) - 1)];
  return out;
}

// Unpacks digits back to bytes; leftover bits must be zero.
function fromDigits(text, bits, alphabet, name) {
  const out = [];
  let buffer = 0;
  let count = 0;
  for (const ch of text) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) throw new CodecError(`invalid ${name} character: ${JSON.stringify(ch)}`);
    buffer = (buffer << bits) | digit;
    count += bits;
    if (count >= 8) {
      count -= 8;
      out.push((buffer >> count) & 255);
      buffer &= (1 << count) - 1;
    }
  }
  if (buffer !== 0) throw new CodecError(`${name} has non-zero trailing bits`);
  return Uint8Array.from(out);
}

export function encodeBase32(bytes, options = {}) {
  requireBytes(bytes);
  const padding = readFlag(options, 'padding', true);
  const text = toDigits(bytes, 5, BASE32);
  return padding ? text.padEnd(Math.ceil(text.length / 8) * 8, '=') : text;
}

export function decodeBase32(str, options = {}) {
  requireString(str);
  const ignoreCase = readFlag(options, 'ignoreCase', false);
  const text = ignoreCase ? str.toUpperCase() : str;
  const data = text.replace(/=+$/, '');
  const pads = text.length - data.length;
  if (data.includes('=')) throw new CodecError('"=" may only appear at the end');
  if (pads && (text.length % 8 !== 0 || ![1, 3, 4, 6].includes(pads))) throw new CodecError('invalid Base32 padding');
  if ([1, 3, 6].includes(data.length % 8)) throw new CodecError('invalid Base32 length');
  return fromDigits(data, 5, BASE32, 'Base32');
}

export function encodeBase64Url(bytes) {
  requireBytes(bytes);
  return toDigits(bytes, 6, BASE64URL);
}

export function decodeBase64Url(str) {
  requireString(str);
  if (str.length % 4 === 1) throw new CodecError('invalid Base64URL length');
  return fromDigits(str, 6, BASE64URL, 'Base64URL');
}

export function encodeVarint(value) {
  if (typeof value !== 'number') throw new TypeError('value must be a number');
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`value out of range: ${value}`);
  const out = [];
  let rest = value;
  do {
    const low = rest % 128;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? low | 0x80 : low);
  } while (rest > 0);
  return Uint8Array.from(out);
}

export function decodeVarint(bytes, offset = 0) {
  requireBytes(bytes);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError(`invalid offset: ${offset}`);
  if (offset >= bytes.length) throw new CodecError('offset is past the end');
  let value = 0;
  for (let i = 0; i < 8; i += 1) {
    if (offset + i >= bytes.length) throw new CodecError('truncated varint');
    const byte = bytes[offset + i];
    value += (byte & 0x7f) * 2 ** (7 * i);
    if (!(byte & 0x80)) {
      if (i > 0 && byte === 0) throw new CodecError('over-long varint');
      if (value > Number.MAX_SAFE_INTEGER) throw new CodecError('varint is larger than MAX_SAFE_INTEGER');
      return { value, bytesRead: i + 1 };
    }
  }
  throw new CodecError('varint longer than 8 bytes');
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes) {
  requireBytes(bytes);
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeTlvFrame(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const parts = [Uint8Array.from(MAGIC)];
  for (const record of records) {
    if (record === null || typeof record !== 'object') throw new CodecError('each record must be an object');
    const { tag, value } = record;
    if (!Number.isSafeInteger(tag) || tag < 0) throw new CodecError(`invalid tag: ${tag}`);
    if (!(value instanceof Uint8Array)) throw new CodecError('record value must be a Uint8Array');
    parts.push(encodeVarint(tag), encodeVarint(value.length), value);
  }
  const body = concat(parts);
  const crc = crc32(body);
  return concat([body, Uint8Array.from([crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255])]);
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function decodeTlvFrame(bytes) {
  requireBytes(bytes);
  if (bytes.length < 8) throw new CodecError('frame is too short');
  if (MAGIC.some((byte, i) => bytes[i] !== byte)) throw new CodecError('bad frame header');
  const end = bytes.length - 4;
  const stored = ((bytes[end] << 24) | (bytes[end + 1] << 16) | (bytes[end + 2] << 8) | bytes[end + 3]) >>> 0;
  if (crc32(bytes.subarray(0, end)) !== stored) throw new CodecError('CRC-32 mismatch');
  const payload = bytes.subarray(0, end);
  const records = [];
  let at = MAGIC.length;
  while (at < end) {
    const tag = decodeVarint(payload, at);
    at += tag.bytesRead;
    if (at >= end) throw new CodecError('truncated record');
    const length = decodeVarint(payload, at);
    at += length.bytesRead;
    if (at + length.value > end) throw new CodecError('truncated record value');
    records.push({ tag: tag.value, value: new Uint8Array(payload.subarray(at, at + length.value)) });
    at += length.value;
  }
  return records;
}
