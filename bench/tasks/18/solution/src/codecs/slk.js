// One table as lines of short records with sticky positions (chapter 8).
import { fail, PaperError } from '../errors.js';
import { latin1 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, isLabel, isText, setMeta } from '../model.js';

const DAY = 86400000;
const BEFORE_FIRST = Date.UTC(1899, 11, 31);
const LAST_DAY = (Date.UTC(2099, 11, 31) - BEFORE_FIRST) / DAY;
const TYPES = { T: 'text', N: 'number', B: 'bool', D: 'date' };
const LETTERS = { text: 'T', number: 'N', bool: 'B', date: 'D' };
const META = { N: 'title', A: 'author', D: 'created' };

export const probe = (bytes) => latin1(bytes.subarray(0, 4)) === 'ID;P';

// The lines without their line ends; only a last `E` may stand without one.
function* linesOf(bytes) {
  for (let at = 0; at < bytes.length;) {
    const feed = bytes.indexOf(0x0a, at);
    const text = latin1(bytes.subarray(at, feed < 0 ? bytes.length : feed));
    if (feed < 0 && text !== 'E') fail('TRUNCATED', bytes.length);
    yield { at, text: text.replace(/\r$/, '') };
    at = feed < 0 ? bytes.length : feed + 1;
  }
}

function escaped(text, from, at) {
  const code = /^\x1b([\dA-Fa-f]{1,6})\./.exec(text.slice(from, from + 8));
  const point = code ? Number.parseInt(code[1], 16) : Infinity;
  if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) fail('SYNTAX', at + from);
  return { char: String.fromCodePoint(point), length: code[0].length };
}

// The fields behind the record type: a letter, its value with every escape undone, and the place of the letter.
function fieldsOf({ at, text }) {
  const fields = [];
  let field = null;
  for (let index = text.indexOf(';'); index >= 0 && index < text.length;) {
    const char = text[index];
    if (char === ';' && (text[index + 1] !== ';' || !field)) {
      if (index + 1 === text.length || text[index + 1] === ';') fail('SYNTAX', at + index);
      field = { tag: text[index + 1], value: '', at: at + index + 1 };
      if (!/[A-Z]/.test(field.tag)) fail('SYNTAX', field.at);
      fields.push(field);
      index += 2;
    } else if (char === '\x1b') {
      const { char: real, length } = escaped(text, index, at);
      field.value += real;
      index += length;
    } else {
      if (char < ' ' || char > '~') fail('SYNTAX', at + index);
      field.value += char;
      index += char === ';' ? 2 : 1;
    }
  }
  return fields;
}

function unquote({ value, at }) {
  if (!/^"(?:[^"]|"")*"$/.test(value)) fail('SYNTAX', at);
  return value.slice(1, -1).replaceAll('""', '"');
}

function whole({ value, at }) {
  if (!/^\d{1,9}$/.test(value)) fail('SYNTAX', at);
  return Number(value);
}

function within(field, highest) {
  const value = whole(field);
  return value >= 1 && value <= highest ? value : fail('RANGE', field.at);
}

function readNumber({ value, at }, scale) {
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  const decimals = parts?.[3] ?? '';
  if (!parts || decimals.length > scale) fail('SYNTAX', at);
  const number = Number(parts[2] + decimals.padEnd(scale, '0'));
  if (!Number.isSafeInteger(number)) fail('RANGE', at);
  return parts[1] && number ? -number : number;
}

const BOOLS = { TRUE: true, FALSE: false };

function readValue(field, { type, scale }) {
  if (type === 'number') return readNumber(field, scale);
  if (type === 'bool') return Object.hasOwn(BOOLS, field.value) ? BOOLS[field.value] : fail('SYNTAX', field.at);
  if (type === 'date') return new Date(BEFORE_FIRST + within(field, LAST_DAY) * DAY).toISOString().slice(0, 10);
  const text = unquote(field);
  return isText(text) ? text : fail('SYNTAX', field.at);
}

function readId(line, { doc, losses }) {
  for (const field of fieldsOf(line)) {
    if (field.tag === 'P') continue;
    const name = META[field.tag];
    if (!name) losses.dropped(field.at);
    else if (name === 'created' && !isDate(field.value)) fail('SYNTAX', field.at);
    else setMeta(doc, losses, name, name === 'created' ? field.value : unquote(field), field.at);
  }
}

function readBounds(line, state) {
  if (state.table) fail('SYNTAX', line.at);
  const size = {};
  const names = [];
  for (const field of fieldsOf(line)) {
    if (field.tag === 'Y') size.rows = within(field, 999999999);
    else if (field.tag === 'X') size.columns = within(field, 255);
    else if (field.tag === 'N') names.push(field);
    else state.losses.dropped(field.at);
  }
  if (!size.rows || !size.columns) fail('SYNTAX', line.at);
  state.meter.block(line.at);
  state.meter.units((size.rows - 1) * size.columns, line.at);
  for (const field of names) if (!isLabel(unquote(field), 60)) fail('SYNTAX', field.at);
  state.boundsAt = line.at;
  state.size = size;
  state.table = {
    kind: 'table',
    name: names.length > 0 ? unquote(names.at(-1)) : '',
    columns: Array.from({ length: size.columns }, () => ({ name: '', type: 'text', scale: 0 })),
    rows: Array.from({ length: size.rows - 1 }, () => new Array(size.columns).fill(null)),
  };
}

function readFormat(line, { table, size, here, losses }) {
  if (!table || here) fail('SYNTAX', line.at);
  let column = null;
  let format = null;
  for (const field of fieldsOf(line)) {
    if (field.tag === 'X') column = within(field, size.columns);
    else if (field.tag === 'F') {
      const parts = /^(?:([TBD])|N([0-6]))$/.exec(field.value);
      if (!parts) fail('SYNTAX', field.at);
      format = { type: TYPES[field.value[0]], scale: Number(parts[2] ?? 0) };
    } else losses.dropped(field.at);
  }
  if (!column || !format) fail('SYNTAX', line.at);
  Object.assign(table.columns[column - 1], format);
}

function readCell(line, state) {
  const { table, size, losses } = state;
  if (!table) fail('SYNTAX', line.at);
  state.here ??= { x: 1, y: 1 };
  const { here } = state;
  let value = null;
  for (const field of fieldsOf(line)) {
    if (field.tag === 'X') here.x = within(field, size.columns);
    else if (field.tag === 'Y') here.y = within(field, size.rows);
    else if (field.tag === 'K') value = field;
    else losses.dropped(field.at);
  }
  if (!value) return;
  const column = table.columns[here.x - 1];
  if (here.y > 1) {
    table.rows[here.y - 2][here.x - 1] = readValue(value, column);
    return;
  }
  const name = unquote(value);
  const taken = table.columns.some((other) => other !== column && other.name === name);
  if (name === '' || !isLabel(name, 60) || taken) fail('SYNTAX', value.at);
  column.name = name;
}

const RECORDS = { B: readBounds, F: readFormat, C: readCell };

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  const state = { meter, doc, losses, table: null, size: null, boundsAt: 0, here: null };
  let ended = null;
  for (const line of linesOf(bytes)) {
    const type = line.text.split(';', 1)[0];
    if (line.at === 0) {
      if (type !== 'ID') fail('SYNTAX', 0);
      readId(line, state);
    } else if (line.text !== '') {
      if (ended) fail('SYNTAX', line.at);
      if (line.text === 'E') ended = line;
      else if (Object.hasOwn(RECORDS, type)) RECORDS[type](line, state);
      else losses.dropped(line.at);
    }
  }
  if (!ended) fail('TRUNCATED', bytes.length);
  if (!state.table) fail('SYNTAX', ended.at);
  if (state.table.columns.some((column) => column.name === '')) fail('SYNTAX', state.boundsAt);
  doc.blocks.push(state.table);
  return { doc, losses: losses.list() };
}

const escapeText = (text) => text.replace(/;|[^ -~]/gu, (char) => (
  char === ';' ? ';;' : `\x1b${char.codePointAt(0).toString(16).toUpperCase()}.`));
const quote = (text) => `"${escapeText(text.replaceAll('"', '""'))}"`;

function numberText(value, scale) {
  const digits = String(Math.abs(value)).padStart(scale + 1, '0');
  const point = digits.length - scale;
  return `${value < 0 ? '-' : ''}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ''}`;
}

function valueText(value, { type, scale }) {
  if (type === 'number') return numberText(value, scale);
  if (type === 'bool') return value ? 'TRUE' : 'FALSE';
  return type === 'date' ? String((Date.parse(value) - BEFORE_FIRST) / DAY) : quote(value);
}

function tableLines({ name, columns, rows }) {
  const lines = [`B;Y${rows.length + 1};X${columns.length}${name ? `;N${quote(name)}` : ''}`];
  columns.forEach(({ type, scale }, c) => lines.push(`F;X${c + 1};F${LETTERS[type]}${type === 'number' ? scale : ''}`));
  columns.forEach((column, c) => lines.push(`C;${c === 0 ? 'Y1;' : ''}X${c + 1};K${quote(column.name)}`));
  rows.forEach((row, r) => {
    let first = true;
    row.forEach((value, c) => {
      if (value === null) return;
      lines.push(`C;${first ? `Y${r + 2};` : ''}X${c + 1};K${valueText(value, columns[c])}`);
      first = false;
    });
  });
  return lines;
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const chosen = doc.blocks.findIndex((block) => block.kind === 'table');
  if (chosen < 0) throw new PaperError('EMPTY');
  doc.blocks.forEach((_, index) => {
    if (index !== chosen) losses.dropped(`blocks[${index}]`);
  });
  let id = 'ID;Ppaperport';
  if (doc.title) id += `;N${quote(doc.title)}`;
  if (doc.author) id += `;A${quote(doc.author)}`;
  if (doc.created) id += `;D${doc.created}`;
  const lines = [id, ...tableLines(doc.blocks[chosen]), 'E'];
  return { bytes: new Uint8Array(Buffer.from(lines.map((line) => `${line}\r\n`).join(''), 'latin1')), losses: losses.list() };
}
