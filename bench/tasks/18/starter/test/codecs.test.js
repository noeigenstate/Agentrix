// The ordinary case of every format: a small document, the exact bytes it is written as, and the way back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { codecOf, convert, detect } from '../src/index.js';

const LETTER = { title: 'Letters', author: '', created: '1999-12-31' };
const PLAIN = { title: '', author: '', created: null };

const TABLE = {
  kind: 'table',
  name: 'stock',
  columns: [
    { name: 'ITEM', type: 'text', scale: 0 },
    { name: 'PRICE', type: 'number', scale: 2 },
    { name: 'SOLD', type: 'bool', scale: 0 },
    { name: 'DAY', type: 'date', scale: 0 },
  ],
  rows: [['lamp', 1250, true, '1999-12-31'], ['cup', -5, null, null]],
};
const PICTURE = {
  kind: 'picture', width: 5, height: 2, palette: [[0, 0, 0], [255, 255, 255], [200, 0, 0]], pixels: Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 2, 2),
};
const FILE = { kind: 'file', name: 'docs/a.txt', modified: 946684799, bytes: new TextEncoder().encode('hello paper') };
const SOUND = { kind: 'sound', rate: 8000, channels: 1, bits: 8, samples: Int16Array.of(0, 1, -1, 127, -128) };
const para = (role, ...runs) => ({ kind: 'para', role, runs: runs.map(([text, bold = false]) => ({ text, bold, italic: false })) });

const hex = (...parts) => new Uint8Array(Buffer.from(parts.join('').replaceAll(' ', ''), 'hex'));
const ascii = (...lines) => new Uint8Array(Buffer.from(lines.join(''), 'latin1'));

// A block of zeros with texts and bytes laid over it.
function laid(length, pieces) {
  const bytes = new Uint8Array(length);
  for (const [at, piece] of pieces) bytes.set(typeof piece === 'string' ? ascii(piece) : piece, at);
  return bytes;
}

// `bytes` and `doc` are the same thing in two forms.
function holds(format, doc, bytes) {
  const codec = codecOf(format);
  assert.deepEqual(codec.write(doc), { bytes, losses: [] });
  assert.deepEqual(codec.parse(bytes), { doc, losses: [] });
  assert.equal(detect(bytes), format);
}

test('tar holds a file', () => {
  holds('tar', { ...PLAIN, blocks: [FILE] }, laid(1536, [
    [0, 'docs/a.txt'], [100, '0000644'], [108, '0000000'], [116, '0000000'], [124, '00000000013'], [136, '07033241577'],
    [148, '0007317'], [156, '0'], [257, 'ustar\x0000'], [512, 'hello paper'],
  ]));
});

test('hex holds a file', () => {
  holds('hex', { ...PLAIN, blocks: [FILE] }, ascii(
    ':0A000010646F63732F612E7478741E\n',
    ':0500001100386D437F82\n',
    ':0B00000068656C6C6F207061706572A8\n',
    ':060000130000000B8C6AE5\n',
    ':00000001FE\n',
  ));
});

test('pcx holds a picture', () => {
  holds('pcx', { ...PLAIN, title: 'Letters', blocks: [PICTURE] }, laid(143, [
    [0, hex('0a 05 01 02')], [8, hex('0400 0100')], [65, hex('01 0200')], [70, 'Letters'],
    [128, hex('00 40 6a 80')], [132, hex('0c 03 000000 ffffff c80000')],
  ]));
});

test('gif holds a picture', () => {
  holds('gif', { ...PLAIN, title: 'Letters', blocks: [PICTURE] }, hex(
    '474946383961 0500 0200 00 00 00',
    '21 fe 0d 7469746c653d4c657474657273 00',
    '2c 0000 0000 0500 0200 80 02 000000 ffffff c80000',
    '02 05 842142560a 00 3b',
  ));
});

test('dbf holds a table', () => {
  holds('dbf', { ...PLAIN, created: '1999-12-31', blocks: [TABLE] }, laid(200, [
    [0, hex('03 63 0c 1f 02000000 a100 1300')], [12, 'stock'],
    [32, 'ITEM'], [43, 'C'], [48, hex('04')],
    [64, 'PRICE'], [75, 'N'], [80, hex('05 02')],
    [96, 'SOLD'], [107, 'L'], [112, hex('01')],
    [128, 'DAY'], [139, 'D'], [144, hex('08')],
    [160, '\r'], [161, ' lamp12.50Y19991231'], [180, ' cup -0.05?        '], [199, '\x1a'],
  ]));
});

test('slk holds a table', () => {
  holds('slk', { ...LETTER, blocks: [TABLE] }, ascii(...[
    'ID;Ppaperport;N"Letters";D1999-12-31', 'B;Y3;X4;N"stock"', 'F;X1;FT', 'F;X2;FN2', 'F;X3;FB', 'F;X4;FD',
    'C;Y1;X1;K"ITEM"', 'C;X2;K"PRICE"', 'C;X3;K"SOLD"', 'C;X4;K"DAY"',
    'C;Y2;X1;K"lamp"', 'C;X2;K12.50', 'C;X3;KTRUE', 'C;X4;K36524', 'C;Y3;X1;K"cup"', 'C;X2;K-0.05', 'E',
  ].map((line) => `${line}\r\n`)));
});

test('tape holds a table', () => {
  const label = (...parts) => {
    const bytes = new Uint8Array(88).fill(0x40);
    bytes.set(hex('00000050'), 0);
    bytes.set(hex('00000050'), 84);
    for (const [at, piece] of parts) bytes.set(hex(piece), 4 + at);
    return Buffer.from(bytes).toString('hex');
  };
  holds('tape', { ...LETTER, blocks: [TABLE] }, hex(
    label([0, 'e5d6d3f1 d385a3a38599a2'], [64, 'f1f9f9f9f1f2f3f1']),
    label([0, 'c8c4d9f1 a2a3968392'], [34, 'f0f0f4 f0f0f0f0f0f0f0f2']),
    label([0, 'c6d3c4f1 c9e3c5d4'], [34, 'c3 f0f0f4 f0']),
    label([0, 'c6d3c4f1 d7d9c9c3c5'], [34, 'd7 f0f0f3 f2']),
    label([0, 'c6d3c4f1 e2d6d3c4'], [34, 'd3 f0f0f1 f0']),
    label([0, 'c6d3c4f1 c4c1e8'], [34, 'c4 f0f0f8 f0']),
    '00000000 00000020',
    '93819497 c01250 f1 f1f9f9f9f1f2f3f1',
    '83a49740 d00005 00 0000000000000000',
    '00000020 00000000 00000000',
  ));
});

test('aiff holds a sound', () => {
  holds('aiff', { ...LETTER, blocks: [SOUND] }, hex(
    '464f524d 0000005c 41494646',
    '4e414d45 0000000f 4c657474657273 00',
    '43524454 00000010 3139393931323331',
    '434f4d4d 0000001a 0001 00000005 0008 400bfa00000000000000',
    '53534e44 00000015 00000000 00000000 8081 7f ff 00 00',
  ));
});

test('voc holds a sound', () => {
  holds('voc', { ...PLAIN, title: 'Letters', blocks: [SOUND] }, hex(
    '437265617469766520566f6963652046696c651a 1a00 1401 0c42',
    '05 0d0000 7469746c653d4c657474657273',
    '09 110000 401f0000 08 01 0000 00000000 80817fff00',
    '00',
  ));
});

test('rtf holds paragraphs', () => {
  holds('rtf', { ...LETTER, blocks: [para('head', ['Paper ']), para('body', ['one '], ['two', true], [' {3}'])] }, ascii(
    '{\\rtf1\\ansi\\uc0\n',
    '{\\info{\\title Letters}{\\creatim\\yr1999\\mo12\\dy31}}\n',
    '\\pard\\s1 Paper \\par\n',
    '\\pard\\s0 one {\\b two} \\{3\\}\\par\n',
    '}\n',
  ));
});

test('ws holds paragraphs', () => {
  const text = ascii(
    '.ws 1\r\n.ti Letters\r\n.da 1999-12-31\r\n',
    '.ro head\r\nPape\xf2\r\n',
    'on\xe5 \x02tw\xef\x02\xae\r\n',
  );
  const bytes = new Uint8Array(128).fill(0x1a);
  bytes.set(text);
  holds('ws', { ...LETTER, blocks: [para('head', ['Paper']), para('body', ['one '], ['two', true], ['.'])] }, bytes);
});

test('mail holds a paragraph and a file', () => {
  holds('mail', { ...LETTER, blocks: [para('quote', ['a = b\nend']), FILE] }, ascii(...[
    'Subject: Letters', 'Date: 1999-12-31', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="=_paperport"', '',
    '--=_paperport', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', 'Content-Description: quote', '',
    'a =3D b', 'end',
    '--=_paperport', 'Content-Type: application/octet-stream', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="docs/a.txt"; modified=946684799', '',
    'aGVsbG8gcGFwZXI=',
    '--=_paperport--',
  ].map((line) => `${line}\r\n`)));
});

test('a table goes from a tape to a dbf file, without the title', () => {
  const tape = codecOf('tape').write({ ...LETTER, blocks: [TABLE] }).bytes;
  const { from, bytes, reading, writing } = convert(tape, 'dbf');
  assert.equal(from, 'tape');
  assert.deepEqual(reading, []);
  assert.deepEqual(writing, [{ code: 'DROPPED', offset: null, path: 'title' }]);
  assert.deepEqual(codecOf('dbf').parse(bytes).doc.blocks, [TABLE]);
});
