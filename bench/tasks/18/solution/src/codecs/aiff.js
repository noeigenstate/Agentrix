// One sound in chunks, with its rate as an 80-bit floating-point number (chapter 10).
import { fail, PaperError } from '../errors.js';
import { fromUtf8, join, latin1, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, setMeta } from '../model.js';

const CHUNK_HEADER = 8;
const FORM_HEADER = 12;
const COMMON_SIZE = 26;
const PACKED_COMMON_SIZE = 30;
const DATA_HEADER = 16;
const MOST_DATA = 32768;
const BIAS = 16383;
const FASTEST = 192000;
const META = { NAME: 'title', AUTH: 'author', CRDT: 'created' };
const OFFSET_BINARY = 128;

export const probe = (bytes) => latin1(bytes.subarray(0, 4)) === 'FORM' && /^AIF[FC]$/.test(latin1(bytes.subarray(8, 12)));

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// Every size counts its own eight bytes of name and size; an odd chunk is followed by one more byte. Whether the file is as
// long as it says is told after the chunks that are there, as the limits come first.
function* chunksOf(bytes, view) {
  const whole = view.getUint32(4);
  const end = Math.min(whole, bytes.length);
  const stop = () => (whole < bytes.length ? fail('SYNTAX', whole) : fail('TRUNCATED', bytes.length));
  for (let at = FORM_HEADER; at < end;) {
    if (at + CHUNK_HEADER > end) stop();
    const size = view.getUint32(at + 4);
    if (size < CHUNK_HEADER) fail('SYNTAX', at + 4);
    const next = at + size + (size % 2);
    if (next > end) stop();
    yield { at, size, name: latin1(bytes.subarray(at, at + 4)), data: bytes.subarray(at + CHUNK_HEADER, at + size) };
    at = next;
  }
  if (whole !== bytes.length) stop();
}

function readForm(bytes, view) {
  const sign = latin1(bytes.subarray(0, 4));
  if (sign !== 'FORM'.slice(0, sign.length)) fail('SYNTAX', 0);
  if (bytes.length < FORM_HEADER) fail('TRUNCATED', bytes.length);
  const type = latin1(bytes.subarray(8, 12));
  if (type !== 'AIFF' && type !== 'AIFC') fail('SYNTAX', 8);
  if (view.getUint32(4) < FORM_HEADER) fail('SYNTAX', 4);
  return type === 'AIFC';
}

// sign and exponent in 16 bits, then a 64-bit mantissa whose highest bit stands for 1.
function readRate(view, at, losses) {
  const head = view.getUint16(at);
  const mantissa = view.getBigUint64(at + 2);
  const exponent = head & 0x7fff;
  if (head & 0x8000 || exponent === 0x7fff || mantissa === 0n) fail('RANGE', at);
  const shift = BigInt(BIAS + 63 - exponent);
  const exact = shift <= 0n || (mantissa >> shift) << shift === mantissa;
  const rate = shift <= 0n ? mantissa << -shift : (mantissa + (1n << (shift - 1n))) >> shift;
  if (rate < 1n || rate > BigInt(FASTEST)) fail('RANGE', at);
  if (!exact) losses.changed(at);
  return Number(rate);
}

// How the samples are kept: the file's bytes for one sample and how to read one. `depth` is the sample size in COMM.
const PACKINGS = {
  NONE: (depth) => (depth > 8
    ? { bits: 16, bytes: 2, read: (view, at) => view.getInt16(at) }
    : { bits: 8, bytes: 1, read: (view, at) => view.getUint8(at) - OFFSET_BINARY }),
  sowt: (depth) => (depth > 8 ? { bits: 16, bytes: 2, read: (view, at) => view.getInt16(at, true) } : PACKINGS.NONE(depth)),
  ulaw: () => ({ bits: 16, bytes: 1, read: (view, at) => fromMuLaw(view.getUint8(at)) }),
};

function fromMuLaw(byte) {
  const turned = ~byte & 0xff;
  const size = ((((turned & 15) << 3) + 132) << ((turned >> 4) & 7)) - 132;
  return turned & 0x80 && size ? -size : size;
}

function packingOf({ at, data }, isPacked, depth) {
  if (!isPacked) return PACKINGS.NONE(depth);
  const name = latin1(data.subarray(18, 22));
  if (!Object.hasOwn(PACKINGS, name)) fail('UNSUPPORTED', at + 26);
  return PACKINGS[name](depth);
}

function readCommon(chunk, view, isPacked, { meter, losses }) {
  const { at, size } = chunk;
  if (isPacked ? size < PACKED_COMMON_SIZE : size !== COMMON_SIZE) fail('SYNTAX', at + 4);
  const channels = view.getUint16(at + 8);
  const frames = view.getUint32(at + 10);
  const depth = view.getUint16(at + 14);
  meter.block(at);
  meter.units(channels * frames, at);
  if (channels < 1 || channels > 8) fail('RANGE', at + 8);
  if (depth === 0 || depth > 32) fail('SYNTAX', at + 14);
  if (depth > 16) fail('UNSUPPORTED', at + 14);
  if (depth % 8 > 0) losses.changed(at + 14);
  return { at, channels, frames, packing: packingOf(chunk, isPacked, depth), rate: readRate(view, at + 16, losses) };
}

// The sample bytes of one data chunk, behind the gap its first field asks for.
function dataOf({ at, size, data }, view) {
  if (size < DATA_HEADER) fail('SYNTAX', at + 4);
  const gap = view.getUint32(at + 8);
  if (DATA_HEADER + gap > size) fail('SYNTAX', at + 8);
  return data.subarray(DATA_HEADER - CHUNK_HEADER + gap);
}

function readSamples(parts, { at, channels, frames, packing }) {
  const count = channels * frames;
  const whole = parts.reduce((sum, part) => sum + part.length, 0);
  if (whole !== count * packing.bytes) fail('SYNTAX', at + 10);
  const view = viewOf(join(parts));
  return Int16Array.from({ length: count }, (_, index) => packing.read(view, index * packing.bytes));
}

function readMeta({ at, name, data }, doc, losses) {
  let text = fromUtf8(data) ?? fail('SYNTAX', at);
  if (name === 'CRDT') {
    text = /^\d{8}$/.test(text) ? text.replace(/^(.{4})(..)/, '$1-$2-') : '';
    if (!isDate(text)) fail('SYNTAX', at);
  }
  setMeta(doc, losses, META[name], text, at);
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const view = viewOf(bytes);
  const doc = emptyDocument();
  const losses = createLosses();
  const isPacked = readForm(bytes, view);
  const parts = [];
  let common = null;
  for (const chunk of chunksOf(bytes, view)) {
    if (chunk.name === 'COMM') {
      if (common) fail('SYNTAX', chunk.at);
      common = readCommon(chunk, view, isPacked, { meter, losses });
    } else if (chunk.name === 'SSND') parts.push(dataOf(chunk, view));
    else if (Object.hasOwn(META, chunk.name)) readMeta(chunk, doc, losses);
    else losses.dropped(chunk.at);
  }
  if (!common) fail('SYNTAX', 8);
  const { rate, channels, packing } = common;
  doc.blocks.push({ kind: 'sound', rate, channels, bits: packing.bits, samples: readSamples(parts, common) });
  return { doc, losses: losses.list() };
}

function word(value, length) {
  const bytes = new Uint8Array(length);
  const view = viewOf(bytes);
  if (length === 2) view.setUint16(0, value);
  else view.setUint32(0, value);
  return bytes;
}

function chunk(name, pieces) {
  const data = join(pieces);
  const size = CHUNK_HEADER + data.length;
  return [name, word(size, 4), data, new Uint8Array(size % 2)];
}

// The mantissa is shifted until its highest bit is set.
function rateBytes(rate) {
  const places = Math.floor(Math.log2(rate));
  const bytes = new Uint8Array(10);
  const view = viewOf(bytes);
  view.setUint16(0, BIAS + places);
  view.setBigUint64(2, BigInt(rate) << BigInt(63 - places));
  return bytes;
}

function sampleBytes({ bits, samples }) {
  if (bits === 8) return Uint8Array.from(samples, (sample) => sample + OFFSET_BINARY);
  const bytes = new Uint8Array(samples.length * 2);
  const view = viewOf(bytes);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample));
  return bytes;
}

// Data chunks of whole frames, none of them longer than 32768 sample bytes; a silent file still has one.
function dataChunks(sound) {
  const data = sampleBytes(sound);
  const frame = (sound.channels * sound.bits) / 8;
  const most = Math.floor(MOST_DATA / frame) * frame;
  const pieces = [];
  let at = 0;
  do {
    pieces.push(...chunk('SSND', [word(0, 4), word(0, 4), data.subarray(at, at + most)]));
    at += most;
  } while (at < data.length);
  return pieces;
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const chosen = doc.blocks.findIndex((block) => block.kind === 'sound');
  if (chosen < 0) throw new PaperError('EMPTY');
  doc.blocks.forEach((_, index) => {
    if (index !== chosen) losses.dropped(`blocks[${index}]`);
  });
  const sound = doc.blocks[chosen];
  const common = [word(sound.channels, 2), word(sound.samples.length / sound.channels, 4), word(sound.bits, 2), rateBytes(sound.rate)];
  const body = join([
    'AIFF',
    ...(doc.title ? chunk('NAME', [utf8(doc.title)]) : []),
    ...(doc.author ? chunk('AUTH', [utf8(doc.author)]) : []),
    ...(doc.created ? chunk('CRDT', [doc.created.replaceAll('-', '')]) : []),
    ...chunk('COMM', common),
    ...dataChunks(sound),
  ]);
  return { bytes: join(['FORM', word(CHUNK_HEADER + body.length, 4), body]), losses: losses.list() };
}
