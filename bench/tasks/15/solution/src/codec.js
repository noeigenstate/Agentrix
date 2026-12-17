// Typed values ({ type, value }), order-preserving key encoding and compact row encoding.
import { VaultError } from './errors.js';

const KEY_NULL_FIRST = 0x01;
const KEY_BOOLEAN = 0x02;
const KEY_NUMBER = 0x03;
const KEY_TEXT = 0x04;
const KEY_NULL_LAST = 0x05;

const ROW_NULL = 0;
const ROW_FALSE = 1;
const ROW_TRUE = 2;
const ROW_INT_POS = 3;
const ROW_INT_NEG = 4;
const ROW_REAL = 5;
const ROW_TEXT = 6;

const ROWID_BIAS = 1n << 63n;

const VALUE_CHECKS = {
  NULL: () => true,
  BOOLEAN: (v) => typeof v === 'boolean',
  INTEGER: (v) => Number.isSafeInteger(v),
  REAL: (v) => typeof v === 'number' && Number.isFinite(v),
  TEXT: (v) => typeof v === 'string',
};

function checkTyped(tv) {
  const check = tv && VALUE_CHECKS[tv.type];
  if (!check || !check(tv.value)) {
    throw new VaultError('TYPE_ERROR', `invalid typed value ${tv && tv.type}`);
  }
}

function sign(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function isNumeric(type) {
  return type === 'INTEGER' || type === 'REAL';
}

function concat(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

export function compareBytes(a, b) {
  return Buffer.compare(a, b);
}

export function compareTypedValues(a, b) {
  if (a.type === 'NULL' || b.type === 'NULL') return null;
  if (isNumeric(a.type) && isNumeric(b.type)) return sign(a.value, b.value);
  if (a.type !== b.type || !VALUE_CHECKS[a.type]) {
    throw new VaultError('TYPE_ERROR', `cannot compare ${a.type} with ${b.type}`);
  }
  if (a.type === 'TEXT') return Buffer.compare(Buffer.from(a.value, 'utf8'), Buffer.from(b.value, 'utf8'));
  return sign(Number(a.value), Number(b.value));
}

function sortableDouble(n) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, n === 0 ? 0 : n);
  if (out[0] & 0x80) {
    for (let i = 0; i < 8; i += 1) out[i] ^= 0xff;
  } else {
    out[0] ^= 0x80;
  }
  return out;
}

function escapedText(s) {
  const bytes = Buffer.from(s, 'utf8');
  let zeros = 0;
  for (const b of bytes) if (b === 0) zeros += 1;
  const out = new Uint8Array(bytes.length + zeros + 2);
  let pos = 0;
  for (const b of bytes) {
    out[pos++] = b;
    if (b === 0) out[pos++] = 0xff;
  }
  return out;
}

function keyBody(tv) {
  if (tv.type === 'BOOLEAN') return Uint8Array.of(tv.value ? 1 : 0);
  if (tv.type === 'TEXT') return escapedText(tv.value);
  return sortableDouble(tv.value);
}

const KEY_TAGS = { BOOLEAN: KEY_BOOLEAN, INTEGER: KEY_NUMBER, REAL: KEY_NUMBER, TEXT: KEY_TEXT };

function encodeKeyPart(tv, spec) {
  checkTyped(tv);
  const desc = Boolean(spec.desc);
  const nullsFirst = spec.nullsFirst ?? desc;
  if (tv.type === 'NULL') return Uint8Array.of(nullsFirst ? KEY_NULL_FIRST : KEY_NULL_LAST);
  const body = keyBody(tv);
  if (desc) for (let i = 0; i < body.length; i += 1) body[i] ^= 0xff;
  return concat([Uint8Array.of(KEY_TAGS[tv.type]), body]);
}

export function encodeKey(typedValues, specs = []) {
  return concat(typedValues.map((tv, i) => encodeKeyPart(tv, (specs && specs[i]) || {})));
}

export function encodeRowid(n) {
  if (!Number.isSafeInteger(n)) throw new VaultError('INVALID_ARGUMENT', `rowid must be a safe integer: ${n}`);
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n) + ROWID_BIAS);
  return out;
}

export function decodeRowid(u8, offset = u8.length - 8) {
  const view = new DataView(u8.buffer, u8.byteOffset, u8.length);
  return Number(view.getBigUint64(offset) - ROWID_BIAS);
}

function varint(n) {
  const bytes = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  bytes.push(v);
  return Uint8Array.from(bytes);
}

function encodeRowValue(tv) {
  checkTyped(tv);
  switch (tv.type) {
    case 'NULL': return Uint8Array.of(ROW_NULL);
    case 'BOOLEAN': return Uint8Array.of(tv.value ? ROW_TRUE : ROW_FALSE);
    case 'INTEGER':
      if (tv.value >= 0) return concat([Uint8Array.of(ROW_INT_POS), varint(tv.value)]);
      return concat([Uint8Array.of(ROW_INT_NEG), varint(-tv.value - 1)]);
    case 'REAL': {
      const out = new Uint8Array(9);
      out[0] = ROW_REAL;
      new DataView(out.buffer).setFloat64(1, tv.value === 0 ? 0 : tv.value);
      return out;
    }
    default: {
      const bytes = Buffer.from(tv.value, 'utf8');
      return concat([Uint8Array.of(ROW_TEXT), varint(bytes.length), bytes]);
    }
  }
}

export function encodeRow(typedValues) {
  return concat([varint(typedValues.length), ...typedValues.map(encodeRowValue)]);
}

function corruptRow(reason) {
  return new VaultError('CORRUPTION_ERROR', `malformed row: ${reason}`);
}

function readVarint(reader) {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 8; i += 1) {
    if (reader.pos >= reader.u8.length) throw corruptRow('truncated varint');
    const b = reader.u8[reader.pos++];
    value += (b & 0x7f) * scale;
    if (b < 0x80) {
      if (!Number.isSafeInteger(value)) throw corruptRow('varint out of range');
      return value;
    }
    scale *= 0x80;
  }
  throw corruptRow('varint too long');
}

function take(reader, length) {
  if (reader.pos + length > reader.u8.length) throw corruptRow('truncated value');
  const start = reader.pos;
  reader.pos += length;
  return reader.u8.subarray(start, start + length);
}

function decodeRowValue(reader) {
  const tag = take(reader, 1)[0];
  switch (tag) {
    case ROW_NULL: return { type: 'NULL', value: null };
    case ROW_FALSE: return { type: 'BOOLEAN', value: false };
    case ROW_TRUE: return { type: 'BOOLEAN', value: true };
    case ROW_INT_POS: return { type: 'INTEGER', value: readVarint(reader) };
    case ROW_INT_NEG: return { type: 'INTEGER', value: -readVarint(reader) - 1 };
    case ROW_REAL: {
      const bytes = take(reader, 8);
      const value = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0);
      if (!Number.isFinite(value)) throw corruptRow('non-finite REAL');
      return { type: 'REAL', value: value === 0 ? 0 : value };
    }
    case ROW_TEXT: {
      const bytes = take(reader, readVarint(reader));
      return { type: 'TEXT', value: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('utf8') };
    }
    default: throw corruptRow(`unknown tag ${tag}`);
  }
}

export function decodeRow(u8) {
  const reader = { u8, pos: 0 };
  const count = readVarint(reader);
  if (count > u8.length) throw corruptRow('column count exceeds size');
  const values = [];
  for (let i = 0; i < count; i += 1) values.push(decodeRowValue(reader));
  if (reader.pos !== u8.length) throw corruptRow('trailing bytes');
  return values;
}
