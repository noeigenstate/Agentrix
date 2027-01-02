// Edge rules, a few for every format; each test names the rules it reads from the task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { codecOf, detect, FORMATS } from '../src/index.js';
import { join, latin1, utf8 } from '../src/bytes.js';

const EMPTY = { title: '', author: '', created: null, blocks: [] };
const ascii = (text) => new Uint8Array(Buffer.from(text, 'latin1'));
const hex = (text) => new Uint8Array(Buffer.from(text.replaceAll(' ', ''), 'hex'));
const write = (format, ...blocks) => codecOf(format).write({ ...EMPTY, blocks }).bytes;
const parse = (format, bytes, options) => codecOf(format).parse(typeof bytes === 'string' ? ascii(bytes) : bytes, options);
const only = (format, bytes) => parse(format, bytes).doc.blocks[0];
const reads = (format, bytes) => parse(format, bytes).losses.map(({ code, offset }) => `${code} ${offset}`);
const writes = (format, doc) => codecOf(format).write({ ...EMPTY, ...doc }).losses.map(({ code, path }) => `${code} ${path}`);
const refuses = (format, bytes, code, offset, options) => assert.throws(() => parse(format, bytes, options), (error) => {
  assert.deepEqual([error.code, error.offset, error.path], [code, offset, null]);
  return true;
});
const patched = (bytes, at, patch) => {
  const copy = bytes.slice();
  copy.set(typeof patch === 'string' ? ascii(patch) : patch, at);
  return copy;
};

const file = (name, bytes = [], modified = null) => ({ kind: 'file', name, modified, bytes: Uint8Array.from(bytes) });
const para = (text, role = 'body') => ({ kind: 'para', role, runs: text ? [{ text, bold: false, italic: false }] : [] });
const sound = (samples, more = {}) => ({ kind: 'sound', rate: 8000, channels: 1, bits: 16, samples: Int16Array.from(samples), ...more });
const picture = (width, height, palette, pixels) => ({ kind: 'picture', width, height, palette, pixels: Uint8Array.from(pixels) });
const grays = (count) => Array.from({ length: count }, (_, index) => [index, index, index]);
const table = (columns, rows, name = '') => ({
  kind: 'table', name, columns: columns.map(([label, type = 'text', scale = 0]) => ({ name: label, type, scale })), rows,
});

// A tar header with its checksum put right.
function entry(fields, content = '') {
  const head = new Uint8Array(512);
  const put = (at, text) => head.set(ascii(text), at);
  put(257, 'ustar\x0000');
  put(124, content.length.toString(8));
  for (const [at, text] of fields) put(at, text);
  head.fill(0, 148, 156);
  put(148, head.reduce((sum, byte) => sum + byte, 0).toString(8));
  return join([head, content, new Uint8Array((512 - (content.length % 512)) % 512)]);
}
const tar = (...entries) => join([...entries, new Uint8Array(512)]);

test('[1.5, 1.7, 1.8, 1.14] every format: empty input, nothing to hold, limits, probes of scraps', () => {
  const block = {
    tar: file('a', [1, 2]), hex: file('a', [1, 2]), pcx: picture(2, 1, grays(2), [0, 1]), gif: picture(2, 1, grays(2), [0, 1]), dbf: table([['A'], ['B']], [['x', 'y']]),
    aiff: sound([1, 2]), voc: sound([1, 2]), rtf: para('ab'), ws: para('ab'), mail: para('ab'),
  };
  for (const format of FORMATS) {
    const codec = codecOf(format);
    refuses(format, '', 'TRUNCATED', 0);
    for (let length = 0; length < 40; length += 1) assert.equal(typeof codec.probe(new Uint8Array(length).fill(0x3a)), 'boolean');
    if (['pcx', 'dbf', 'slk', 'aiff'].includes(format)) assert.throws(() => codec.write(EMPTY), { code: 'EMPTY', offset: null, path: null });
    else assert.deepEqual(codec.parse(codec.write(EMPTY).bytes), { doc: EMPTY, losses: [] });
    const bytes = write(format, block[format] ?? block.dbf);
    parse(format, bytes, { limits: { units: 2, blocks: 1, inputBytes: bytes.length } });
    assert.throws(() => parse(format, bytes, { limits: { units: 1 } }), { code: 'LIMIT' });
    refuses(format, bytes, 'LIMIT', bytes.length - 1, { limits: { inputBytes: bytes.length - 1 } });
  }
});

test('[1.5] a canonical file that is cut short is TRUNCATED', () => {
  const whole = {
    tar: file('a', [1]), hex: file('a', [1]), gif: picture(2, 1, grays(2), [0, 1]), slk: table([['A']], [['x']]), tape: table([['A']], [['x']]),
    aiff: sound([1]), voc: sound([1]), rtf: para('aé漢'), mail: para('a'),
  };
  for (const [format, block] of Object.entries(whole)) {
    const bytes = write(format, block);
    const ends = { hex: 1, slk: 2, rtf: 1, mail: 2 }[format] ?? 0;
    for (let length = 0; length < bytes.length - ends; length += 1) refuses(format, bytes.subarray(0, length), 'TRUNCATED', length);
  }
});

test('[3.3-3.7] tar: names are tidied, links copy, extra records override', () => {
  const extra = entry([[156, 'x']], '12 path=/./\xc3\xa9\n13 mtime=12.75\n');
  const bytes = tar(extra, entry([[0, 'old'], [136, '7']], 'hey'), entry([[0, 'b'], [156, '1'], [157, './\xc3\xa9']]), entry([[0, '../c']]), entry([[0, 'd'], [156, '5']]));
  const { doc } = parse('tar', bytes);
  assert.deepEqual(doc.blocks, [file('é', utf8('hey'), 12), file('b', utf8('hey'))]);
  assert.deepEqual(reads('tar', bytes), ['CHANGED 526', 'CHANGED 1024', 'CHANGED 2048', 'DROPPED 2560', 'DROPPED 3072']);
  refuses('tar', tar(extra), 'SYNTAX', 0);
  refuses('tar', patched(tar(entry([[0, 'a']])), 0, 'b'), 'CHECKSUM', 148);
  refuses('tar', tar(entry([[124, '\x80']])), 'UNSUPPORTED', 124);
  refuses('tar', join([tar(), 0, 7]), 'SYNTAX', 513);
});

test('[3.9, 3.11] tar: record lengths leave themselves out, long names split at the leftmost slash', () => {
  const long = `${'a/'.repeat(60)}${'b'.repeat(70)}`;
  const bytes = write('tar', file(long));
  assert.equal(latin1(bytes.subarray(345, 347)), 'a/');
  assert.equal(latin1(bytes.subarray(0, 100)), long.slice(-100));
  const whole = codecOf('tar').write({ ...EMPTY, title: 'A', blocks: [file('b'.repeat(120))] }).bytes;
  assert.equal(latin1(whole.subarray(512, 523)), '9 title=A\n\0');
  assert.equal(latin1(whole.subarray(1536, 1548)), '127 path=bbb');
});

const record = (body) => {
  const bytes = hex(body);
  return `:${body}${(0xff - (bytes.reduce((sum, byte) => sum + byte, 0) & 0xff)).toString(16).padStart(2, '0')}\n`;
};
const END = ':00000001FE\n';

test('[4.3-4.9] hex: bases, order, gaps and overlaps', () => {
  const bytes = `;note\n${record('01000800aa')}${record('020000020001')}${record('0100000011')}${record('030002120002bb')}${END}`;
  assert.deepEqual(only('hex', bytes), file('unnamed.bin', [0xaa, 255, 255, 255, 255, 255, 255, 255, 0x11, 255, 0xbb, 0xbb]));
  assert.deepEqual(reads('hex', bytes), ['DROPPED 0', 'CHANGED 6']);
  const one = record('0200000001 02'.replace(' ', ''));
  refuses('hex', `${one}${record('0100010002')}${END}`, 'SYNTAX', one.length);
  refuses('hex', `${record('02ffff000102')}${END}`, 'SYNTAX', 3);
  refuses('hex', `${one.slice(0, 13)}00\n${END}`, 'CHECKSUM', 13);
  refuses('hex', `${record('00000006')}${END}`, 'UNSUPPORTED', 7);
  const far = record('02000004ffff');
  assert.throws(() => parse('hex', `${one}${far}${record('0100000002')}${END}`), { code: 'LIMIT' });
});

test('[4.8, 4.12] hex: the sum is a CRC-16, long runs become fill records', () => {
  const lines = latin1(write('hex', file('a', utf8('123456789')))).split('\n');
  assert.equal(lines[2].slice(9, 21), '0000000929B1');
  const runs = latin1(write('hex', file('a', [1, ...new Array(64).fill(7), ...new Array(63).fill(8)]))).split('\n');
  assert.deepEqual(runs.slice(1, 5).map((line) => line.slice(0, 13)), [':0100000001FD', ':030001120040', ':200041000808', ':1F0061000808']);
});

test('[5.5-5.9] pcx: runs of one to 64, planes, grays and true colour', () => {
  const head = (bits, planes, width, lineBytes, more = []) => {
    const bytes = new Uint8Array(128);
    for (const [at, value] of [[0, 10], [1, 5], [2, 1], [3, bits], [8, width - 1], [65, planes], [66, lineBytes], ...more]) bytes[at] = value;
    return bytes;
  };
  const two = join([head(1, 2, 3, 2), 0xa0, 0, 0xc0, 0xc0, 0]);
  assert.deepEqual([...only('pcx', two).pixels], [3, 2, 1]);
  assert.equal(only('pcx', two).palette.length, 4);
  assert.deepEqual(only('pcx', join([head(2, 1, 4, 2, [[68, 2]]), 0x1b, 0])), picture(4, 1, [[0, 0, 0], [85, 85, 85], [170, 170, 170], [255, 255, 255]], [0, 1, 2, 3]));
  assert.deepEqual(only('pcx', join([head(8, 3, 2, 2), 9, 1, 8, 2, 7, 3])), picture(2, 1, [[9, 8, 7], [1, 2, 3]], [0, 1]));
  refuses('pcx', join([head(8, 1, 2, 2), 0xc2, 1]), 'SYNTAX', 128);
  refuses('pcx', join([head(8, 1, 2, 2), 0xc1, 1, 12, 1, 0, 0, 0]), 'RANGE', 131);
  const written = write('pcx', picture(66, 1, grays(256), new Array(66).fill(200)));
  assert.deepEqual([...written.subarray(128, 134)], [0xff, 200, 0xc1, 200, 12, 0]);
  assert.deepEqual(writes('pcx', { title: '漢'.repeat(20), blocks: [para(''), picture(1, 1, grays(1), [0])] }), ['CHANGED title', 'DROPPED blocks[0]']);
});

test('[6.6-6.12] gif: a full code table, two passes, codes that do not exist', () => {
  let state = 1;
  const noise = Array.from({ length: 30000 }, () => {
    state = (state * 48271) % 2147483647;
    return state % 200;
  });
  const big = picture(200, 150, grays(200), noise);
  const bytes = write('gif', big);
  assert.deepEqual(only('gif', bytes), big);
  const flat = picture(300, 300, grays(1), new Array(90000).fill(0));
  assert.deepEqual(only('gif', write('gif', flat)), flat);
  const small = write('gif', picture(1, 4, grays(4), [0, 1, 2, 3]));
  assert.deepEqual([...only('gif', patched(small, 22, [0xc0])).pixels], [0, 2, 1, 3]);
  const data = small.length - 7;
  refuses('gif', patched(small, data, [0x3c]), 'SYNTAX', data);
  refuses('gif', join([small, 1]), 'SYNTAX', small.length);
  assert.throws(() => parse('gif', hex('474946383961 ffff ffff 000000 2c 0000 0000 ffff ffff 80 00 000000 02 01 04 00 3b')), { code: 'LIMIT' });
});

test('[7.3-7.9] dbf: deleted rows, foreign columns, short names', () => {
  const columns = [['long name é', 'text'], ['LONG_NAME__', 'number', 2]];
  const doc = { blocks: [table(columns, [['ab ', 5], [null, null], ['', -5]])] };
  assert.deepEqual(writes('dbf', doc), ['CHANGED blocks[0].columns[0].name', 'CHANGED blocks[0].columns[1].name', 'CHANGED blocks[0].rows[0][0]']);
  const bytes = write('dbf', ...doc.blocks);
  const back = only('dbf', bytes);
  assert.deepEqual(back.columns.map(({ name }) => name), ['LONG_NAME_', 'LONG_NAM_1']);
  assert.deepEqual(back.rows, [['ab', 5], [null, null], ['', -5]]);
  assert.deepEqual(reads('dbf', patched(bytes, 97, '*')), ['DROPPED 97']);
  assert.deepEqual(reads('dbf', patched(bytes, 100, '*****')), ['CHANGED 100']);
  assert.deepEqual(only('dbf', patched(bytes, 43, 'M')).columns.length, 1);
  refuses('dbf', patched(bytes, 100, '1.234'), 'SYNTAX', 100);
  refuses('dbf', patched(bytes, 10, [9]), 'SYNTAX', 10);
  refuses('dbf', join([bytes, 0]), 'SYNTAX', bytes.length);
});

test('[8.1-8.11] slk: sticky places, escapes, days without the false leap day', () => {
  const lines = ['ID;P', 'B;Y3;X2', 'F;X2;FD', 'C;K"a"', 'C;X2;K"b"', 'C;K60;Y2', 'C;X1;Y3;K"x;;y""\x1be9.";E1+1', 'NN;;', 'E'];
  const bytes = lines.join('\n');
  assert.deepEqual(only('slk', bytes), table([['a'], ['b', 'date']], [[null, '1900-03-01'], ['x;y"é', null]]));
  const place = (text) => bytes.indexOf(text);
  assert.deepEqual(reads('slk', bytes), [`DROPPED ${place('E1+1')}`, `DROPPED ${place('NN')}`]);
  refuses('slk', bytes.replace('K60', 'K0'), 'RANGE', place('K60'));
  refuses('slk', bytes.replace('\x1be9.', '\x1bd800.'), 'SYNTAX', place('\x1b'));
  refuses('slk', bytes.replace('C;X2;K"b"', 'C;X2;K"a"'), 'SYNTAX', place('K"b"'));
  refuses('slk', bytes.replace('C;X2;K"b"', 'C;X2'), 'SYNTAX', place('B;'));
  refuses('slk', `${bytes}\nC`, 'TRUNCATED', bytes.length + 2);
  assert.match(latin1(write('slk', table([['漢;']], [['"']]))), /C;Y1;X1;K"\x1b6F22\.;;"\r\nC;Y2;X1;K""""\r\n/);
});

test('[9.5-9.11] tape: labels, signs in front, blocks of whole rows', () => {
  const wide = table([['n'.repeat(40)], [`${'n'.repeat(30)}x`, 'number']], Array.from({ length: 100 }, (_, index) => ['é'.repeat(99), index - 50]), 'T');
  const bytes = write('tape', wide);
  const back = only('tape', bytes);
  assert.deepEqual(back.columns.map(({ name }) => name), ['n'.repeat(30), `${'n'.repeat(28)}#2`]);
  assert.deepEqual(back.rows[99], ['?'.repeat(99), 49]);
  const data = 88 * 4 + 4;
  assert.deepEqual([...bytes.subarray(data, data + 4)], [0, 0, 15, 200]);
  const first = data + 4 + 99;
  assert.deepEqual([...bytes.subarray(first, first + 2)], [0xd0, 0x50]);
  assert.equal(only('tape', patched(bytes, first, [0xf0])).rows[0][1], 50);
  refuses('tape', patched(bytes, first, [0x10]), 'SYNTAX', first);
  refuses('tape', patched(bytes, data + 4, [0]), 'SYNTAX', data + 4);
  refuses('tape', patched(bytes, 84, [1]), 'SYNTAX', 84);
  refuses('tape', patched(bytes, 88 + 4 + 44, [0xf9]), 'SYNTAX', bytes.length - 8);
});

const chunk = (name, body) => join([name, [0, 0, 0, body.length + 8], body, new Uint8Array(body.length % 2)]);
const form = (type, ...chunks) => {
  const body = join([type, ...chunks]);
  return join(['FORM', [0, 0, 0, body.length + 8], body]);
};

test('[10.2-10.8] aiff: rates, odd sample sizes, packings, several data chunks', () => {
  const common = (bits, rate, more = '') => chunk('COMM', hex(`0001 00000002 ${bits} ${rate} ${more}`));
  const gap = (data) => chunk('SSND', hex(`00000000 00000000 ${data}`));
  const half = form('AIFF', gap('1230'), common('000c', '4000 c000000000000000'), gap('fff0'), chunk('ANNO', [1]));
  assert.deepEqual(only('aiff', half), sound([0x1230, -16], { rate: 3 }));
  assert.deepEqual(only('aiff', form('AIFF', common('0008', '3fff c000000000000000'), gap('00ff'))), sound([-128, 127], { rate: 2, bits: 8 }));
  assert.deepEqual(reads('aiff', half), ['CHANGED 44', 'DROPPED 74']);
  const packed = (name, data) => only('aiff', form('AIFC', common('0010', '3fff 8000000000000000', Buffer.from(name).toString('hex')), gap(data)));
  assert.deepEqual([...packed('sowt', '0100 feff').samples], [1, -2]);
  assert.deepEqual([...packed('ulaw', 'ff00').samples], [0, -32124]);
  refuses('aiff', form('AIFF', common('0010', '3fff 8000000000000000'), gap('0001')), 'SYNTAX', 22);
  refuses('aiff', form('AIFF', common('0010', 'bfff 8000000000000000')), 'RANGE', 28);
  refuses('aiff', form('AIFF', common('0018', '3fff 8000000000000000')), 'UNSUPPORTED', 26);
});

const VOC = write('voc').subarray(0, 26);

test('[11.5-11.11] voc: old blocks, silence and repeats', () => {
  const play = (blocks) => parse('voc', join([VOC, hex(blocks), 0]));
  const loop = play('01 030000 9c 00 81  06 020000 0300  02 010000 82  03 040000 02000000  07 000000');
  assert.deepEqual(loop.doc.blocks, [sound([1, 2, 0, 0, 2, 0, 0, 2, 0, 0], { rate: 10000, bits: 8 })]);
  assert.deepEqual(play('08 040000 0080 00 01  01 040000 00 00 8180').doc.blocks, [sound([1, 0], { rate: 3906, channels: 2, bits: 8 })]);
  const refusesPart = (blocks, code, offset) => refuses('voc', join([VOC, hex(blocks), 0]), code, 26 + offset);
  refusesPart('08 040000 0080 00 01', 'SYNTAX', 0);
  refusesPart('03 040000 02000000', 'SYNTAX', 0);
  refusesPart('01 030000 9c 00 81 06 020000 ffff', 'UNSUPPORTED', 11);
  refusesPart('01 030000 9c 01 81', 'UNSUPPORTED', 5);
  assert.throws(() => play('01 030000 9c 00 81 03 040000 ffffffff'), { code: 'LIMIT' });
  const quiet = write('voc', sound([...new Array(256).fill(0), 1, ...new Array(255).fill(0)]));
  const types = [26, 42, 50].map((at) => quiet[at]);
  assert.deepEqual([types, quiet.length], [[9, 3, 2], 26 + 16 + 8 + 4 + 512 + 1]);
});

test('[12.3-12.10] rtf: scopes, fallbacks, dropped groups, surrogates', () => {
  const body = (text) => `{\\rtf1 ${text}}`;
  const runs = (text) => parse('rtf', body(text)).doc.blocks.map((block) => block.runs.map((run) => `${run.bold ? 'b' : ''}${run.italic ? 'i' : ''}:${run.text}`));
  assert.deepEqual(runs('a{\\b b\\i c}d\\b\\par e'), [[':a', 'b:b', 'bi:c', ':d'], ['b:e']]);
  assert.deepEqual(runs("\\u233 ?{\\uc2\\u8364 a\\'62c}\\u-10179\\u56832 "), [[':é?€c😀']]);
  assert.deepEqual(runs('a\\\nb\\bin3 }}}c'), [[':a'], [':bc']]);
  const drops = body('{\\*\\x {y}}\\zz a{\\info{\\title T}{\\title U}{\\keywords k}}');
  assert.deepEqual(reads('rtf', drops), [7, 17, 38, 48].map((at) => `DROPPED ${at}`));
  assert.equal(parse('rtf', drops).doc.title, 'T');
  refuses('rtf', body('\\u55357 a'), 'SYNTAX', 7);
  refuses('rtf', body('\\u70000 a'), 'RANGE', 7);
  refuses('rtf', `${body('a')} b`, 'SYNTAX', 10);
  refuses('rtf', body('{'.repeat(100)), 'LIMIT', 7 + 99);
  refuses('rtf', '{\\rtf2 }', 'UNSUPPORTED', 1);
});

test('[13.2-13.10] ws: soft ends, roles, resets and word marks', () => {
  const text = (body) => `.ws 1\r\n${body}`;
  const bytes = text('.RO quote\r\n\x02a\xa0\xe2 \x8d\n.c\x0b\x1b\xe9\x1c\r\nd\x13\r\n.pa\r\n\x1a...');
  assert.deepEqual(parse('ws', bytes).doc.blocks, [{ kind: 'para', role: 'quote', runs: [{ text: 'ab .c\né', bold: true, italic: false }] }, para('d')]);
  assert.deepEqual(reads('ws', bytes), [bytes.indexOf('\x13'), bytes.indexOf('.pa')].map((at) => `DROPPED ${at}`));
  refuses('ws', text('a\x1bA\x1c'), 'SYNTAX', 8);
  refuses('ws', text('a\rb'), 'SYNTAX', 8);
  refuses('ws', text('.ro none\r\n'), 'SYNTAX', 7);
  const shown = (block) => latin1(write('ws', block)).slice(7).replace(/\x1a+$/, '');
  assert.equal(shown(para('ab c')), 'a\xe2 \xe3\r\n');
  assert.equal(shown(para('.é漢')), '\x1b.\x1c\x1b\xe9\x1c\xbf\r\n');
  assert.equal(shown(para(`${'a'.repeat(63)} b c`)), `${'a'.repeat(62)}\xe1 \xe2 \x8d\n\xe3\r\n`);
});

test('[14.1-14.11] mail: single letters, words, parts and names', () => {
  const letter = 'X-Old: 1\r\nsubject: =?utf-8?Q?a_=C3=A9?=\r\n =?ISO-8859-1?b?6Q==?= z\r\nContent-Transfer-Encoding: Quoted-Printable\r\n\r\n=e6=BC=A2=  \r\nb \r\nc';
  const { doc } = parse('mail', letter);
  assert.deepEqual([doc.title, doc.blocks], ['a éé z', [para('漢b\nc')]]);
  assert.deepEqual(reads('mail', letter), ['DROPPED 0']);
  const parts = [
    'Content-Type: multipart/alternative; boundary=q', '', 'pre', '--q', 'Content-Type: image/x; n="a;\\"b"', '', 'raw', '', '--q', '', 'x',
    '--q', 'Content-Type: message/rfc822', '', '', '--q-- ', '',
  ].join('\n');
  assert.deepEqual(parse('mail', parts).doc.blocks, [file('unnamed', utf8('raw\n')), para('x')]);
  const second = parts.indexOf('Content-Type: image');
  assert.deepEqual(reads('mail', parts), [`DROPPED ${parts.indexOf('pre')}`, `CHANGED ${second}`, `DROPPED ${parts.indexOf('Content-Type: message')}`]);
  refuses('mail', 'Date: Fri, 02 Jan 2026\n\n', 'SYNTAX', 0);
  refuses('mail', 'Content-Type: text/plain;\n\na', 'SYNTAX', 0);
  refuses('mail', 'Content-Transfer-Encoding: base64\n\nAAA', 'SYNTAX', 35);
  refuses('mail', 'Content-Transfer-Encoding: quoted-printable\n\na=zz', 'SYNTAX', 46);
  refuses('mail', 'Content-Type: text/plain; charset=koi8-r\n\na', 'UNSUPPORTED', 0);
});

test('[14.13-14.15] mail: lines of 64 and 60, names outside ASCII', () => {
  const lines = (block, title = '') => latin1(codecOf('mail').write({ ...EMPTY, title, blocks: [block] }).bytes).split('\r\n');
  const quoted = lines(para(`${'a'.repeat(64)}\n${'a'.repeat(65)}\n${'a'.repeat(62)}é `));
  assert.deepEqual(quoted.slice(7, 13), ['a'.repeat(64), `${'a'.repeat(63)}=`, 'aa', `${'a'.repeat(62)}=`, '=C3=A9=20', '--=_paperport--']);
  assert.deepEqual(lines(file('é"', new Array(46).fill(0))).slice(6, 10), ["Content-Disposition: attachment; filename*=UTF-8''%C3%A9%22", '', 'A'.repeat(60), 'AA==']);
  assert.equal(lines(para(''), `${'漢'.repeat(15)}a`)[1], ' =?UTF-8?B?YQ==?=');
});

test('[1.2, 1.14] no probe says yes to the file of another format', () => {
  const blocks = [file('a', [1]), picture(1, 1, grays(1), [0]), table([['A']], [['x']]), sound([1]), para('a')];
  for (const format of FORMATS) {
    const bytes = codecOf(format).write({ title: 'a: b', author: '', created: null, blocks }).bytes;
    assert.deepEqual(FORMATS.filter((other) => codecOf(other).probe(bytes)), [format]);
    assert.equal(detect(bytes), format);
  }
});
