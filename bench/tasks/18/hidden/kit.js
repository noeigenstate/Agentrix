// What the points share: a point in a thread of its own, files put together piece by piece with their faults and losses
// marked in place, and seeded documents. Nothing here comes from the project under test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

export const FORMATS = ['tar', 'hex', 'pcx', 'gif', 'dbf', 'slk', 'tape', 'aiff', 'voc', 'rtf', 'ws', 'mail'];
const SEED = isMainThread ? Number(process.env.PAPERPORT_SEED ?? process.env.BENCH_SEED ?? randomInt(2 ** 31)) : workerData.seed;
const ROUNDS = Number(process.env.PAPERPORT_ROUNDS ?? 25);

// A point imports its codecs itself, in its own thread: one that is missing, hangs or eats the memory costs nobody else.
export function point(url, formats, title, run) {
  if (isMainThread) {
    test(title, async (t) => {
      t.diagnostic(`PAPERPORT_SEED=${SEED}`);
      await inThread(url, title);
    });
  } else if (workerData.title === title) {
    play(formats, title, run).then(() => parentPort.postMessage(null), (error) => parentPort.postMessage(String(error.stack)));
  }
}

async function play(formats, title, run) {
  const codecs = {};
  for (const format of formats) codecs[format] = await import(`../src/codecs/${format}.js`);
  const seed = [...title].reduce((hash, letter) => (hash * 31 + letter.codePointAt(0)) >>> 0, SEED);
  await run({ codecs, codec: codecs[formats[0]], r: random(seed) });
}

function inThread(url, title) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(url), { workerData: { title, seed: SEED }, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    const late = setTimeout(() => settle('no answer after 15 seconds'), 15_000);
    const settle = (trouble) => {
      clearTimeout(late);
      worker.terminate();
      if (trouble) reject(new Error(trouble));
      else resolve();
    };
    worker.once('message', settle);
    worker.once('error', (error) => settle(String(error?.stack ?? error)));
    worker.once('exit', () => settle('the thread ended without an answer'));
  });
}

// --- bytes ---

// Inside a text given to `file`: the fault is at the next byte, or a loss is reported there.
export const FAULT = '▲', DROPPED = '▼', CHANGED = '△';
const LOSSES = { [DROPPED]: 'DROPPED', [CHANGED]: 'CHANGED' };

export const utf = (text) => new TextEncoder().encode(text);
const number = (width, little) => (value) => {
  const bytes = Array.from({ length: width }, (_, index) => Number((BigInt(value) >> BigInt(8 * index)) & 255n));
  return Uint8Array.from(little ? bytes : bytes.reverse());
};
export const le16 = number(2, true), le24 = number(3, true), le32 = number(4, true);
export const be16 = number(2), be24 = number(3), be32 = number(4), be40 = number(5), be64 = number(8);

// A file from its pieces: a number is one byte, a text one byte a character, arrays are pieces again.
// Gives the bytes, where the fault mark stands and the losses the marks stand for.
export function file(...pieces) {
  const parts = [], losses = [];
  let length = 0, at = null;
  const add = (part) => {
    parts.push(part);
    length += part.length;
  };
  for (const piece of pieces.flat(Infinity)) {
    if (typeof piece === 'number') add([piece]);
    else if (piece instanceof Uint8Array) add(piece);
    else {
      for (const part of piece.split(/([▲▼△])/)) {
        if (part === FAULT) at = length;
        else if (LOSSES[part]) losses.push([LOSSES[part], length]);
        else add(Buffer.from(part, 'latin1'));
      }
    }
  }
  const bytes = new Uint8Array(length);
  parts.reduce((offset, part) => {
    bytes.set(part, offset);
    return offset + part.length;
  }, 0);
  return { bytes, at, losses };
}
export const bytesOf = (...pieces) => file(pieces).bytes;

// Cuts bytes at `at` and lays the fault mark there.
export const spoiled = (bytes, at) => [bytes.slice(0, at), FAULT, bytes.slice(at)];

// `length` zero bytes with pieces laid over them at their places.
export function laid(length, places) {
  const bytes = new Uint8Array(length);
  for (const [at, ...pieces] of places) bytes.set(bytesOf(pieces), at);
  return bytes;
}

// --- checks ---

const list = (losses, place) => losses.map(([code, at]) => ({ code, offset: null, path: null, [place]: at }));

function sameBytes(actual, expected, note) {
  assert.equal(Object.getPrototypeOf(actual), Uint8Array.prototype, `${note}: a plain Uint8Array`);
  const at = expected.findIndex((byte, index) => byte !== actual[index]);
  if (at < 0 && actual.length === expected.length) return;
  const from = Math.max(0, (at < 0 ? expected.length : at) - 24), show = (bytes) => Buffer.from(bytes.subarray(from, from + 64)).toString('latin1');
  const place = at < 0 ? `${actual.length} bytes, not ${expected.length}` : `byte ${at} differs`;
  assert.fail(`${note}: ${place}; from byte ${from}\n${JSON.stringify(show(actual))} instead of\n${JSON.stringify(show(expected))}`);
}

// `made` is what `file` gives, or plain bytes that lose nothing.
export function reads(codec, made, doc, note = 'parse') {
  const { bytes, losses } = made instanceof Uint8Array ? { bytes: made, losses: [] } : made;
  const got = codec.parse(bytes);
  assert.deepEqual(got.doc, doc, note);
  assert.deepEqual(got.losses, list(losses, 'offset'), note);
}

export function writes(codec, doc, bytes, losses = [], note = 'write') {
  const got = codec.write(doc);
  sameBytes(got.bytes, bytes, note);
  assert.deepEqual(got.losses, list(losses, 'path'), note);
}

// Written as `bytes` with the losses, and read back as `left`, what the losses leave of the document.
export function holds(codec, doc, bytes, { losses = [], left = doc, note = 'document' } = {}) {
  writes(codec, doc, bytes, losses, note);
  reads(codec, bytes, left, `${note}, read back`);
}

function failure(work, note) {
  try {
    work();
  } catch (error) {
    assert.equal(error.name, 'PaperError', `${note}: ${error.stack}`);
    return error;
  }
  return assert.fail(`${note}: should have failed`);
}

export function refuses(work, code, path, note) {
  const error = failure(work, note);
  assert.deepEqual([error.code, error.offset, error.path], [code, null, path], note);
}

// One fault a file: [what is wrong, code, the pieces with the fault mark].
export function breaks(codec, faults) {
  for (const [note, code, ...pieces] of faults) {
    const { bytes, at } = file(pieces), error = failure(() => codec.parse(bytes), note);
    assert.deepEqual([error.code, error.offset, error.path], [code, code === 'TRUNCATED' ? bytes.length : at, null], note);
  }
}

// Every one of these lengths leaves a file that has to go on.
export function cutShort(codec, bytes, lengths) {
  for (const length of lengths) {
    const error = failure(() => codec.parse(bytes.slice(0, length)), `cut after ${length} of ${bytes.length}`);
    assert.deepEqual([error.code, error.offset], ['TRUNCATED', length], `cut after ${length} of ${bytes.length}`);
  }
}
export const range = (from, to, step = 1) => Array.from({ length: Math.max(0, Math.ceil((to - from) / step)) }, (_, index) => from + index * step);

export function tooMuch(codec, bytes, limits, note = 'limits') {
  const error = failure(() => codec.parse(bytes, { limits }), note);
  assert.deepEqual([error.code, error.path], ['LIMIT', null], note);
  assert.ok(Number.isInteger(error.offset) && error.offset >= 0 && error.offset <= bytes.length, `${note}: at ${error.offset}`);
}

// Reading holds exactly these many blocks and units, and not one less.
export function measures(codec, bytes, { blocks, units }) {
  assert.equal(codec.parse(bytes, { limits: { blocks, units } }).doc.blocks.length, blocks, 'just enough');
  if (units > 1) tooMuch(codec, bytes, { units: units - 1 }, `${units - 1} units for ${units}`);
  if (blocks > 1) tooMuch(codec, bytes, { blocks: blocks - 1 }, `${blocks - 1} blocks for ${blocks}`);
}

// --- seeded documents ---

// mulberry32
function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (from, to) => from + Math.floor(next() * (to - from + 1));
  const pick = (from) => from[int(0, from.length - 1)];
  const some = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  return {
    int, pick, some,
    chance: (share) => next() < share,
    bytes: (count) => Uint8Array.from({ length: count }, () => int(0, 255)),
    text: (letters, count) => { const all = [...letters]; return some(count, () => pick(all)).join(''); },
    // Cuts a list, text or byte array into pieces of `low` to `high`.
    cut: (whole, low, high) => {
      const pieces = [];
      for (let at = 0; at < whole.length;) {
        const size = int(low, high);
        pieces.push(whole.slice(at, at + size));
        at += size;
      }
      return pieces;
    },
    shuffle: (from) => {
      const rest = [...from];
      return from.map(() => rest.splice(int(0, rest.length - 1), 1)[0]);
    },
  };
}
export const rounds = (work, count = ROUNDS) => range(0, count).forEach((nth) => work(nth, `round ${nth}`));

const PLAIN = 'abcdefgh XYZ0189 .,;:"\'()-_/=?&*~';
export const LATIN = `${PLAIN}éÿ¥½ü`, WILD = `${LATIN}€Ł語😀\u0085`;
export const meta = (title = '', author = '', created = null) => ({ title, author, created });
export const docOf = (about, ...blocks) => ({ ...meta(), ...about, blocks });

export const label = (r, letters = WILD, longest = 30) => r.text(letters, r.int(0, longest)).replace(/^ +| +$/g, '');
export const name = (r, letters, longest) => label(r, letters, longest) || r.pick(['a', 'b', 'c']);
export const day = (r) => new Date(Date.UTC(r.int(1900, 2099), r.int(0, 11), r.int(1, 28))).toISOString().slice(0, 10);
export const about = (r, letters = WILD) => meta(r.chance(0.7) ? label(r, letters) : '', r.chance(0.7) ? label(r, letters) : '', r.chance(0.6) ? day(r) : null);

export const paper = (role, ...runs) => ({
  kind: 'para', role, runs: runs.map(([text, style = '']) => ({ text, bold: style.includes('b'), italic: style.includes('i') })),
});
export function para(r, { letters = `${WILD}\n\t`, longest = 30, styles = ['', 'b', 'i', 'bi'] } = {}) {
  const used = r.some(r.int(0, 4), () => r.pick(styles)).filter((style, index, all) => style !== all[index - 1]);
  return paper(r.pick(['body', 'body', 'head', 'quote']), ...used.map((style) => [r.text(letters, r.int(1, longest)), style]));
}

export const column = (title, type = 'text', scale = 0) => ({ name: title, type, scale });
export const table = (title, columns, ...rows) => ({ kind: 'table', name: title, columns, rows });
const CELLS = {
  text: (r, letters, longest) => r.text(letters, r.int(0, longest)),
  number: (r) => r.int(-(10 ** r.int(0, 14)), 10 ** r.int(0, 14)) + 0,
  bool: (r) => r.chance(0.5),
  date: day,
};
// Cells never end in a space: no table format keeps those.
export function sheet(r, { letters = `${WILD}\n\t`, longest = 20, names = (index) => `C${index}`, title = label(r, letters.replace(/[\n\t]/g, ''), 14) } = {}) {
  const types = r.some(r.int(1, 6), () => r.pick(Object.keys(CELLS)));
  const cell = (type) => (r.chance(0.2) ? null : CELLS[type](r, letters, longest));
  return table(title, types.map((type, index) => column(names(index), type, type === 'number' ? r.int(0, 6) : 0)),
    ...r.some(r.int(0, 6), () => types.map((type) => { const made = cell(type); return type === 'text' && made ? made.replace(/ +$/, '') : made; })));
}

export function picture(r, { most = 40, colors = r.pick([1, 2, 3, 4, 5, 16, 17, 200, 256]), width = r.int(1, most), height = r.int(1, most) } = {}) {
  const few = r.chance(0.5), pixels = new Uint8Array(width * height);
  for (let at = 0, left = 0, color = 0; at < pixels.length; at += 1, left -= 1) {
    if (left < 1) {
      left = few ? r.int(1, 90) : 1;
      color = r.int(0, colors - 1);
    }
    pixels[at] = color;
  }
  return { kind: 'picture', width, height, palette: r.some(colors, () => r.some(3, () => r.int(0, 255))), pixels };
}

export const data = (title, modified, ...pieces) => ({ kind: 'file', name: title, modified, bytes: bytesOf(pieces) });
// Long runs of one byte between noise.
export const noise = (r, pieces) => bytesOf(r.some(pieces, () => (r.chance(0.5) ? r.bytes(r.int(0, 70)) : new Uint8Array(r.int(1, 150)).fill(r.pick([0, 32, 255])))));
export const moment = (r) => (r.chance(0.3) ? null : r.pick([0, r.int(0, 2e9), 8589934591]));
// A file name of at most 200 units (2.1), never cut inside a character.
export function fileName(r, letters = 'abcXYZ019._- é語😀"=%', longest = 20) {
  const whole = r.some(r.int(1, 3), () => `${r.pick(['x', 'Q'])}${r.text(letters, r.int(0, longest))}`).join('/');
  let kept = '';
  for (const letter of whole) {
    if (kept.length + letter.length > 200) break;
    kept += letter;
  }
  return kept.replace(/[ /]+$/, '');
}

export const sound = (rate, channels, bits, samples) => ({ kind: 'sound', rate, channels, bits, samples: Int16Array.from(samples) });
// Stretches of noise and of silence, in whole frames.
export function tune(r, { lengths = [0, 1, 3, 255, 256, 300], stretches = r.int(0, 5), bits = r.pick([8, 16]), channels = r.int(1, 8) } = {}) {
  const top = 2 ** (bits - 1);
  const samples = r.some(stretches, () => {
    const quiet = r.chance(0.5);
    return r.some(r.pick(lengths) * channels, () => (quiet ? 0 : r.int(-top, top - 1)));
  });
  return sound(r.int(1, 192000), channels, bits, samples.flat());
}
