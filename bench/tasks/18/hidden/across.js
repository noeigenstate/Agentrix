// Across the formats: chapter 1 holds for every one of them, and index.js puts them together.
import assert from 'node:assert/strict';
import { about, bytesOf, column, data, docOf, file, FORMATS, label, meta, paper, para, picture, point, range, refuses, rounds, sheet, table, tooMuch, tune,
  WILD, moment, noise, fileName, name } from './kit.js';
import { written as aiff } from './aiff.js';
import { written as dbf } from './dbf.js';
import { written as gif } from './gif.js';
import { written as hex } from './hex.js';
import { written as mail } from './mail.js';
import { written as pcx } from './pcx.js';
import { written as rtf } from './rtf.js';
import { written as slk } from './slk.js';
import { written as tape } from './tape.js';
import { written as tar } from './tar.js';
import { written as voc } from './voc.js';
import { written as ws } from './ws.js';

const WRITERS = { tar, hex, pcx, gif, dbf, slk, tape, aiff, voc, rtf, ws, mail };
const all = (...fields) => fields, WORDS = all('title', 'author', 'created');
// Rules 1.11 and 2.1: the kinds and properties each format keeps, and whether it holds one block only.
const KEEPS = {
  tar: [['file'], WORDS], hex: [['file'], []], pcx: [['picture'], ['title'], 1], gif: [['picture'], WORDS], dbf: [['table'], ['created'], 1], slk: [['table'], WORDS, 1],
  tape: [['table'], WORDS], aiff: [['sound'], WORDS, 1], voc: [['sound'], WORDS], rtf: [['para'], WORDS], ws: [['para'], WORDS], mail: [['para', 'file'], WORDS],
};
// A small document each format holds whole, and the same as a file.
function sample(format, r) {
  const made = {
    file: () => data('a.b', 5, 'abc'), picture: () => picture(r, { colors: 3, most: 9 }), table: () => table('T', [column('A'), column('B', 'number', 1)], ['x', 5], [null, -7]),
    sound: () => tune(r, { channels: 2, bits: 16, lengths: [3], stretches: 3 }), para: () => paper('head', ['Text']),
  };
  const [[kind], words] = KEEPS[format], doc = docOf({ ...(words.includes('title') && { title: 'Tea' }), ...(words.includes('created') && { created: '1999-02-03' }) }, made[kind]());
  return { doc, bytes: WRITERS[format](doc) };
}
const frozen = (value) => {
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
};

point(import.meta.url, FORMATS,
  '[1.3, 1.4, 1.7, 1.14, 3.13, 8.14, 14.16] across: every probe knows its own mark alone, and convert finds the way from any format to any other',
  async ({ codecs, r }) => {
  const { convert, detect } = await import('../src/index.js');
  for (const format of FORMATS) {
    const { doc, bytes } = sample(format, r);
    for (const other of FORMATS) {
      assert.equal(codecs[other].probe(bytes), other === format, `${other} asked about ${format}`);
      const way = `${format} to ${other}`, [kinds, , single] = KEEPS[other], fits = kinds.includes(doc.blocks[0].kind);
      if (single && !fits) {
        refuses(() => convert(bytes, other), 'EMPTY', null, way);
        continue;
      }
      const { from, bytes: made, reading, writing } = convert(bytes, other);
      assert.deepEqual([from, reading], [format, []], way);
      if (other === format) assert.deepEqual([made, writing], [bytes, []], way);
      assert.equal(writing.some(({ code, path }) => code === 'DROPPED' && path === 'blocks[0]'), !fits, way);
    }
    for (const length of [...range(0, 40), 127, 128, 129, 261, 262, 263, 511, 512]) assert.equal(typeof codecs[format].probe(r.bytes(length)), 'boolean', `${format}, ${length} bytes`);
    assert.equal(codecs[format].probe(new Uint8Array()), false, `${format} and nothing`);
  }
  // The mark is enough, whatever comes after it; one byte less or another one is not.
  const spaces = (count) => ' '.repeat(count);
  const marks = {
    tar: [bytesOf(spaces(257), 'ustar\0', spaces(249)), 511, 262], hex: [bytesOf(':00aF19Ee'), 8, 8], pcx: [bytesOf(0x0a, 5, 1, spaces(125)), 127, 2], gif: [bytesOf('GIF89a'), 5, 5],
    dbf: [bytesOf(3, spaces(7), 65, 0, spaces(54), 0x0d), 64, 0], slk: [bytesOf('ID;P'), 3, 3], tape: [bytesOf(0, 0, 0, 0x50, 0xe5, 0xd6, 0xd3, 0xf1), 7, 7], aiff: [bytesOf('FORMabcdAIFC'), 11, 11],
    voc: [bytesOf('Creative Voice File\x1a'), 19, 19], rtf: [bytesOf('{\\rtf1'), 5, 5], ws: [bytesOf('.ws 1\r\n'), 6, 6], mail: [bytesOf('X-9a:'), 4, 0],
  };
  for (const [format, [bytes, short, place]] of Object.entries(marks)) {
    const other = bytes.slice();
    other[place] = 0xa4;
    assert.deepEqual([bytes, bytes.slice(0, short), other].map((each) => codecs[format].probe(each)), [true, false, false], `the mark of ${format}`);
    assert.equal(detect(bytes), format);
  }
  assert.deepEqual([';', ';anything', ':0000000', ':0000000G'].map((text) => codecs.hex.probe(bytesOf(text))), [true, true, false, false]);
  assert.deepEqual([`A${'b'.repeat(78)}:`, `A${'b'.repeat(79)}:`, '9a:', 'a b:'].map((text) => codecs.mail.probe(bytesOf(text))), [true, false, false, false]);
});

// Everything that differs between a document and what came back of it, by the paths of rule 1.10.
function changes(before, after, kept) {
  const found = [], tell = (path, left, right) => { try { assert.deepEqual(left, right); } catch { found.push(path); } };
  for (const key of WORDS) if (!(before[key] && !kept.words.includes(key))) tell(key, before[key], after[key]);
  kept.blocks.forEach((index, nth) => {
    const path = `blocks[${index}]`, { name: title, columns, rows, runs, ...rest } = before.blocks[index], { name: title2, columns: columns2, rows: rows2, runs: runs2, ...rest2 } = after.blocks[nth];
    tell(path, rest, rest2);
    tell(`${path}.name`, title, title2);
    tell(`${path}.runs`, runs, runs2);
    columns?.forEach((one, x) => {
      tell(`${path}.columns[${x}].name`, one.name, columns2[x].name);
      tell(path, { ...one, name: '' }, { ...columns2[x], name: '' });
    });
    if (rows) tell(path, rows.length, rows2.length);
    rows?.forEach((row, y) => row.forEach((cell, x) => tell(`${path}.rows[${y}][${x}]`, cell, rows2[y][x])));
  });
  return found.sort();
}

point(import.meta.url, FORMATS,
  '[1.7, 1.10, 1.11, 1.12, 2.1, 5.11, 7.7, 9.10, 13.8, 14.12] across: any document goes into any format, and the list of losses is exactly what comes back different',
  ({ codecs, r }) => {
  const names = (index) => `${name(r, WILD, 24)}${r.int(0, 9)}${index}`;
  const makers = [() => para(r, { longest: 90 }), () => sheet(r, { longest: 140, title: name(r, WILD, 24), names }), () => picture(r),
    () => data(fileName(r, undefined, 70), moment(r), noise(r, 3)), () => tune(r)];
  rounds((nth, note) => {
    const doc = docOf({ ...about(r), title: label(r, WILD, 70) }, ...r.some(r.int(0, 7), () => r.pick(makers)()));
    for (const format of FORMATS) {
      const where = `${note}, ${format}`, [kinds, words, one] = KEEPS[format], { parse, write } = codecs[format];
      const fit = doc.blocks.flatMap(({ kind }, index) => (kinds.includes(kind) ? [index] : [])), blocks = one ? fit.slice(0, 1) : fit;
      if (one && !blocks.length) {
        refuses(() => write(doc), 'EMPTY', null, where);
        continue;
      }
      const { bytes, losses } = write(doc), back = parse(bytes);
      assert.deepEqual(back.losses, [], where);
      assert.equal(back.doc.blocks.length, blocks.length, where);
      const rest = range(0, doc.blocks.length).filter((index) => !blocks.includes(index)).map((index) => `blocks[${index}]`);
      const dropped = [...WORDS.filter((key) => doc[key] && !words.includes(key)), ...rest];
      const paths = (code) => losses.filter((loss) => loss.code === code).map(({ path }) => path).sort();
      assert.deepEqual(paths('DROPPED'), dropped.sort(), where);
      assert.deepEqual(paths('CHANGED'), changes(doc, back.doc, { words, blocks }), where);
      assert.ok(losses.every(({ offset }) => offset === null), where);
      assert.deepEqual(write(back.doc), { bytes, losses: [] }, `${where}, written again`);
    }
  }, 12);
});

point(import.meta.url, FORMATS,
  '[1.3, 1.4, 1.7, 2.1, 2.4] across: what goes in stays as it was, what comes out is its own, and a document outside the model is refused',
  async ({ codecs, r }) => {
  const { PaperError } = await import('../src/errors.js');
  const wrong = [
    [{ ...docOf(meta()), more: 1 }, ''], [docOf(meta(' a')), 'title'], [docOf(meta('', '', '2023-02-29')), 'created'], [docOf(meta(), paper('body', ['a'], ['b'])), 'blocks[0].runs[1]'],
    [docOf(meta(), table('', [column('A')], ['a\x07'])), 'blocks[0].rows[0][0]'], [docOf(meta(), data('a//b', null)), 'blocks[0].name'],
    [docOf(meta(), { ...picture(r), width: 0 }), 'blocks[0].width'],
    [docOf(meta(), paper('body'), { ...tune(r), bits: 12 }), 'blocks[1].bits'],
  ];
  for (const format of FORMATS) {
    const { parse, write } = codecs[format], { doc, bytes } = sample(format, r), shared = Buffer.concat([r.bytes(13), bytes, r.bytes(9)]), before = Buffer.from(shared);
    const view = new Uint8Array(shared.buffer, shared.byteOffset + 13, bytes.length), readings = [parse(view), parse(shared.subarray(13, 13 + bytes.length), {}), parse(bytes, { limits: {} })];
    for (const reading of readings) assert.deepEqual(reading, { doc, losses: [] }, `${format} from part of a buffer`);
    assert.ok(shared.equals(before), `${format} leaves the bytes alone`);
    shared.fill(0x55);
    assert.deepEqual(readings[1].doc, doc, `${format} keeps nothing of the buffer`);

    const given = frozen(docOf(doc, ...doc.blocks, data('b', null, 1), paper('body', ['b'])));
    const copy = structuredClone(given), first = write(given), again = write(given, {});
    assert.deepEqual(given, copy, `${format} leaves the document alone`);
    assert.deepEqual(first, again, `${format} writes the same twice`);
    first.bytes.fill(0);
    assert.deepEqual([given, write(given)], [copy, again], `${format} gives bytes of its own`);

    for (const [bad, path] of wrong) {
      refuses(() => write(bad), 'INVALID', path, `${format}: ${path}`);
      assert.throws(() => write(bad), PaperError);
    }
    assert.throws(() => parse(new Uint8Array()), (error) => error instanceof PaperError && error.code === 'TRUNCATED' && error.offset === 0 && error.path === null, `${format} and nothing`);
  }
});

point(import.meta.url, FORMATS, '[1.4, 1.5, 1.6, 1.8, 2.1] across: the limits hold to the unit in every format, for reading and for writing', ({ codecs, r }) => {
  const size = ({ kind, runs, rows, columns, pixels, bytes, samples }) => ({
    para: () => runs.reduce((sum, { text }) => sum + text.length, 0), table: () => rows.length * columns.length, picture: () => pixels.length,
    file: () => bytes.length, sound: () => samples.length,
  }[kind]());
  const unitsIn = ({ blocks }) => blocks.reduce((sum, block) => sum + size(block), 0);
  for (const format of FORMATS) {
    const { parse, write } = codecs[format], [, , single] = KEEPS[format];
    let { doc, bytes } = sample(format, r);
    // One unit less than one is no limit at all (2.1), so the document needs two.
    while (unitsIn(doc) < 2) ({ doc, bytes } = sample(format, r));
    const longer = docOf(doc, ...(single ? doc.blocks : [...doc.blocks, ...doc.blocks]));
    const long = single ? bytes : WRITERS[format](longer), blocks = longer.blocks.length;
    const units = unitsIn(longer), just = { inputBytes: long.length, blocks, units };
    assert.deepEqual(parse(long, { limits: just }), { doc: longer, losses: [] }, `${format}, just enough`);
    assert.deepEqual(write(longer, { limits: just }).bytes, long, `${format}, just enough to write`);
    tooMuch({ parse }, long, { ...just, units: units - 1 }, `${format}, a unit more`);
    refuses(() => write(longer, { limits: { ...just, units: units - 1 } }), 'LIMIT', null, `${format}, a unit more to write`);
    if (!single) {
      tooMuch({ parse }, long, { ...just, blocks: 1 }, `${format}, a block more`);
      refuses(() => write(longer, { limits: { blocks: 1 } }), 'LIMIT', null, `${format}, a block more to write`);
    }
    const broken = long.slice(0, format === 'ws' ? long.lastIndexOf(0x0d) + 1 : -3);
    tooMuch({ parse }, broken, { units: unitsIn(doc) - 1 }, `${format}, too much and cut short`);
    for (const inputBytes of [1, long.length - 1]) {
      assert.throws(() => parse(long, { limits: { inputBytes } }), (error) => error.code === 'LIMIT' && error.offset === inputBytes, `${format}, ${inputBytes} bytes`);
    }
    for (const [name, value] of [['units', 0], ['blocks', 10001], ['inputBytes', 1.5], ['rows', 5]]) {
      const options = { limits: { [name]: value } };
      for (const work of [() => parse(long, options), () => write(longer, options)]) refuses(work, 'INVALID', `limits.${name}`, `${format}: ${name} ${value}`);
    }
  }
});
