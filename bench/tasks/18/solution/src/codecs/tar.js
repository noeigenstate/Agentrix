// Files, one header block of 512 bytes each, as in the old tape archives (chapter 3).
import { fail } from '../errors.js';
import { fromUtf8, join, latin1, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, isFileName, LAST_SECOND, setMeta } from '../model.js';

const BLOCK = 512;
const MAGIC = 'ustar\0';
const SUM_AT = 148;
const META = ['title', 'author', 'created'];

const padded = (size) => Math.ceil(size / BLOCK) * BLOCK;
const isZero = (byte) => byte === 0;

export const probe = (bytes) => bytes.length >= BLOCK && latin1(bytes.subarray(257, 263)) === MAGIC;

// An octal field: null when it is all NUL.
function octal(bytes, at, length) {
  if (bytes[at] >= 0x80) fail('UNSUPPORTED', at);
  const raw = latin1(bytes.subarray(at, at + length));
  if (/^\0*$/.test(raw)) return null;
  const digits = /^ *([0-7]+)[ \0]*$/.exec(raw);
  if (!digits) fail('SYNTAX', at);
  return Number.parseInt(digits[1], 8);
}

function textField(bytes, at, length) {
  const field = bytes.subarray(at, at + length);
  const end = field.indexOf(0);
  return fromUtf8(end < 0 ? field : field.subarray(0, end)) ?? fail('SYNTAX', at);
}

const checksum = (head) => head.reduce((sum, byte, index) => (index >= SUM_AT && index < SUM_AT + 8 ? sum : sum + byte), 0);

function readHeader(bytes, at) {
  if (latin1(bytes.subarray(at + 257, at + 263)) !== MAGIC) fail('SYNTAX', at + 257);
  if (octal(bytes, at + SUM_AT, 8) !== checksum(bytes.subarray(at, at + BLOCK))) fail('CHECKSUM', at + SUM_AT);
  return { at, type: String.fromCharCode(bytes[at + 156] || 0x30), size: octal(bytes, at + 124, 12) ?? 0, start: at + BLOCK };
}

// The records `<length> <key>=<value>\n`; the length counts from the space to the line feed.
function* recordsOf(bytes, { start, size }) {
  const end = start + size;
  for (let at = start; at < end;) {
    const digits = /^[1-9]\d{0,7}(?= )/.exec(latin1(bytes.subarray(at, Math.min(at + 9, end))))?.[0];
    const next = digits ? at + digits.length + Number(digits) : Infinity;
    if (next > end || bytes[next - 1] !== 0x0a) fail('SYNTAX', at);
    const text = fromUtf8(bytes.subarray(at + digits.length + 1, next - 1));
    const cut = text?.indexOf('=') ?? -1;
    if (cut < 1) fail('SYNTAX', at);
    yield { at, key: text.slice(0, cut), value: text.slice(cut + 1) };
    at = next;
  }
}

function readGlobal(bytes, entry, doc, losses) {
  for (const { at, key, value } of recordsOf(bytes, entry)) {
    if (!META.includes(key)) losses.dropped(at);
    else if (key === 'created' && !isDate(value)) fail('SYNTAX', at);
    else setMeta(doc, losses, key, value, at);
  }
}

function seconds(value, at, losses) {
  const parts = /^(\d{1,15})(\.\d+)?$/.exec(value);
  if (!parts) fail('SYNTAX', at);
  if (Number(parts[1]) > LAST_SECOND) fail('RANGE', at);
  if (parts[2]) losses.changed(at);
  return Number(parts[1]);
}

function readExtra(bytes, entry, losses) {
  const extra = { at: entry.at };
  for (const { at, key, value } of recordsOf(bytes, entry)) {
    if ((key !== 'path' && key !== 'mtime') || Object.hasOwn(extra, key)) losses.dropped(at);
    else extra[key] = key === 'path' ? value : seconds(value, at, losses);
  }
  return extra;
}

// The path without empty and `.` parts, or null when it cannot be a name in the document.
function cleanName(raw) {
  const name = raw.split('/').filter((part) => part !== '' && part !== '.').join('/');
  return isFileName(name) ? name : null;
}

function nameOf(bytes, { at }, extra) {
  const name = textField(bytes, at, 100);
  const prefix = textField(bytes, at + 345, 155);
  return extra?.path ?? (prefix ? `${prefix}/${name}` : name);
}

function timeOf(bytes, { at }, extra) {
  if (extra && Object.hasOwn(extra, 'mtime')) return extra.mtime;
  const time = octal(bytes, at + 136, 12);
  return time > LAST_SECOND ? fail('RANGE', at + 136) : time;
}

function readMember(bytes, entry, extra, { doc, losses, meter }) {
  const raw = nameOf(bytes, entry, extra);
  const name = cleanName(raw);
  let source = null;
  if (entry.type === '0') source = bytes.subarray(entry.start, entry.start + entry.size);
  if (entry.type === '1') {
    const target = cleanName(textField(bytes, entry.at + 157, 100));
    source = doc.blocks.findLast((block) => block.name === target)?.bytes ?? null;
  }
  if (!source || !name) {
    losses.dropped(entry.at);
    return;
  }
  if (name !== raw || entry.type === '1') losses.changed(entry.at);
  if (entry.type === '1') meter.units(source.length, entry.at);
  meter.block(entry.at);
  doc.blocks.push({ kind: 'file', name, modified: timeOf(bytes, entry, extra), bytes: new Uint8Array(source) });
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  let extra = null;
  for (let at = 0; ;) {
    if (at + BLOCK > bytes.length) fail('TRUNCATED', bytes.length);
    if (bytes.subarray(at, at + BLOCK).every(isZero)) {
      if (extra) fail('SYNTAX', extra.at);
      const stray = bytes.subarray(at).findIndex((byte) => byte !== 0);
      if (stray >= 0) fail('SYNTAX', at + stray);
      return { doc, losses: losses.list() };
    }
    const entry = readHeader(bytes, at);
    if (entry.type === '0') meter.units(entry.size, at);
    const isRecords = entry.type === 'x' || entry.type === 'g';
    // A file is counted before its missing end is noticed: the limits come first.
    if (!isRecords) readMember(bytes, entry, extra, { doc, losses, meter });
    const next = entry.start + padded(entry.size);
    if (next > bytes.length) fail('TRUNCATED', bytes.length);
    if (extra && isRecords) fail('SYNTAX', extra.at);
    if (entry.type === 'x') {
      extra = readExtra(bytes, entry, losses);
    } else {
      if (entry.type === 'g') readGlobal(bytes, entry, doc, losses);
      extra = null;
    }
    at = next;
  }
}

function member({ type, name, prefix = '', modified = null }, content) {
  const head = new Uint8Array(BLOCK);
  const put = (at, value) => head.set(typeof value === 'string' ? utf8(value) : value, at);
  put(0, name);
  put(100, '0000644\x000000000\x000000000\0');
  put(124, `${content.length.toString(8).padStart(11, '0')}\0`);
  if (modified !== null) put(136, `${modified.toString(8).padStart(11, '0')}\0`);
  put(156, type);
  put(257, `${MAGIC}00`);
  put(345, prefix);
  put(SUM_AT, `${checksum(head).toString(8).padStart(7, '0')}\0`);
  return [head, content, new Uint8Array(padded(content.length) - content.length)];
}

function record(key, value) {
  const body = utf8(` ${key}=${value}\n`);
  return join([String(body.length), body]);
}

// The leftmost `/` that leaves at most 100 bytes behind it, or null when the name does not fit the two fields.
function splitName(name) {
  const bytes = utf8(name);
  if (bytes.length <= 100) return { name: bytes };
  const cut = bytes.findIndex((byte, index) => byte === 0x2f && bytes.length - index - 1 <= 100);
  return cut < 0 || cut > 155 ? null : { name: bytes.subarray(cut + 1), prefix: bytes.subarray(0, cut) };
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const pieces = [];
  const meta = META.filter((key) => doc[key]).map((key) => record(key, doc[key]));
  if (meta.length > 0) pieces.push(...member({ type: 'g', name: 'paperport' }, join(meta)));
  doc.blocks.forEach((block, index) => {
    if (block.kind !== 'file') {
      losses.dropped(`blocks[${index}]`);
      return;
    }
    const fields = splitName(block.name);
    if (!fields) pieces.push(...member({ type: 'x', name: 'paperport' }, record('path', block.name)));
    pieces.push(...member({ type: '0', name: '', ...fields, modified: block.modified }, block.bytes));
  });
  pieces.push(new Uint8Array(BLOCK));
  return { bytes: join(pieces), losses: losses.list() };
}
