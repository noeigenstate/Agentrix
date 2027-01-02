// Five hundred seeded documents through every codec: what was written reads back as the document minus the losses it
// reported, and writes again as the same bytes. PAPERPORT_SEED repeats a run, PAPERPORT_ROUNDS changes the number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDocument, codecOf, detect, FORMATS } from '../src/index.js';

const SEED = Number(process.env.PAPERPORT_SEED ?? 18);
const ROUNDS = Number(process.env.PAPERPORT_ROUNDS ?? 500);

function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const upTo = (most) => Math.floor(next() * (most + 1));
  return { upTo, pick: (list) => list[upTo(list.length - 1)], chance: (share) => next() < share };
}

const CHARS = ['a', 'B', 'z', '0', '9', ' ', ' ', '.', ';', '"', '=', '?', '{', '}', '\\', '/', '-', '_', '\n', '\t', 'é', 'ÿ', '\u00a0', '\u0085', '漢', '😀', '~', '\''];

function text(random, longest, from = CHARS) {
  return Array.from({ length: random.upTo(longest) }, () => random.pick(from)).join('');
}

const LABEL_CHARS = CHARS.filter((char) => char !== '\n' && char !== '\t');
const label = (random, longest) => text(random, longest, LABEL_CHARS).trim().slice(0, longest).trim().toWellFormed().trim();
const day = (random) => new Date(Date.UTC(1900, 0, 1) + random.upTo(73048) * 86400000).toISOString().slice(0, 10);

const MAKERS = {
  para(random) {
    const runs = [];
    for (let left = random.upTo(4); left > 0; left -= 1) {
      const run = { text: text(random, random.pick([4, 90])), bold: random.chance(0.3), italic: random.chance(0.3) };
      const last = runs.at(-1);
      if (run.text && !(last && last.bold === run.bold && last.italic === run.italic)) runs.push(run);
    }
    return { kind: 'para', role: random.pick(['body', 'head', 'quote']), runs };
  },
  table(random) {
    const names = new Set(Array.from({ length: 1 + random.upTo(5) }, (_, index) => label(random, random.pick([3, 40])) || `c${index}`));
    const columns = [...names].map((name) => {
      const type = random.pick(['text', 'number', 'bool', 'date']);
      return { name, type, scale: type === 'number' ? random.upTo(6) : 0 };
    });
    const cells = {
      text: () => text(random, random.pick([3, 20, 300])),
      number: () => random.pick([0, 1, -1, 7, -1234567, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, random.upTo(1e6)]),
      bool: () => random.chance(0.5),
      date: () => day(random),
    };
    const rows = Array.from({ length: random.upTo(12) }, () => columns.map(({ type }) => (random.chance(0.2) ? null : cells[type]())));
    return { kind: 'table', name: label(random, random.pick([8, 60])), columns, rows };
  },
  picture(random) {
    const [width, height] = [1 + random.upTo(40), 1 + random.upTo(20)];
    const palette = Array.from({ length: random.pick([1, 2, 3, 4, 5, 16, 17, 200, 256]) }, () => [random.upTo(255), random.upTo(255), random.upTo(255)]);
    const pixels = new Uint8Array(width * height);
    for (let at = 0; at < pixels.length;) {
      const end = at + 1 + random.upTo(random.pick([0, 3, 90]));
      pixels.fill(random.upTo(palette.length - 1), at, end);
      at = end;
    }
    return { kind: 'picture', width, height, palette, pixels };
  },
  file(random) {
    const parts = Array.from({ length: 1 + random.upTo(6) }, () => `${text(random, random.pick([5, 30]), ['a', 'Z', '.', ' ', 'é', '漢', '"', '%', ';'])}x`);
    const bytes = Uint8Array.from({ length: random.pick([0, 1, 31, 33, 512, random.upTo(700)]) }, () => random.upTo(255));
    return { kind: 'file', name: parts.join('/').trim(), modified: random.pick([null, 0, 8589934591, random.upTo(2e9)]), bytes };
  },
  sound(random) {
    const [channels, bits] = [1 + random.upTo(7), random.pick([8, 16])];
    const samples = new Int16Array(channels * random.pick([0, 1, 255, 256, 900]));
    for (let at = 0; at < samples.length; at += 1 + random.upTo(random.pick([0, 2500]))) samples[at] = (random.upTo(65535) - 32768) >> (16 - bits);
    return { kind: 'sound', rate: 1 + random.upTo(191999), channels, bits, samples };
  },
};

const KIND_OF = {
  tar: ['file'], hex: ['file'], pcx: ['picture'], gif: ['picture'], dbf: ['table'], slk: ['table'], tape: ['table'],
  aiff: ['sound'], voc: ['sound'], rtf: ['para'], ws: ['para'], mail: ['para', 'file'],
};

function makeDocument(random, format) {
  const meta = (longest) => (random.chance(0.4) ? '' : label(random, longest));
  const blocks = Array.from({ length: 1 + random.upTo(3) }, (_, index) => (
    MAKERS[index > 0 && random.chance(0.2) ? random.pick(Object.keys(MAKERS)) : random.pick(KIND_OF[format])](random)));
  return { title: meta(random.pick([20, 90])), author: meta(20), created: random.chance(0.5) ? day(random) : null, blocks };
}

// The document with every dropped thing taken out and every changed thing taken over from what was read.
function withLosses(doc, losses, read) {
  const expected = structuredClone(doc);
  const places = new Map(losses.map(({ path, code }) => [path, code]));
  const kept = expected.blocks.map((block, index) => ({ block, index })).filter(({ index }) => places.get(`blocks[${index}]`) !== 'DROPPED');
  for (const field of ['title', 'author', 'created']) {
    if (places.get(field) === 'DROPPED') expected[field] = field === 'created' ? null : '';
    if (places.get(field) === 'CHANGED') expected[field] = read[field];
  }
  for (const [path] of places) {
    const [, index, rest] = /^blocks\[(\d+)\]\.(.+)$/.exec(path) ?? [];
    if (!rest) continue;
    const at = kept.findIndex((entry) => entry.index === Number(index));
    const steps = rest.match(/\w+/g);
    const last = steps.pop();
    const walk = (block) => steps.reduce((value, step) => value[step], block);
    const [target, source] = [walk(kept[at].block), walk(read.blocks[at])];
    assert.notDeepEqual(source[last], target[last], `${path} is reported but not changed`);
    target[last] = source[last];
  }
  return { ...expected, blocks: kept.map(({ block }) => block) };
}

for (const format of FORMATS) {
  test(`${format} agrees with itself on ${ROUNDS} documents`, () => {
    const codec = codecOf(format);
    for (let round = 0; round < ROUNDS; round += 1) {
      const seed = SEED * 100000 + round;
      const doc = makeDocument(createRandom(seed), format);
      const before = structuredClone(doc);
      const first = codec.write(doc);
      const copy = first.bytes.slice();
      const read = codec.parse(first.bytes);
      const second = codec.write(read.doc);
      checkDocument(read.doc);
      assert.deepEqual(doc, before, `seed ${seed}: write changed its document`);
      assert.deepEqual(first.bytes, copy, `seed ${seed}: parse changed its input`);
      assert.deepEqual(read.losses, [], `seed ${seed}: losses on reading its own file`);
      assert.deepEqual(read.doc, withLosses(doc, first.losses, read.doc), `seed ${seed}`);
      assert.deepEqual(second, { bytes: first.bytes, losses: [] }, `seed ${seed}: the second file differs`);
      assert.equal(detect(first.bytes), format, `seed ${seed}`);
    }
  });
}

// One to three bytes changed, taken out or put in: the file is refused in the agreed way, or gives a proper document.
for (const format of FORMATS) {
  test(`${format} meets ${ROUNDS} damaged files without surprises`, () => {
    const codec = codecOf(format);
    for (let round = 0; round < ROUNDS; round += 1) {
      const seed = SEED * 200000 + round;
      const random = createRandom(seed);
      const bytes = [...codec.write(makeDocument(random, format)).bytes];
      for (let left = random.upTo(2); left >= 0; left -= 1) {
        const byte = random.pick([random.upTo(255), 0, 0xff, bytes[random.upTo(bytes.length - 1)]]);
        bytes.splice(random.upTo(random.pick([40, 600, bytes.length - 1])), random.upTo(1), ...(random.chance(0.8) ? [byte] : []));
      }
      const damaged = Uint8Array.from(bytes);
      let doc;
      try {
        ({ doc } = codec.parse(damaged));
      } catch (error) {
        assert.equal(error.name, 'PaperError', `seed ${seed}: ${error.stack}`);
        assert.ok(Number.isInteger(error.offset) && error.offset >= 0 && error.offset <= damaged.length, `seed ${seed}: ${error}`);
        assert.ok(error.code !== 'TRUNCATED' || error.offset === damaged.length, `seed ${seed}: ${error}`);
        continue;
      }
      checkDocument(doc);
      codec.write(doc);
    }
  });
}
