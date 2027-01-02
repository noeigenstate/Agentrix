// Chapter 4: files as lines of hexadecimal digits.
import { about, be16, be24, be32, be40, breaks, bytesOf, cutShort, data, docOf, file, fileName, holds, measures, meta, moment, noise, paper, picture, point,
  range, reads, rounds, tooMuch, utf, writes } from './kit.js';

const digits = (bytes) => Buffer.from(bytes).toString('hex').toUpperCase();

// One line without its end. `off` is added to the right checksum.
function rec(type, address, content = [], off = 0) {
  const bytes = bytesOf(content), front = bytesOf(bytes.length, be16(address), type, bytes);
  return `:${digits(front)}${digits([(0xff - front.reduce((sum, byte) => sum + byte, 0) + off) & 0xff])}`;
}
const end = rec(1, 0);
// The same line with the mark before the digit at `at`.
const marked = (line, at) => `${line.slice(0, at)}▲${line.slice(at)}`;
const lines = (...all) => all.flat(Infinity).map((line) => `${line}\n`).join('');

function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    for (let bit = 7; bit >= 0; bit -= 1) crc = (((crc << 1) & 0xffff) ^ ((crc >> 15) ^ ((byte >> bit) & 1) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}
const closing = (bytes) => rec(0x13, 0, [be32(bytes.length), be16(crc16(bytes))]);
const nameLines = (name, size = 32) => range(0, utf(name).length, size).map((at) => rec(0x10, at, utf(name).slice(at, at + size)));

// Rule 4.12.
function contentLines(bytes) {
  const made = [];
  const alike = (at) => {
    const stop = Math.min(bytes.length, (Math.floor(at / 65536) + 1) * 65536, at + 65535);
    let to = at;
    while (to < stop && bytes[to] === bytes[at]) to += 1;
    return to - at;
  };
  for (let at = 0; at < bytes.length;) {
    const address = at % 65536;
    if (at && address === 0) made.push(rec(4, 0, be16(at / 65536)));
    const count = alike(at);
    if (count >= 64) {
      made.push(rec(0x12, address, [be16(count), bytes[at]]));
      at += count;
      continue;
    }
    let to = at + 1;
    while (to < bytes.length && to - at < 32 && to % 65536 && alike(to) < 64) to += 1;
    made.push(rec(0, address, bytes.slice(at, to)));
    at = to;
  }
  return made;
}
export const written = (doc) => bytesOf(lines(doc.blocks.map(({ name, modified, bytes }) => [
  nameLines(name), modified === null ? [] : rec(0x11, 0, be40(modified)), contentLines(bytes), closing(bytes)]), end));

point(import.meta.url, ['hex'], '[1.5, 4.2, 4.3, 4.4, 4.5, 4.7, 4.8, 4.9, 4.10] hex: records are checked one by one and put at base and address in any order', ({ codec, r }) => {
  const check = utf('123456789');
  reads(codec, file(
    `\r\n${rec(0, 77)}\n`, lines(nameLines('ünder/the😀sea.bin', 5), '', rec(4, 9, be16(0)), rec(0x11, 3, be40(8589934591)), rec(0, 7, '89'), rec(0, 0, '12345')).toLowerCase(),
    rec(0, 500), '\r\n\n', rec(0, 5, '67'), '\n', ':060000130000000929b103', '\r\n',
    lines(nameLines('b'), rec(0, 0, 'b'), rec(0x12, 1, [be16(65535), 0x2e]), rec(2, 0, be16(0x1000)), rec(0, 0, 'Z')),
    lines(nameLines('b'), rec(0x12, 0, [be16(3), 0x41])), end, '\r\n\r\n\n',
  ), docOf(meta(), data('ünder/the😀sea.bin', 8589934591, check), data('b', null, 'b', new Uint8Array(65535).fill(0x2e), 'Z'), data('b', null, 'AAA')));
  rounds((nth, note) => {
    const bytes = noise(r, 4), base = r.pick([0, 0x8000, 0x1fff0]);
    let at = 0;
    const pieces = r.cut(bytes, 1, 60).map((piece) => {
      const place = at;
      at += piece.length;
      const same = piece.every((byte) => byte === piece[0]);
      return { place, line: same ? [0x12, [be16(piece.length), piece[0]]] : [0, piece] };
    });
    const placed = r.shuffle(pieces).map(({ place, line: [type, content] }) => {
      const over = base + place, fits = (over & 0xffff) < 65000, segment = fits && r.chance(0.5) ? [4, over >> 16, over & 0xffff] : [2, Math.max(0, (over >> 4) - r.int(0, 100))];
      const address = segment[2] ?? over - segment[1] * 16;
      const made = [rec(segment[0], r.int(0, 9), be16(segment[1])), rec(type, address, content)];
      return r.chance(0.5) ? made : made.map((line) => line.toLowerCase());
    });
    // From the lowest address on, whatever that is; only a start at 0 loses nothing.
    const moved = base && bytes.length ? '△' : '', text = lines(nameLines('n'), placed, r.chance(0.5) ? closing(bytes) : [], end);
    reads(codec, file(moved, r.chance(0.5) ? text : text.replaceAll('\n', '\r\n')), docOf(meta(), data('n', null, bytes)), note);
  });

  const named = nameLines('n'), some = rec(0, 0, 'hello'), bad = (...all) => [lines(...all, end)];
  breaks(codec, [
    ['a letter that is no digit', 'SYNTAX', bad(named, marked(some.replace('6C6C', '6CG6'), 15))],
    ['no colon', 'SYNTAX', bad(named, `▲${some.slice(1)}`)],
    ['one digit too few', 'SYNTAX', bad(named, marked(some.slice(0, -1), 1))],
    ['two digits too many', 'SYNTAX', bad(named, marked(`${some}00`, 1))],
    ['a sum completed to zero', 'CHECKSUM', bad(named, marked(rec(0, 0, 'hello', 1), some.length - 2))],
    ['an end with data', 'SYNTAX', [lines(named, some, marked(rec(1, 0, 'x'), 1))]],
    ['a base of three bytes', 'SYNTAX', bad(named, marked(rec(4, 0, be24(1)), 1))],
    ['a day of four bytes', 'SYNTAX', bad(named, marked(rec(0x11, 0, be32(1)), 1))],
    ['a record of no known type', 'UNSUPPORTED', bad(named, marked(rec(6, 0, 'x'), 7))],
    ['data past the last address', 'SYNTAX', bad(named, marked(rec(0, 65532, 'hello'), 3))],
    ['a fill past the last address', 'SYNTAX', bad(named, marked(rec(0x12, 2, [be16(65535), 7]), 3))],
    ['a fill of nothing', 'RANGE', bad(named, marked(rec(0x12, 0, [be16(0), 7]), 9))],
    ['a name that goes on after a gap', 'SYNTAX', bad(named, marked(rec(0x10, 2, 'x'), 3))],
    ['a name that goes on after data', 'SYNTAX', bad(named, some, marked(rec(0x10, 1, 'x'), 3))],
    ['a name that goes on before it began', 'SYNTAX', bad(marked(rec(0x10, 1, 'x'), 3))],
    ['a name that is not UTF-8', 'SYNTAX', bad(named, some, `▲${rec(0x10, 0, 'ab\xc3')}`, rec(0x10, 3, 'x'), some)],
    ['a day after the data', 'SYNTAX', bad(named, some, `▲${rec(0x11, 0, be40(1))}`)],
    ['a second day', 'SYNTAX', bad(named, rec(0x11, 0, be40(1)), `▲${rec(0x11, 0, be40(1))}`)],
    ['a day without a name', 'SYNTAX', bad(`▲${rec(0x11, 0, be40(1))}`, named, some)],
    ['a day too late', 'RANGE', bad(named, marked(rec(0x11, 0, be40(8589934592)), 9))],
    ['a length that is not that of the content', 'CHECKSUM', bad(named, some, marked(rec(0x13, 0, [be32(6), be16(crc16(utf('hello')))]), 9))],
    ['a CRC from zero', 'CHECKSUM', bad(named, rec(0, 0, '123456789'), marked(rec(0x13, 0, [be32(9), be16(0x31c3)]), 9))],
    ['data after the closing record', 'SYNTAX', bad(named, some, closing(utf('hello')), `▲${rec(0, 9, 'x')}`)],
    ['a base after the closing record', 'SYNTAX', bad(named, some, closing(utf('hello')), rec(0, 0), `▲${rec(4, 0, be16(0))}`)],
    ['one byte written twice', 'SYNTAX', bad(named, rec(0, 4, 'ooo'), rec(0, 9, 'x'), `▲${some}`)],
    ['a line after the end', 'SYNTAX', lines(named, some, end), `\n▲${some}\n`],
  ]);
  const whole = bytesOf(lines(named, some, closing(utf('hello'))), end);
  reads(codec, whole, docOf(meta(), data('n', null, 'hello')), 'no line end after the last record');
  cutShort(codec, whole, range(0, whole.length));
});

point(import.meta.url, ['hex'], '[1.12, 4.5, 4.8, 4.11, 4.12] hex: written lines take runs and noise apart in one way, page by page', ({ codec, r }) => {
  const run = (count, byte = 0) => new Uint8Array(count).fill(byte);
  const cases = [
    [], [run(63, 7)], [run(64, 7)], [run(20, 1), run(64, 2), run(63, 3), 9], [run(10, 5), run(70, 6)], [range(0, 33)], [run(65535, 4)], [run(65536, 4)], [run(70000, 4)],
    [range(0, 250), run(65536 - 250 - 10, 1), run(100, 2)], [run(65536 - 63, 1), run(200, 2)], [run(131072, 255), 1],
  ];
  cases.forEach((pieces, index) => {
    const doc = docOf(meta(), data(`case/${index}`, index, pieces), data('next', null, '!'));
    holds(codec, doc, written(doc), { note: `case ${index}` });
  });
  rounds((nth, note) => {
    const doc = docOf(meta(), ...r.some(r.int(0, 3), () => data(fileName(r, undefined, 50), moment(r), noise(r, 8))));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['hex'], '[1.8, 1.11, 4.1, 4.3, 4.5, 4.6, 4.9] hex: gaps, comments and files without a name are told, and no line makes more than the limits allow', ({ codec, r }) => {
  reads(codec, file(
    `▼; an old tape\n▼${rec(3, 0, be32(5))}\n${rec(0, 9)}\n△${rec(2, 0, be16(2))}\n`, lines(rec(0, 0, 'ab'), rec(0, 5, 'f')),
    '△', lines(nameLines('a//b')), `▼;;\n`, lines(rec(0, 0, 'x')), `▼${rec(5, 0, be32(5))}\n`,
    '△', lines(nameLines('ok'), rec(0, 2, 'late')),
    lines(nameLines('fine'), rec(0, 1, 'B'), rec(0, 0, 'A')), '△', lines(nameLines('gap'), rec(0, 0, 'A'), rec(0x12, 3, [be16(2), 0x42])), lines(nameLines('bare')),
    `▼; the last word\n`, lines(end),
  ), docOf(meta(), data('unnamed.bin', null, 'ab\xff\xff\xfff'), data('unnamed.bin', null, 'x'), data('ok', null, 'late'), data('fine', null, 'AB'), data('gap', null, 'A\xff\xffBB'),
    data('bare', null)));
  reads(codec, file(lines(rec(0, 0, 'no name'), nameLines('n'), end)), docOf(meta(), data('unnamed.bin', null, 'no name'), data('n', null)), 'a file without a name is no loss');
  for (const name of ['a\\b', '/a', 'a/../b', ' a', 'x'.repeat(201)]) {
    reads(codec, file('△', lines(nameLines(name), rec(0, 0, 'x'), end)), docOf(meta(), data('unnamed.bin', null, 'x')), name);
  }

  const mixed = docOf(about(r), data('a', 1, 'A'), paper('head', ['gone']), picture(r), data('b', null, 'B'));
  const left = docOf(meta(), mixed.blocks[0], mixed.blocks[3]);
  const gone = ['title', 'author', 'created'].filter((key) => mixed[key]).concat('blocks[1]', 'blocks[2]').map((path) => ['DROPPED', path]);
  writes(codec, mixed, written(left), gone);
  reads(codec, written(left), left);

  measures(codec, bytesOf(lines(nameLines('a'), rec(0x12, 0, [be16(50000), 1]), rec(4, 0, be16(1)), rec(0, 0, 'x'), nameLines('b'), rec(0, 0, 'four'), end)), { blocks: 2, units: 65541 });
  tooMuch(codec, bytesOf(lines(rec(0, 0, 'a'), rec(4, 0, be16(0xffff)), rec(0, 65535, 'z'), end)), undefined, 'two bytes four thousand million apart');
  const fills = range(0, 257).map((page) => [rec(4, 0, be16(page)), rec(0x12, 0, [be16(65535), 1])]);
  tooMuch(codec, bytesOf(lines(nameLines('big'), fills, end)), undefined, '16 MiB and more in short lines');
});
