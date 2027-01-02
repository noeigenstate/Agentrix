// Sounds as a chain of blocks with silences and repeats, as old sound cards played them (chapter 11).
import { fail } from '../errors.js';
import { fromUtf8, join, latin1, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, setMeta } from '../model.js';

const SIGN = 'Creative Voice File\x1a';
const HEADER = 26;
const VERSION = 0x0114;
const CHECK = 0x4321;
const TYPE = { end: 0, old: 1, more: 2, silence: 3, text: 5, repeat: 6, repeatEnd: 7, extended: 8, sound: 9 };
const SIZES = { [TYPE.silence]: 4, [TYPE.repeat]: 2, [TYPE.repeatEnd]: 0, [TYPE.extended]: 4 };
const SOUND_HEADER = 12;
// What stands before the samples, for the blocks that have samples.
const SAMPLES_AT = { [TYPE.old]: 2, [TYPE.more]: 0, [TYPE.sound]: SOUND_HEADER };
const ENDLESS = 0xffff;
const FASTEST = 192000;
const MOST_DATA = 65535;
const SHORTEST_SILENCE = 256;
const META = ['title', 'author', 'created'];
const DEPTH_OF_CODEC = { 0: 8, 4: 16 };

export const probe = (bytes) => latin1(bytes.subarray(0, SIGN.length)) === SIGN;

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function readHeader(bytes, view) {
  const sign = latin1(bytes.subarray(0, SIGN.length));
  if (sign !== SIGN.slice(0, sign.length)) fail('SYNTAX', 0);
  if (bytes.length < HEADER) fail('TRUNCATED', bytes.length);
  const start = view.getUint16(20, true);
  const version = view.getUint16(22, true);
  if (start < HEADER) fail('SYNTAX', 20);
  if (view.getUint16(24, true) !== ((~version & 0xffff) + CHECK) % 0x10000) fail('CHECKSUM', 24);
  if (version >> 8 !== 1) fail('UNSUPPORTED', 22);
  return start;
}

// The blocks up to the end block, each with the place of its type byte and of its data. Samples may still be missing: they are
// counted first.
function* blocksOf(bytes, start) {
  for (let at = start; ;) {
    if (at >= bytes.length) fail('TRUNCATED', bytes.length);
    const type = bytes[at];
    if (type === TYPE.end) {
      if (at + 1 < bytes.length) fail('SYNTAX', at + 1);
      return;
    }
    if (at + 4 > bytes.length) fail('TRUNCATED', bytes.length);
    const size = bytes[at + 1] + bytes[at + 2] * 256 + bytes[at + 3] * 65536;
    const data = at + 4;
    if (data + Math.min(size, SAMPLES_AT[type] ?? size) > bytes.length) fail('TRUNCATED', bytes.length);
    if (Object.hasOwn(SIZES, type) && SIZES[type] !== size) fail('SYNTAX', at + 1);
    yield { at, type, size, data };
    at = data + size;
  }
}

// Adds samples to the sound that is playing, and to the repeated part when one is open. They are counted before they
// are made, as a short block can ask for a very long silence.
function play(state, at, count, make) {
  state.meter.units(count, at);
  const samples = make();
  state.sound.parts.push(samples);
  state.repeat?.parts.push(samples);
}

function playBytes(bytes, state, from, { at, data, size }) {
  if (!state.sound) fail('SYNTAX', at);
  const { bits, channels } = state.sound;
  const length = data + size - from;
  if (length % ((channels * bits) / 8) > 0) fail('SYNTAX', at);
  const count = (length * 8) / bits;
  const whole = () => (data + size > bytes.length ? fail('TRUNCATED', bytes.length) : bytes.subarray(from, data + size));
  if (bits === 8) {
    play(state, at, count, () => Int16Array.from(whole(), (byte) => byte - 128));
    return;
  }
  play(state, at, count, () => {
    const view = viewOf(whole());
    return Int16Array.from({ length: count }, (_, index) => view.getInt16(index * 2, true));
  });
}

function startSound(state, format, at) {
  if (state.repeat) fail('SYNTAX', at);
  state.meter.block(at);
  state.sound = { ...format, parts: [] };
  state.sounds.push(state.sound);
}

function rateFrom(value, at) {
  const rate = Math.round(value);
  return rate >= 1 && rate <= FASTEST ? rate : fail('RANGE', at);
}

const HANDLERS = {
  [TYPE.sound](bytes, view, state, block) {
    const { at, data, size } = block;
    if (size < SOUND_HEADER) fail('SYNTAX', at + 1);
    const rate = rateFrom(view.getUint32(data, true), data);
    const bits = bytes[data + 4];
    const channels = bytes[data + 5];
    const codec = view.getUint16(data + 6, true);
    if (!Object.hasOwn(DEPTH_OF_CODEC, codec)) fail('UNSUPPORTED', data + 6);
    if (DEPTH_OF_CODEC[codec] !== bits) fail('SYNTAX', data + 4);
    if (channels < 1 || channels > 8) fail('RANGE', data + 5);
    startSound(state, { rate, channels, bits }, at);
    playBytes(bytes, state, data + SOUND_HEADER, block);
  },
  // An old block takes its format from the extended block right before it, or else from its own time constant.
  [TYPE.old](bytes, view, state, block) {
    const { at, data, size } = block;
    if (size < 2) fail('SYNTAX', at + 1);
    if (bytes[data + 1] !== 0) fail('UNSUPPORTED', data + 1);
    const format = state.extended ?? { rate: rateFrom(1000000 / (256 - bytes[data]), data), channels: 1, bits: 8 };
    startSound(state, format, at);
    playBytes(bytes, state, data + 2, block);
  },
  [TYPE.extended](bytes, view, state, { data }) {
    const channels = bytes[data + 3] + 1;
    if (bytes[data + 2] !== 0) fail('UNSUPPORTED', data + 2);
    if (channels > 2) fail('RANGE', data + 3);
    const rate = rateFrom(256000000 / (channels * (65536 - view.getUint16(data, true))), data);
    return { rate, channels, bits: 8 };
  },
  [TYPE.more](bytes, view, state, block) {
    playBytes(bytes, state, block.data, block);
  },
  [TYPE.silence](bytes, view, state, { at, data }) {
    if (!state.sound) fail('SYNTAX', at);
    const count = view.getUint32(data, true) * state.sound.channels;
    play(state, at, count, () => new Int16Array(count));
  },
  [TYPE.repeat](bytes, view, state, { at, data }) {
    if (!state.sound || state.repeat) fail('SYNTAX', at);
    const times = view.getUint16(data, true);
    if (times === ENDLESS) fail('UNSUPPORTED', data);
    if (times === 0) fail('RANGE', data);
    state.repeat = { at, times, parts: [] };
  },
  [TYPE.repeatEnd](bytes, view, state, { at }) {
    const { repeat } = state;
    if (!repeat) fail('SYNTAX', at);
    state.repeat = null;
    const part = join16(repeat.parts);
    if (part.length === 0) return;
    for (let time = 1; time < repeat.times; time += 1) play(state, at, part.length, () => part);
  },
  [TYPE.text](bytes, view, state, { at, data, size }) {
    const text = fromUtf8(bytes.subarray(data, data + size)) ?? '';
    const cut = text.indexOf('=');
    const key = text.slice(0, Math.max(cut, 0));
    const value = text.slice(cut + 1);
    if (!META.includes(key)) state.losses.dropped(at);
    else if (key === 'created' && !isDate(value)) fail('SYNTAX', at);
    else setMeta(state.doc, state.losses, key, value, at);
  },
};

function join16(parts) {
  const whole = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const view = viewOf(bytes);
  const state = { doc: emptyDocument(), losses: createLosses(), meter, sounds: [], sound: null, repeat: null, extended: null };
  let extendedAt = 0;
  for (const block of blocksOf(bytes, readHeader(bytes, view))) {
    if (state.extended && block.type !== TYPE.old) fail('SYNTAX', extendedAt);
    const result = Object.hasOwn(HANDLERS, block.type) ? HANDLERS[block.type](bytes, view, state, block) : state.losses.dropped(block.at);
    state.extended = result ?? null;
    extendedAt = block.at;
  }
  if (state.extended) fail('SYNTAX', extendedAt);
  if (state.repeat) fail('SYNTAX', state.repeat.at);
  const { doc, losses, sounds } = state;
  for (const { rate, channels, bits, parts } of sounds) doc.blocks.push({ kind: 'sound', rate, channels, bits, samples: join16(parts) });
  return { doc, losses: losses.list() };
}

function little(value, length) {
  return Uint8Array.from({ length }, (_, index) => Math.floor(value / 256 ** index) % 256);
}

const block = (type, pieces) => {
  const data = join(pieces);
  return [type, little(data.length, 3), data];
};

function sampleBytes(samples, bits) {
  if (bits === 8) return Uint8Array.from(samples, (sample) => sample + 128);
  const bytes = new Uint8Array(samples.length * 2);
  const view = viewOf(bytes);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

// Cuts the samples into silences of 256 frames or more and the stretches between them.
function stretchesOf({ samples, channels }) {
  const stretches = [];
  const frames = samples.length / channels;
  const isSilent = (frame) => samples.subarray(frame * channels, (frame + 1) * channels).every((sample) => sample === 0);
  let start = 0;
  for (let at = 0; at < frames;) {
    let end = at;
    while (end < frames && isSilent(end)) end += 1;
    if (end - at >= SHORTEST_SILENCE) {
      if (at > start) stretches.push({ from: start, to: at, silent: false });
      stretches.push({ from: at, to: end, silent: true });
      start = end;
    }
    at = Math.max(end, at + 1);
  }
  if (frames > start) stretches.push({ from: start, to: frames, silent: false });
  return stretches;
}

function soundBlocks(sound) {
  const { rate, channels, bits, samples } = sound;
  const most = Math.floor(MOST_DATA / ((channels * bits) / 8));
  const head = [little(rate, 4), bits, channels, little(bits === 16 ? 4 : 0, 2), little(0, 4)];
  const pieces = [];
  const stretches = stretchesOf(sound);
  if (stretches.length === 0 || stretches[0].silent) pieces.push(...block(TYPE.sound, head));
  for (const { from, to, silent } of stretches) {
    if (silent) {
      pieces.push(...block(TYPE.silence, [little(to - from, 4)]));
      continue;
    }
    for (let at = from; at < to; at += most) {
      const data = sampleBytes(samples.subarray(at * channels, Math.min(at + most, to) * channels), bits);
      pieces.push(...(pieces.length === 0 ? block(TYPE.sound, [...head, data]) : block(TYPE.more, [data])));
    }
  }
  return pieces;
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const pieces = [SIGN, little(HEADER, 2), little(VERSION, 2), little((~VERSION & 0xffff) + CHECK, 2)];
  for (const key of META) if (doc[key]) pieces.push(...block(TYPE.text, [utf8(`${key}=${doc[key]}`)]));
  doc.blocks.forEach((entry, index) => {
    if (entry.kind === 'sound') pieces.push(join(soundBlocks(entry)));
    else losses.dropped(`blocks[${index}]`);
  });
  return { bytes: join([...pieces, TYPE.end]), losses: losses.list() };
}
