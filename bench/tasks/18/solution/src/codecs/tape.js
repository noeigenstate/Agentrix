// Tables on a labelled mainframe tape: EBCDIC text, packed numbers, rows in blocks (chapter 9).
import { fail } from '../errors.js';
import { join } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, isLabel, setMeta } from '../model.js';

const LABEL = 80;
const LONGEST_RECORD = 32760;
const BLOCK = 4096;
const NAME = 30;
const WIDEST_TEXT = 120;
const WIDEST = { C: WIDEST_TEXT, P: 9, L: 1, D: 8 };
const TYPES = { C: 'text', P: 'number', L: 'bool', D: 'date' };
const LETTERS = { text: 'C', number: 'P', bool: 'L', date: 'D' };
const MINUS = [0xb, 0xd];

// Characters that follow one another from a first byte.
const RUNS = [
  [0x40, ' '], [0x4b, '.<(+|&'], [0x5a, '!$*);^-/'], [0x6b, ',%_>?'], [0x79, '`:#@\'="'], [0x81, 'abcdefghi'], [0x91, 'jklmnopqr'],
  [0xa1, '~stuvwxyz'], [0xad, '['], [0xbd, ']'], [0xc0, '{ABCDEFGHI'], [0xd0, '}JKLMNOPQR'], [0xe0, '\\'], [0xe2, 'STUVWXYZ'],
  [0xf0, '0123456789'],
];
const CHARS = new Map(RUNS.flatMap(([first, chars]) => [...chars].map((char, index) => [first + index, char])));
const BYTES = new Map([...CHARS].map(([byte, char]) => [char, byte]));
const VOLUME = Uint8Array.from('VOL1', (char) => BYTES.get(char));

export const probe = (bytes) => bytes.length >= 8 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === LABEL
  && VOLUME.every((byte, index) => bytes[4 + index] === byte);

// Text of `length` bytes without the spaces at its end.
function textAt(bytes, at, length) {
  let text = '';
  for (let index = at; index < at + length; index += 1) text += CHARS.get(bytes[index]) ?? fail('SYNTAX', index);
  return text.replace(/ +$/, '');
}

function digitsAt(bytes, at, length) {
  const text = textAt(bytes, at, length);
  return text.length === length && /^\d+$/.test(text) ? text : fail('SYNTAX', at);
}

function dayAt(bytes, at) {
  const day = digitsAt(bytes, at, 8).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
  return isDate(day) ? day : fail('SYNTAX', at);
}

// Takes one tape record after the other; a tape mark is a record without data.
function createReader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const word = () => {
    if (at + 4 > bytes.length) fail('TRUNCATED', bytes.length);
    at += 4;
    return view.getUint32(at - 4);
  };
  const next = () => {
    const start = at;
    const length = word();
    if (length === 0) return { at: start, isMark: true };
    if (length > LONGEST_RECORD) fail('RANGE', start);
    at += length + (length % 2);
    const again = at;
    if (word() !== length) fail('SYNTAX', again);
    return { at: start, isMark: false, data: start + 4, length };
  };
  return {
    next,
    get at() {
      return at;
    },
    // A record of 80 bytes, or null at a tape mark.
    label() {
      const record = next();
      if (record.isMark) return null;
      if (record.length !== LABEL) fail('SYNTAX', record.at);
      return { ...record, kind: textAt(bytes, record.data, 4) };
    },
  };
}

function readField(bytes, label, columns, offset) {
  if (label?.kind !== 'FLD1') fail('SYNTAX', label.at);
  const { data } = label;
  const name = textAt(bytes, data + 4, NAME);
  if (name === '' || !isLabel(name) || columns.some((column) => column.name === name)) fail('SYNTAX', data + 4);
  const letter = CHARS.get(bytes[data + 34]);
  if (!Object.hasOwn(TYPES, letter)) fail('UNSUPPORTED', data + 34);
  const width = Number(digitsAt(bytes, data + 35, 3));
  if (width < 1 || width > WIDEST[letter] || (letter === 'D' && width !== 8)) fail('SYNTAX', data + 35);
  const scale = letter === 'P' ? Number(digitsAt(bytes, data + 38, 1)) : 0;
  if (scale > 6) fail('RANGE', data + 38);
  return { name, type: TYPES[letter], scale, width, offset };
}

function readPacked(bytes, at, width) {
  const sign = bytes[at] >> 4;
  let digits = String(bytes[at] & 15);
  for (let index = at + 1; index < at + width; index += 1) digits += bytes[index].toString(16).padStart(2, '0');
  if (!/^\d+$/.test(digits) || (bytes[at] & 15) > 9 || sign < 0xa) fail('SYNTAX', at);
  const value = Number(digits);
  if (!Number.isSafeInteger(value)) fail('RANGE', at);
  return MINUS.includes(sign) && value ? -value : value;
}

function readCell(bytes, at, { type, width }) {
  if (bytes.subarray(at, at + width).every((byte) => byte === 0)) return null;
  if (type === 'text') return textAt(bytes, at, width);
  if (type === 'number') return readPacked(bytes, at, width);
  if (type === 'date') return dayAt(bytes, at);
  const flag = CHARS.get(bytes[at]);
  return flag === '1' || flag === '0' ? flag === '1' : fail('SYNTAX', at);
}

function readRows(bytes, reader, fields, count) {
  const last = fields.at(-1);
  const rowBytes = last.offset + last.width;
  const rows = [];
  for (let record = reader.next(); ; record = reader.next()) {
    if (record.isMark) {
      if (rows.length < count) fail('SYNTAX', record.at);
      return rows;
    }
    if (record.length % rowBytes > 0 || rows.length + record.length / rowBytes > count) fail('SYNTAX', record.at);
    for (let at = record.data; at < record.data + record.length; at += rowBytes) {
      rows.push(fields.map((field) => readCell(bytes, at + field.offset, field)));
    }
  }
}

function readTable(bytes, label, reader, meter) {
  const { data } = label;
  const name = textAt(bytes, data + 4, NAME);
  if (!isLabel(name)) fail('SYNTAX', data + 4);
  const width = Number(digitsAt(bytes, data + 34, 3));
  if (width < 1 || width > 255) fail('RANGE', data + 34);
  const count = Number(digitsAt(bytes, data + 37, 8));
  meter.block(label.at);
  meter.units(width * count, label.at);
  const fields = [];
  for (let offset = 0; fields.length < width; offset += fields.at(-1).width) {
    const at = reader.at;
    fields.push(readField(bytes, reader.label() ?? { at }, fields, offset));
  }
  const after = reader.next();
  if (!after.isMark) fail('SYNTAX', after.at);
  const rows = readRows(bytes, reader, fields, count);
  return { kind: 'table', name, columns: fields.map((field) => ({ name: field.name, type: field.type, scale: field.scale })), rows };
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  const reader = createReader(bytes);
  const volume = reader.label();
  if (volume?.kind !== 'VOL1') fail('SYNTAX', 0);
  const { data } = volume;
  setMeta(doc, losses, 'title', textAt(bytes, data + 4, NAME), data + 4);
  setMeta(doc, losses, 'author', textAt(bytes, data + 34, NAME), data + 34);
  if (textAt(bytes, data + 64, 8) !== '') doc.created = dayAt(bytes, data + 64);
  for (let label = reader.label(); label; label = reader.label()) {
    if (label.kind === 'HDR1') doc.blocks.push(readTable(bytes, label, reader, meter));
    else if (label.kind === 'FLD1' || label.kind === 'VOL1') fail('SYNTAX', label.at);
    else losses.dropped(label.at);
  }
  if (reader.at < bytes.length) fail('SYNTAX', reader.at);
  return { doc, losses: losses.list() };
}

// The characters the tape knows, cut to `longest`, without spaces at the end.
const plain = (text, longest) => text.replace(/[^ -~]/gu, '?').slice(0, longest).replace(/ +$/, '');
const encode = (text, width) => Uint8Array.from(text.padEnd(width), (char) => BYTES.get(char));
const numbered = (value, width) => String(value).padStart(width, '0');

const MARK = new Uint8Array(4);

function record(data) {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length);
  return [length, data, new Uint8Array(data.length % 2), length];
}

// Column names as the tape can hold them; one that is taken gets the first free number.
function columnNames(columns) {
  const names = [];
  for (const { name } of columns) {
    const short = plain(name, NAME);
    let free = short;
    for (let number = 2; names.includes(free); number += 1) {
      const tail = `#${number}`;
      free = short.slice(0, NAME - tail.length) + tail;
    }
    names.push(free);
  }
  return names;
}

function packed(value, width) {
  const digits = numbered(Math.abs(value), width * 2 - 1);
  return Buffer.from((value < 0 ? 'd' : 'c') + digits, 'hex');
}

function cellBytes(value, { type }, width) {
  if (value === null) return new Uint8Array(width);
  if (type === 'number') return packed(value, width);
  if (type === 'bool') return encode(value ? '1' : '0', 1);
  return encode(type === 'date' ? value.replaceAll('-', '') : plain(value, WIDEST_TEXT), width);
}

function widthOf({ type }, values) {
  if (type === 'bool') return 1;
  if (type === 'date') return 8;
  const longest = values.reduce((most, value) => {
    if (value === null) return most;
    return Math.max(most, type === 'text' ? plain(value, WIDEST_TEXT).length : String(Math.abs(value)).length);
  }, 1);
  return type === 'text' ? longest : Math.ceil((longest + 1) / 2);
}

function tablePieces({ name, columns, rows }, path, losses) {
  const title = plain(name, NAME);
  if (title !== name) losses.changed(`${path}.name`);
  const names = columnNames(columns);
  const widths = columns.map((column, c) => widthOf(column, rows.map((row) => row[c])));
  const labels = columns.map(({ name: full, type, scale }, c) => {
    if (names[c] !== full) losses.changed(`${path}.columns[${c}].name`);
    return `FLD1${names[c].padEnd(NAME)}${LETTERS[type]}${numbered(widths[c], 3)}${scale}`;
  });
  rows.forEach((row, r) => row.forEach((value, c) => {
    if (columns[c].type === 'text' && value !== null && plain(value, WIDEST_TEXT) !== value) losses.changed(`${path}.rows[${r}][${c}]`);
  }));
  const rowBytes = widths.reduce((sum, width) => sum + width, 0);
  const perBlock = Math.max(1, Math.floor(BLOCK / rowBytes));
  const blocks = [];
  for (let at = 0; at < rows.length; at += perBlock) {
    const cells = rows.slice(at, at + perBlock).flatMap((row) => row.map((value, c) => cellBytes(value, columns[c], widths[c])));
    blocks.push(...record(join(cells)));
  }
  const header = `HDR1${title.padEnd(NAME)}${numbered(columns.length, 3)}${numbered(rows.length, 8)}`;
  return [...[header, ...labels].flatMap((label) => record(encode(label, LABEL))), MARK, ...blocks, MARK];
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const [title, author] = ['title', 'author'].map((field) => {
    const text = plain(doc[field], NAME);
    if (text !== doc[field]) losses.changed(field);
    return text.padEnd(NAME);
  });
  const pieces = record(encode(`VOL1${title}${author}${(doc.created ?? '').replaceAll('-', '')}`, LABEL));
  doc.blocks.forEach((block, index) => {
    const path = `blocks[${index}]`;
    if (block.kind === 'table') pieces.push(join(tablePieces(block, path, losses)));
    else losses.dropped(path);
  });
  return { bytes: join([...pieces, MARK]), losses: losses.list() };
}
