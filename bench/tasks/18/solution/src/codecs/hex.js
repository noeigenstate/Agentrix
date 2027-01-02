// Files as lines of hexadecimal records with addresses, as sent to old device programmers (chapter 4).
import { fail } from '../errors.js';
import { fromUtf8, join, latin1, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isFileName, LAST_SECOND } from '../model.js';

const TYPE = {
  data: 0x00, end: 0x01, segment: 0x02, startSegment: 0x03, linear: 0x04, startLinear: 0x05, name: 0x10, time: 0x11, fill: 0x12, sum: 0x13,
};
const LENGTHS = {
  [TYPE.end]: 0, [TYPE.segment]: 2, [TYPE.startSegment]: 4, [TYPE.linear]: 2, [TYPE.startLinear]: 4, [TYPE.time]: 5, [TYPE.fill]: 3, [TYPE.sum]: 6,
};
const NAMELESS = 'unnamed.bin';
const PER_LINE = 32;
const PAGE = 0x10000;
const SHORTEST_FILL = 64;
const LONGEST_FILL = 0xffff;

export const probe = (bytes) => /^(;|:[\da-f]{8})/i.test(latin1(bytes.subarray(0, 9)));

const numberOf = (bytes) => bytes.reduce((value, byte) => value * 256 + byte, 0);
const checkOf = (bytes) => 0xff - (bytes.reduce((sum, byte) => sum + byte, 0) & 0xff);

// CRC-16 with polynomial 1021, highest bit first, from FFFF.
function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : crc << 1;
  }
  return crc;
}

// The lines without their line ends; the last one must be a whole end record when nothing ends it.
function* linesOf(bytes) {
  for (let at = 0; at < bytes.length;) {
    const feed = bytes.indexOf(0x0a, at);
    const text = latin1(bytes.subarray(at, feed < 0 ? bytes.length : feed));
    if (feed < 0 && !/^:[\da-f]{2}[\da-f]{4}01[\da-f]{2}$/i.test(text)) fail('TRUNCATED', bytes.length);
    yield { at, text: text.replace(/\r$/, '') };
    at = feed < 0 ? bytes.length : feed + 1;
  }
}

function readRecord({ at, text }) {
  if (text[0] !== ':') fail('SYNTAX', at);
  const stray = text.slice(1).search(/[^\da-f]/i);
  if (stray >= 0) fail('SYNTAX', at + 1 + stray);
  const all = Uint8Array.from(text.slice(1).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  if (text.length % 2 === 0 || all.length !== all[0] + 5) fail('SYNTAX', at + 1);
  const body = all.subarray(0, -1);
  if (checkOf(body) !== all.at(-1)) fail('CHECKSUM', at + text.length - 2);
  const record = { at, address: numberOf(all.subarray(1, 3)), type: all[3], data: body.subarray(4) };
  if (!Object.values(TYPE).includes(record.type)) fail('UNSUPPORTED', at + 7);
  if ((LENGTHS[record.type] ?? record.data.length) !== record.data.length) fail('SYNTAX', at + 1);
  return record;
}

function startFile(state, at, named) {
  state.meter.block(at);
  return { at, named, name: [], nameLength: 0, naming: named, modified: null, base: 0, pieces: [], low: Infinity, high: 0, size: 0, sum: null };
}

function addName(state, { at, address, data }) {
  if (address === 0) {
    finishFile(state);
    state.file = startFile(state, at, true);
  }
  const { file } = state;
  if (!file?.naming || address !== file.nameLength) fail('SYNTAX', at + 3);
  file.name.push(data);
  file.nameLength += data.length;
}

function addTime({ file }, { at, data }) {
  if (!file?.named || file.pieces.length > 0 || file.modified !== null || file.sum) fail('SYNTAX', at);
  const time = numberOf(data);
  if (time > LAST_SECOND) fail('RANGE', at + 9);
  file.modified = time;
}

// The file that is being read; one without a name starts here. Nothing may follow its sum.
function openFile(state, at) {
  state.file ??= startFile(state, at, false);
  return state.file.sum ? fail('SYNTAX', at) : state.file;
}

// Counts what the file grows by. `value` is null for bytes as they stand, or the byte a fill record repeats.
function addPiece(state, { at, address }, length, data, value = null) {
  const file = openFile(state, at);
  if (address + length > PAGE) fail('SYNTAX', at + 3);
  const from = file.base + address;
  file.low = Math.min(file.low, from);
  file.high = Math.max(file.high, from + length);
  state.meter.units(file.high - file.low - file.size, at);
  file.size = file.high - file.low;
  file.pieces.push({ at, from, length, data, value });
}

function addFill(state, record) {
  const count = numberOf(record.data.subarray(0, 2));
  if (count === 0) fail('RANGE', record.at + 9);
  addPiece(state, record, count, null, record.data[2]);
}

function addSum(state, { at, data }) {
  openFile(state, at).sum = { at, length: numberOf(data.subarray(0, 4)), crc: numberOf(data.subarray(4)) };
}

function setBase(state, { at, type, data }) {
  openFile(state, at).base = numberOf(data) * (type === TYPE.linear ? PAGE : 16);
}

function nameOf(file, losses) {
  if (!file.named) return NAMELESS;
  const name = fromUtf8(join(file.name)) ?? fail('SYNTAX', file.at);
  if (isFileName(name)) return name;
  losses.changed(file.at);
  return NAMELESS;
}

// Puts the pieces at their addresses; what no record fills is FF.
function finishFile({ file, doc, losses }) {
  if (!file) return;
  const name = nameOf(file, losses);
  const pieces = file.pieces.toSorted((a, b) => a.from - b.from || a.at - b.at);
  const first = pieces[0]?.from ?? 0;
  let end = first;
  let last = null;
  let gaps = first > 0;
  for (const piece of pieces) {
    if (piece.from < end) fail('SYNTAX', Math.max(piece.at, last.at));
    gaps ||= piece.from > end;
    end = piece.from + piece.length;
    last = piece;
  }
  if (gaps) losses.changed(file.at);
  const bytes = new Uint8Array(end - first).fill(0xff);
  for (const { from, length, data, value } of pieces) {
    if (data) bytes.set(data, from - first);
    else bytes.fill(value, from - first, from - first + length);
  }
  if (file.sum && (file.sum.length !== bytes.length || file.sum.crc !== crc16(bytes))) fail('CHECKSUM', file.sum.at + 9);
  doc.blocks.push({ kind: 'file', name, modified: file.modified, bytes });
}

const HANDLERS = {
  [TYPE.data](state, record) {
    if (record.data.length > 0) addPiece(state, record, record.data.length, record.data);
  },
  [TYPE.segment]: setBase,
  [TYPE.linear]: setBase,
  [TYPE.name]: addName,
  [TYPE.time]: addTime,
  [TYPE.fill]: addFill,
  [TYPE.sum]: addSum,
  [TYPE.startSegment]: ({ losses }, { at }) => losses.dropped(at),
  [TYPE.startLinear]: ({ losses }, { at }) => losses.dropped(at),
};

export function parse(bytes, options) {
  const state = { meter: startReading(bytes, options), doc: emptyDocument(), losses: createLosses(), file: null };
  const { doc, losses } = state;
  let ended = false;
  for (const line of linesOf(bytes)) {
    if (line.text === '') continue;
    if (ended) fail('SYNTAX', line.at);
    if (line.text[0] === ';') {
      losses.dropped(line.at);
      continue;
    }
    const record = readRecord(line);
    if (state.file && record.type !== TYPE.name) state.file.naming = false;
    if (record.type === TYPE.end) ended = true;
    else HANDLERS[record.type](state, record);
  }
  if (!ended) fail('TRUNCATED', bytes.length);
  finishFile(state);
  return { doc, losses: losses.list() };
}

const toHex = (bytes) => Buffer.from(bytes).toString('hex').toUpperCase();

function line(type, address, data) {
  const body = join([data.length, address >> 8, address & 0xff, type, data]);
  return `:${toHex(body)}${toHex([checkOf(body)])}\n`;
}

const bigEndian = (value, length) => Uint8Array.from({ length }, (_, index) => Math.floor(value / 256 ** (length - 1 - index)) % 256);

// How many equal bytes stand at `at`, before `end` and as far as one fill record reaches.
function runAt(bytes, at, end) {
  const most = Math.min(end, at + LONGEST_FILL);
  let stop = at + 1;
  while (stop < most && bytes[stop] === bytes[at]) stop += 1;
  return stop - at;
}

function fileLines({ name, modified, bytes }) {
  const lines = [];
  const label = utf8(name);
  for (let at = 0; at < label.length; at += PER_LINE) lines.push(line(TYPE.name, at, label.subarray(at, at + PER_LINE)));
  if (modified !== null) lines.push(line(TYPE.time, 0, bigEndian(modified, 5)));
  for (let at = 0; at < bytes.length;) {
    if (at > 0 && at % PAGE === 0) lines.push(line(TYPE.linear, 0, bigEndian(at / PAGE, 2)));
    const pageEnd = Math.min(bytes.length, (Math.floor(at / PAGE) + 1) * PAGE);
    const run = runAt(bytes, at, pageEnd);
    if (run >= SHORTEST_FILL) {
      lines.push(line(TYPE.fill, at % PAGE, [...bigEndian(run, 2), bytes[at]]));
      at += run;
      continue;
    }
    const most = Math.min(at + PER_LINE, pageEnd);
    let end = at + 1;
    while (end < most && runAt(bytes, end, pageEnd) < SHORTEST_FILL) end += 1;
    lines.push(line(TYPE.data, at % PAGE, bytes.subarray(at, end)));
    at = end;
  }
  lines.push(line(TYPE.sum, 0, [...bigEndian(bytes.length, 4), ...bigEndian(crc16(bytes), 2)]));
  return lines;
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  for (const field of ['title', 'author', 'created']) if (doc[field]) losses.dropped(field);
  const lines = doc.blocks.flatMap((block, index) => {
    if (block.kind === 'file') return fileLines(block);
    losses.dropped(`blocks[${index}]`);
    return [];
  });
  return { bytes: join([...lines, line(TYPE.end, 0, [])]), losses: losses.list() };
}
