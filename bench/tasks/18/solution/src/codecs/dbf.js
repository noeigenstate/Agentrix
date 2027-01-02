// One table with fixed-width text fields and a mark on deleted rows (chapter 7).
import { fail, PaperError } from '../errors.js';
import { join, latin1 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, isLabel, isText } from '../model.js';

const HEADER = 32;
const FIELD = 32;
const NAME_AT = 12;
const NAME_BYTES = 16;
const LAST_FIELD = 0x0d;
const LAST_ROW = 0x1a;
const LIVE = 0x20;
const DELETED = 0x2a;
const COLUMN_NAME = 10;
const TYPES = { C: 'text', N: 'number', L: 'bool', D: 'date' };
const LETTERS = { text: 'C', number: 'N', bool: 'L', date: 'D' };
const WIDEST = { C: 254, N: 19, L: 1, D: 8 };
const BOOLS = { Y: true, y: true, T: true, t: true, N: false, n: false, F: false, f: false, '?': null };

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const twoDigits = (value) => String(value).padStart(2, '0');

export function probe(bytes) {
  if (bytes.length < HEADER + 1 || bytes[0] !== 3) return false;
  const length = viewOf(bytes).getUint16(8, true);
  return length % FIELD === 1 && bytes[length - 1] === LAST_FIELD;
}

function readDay(bytes) {
  const [year, month, day] = bytes.subarray(1, 4);
  if (year + month + day === 0) return null;
  const date = `${1900 + year}-${twoDigits(month)}-${twoDigits(day)}`;
  return isDate(date) ? date : fail('SYNTAX', 1);
}

function readLabel(bytes) {
  const text = latin1(bytes.subarray(NAME_AT, NAME_AT + NAME_BYTES)).replace(/[\0 ]+$/, '');
  return isLabel(text, 60) ? text : fail('SYNTAX', NAME_AT);
}

function readField(bytes, at, offset) {
  const name = latin1(bytes.subarray(at, at + 11)).replace(/\0.*$/s, '');
  const letter = String.fromCharCode(bytes[at + 11]);
  const width = bytes[at + 16];
  const scale = letter === 'N' ? bytes[at + 17] : 0;
  const type = Object.hasOwn(TYPES, letter) ? TYPES[letter] : null;
  if (!/^[!-~]{1,10}$/.test(name)) fail('SYNTAX', at);
  if (type && (width === 0 || width > WIDEST[letter] || (letter === 'D' && width !== 8))) fail('SYNTAX', at + 16);
  if (scale > 6) fail('RANGE', at + 17);
  return { at, name, type, width, scale, offset };
}

// All fields up to the 0D mark.
function readFields(bytes) {
  const fields = [];
  let at = HEADER;
  let offset = 1;
  for (; bytes[at] !== LAST_FIELD; at += FIELD) {
    if (at + FIELD > bytes.length) fail('TRUNCATED', bytes.length);
    const field = readField(bytes, at, offset);
    if (fields.some(({ name }) => name === field.name)) fail('SYNTAX', at);
    fields.push(field);
    offset += field.width;
  }
  return { fields, start: at + 1, rowBytes: offset };
}

function readNumber(text, scale, at, losses) {
  const plain = text.replace(/^ +| +$/g, '');
  if (plain === '') return null;
  if (/^\*+$/.test(plain)) {
    losses.changed(at);
    return null;
  }
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(plain);
  const decimals = parts?.[3] ?? '';
  if (!parts || decimals.length > scale) fail('SYNTAX', at);
  const value = Number(parts[2] + decimals.padEnd(scale, '0'));
  if (!Number.isSafeInteger(value)) fail('RANGE', at);
  return parts[1] && value ? -value : value;
}

function readCell(bytes, at, { type, width, scale }, losses) {
  const raw = latin1(bytes.subarray(at, at + width));
  if (type === 'number') return readNumber(raw, scale, at, losses);
  if (type === 'bool') return Object.hasOwn(BOOLS, raw) ? BOOLS[raw] : fail('SYNTAX', at);
  if (type === 'text') {
    if (/^\0+$/.test(raw)) return null;
    const text = raw.replace(/ +$/, '');
    return isText(text) ? text : fail('SYNTAX', at);
  }
  if (/^ +$/.test(raw)) return null;
  const date = raw.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
  return isDate(date) ? date : fail('SYNTAX', at);
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  if (bytes.length > 0 && bytes[0] !== 3) fail('UNSUPPORTED', 0);
  if (bytes.length < HEADER) fail('TRUNCATED', bytes.length);
  const losses = createLosses();
  const doc = { ...emptyDocument(), created: readDay(bytes) };
  const name = readLabel(bytes);
  const { fields, start, rowBytes } = readFields(bytes);
  const kept = fields.filter((field) => field.type);
  if (kept.length === 0) fail('UNSUPPORTED', HEADER);
  const view = viewOf(bytes);
  const count = view.getUint32(4, true);
  meter.block(0);
  meter.units(count * kept.length, 4);
  if (view.getUint16(8, true) !== start) fail('SYNTAX', 8);
  if (view.getUint16(10, true) !== rowBytes) fail('SYNTAX', 10);
  for (const field of fields) if (!field.type) losses.dropped(field.at);

  const end = start + count * rowBytes;
  const rows = [];
  for (let at = start; at < end; at += rowBytes) {
    if (at + rowBytes > bytes.length) fail('TRUNCATED', bytes.length);
    if (bytes[at] !== LIVE && bytes[at] !== DELETED) fail('SYNTAX', at);
    if (bytes[at] === DELETED) losses.dropped(at);
    else rows.push(kept.map((field) => readCell(bytes, at + field.offset, field, losses)));
  }
  if (end < bytes.length && bytes[end] !== LAST_ROW) fail('SYNTAX', end);
  if (end + 1 < bytes.length) fail('SYNTAX', end + 1);
  const columns = kept.map(({ name: column, type, scale }) => ({ name: column, type, scale }));
  doc.blocks.push({ kind: 'table', name, columns, rows });
  return { doc, losses: losses.list() };
}

// One byte per character; what has no byte becomes a question mark.
const toLatin1 = (text) => text.replace(/[^\0-\xff]/gu, '?');

// Names of capitals, digits and underscores, at most ten long; a name already taken gets the first free number.
function columnNames(columns) {
  const names = [];
  for (const { name } of columns) {
    const plain = name.replace(/[^A-Za-z0-9_]/gu, '_').toUpperCase().slice(0, COLUMN_NAME);
    let free = plain;
    for (let number = 1; names.includes(free); number += 1) {
      const tail = `_${number}`;
      free = plain.slice(0, COLUMN_NAME - tail.length) + tail;
    }
    names.push(free);
  }
  return names;
}

function numberText(value, scale) {
  const digits = String(Math.abs(value)).padStart(scale + 1, '0');
  const point = digits.length - scale;
  return `${value < 0 ? '-' : ''}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ''}`;
}

// What a cell looks like before it is padded to the width of its column.
function cellText(value, { type, scale }) {
  if (type === 'bool') return value === null ? '?' : 'NY'[Number(value)];
  if (value === null) return '';
  if (type === 'number') return numberText(value, scale);
  return type === 'date' ? value.replaceAll('-', '') : toLatin1(value).slice(0, WIDEST.C).replace(/ +$/, '');
}

function fieldBytes(name, { type, scale }, width) {
  return [name.padEnd(11, '\0'), LETTERS[type], '\0'.repeat(4), width, scale, '\0'.repeat(14)];
}

function headerBytes({ created, name, rows }, fieldCount, rowBytes) {
  const head = new Uint8Array(HEADER);
  const view = viewOf(head);
  const day = created ? created.split('-').map(Number) : [1900, 0, 0];
  head.set([3, day[0] - 1900, day[1], day[2]]);
  view.setUint32(4, rows, true);
  view.setUint16(8, HEADER + FIELD * fieldCount + 1, true);
  view.setUint16(10, rowBytes, true);
  head.set(Buffer.from(name, 'latin1'), NAME_AT);
  return head;
}

function padCell(text, value, { type }, width) {
  if (type === 'text') return value === null ? '\0'.repeat(width) : text.padEnd(width);
  return text.padStart(width);
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const chosen = doc.blocks.findIndex((block) => block.kind === 'table');
  if (chosen < 0) throw new PaperError('EMPTY');
  for (const field of ['title', 'author']) if (doc[field]) losses.dropped(field);
  doc.blocks.forEach((_, index) => {
    if (index !== chosen) losses.dropped(`blocks[${index}]`);
  });
  const { name, columns, rows } = doc.blocks[chosen];
  const path = `blocks[${chosen}]`;
  const label = toLatin1(name).slice(0, NAME_BYTES).replace(/ +$/, '');
  if (label !== name) losses.changed(`${path}.name`);
  const names = columnNames(columns);
  names.forEach((short, index) => {
    if (short !== columns[index].name) losses.changed(`${path}.columns[${index}].name`);
  });
  const texts = rows.map((row, r) => row.map((value, c) => {
    const text = cellText(value, columns[c]);
    if (columns[c].type === 'text' && value !== null && text !== value) losses.changed(`${path}.rows[${r}][${c}]`);
    return text;
  }));
  const widths = columns.map(({ type }, c) => (type === 'date' ? 8 : texts.reduce((most, row) => Math.max(most, row[c].length), 1)));
  const rowBytes = widths.reduce((sum, width) => sum + width, 1);
  const bytes = join([
    headerBytes({ created: doc.created, name: label, rows: rows.length }, columns.length, rowBytes),
    ...columns.flatMap((column, index) => fieldBytes(names[index], column, widths[index])),
    LAST_FIELD,
    ...texts.flatMap((row, r) => [LIVE, ...row.map((text, c) => padCell(text, rows[r][c], columns[c], widths[c]))]),
    LAST_ROW,
  ]);
  return { bytes, losses: losses.list() };
}
