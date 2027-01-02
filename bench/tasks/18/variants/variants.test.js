// Checks the task itself: solution/ passes every point, starter/ none, each codec alone its own three, each variant, solution/ with
// one plausible mistake, loses a point, and every point is lost by some variant. The variants marked `known` are the formats as
// they are remembered, without the changes of the statement. Run from the repository: node --test bench/tasks/18/variants/variants.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORMATS = ['tar', 'hex', 'pcx', 'gif', 'dbf', 'slk', 'tape', 'aiff', 'voc', 'rtf', 'ws', 'mail'];

// [what is wrong, format, the right code, the mistaken code]
const VARIANTS = [
  ['known: the checksum counts its own field as spaces', 'tar', 'index < SUM_AT + 8 ? sum : sum + byte', 'index < SUM_AT + 8 ? sum + 32 : sum + byte'],
  ['known: the length of a record counts its own digits', 'tar', 'digits ? at + digits.length + Number(digits)', 'digits ? at + Number(digits)'],
  ['known: a written record counts its own digits', 'tar', 'return join([String(body.length), body]);', 'return join([String(body.length + 2), body]);'],
  ['known: two blocks of zeros end an archive', 'tar', 'pieces.push(new Uint8Array(BLOCK));', 'pieces.push(new Uint8Array(BLOCK * 2));'],
  ['a long name is split at the last slash', 'tar', 'bytes.findIndex((byte, index) => byte === 0x2f &&', 'bytes.findLastIndex((byte, index) => byte === 0x2f && index <= 155 &&'],
  ['a link takes the first file of that name', 'tar', 'doc.blocks.findLast(', 'doc.blocks.find('],
  ['linked content is not counted', 'tar', "  if (entry.type === '1') meter.units(source.length, entry.at);\n", ''],
  ['a file is the bytes of the input', 'tar', 'bytes: new Uint8Array(source) }', 'bytes: source }'],
  ['a fault in a record is told at its entry', 'tar', "if (cut < 1) fail('SYNTAX', at);", "if (cut < 1) fail('SYNTAX', start - BLOCK);"],
  ['the user has to be a number', 'tar', "  if (octal(bytes, at + SUM_AT, 8)", "  octal(bytes, at + 108, 8);\n  if (octal(bytes, at + SUM_AT, 8)"],
  ['a missing end comes before the limits', 'tar', "if (entry.type === '0') meter", "if (entry.type === '0' && entry.start + entry.size <= bytes.length) meter"],

  ['known: the sum is completed to zero', 'hex', '0xff - (bytes.reduce((sum, byte) => sum + byte, 0) & 0xff)', '-bytes.reduce((sum, byte) => sum + byte, 0) & 0xff'],
  ['known: 16 bytes a line', 'hex', 'PER_LINE = 32', 'PER_LINE = 16'],
  ['known: addresses wrap round', 'hex', "  if (address + length > PAGE) fail('SYNTAX', at + 3);\n", ''],
  ['a fill goes on over the page', 'hex', 'const pageEnd = Math.min(bytes.length, (Math.floor(at / PAGE) + 1) * PAGE);', 'const pageEnd = bytes.length;'],
  ['an overlap is told at the record with the higher address', 'hex', 'Math.max(piece.at, last.at)', 'piece.at'],
  ['gaps are filled silently', 'hex', '  if (gaps) losses.changed(file.at);\n', ''],
  ['the CRC starts from nought', 'hex', 'let crc = 0xffff;', 'let crc = 0;'],

  ['known: a run is as long as its low bits say', 'pcx', 'byte - RUN + 1 : 1', 'byte - RUN : 1'],
  ['known: written runs are as long as their low bits say', 'pcx', 'out.push(RUN + end - at - 1)', 'out.push(RUN + end - at)'],
  ['a single byte is written as it is', 'pcx', 'end - at > 1 || row[at] >= RUN', 'end - at > 1'],
  ['grays are rounded', 'pcx', 'Math.floor((255 * index) / (count - 1))', 'Math.round((255 * index) / (count - 1))'],
  ['planes stand in the other order', 'pcx', '((1 << bits) - 1)) << plane', '((1 << bits) - 1)) << (planes - 1 - plane)'],
  ['a title is cut by characters', 'pcx', 'if (utf8(kept + char).length > TITLE_BYTES) break;', 'if ((kept + char).length > TITLE_BYTES) break;'],
  ['a cut title keeps its last space', 'pcx', "    kept = kept.replace(/ +$/, '');\n", ''],
  ['a row of 65536 bytes is written', 'pcx', 'LONGEST_ROW = 0xffff', 'LONGEST_ROW = 0x10000'],

  ['known: codes grow when the table calls for it', 'gif', 'next === 2 ** width - 1 &&', 'next === 2 ** width &&'],
  ['known: rows come in four passes', 'gif', 'const from = y % 2 === 0 ? y / 2 : even + (y - 1) / 2;',
    'const from = [[0, 8], [4, 8], [2, 4], [1, 2]].flatMap(([at, step]) => [...pixels.keys()].slice(0, height).filter((row) => row % step === at)).indexOf(y);'],
  ['the table is cleared one entry early', 'gif', 'if (next === TABLE) {', 'if (next === TABLE - 1) {'],
  ['a bad code is told at its last bit', 'gif', '(bit - width) >> 3', '(bit - 1) >> 3'],
  ['every extension can give a title', 'gif', 'label !== COMMENT || ', ''],
  ['a picture off the corner is no loss', 'gif', '  if (left > 0 || top > 0) losses.changed(start);\n', ''],
  ['pictures are not counted as blocks', 'gif', '  meter.block(start);\n', ''],

  ['known: a text of spaces or zeros is the same', 'dbf', "if (/^\\0+$/.test(raw)) return null;", "if (/^[\\0 ]+$/.test(raw)) return null;"],
  ['known: no value is written as spaces', 'dbf', "value === null ? '\\0'.repeat(width)", "value === null ? ' '.repeat(width)"],
  ['what stands after the end byte is not looked at', 'dbf', "  if (end + 1 < bytes.length) fail('SYNTAX', end + 1);\n", ''],
  ['stars are no loss', 'dbf', '    losses.changed(at);\n    return null;', '    return null;'],
  ['names that clash count from 2', 'dbf', 'for (let number = 1; names.includes(free)', 'for (let number = 2; names.includes(free)'],
  ['a table claimed in the head is taken at its word', 'dbf', '  meter.units(count * kept.length, 4);\n', ''],

  ['known: day 60 is the 29th of February 1900', 'slk', 'Date.UTC(1899, 11, 31)', 'Date.UTC(1899, 11, 30)'],
  ['known: every record names its row', 'slk', "${first ? `Y${r + 2};` : ''}", '${`Y${r + 2};`}'],
  ['a record without a column starts at the first', 'slk', 'state.here ??= { x: 1, y: 1 };', 'state.here = { x: 1, y: state.here?.y ?? 1 };'],
  ['an unknown field is told at its record', 'slk', "    else losses.dropped(field.at);\n  }\n  if (!value) return;", "    else losses.dropped(line.at);\n  }\n  if (!value) return;"],
  ['the bounds count the rows of values alone', 'slk', 'state.meter.units((size.rows - 1) * size.columns, line.at);', 'state.meter.units(size.rows * size.columns, line.at);'],
  ['a pair of halves is written as two characters', 'slk', 'text.replace(/;|[^ -~]/gu,', 'text.replace(/;|[^ -~]/g,'],
  ['a last line cut short is read before it is missed', 'slk', "    if (feed < 0 && text !== 'E') fail('TRUNCATED', bytes.length);\n    yield { at, text: text.replace(/\\r$/, '') };",
    "    yield { at, text: text.replace(/\\r$/, '') };\n    if (feed < 0 && text !== 'E') fail('TRUNCATED', bytes.length);"],

  ['known: the sign stands in the last half byte', 'tape', "Buffer.from((value < 0 ? 'd' : 'c') + digits, 'hex')", "Buffer.from(digits + (value < 0 ? 'd' : 'c'), 'hex')"],
  ['known: only C and F are plus', 'tape', 'sign < 0xa) fail', '![0xb, 0xc, 0xd, 0xf].includes(sign)) fail'],
  ['an odd record has no byte more', 'tape', 'at += length + (length % 2);', 'at += length;'],
  ['a full record is one byte short', 'tape', 'Math.floor(BLOCK / rowBytes)', 'Math.floor((BLOCK - 1) / rowBytes)'],
  ['another label is a fault', 'tape', 'else losses.dropped(label.at);', "else fail('SYNTAX', label.at);"],
  ['names that clash count from 1', 'tape', 'for (let number = 2; names.includes(free)', 'for (let number = 1; names.includes(free)'],
  ['an author cut short is not told', 'tape', 'if (text !== doc[field]) losses.changed(field);', "if (text !== doc[field] && field === 'title') losses.changed(field);"],
  ['rows the file is too short for are not counted', 'tape', 'meter.units(width * count, label.at);', 'meter.units(width * Math.min(count, bytes.length), label.at);'],

  ['known: lengths leave out their own 8 bytes', 'aiff', 'const size = CHUNK_HEADER + data.length;', 'const size = data.length;'],
  ['known: samples of a byte have a sign', 'aiff', 'view.getUint8(at) - OFFSET_BINARY', 'view.getInt8(at)'],
  ['known: there is one SSND', 'aiff', 'parts.push(dataOf(chunk, view))', 'parts.splice(0, 1, dataOf(chunk, view))'],
  ['a rate is cut, not rounded', 'aiff', '(mantissa + (1n << (shift - 1n))) >> shift', 'mantissa >> shift'],
  ['odd bits are no loss', 'aiff', '  if (depth % 8 > 0) losses.changed(at + 14);\n', ''],
  ['a data chunk may hold 32767 bytes', 'aiff', 'MOST_DATA = 32768', 'MOST_DATA = 32767'],
  ['a day may have dashes', 'aiff', " : '';\n    if (!isDate", ' : text;\n    if (!isDate'],
  ['a file cut short comes before the limits', 'aiff', '  const end = Math.min(whole, bytes.length);', "  if (whole > bytes.length) fail('TRUNCATED', bytes.length);\n  const end = whole;"],

  ['known: the check adds 1234', 'voc', 'CHECK = 0x4321', 'CHECK = 0x1234'],
  ['known: silence is written less one', 'voc', 'little(to - from, 4)', 'little(to - from - 1, 4)'],
  ['known: a loop says how often it is played again', 'voc', 'let time = 1; time < repeat.times', 'let time = 0; time < repeat.times'],
  ['255 silent frames are a block', 'voc', 'SHORTEST_SILENCE = 256', 'SHORTEST_SILENCE = 255'],
  ['silence is counted once for all channels', 'voc', 'const count = view.getUint32(data, true) * state.sound.channels;\n    play(state, at, count,',
    'const count = view.getUint32(data, true) * state.sound.channels;\n    play(state, at, count / state.sound.channels,'],
  ['an unknown note is no loss', 'voc', 'if (!META.includes(key)) state.losses.dropped(at);', 'if (!META.includes(key)) return;'],

  ['known: one fallback character from the start', 'rtf', 'fallback: 0, sink', 'fallback: 1, sink'],
  ['known: two digits are a character of cp1252', 'rtf', 'String.fromCharCode(Number.parseInt(digits, 16)) }', "new TextDecoder('windows-1252').decode(Uint8Array.of(Number.parseInt(digits, 16))) }"],
  ['known: numbers from 32768 on are written below nought', 'rtf', '`\\\\u${code} `', '`\\\\u${code > 32767 ? code - 65536 : code} `'],
  ['\\pard ends the styles too', 'rtf', "else if (name === 'pard') state.role = 'body';", "else if (name === 'pard') Object.assign(state, { role: 'body', bold: false, italic: false });"],
  ['the bytes of \\bin are read', 'rtf', '      at += value ?? 0;\n', ''],
  ['a \\pict anywhere drops its group', 'rtf', 'else if (!SILENT.includes(name)) losses.dropped(at);',
    "else if (name === 'pict') scanner.skipGroup();\n  else if (!SILENT.includes(name)) losses.dropped(at);"],

  ['known: styles go on in the next paragraph', 'ws', '  state.bold = false;\n', '  state.bold ??= false;\n'],
  ['known: a soft end is a space', 'ws', 'else if (byte === SOFT_RETURN) return pastReturn(bytes, at);',
    "else if (byte === SOFT_RETURN) {\n    addChar(state, ' ');\n    return pastReturn(bytes, at);\n  }"],
  ['lines of 66', 'ws', 'LINE = 65', 'LINE = 66'],
  ['a file that is full gets no end byte', 'ws', 'SECTOR - (body.length % SECTOR)', '(SECTOR - (body.length % SECTOR)) % SECTOR'],
  ['stray control bytes are no loss', 'ws', 'else if (byte !== SOFT_SPACE) state.losses.dropped(at);', ''],
  ['a role is for all paragraphs that follow', 'ws', '  state.role = null;\n', ''],
  ['another end of the first line is another version', 'ws', 'if (version && Number(version) !== 1)', "if (version && !sign.startsWith('.ws 1\\r'))"],
  ['a return at the very end is a fault', 'ws', "  if (at + 1 >= bytes.length) fail('TRUNCATED', bytes.length);\n", ''],
  ['a character cut short is a fault', 'ws', "  if (at + 2 >= bytes.length) fail('TRUNCATED', bytes.length);\n", ''],
  ['a first point before a blank gets its high bit', 'ws', '[group[0] | HIGH] : group)', '[group[0] | HIGH] : index === 0 && group[1] === DOT && !isWord(groups[1]) ? [DOT | HIGH] : group)'],

  ['known: 76 characters of base64', 'mail', 'BASE64_LINE = 60', 'BASE64_LINE = 76'],
  ['known: 76 characters of text', 'mail', 'QUOTED_LINE = 64', 'QUOTED_LINE = 76'],
  ['the line end before a boundary belongs to the part', 'mail', '    before = stop;\n', '    before = next;\n'],
  ['blanks between encoded words stay', 'mail', "\\?=)/g, '$1');", "\\?=)/g, '$&');"],
  ['words are cut at 48 bytes', 'mail', 'WORD_BYTES = 45', 'WORD_BYTES = 48'],
  ['what follows the last boundary is no loss', 'mail', '  dropStray(bytes, after, bytes.length, losses);\n', ''],
  ['a missing last boundary comes before the limits', 'mail', '  for (const { start, end } of parts) {', "  if (after === null) fail('TRUNCATED', bytes.length);\n  for (const { start, end } of parts) {"],
  ['lost styles are not told', 'mail', "if (block.kind === 'para' && block.runs.some((run) => run.bold || run.italic)) losses.changed(`${path}.runs`);", ''],

  ['a mark is enough for an archive of any length', 'tar', 'bytes.length >= BLOCK && ', ''],
  ['any first line of a letter is a mark', 'mail', '/^[A-Za-z][A-Za-z0-9-]*:/', '/^[A-Za-z][^:]*:/'],
];

// A copy of the project with the answer's codecs of `formats` and, where given, one of them spoiled.
function project(t, { formats = FORMATS, variant = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperport-variant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  fs.cpSync(path.join(TASK, 'starter'), dir, { recursive: true });
  fs.cpSync(path.join(TASK, 'hidden'), path.join(dir, 'hidden'), { recursive: true });
  for (const format of formats) {
    let text = fs.readFileSync(path.join(TASK, 'solution', 'src', 'codecs', `${format}.js`), 'utf8').replaceAll('\r\n', '\n');
    if (variant?.[1] === format) {
      const [, , right, wrong] = variant;
      assert.equal(text.split(right).length, 2, `the code to spoil is in ${format}.js once`);
      text = text.replace(right, () => wrong);
    }
    fs.writeFileSync(path.join(dir, 'src', 'codecs', `${format}.js`), text);
  }
  return dir;
}

// The names of the points passed and failed; with `format`, only the points that format can lose, on few seeded rounds.
function run(cwd, { seed = '20270101', format = null } = {}) {
  return new Promise((resolve) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|AGENTRIX_)/.test(name))),
      PAPERPORT_SEED: seed, ...(format && { PAPERPORT_ROUNDS: '6' }) };
    const some = format ? [`--test-name-pattern=\\] (${format}|across):`] : [];
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...some, 'hidden/acceptance.test.js'], { cwd, env, windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => {
      const titles = (word) => [...output.matchAll(new RegExp(`^${word} \\d+ - (.*?)\\r?$`, 'gm'))].map(([, title]) => title).filter((title) => !/ # (SKIP|TODO)/.test(title));
      resolve({ passed: titles('ok'), failed: titles('not ok'), output });
    });
  });
}

const titlesIn = (name) => [...fs.readFileSync(path.join(TASK, 'hidden', name), 'utf8').matchAll(/'(\[\d[\d., ]*\] .*?)',\s+(?:async )?\(\{/g)].map(([, title]) => title);
const POINTS = fs.readdirSync(path.join(TASK, 'hidden')).flatMap(titlesIn);
const AT_ONCE = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 4)));

test('the solution passes all forty points three times in a row, and the starting project none', { timeout: 120_000 }, async (t) => {
  assert.equal(new Set(POINTS).size, 40);
  const solved = project(t), bare = run(project(t, { formats: [] }));
  for (const seed of ['1', '2', '3']) {
    const { passed, failed, output } = await run(solved, { seed });
    assert.deepEqual(failed, [], output);
    assert.deepEqual(passed.toSorted(), POINTS.toSorted());
  }
  assert.deepEqual((await bare).passed, []);
  assert.equal((await bare).failed.length, 40);
});

test('each codec alone passes its own three points', { concurrency: AT_ONCE }, async (t) => {
  await Promise.all(FORMATS.map((format) => t.test(format, { timeout: 120_000 }, async (sub) => {
    const { passed, output } = await run(project(sub, { formats: [format] }));
    assert.deepEqual(passed.toSorted(), POINTS.filter((title) => title.includes(`] ${format}: `)).toSorted(), output);
    assert.equal(passed.length, 3);
  })));
});

test('every point names two or more rules, and mapping.md lists it under each', () => {
  const rules = new Set([...fs.readFileSync(path.join(TASK, 'prompt.md'), 'utf8').matchAll(/^(\d+\.\d+) /gm)].map(([, rule]) => rule));
  const mapping = fs.readFileSync(path.join(TASK, 'mapping.md'), 'utf8').replaceAll('\r\n', '\n').split(/^## /m);
  for (const title of POINTS) {
    const [, list, words] = title.match(/^\[([\d., ]+)\] (.*)$/), named = list.split(', ');
    assert.ok(named.length > 1, title);
    for (const rule of named) assert.ok(rules.has(rule) && mapping.some((part) => part.startsWith(`${rule}\n`) && part.includes(words)), `${rule}: ${title}`);
  }
});

test('each variant loses a point, and each point is lost by a variant', { concurrency: AT_ONCE }, async (t) => {
  const lost = new Set();
  await Promise.all(VARIANTS.map((variant) => t.test(variant[0], { timeout: 120_000 }, async (sub) => {
    const { passed, failed, output } = await run(project(sub, { variant }), { format: variant[1] });
    assert.equal(passed.length + failed.length, 7, output);
    sub.diagnostic(`${failed.length} lost: ${failed.map((title) => title.slice(0, title.indexOf(':'))).join(' | ')}`);
    assert.ok(failed.length > 0, 'hidden/ does not notice');
    failed.forEach((title) => lost.add(title));
  })));
  assert.deepEqual(POINTS.filter((title) => !lost.has(title)), []);
});
