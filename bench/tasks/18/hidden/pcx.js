// Chapter 5: one picture, packed by rows.
import { about, breaks, bytesOf, cutShort, docOf, file, holds, label, laid, le16, measures, meta, paper, picture, point, range, reads, refuses, rounds,
  sound, spoiled, tooMuch, utf } from './kit.js';

const head = ({ version = 5, packed = 0, bits = 8, planes = 1, left = 0, top = 0, width = 2, height = 1, right = left + width - 1, bottom = top + height - 1,
  line = 2 * Math.ceil((width * bits) / 16), colors = [], gray = 0, title = '' } = {}) => laid(128, [
  [0, 0x0a, version, packed, bits, le16(left), le16(top), le16(right), le16(bottom)], [16, colors], [65, planes, le16(line), le16(gray)], [70, title],
]);
const table = (colors) => [0x0c, colors.length & 255, colors];
const grays = (...levels) => levels.map((level) => [level, level, level]);

// One plane of a row: each color number in `bits` bits from the high end, `rest` in the bits nobody looks at.
function plane(numbers, bits, line, rest = () => 0) {
  const all = [...numbers].flatMap((number) => range(0, bits).map((bit) => (number >> (bits - 1 - bit)) & 1));
  while (all.length < line * 8) all.push(rest());
  return Uint8Array.from(range(0, line), (at) => Number.parseInt(all.slice(at * 8, at * 8 + 8).join(''), 2));
}
const rowsOf = ({ width, height, pixels }) => range(0, height).map((y) => pixels.subarray(y * width, (y + 1) * width));

// Rule 5.10 for one row; with `pick`, any runs and single bytes that come to the same.
function pack(row, pick = null) {
  const made = [];
  for (let at = 0; at < row.length;) {
    let same = 1;
    while (same < 64 && row[at + same] === row[at]) same += 1;
    const count = pick ? pick(same) : same, alone = count === 1 && row[at] < 0xc0 && !(pick && pick(2) === 1);
    made.push(alone ? row[at] : [0xc0 | (count - 1), row[at]]);
    at += count;
  }
  return made;
}

export function written({ title, blocks: [image] }) {
  const bits = [1, 2, 4, 8].find((each) => 2 ** each >= image.palette.length), line = 2 * Math.ceil((image.width * bits) / 16);
  return bytesOf(head({ packed: 1, bits, width: image.width, height: image.height, title: utf(title) }), rowsOf(image).map((row) => pack(plane(row, bits, line))), table(image.palette));
}

const shape = (width, height, palette, pixels) => ({ kind: 'picture', width, height, palette, pixels: Uint8Array.from(pixels) });

point(import.meta.url, ['pcx'], '[1.5, 5.2, 5.3, 5.5, 5.6, 5.7, 5.8, 5.9] pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte', ({ codec, r }) => {
  const title = 'Zoë 😀', four = [[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]], image = (...parts) => docOf(meta(), shape(...parts));
  reads(codec, file(head({ bits: 2, width: 5, title: [' ', utf(title), ' \0junk\xff'], colors: [9, 9, 9], gray: 2 }), 0b00011011, 0b10111111, table(four)),
    docOf(meta(title), shape(5, 1, four, [0, 1, 2, 3, 2])), 'two bits, high ones first, and its own table');
  reads(codec, file(head({ bits: 1, planes: 3, width: 9, height: 2, colors: [range(0, 24), 99], gray: 1 }), 0x80, 0xff, 0x40, 0x80, 0x20, 0xff, 0, 0, 0, 0, 0xff, 0x7f),
    image(9, 2, range(0, 8).map((nth) => [nth * 3, nth * 3 + 1, nth * 3 + 2]), [1, 2, 4, 0, 0, 0, 0, 0, 7, 4, 4, 4, 4, 4, 4, 4, 4, 0]), 'three planes and the colours of the header');
  reads(codec, file(head({ bits: 4, width: 3, gray: 2 }), 0x0f, 0x7f), image(3, 1, grays(...range(0, 16).map((nth) => nth * 17)), [0, 15, 7]), 'sixteen grays');
  reads(codec, file(head({ bits: 1, planes: 3, width: 1, gray: 2 }), 0x80, 0, 0, 0, 0x80, 0), image(1, 1, grays(0, 36, 72, 109, 145, 182, 218, 255), [5]), 'eight grays are rounded down');
  reads(codec, file(head({ width: 2, gray: 2 }), 200, 3), image(2, 1, grays(...range(0, 256)), [200, 3]), 'all the grays');
  reads(codec, file(head({ planes: 3, width: 3, height: 2, packed: 1 }), 0xc1, 7, 9, 0xc4, 0, 0xc0, 0xff, 0xc0, 0xe0, 0xc1, 0, 9, 0xc1, 7, 0xc8, 0),
    image(3, 2, [[7, 0, 255], [7, 0, 224], [9, 0, 0], [7, 0, 0]], [0, 1, 2, 2, 3, 3]), 'true colours in the order met');
  reads(codec, file(head({ width: 64, packed: 1 }), 0xff, 1, table(four)), image(64, 1, four, Array(64).fill(1)), 'a run of 64');

  rounds((nth, note) => {
    const colors = r.pick([2, 4, 16, 256]), made = picture(r, { colors }), least = Math.log2(colors), rest = () => r.int(0, 1);
    const bits = r.pick([1, 2, 4, 8].filter((each) => each >= least)), line = 2 * (Math.ceil((made.width * bits) / 16) + r.int(0, 2)), split = bits === least && least <= 4 && r.chance(0.5);
    const planes = split ? least : 1, each = split ? 1 : bits;
    const rows = rowsOf(made).map((row) => bytesOf(range(0, planes).map((p) => plane(split ? row.map((color) => (color >> p) & 1) : row, each, line, rest))));
    const packed = r.int(0, 1), body = packed ? rows.map((row) => pack(row, (most) => r.int(1, most))) : rows;
    reads(codec, file(head({ packed, bits: each, planes, width: made.width, height: made.height, line }), body, table(made.palette)), docOf(meta(), made), note);
  });

  const good = [1, 0], colors = table(four), fine = head();
  breaks(codec, [
    ['another first byte', 'SYNTAX', '▲', 0x0b, fine.slice(1), good, colors],
    ['version 3', 'UNSUPPORTED', spoiled(head({ version: 3 }), 1), good, colors],
    ['packed in way 2', 'UNSUPPORTED', spoiled(head({ packed: 2 }), 2), good, colors],
    ['three bits', 'UNSUPPORTED', spoiled(head({ bits: 3, line: 2 }), 3), good, colors],
    ['five planes', 'UNSUPPORTED', spoiled(head({ bits: 1, planes: 5 }), 65), new Uint8Array(10), colors],
    ['two planes of two bits', 'UNSUPPORTED', spoiled(head({ bits: 2, planes: 2 }), 65), new Uint8Array(4), colors],
    ['right before left', 'SYNTAX', spoiled(head({ left: 5, right: 4, line: 2 }), 8), good, colors],
    ['bottom above top', 'SYNTAX', spoiled(head({ top: 9, bottom: 2 }), 10), good, colors],
    ['65536 wide', 'RANGE', spoiled(head({ bits: 1, width: 65536 }), 8), new Uint8Array(8192), colors],
    ['65536 high', 'RANGE', spoiled(head({ bits: 1, width: 1, height: 65536 }), 10), new Uint8Array(131072), colors],
    ['an odd number of bytes a row', 'SYNTAX', spoiled(head({ line: 3 }), 66), 1, 0, 0, colors],
    ['rows too short', 'SYNTAX', spoiled(head({ width: 3, line: 2 }), 66), good, colors],
    ['a title that is not UTF-8', 'SYNTAX', spoiled(head({ title: 'ab\xe9' }), 70), good, colors],
    ['a run over the end of a row', 'SYNTAX', head({ packed: 1, width: 4, height: 2 }), 1, 1, '▲', 0xc2, 1, 0, 0, 0, colors],
    ['no table where one should be', 'SYNTAX', fine, good, '▲', 0x0d, colors.slice(1)],
    ['a byte after the table', 'SYNTAX', fine, good, colors, '▲', 0],
    ['a colour the table has not', 'RANGE', fine, 4, 0, 0x0c, '▲', 4, four],
    ['a table after true colours', 'SYNTAX', head({ planes: 3 }), 1, 2, 3, 4, 5, 6, '▲', colors],
    ['257 true colours', 'UNSUPPORTED', spoiled(head({ planes: 3, width: 258 }), 65), range(0, 256), 0, 0, new Uint8Array(258), new Uint8Array(256), 1, 0],
  ]);
  const whole = written(docOf(meta('T'), picture(r, { colors: 200, most: 12 })));
  cutShort(codec, whole, range(0, whole.length));
});

point(import.meta.url, ['pcx'], '[1.12, 5.1, 5.5, 5.7, 5.10] pcx: a written picture takes the fewest bits and the longest runs, and always has its table', ({ codec, r }) => {
  for (const colors of [1, 2, 3, 4, 5, 16, 17, 255, 256]) {
    const doc = docOf(meta('T'), picture(r, { colors }));
    holds(codec, doc, written(doc), { note: `${colors} colours` });
  }
  const wide = docOf(meta('é'.repeat(29)),
    shape(200, 3, picture(r, { colors: 256 }).palette, [Array(200).fill(0xc0), range(0, 200), Array(63).fill(1), 2, Array(65).fill(3), Array(71).fill(0xbf)].flat()));
  holds(codec, wide, written(wide), { note: 'runs of 63, 64 and 65, and numbers from C0 on' });
  rounds((nth, note) => {
    const doc = docOf(meta(label(r, undefined, 14)), picture(r, { most: 90 }));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['pcx'], '[1.7, 1.8, 1.9, 1.11, 5.3, 5.4, 5.10, 5.11] pcx: one picture is kept, its title cut between characters, and size is checked before memory', ({ codec, r }) => {
  const image = picture(r), plain = written(docOf(meta(), image));
  const other = head({ packed: 1, bits: 8, left: 3, width: 4, title: 'a\x07b' });
  reads(codec, file(other.slice(0, 4), '△', other.slice(4, 70), '▼', other.slice(70), 0xc3, 0, table([[1, 2, 3]])),
    docOf(meta(), shape(4, 1, [[1, 2, 3]], [0, 0, 0, 0])), 'a moved picture with a title that is none');
  const cut = (title, kept) => {
    const left = docOf(meta(kept), image);
    holds(codec, docOf(meta(title), image), written(left), { losses: title === kept ? [] : [['CHANGED', 'title']], left, note: title });
  };
  cut('x'.repeat(58), 'x'.repeat(58));
  cut('x'.repeat(59), 'x'.repeat(58));
  cut(`${'x'.repeat(55)}😀y`, 'x'.repeat(55));
  cut(`${'é'.repeat(28)} €`, 'é'.repeat(28));
  const last = head({ title: 'x'.repeat(58), packed: 1, bits: 1, width: 1 });
  reads(codec, bytesOf(last, 0xc1, 0, table([[0, 0, 0]])), docOf(meta('x'.repeat(58)), shape(1, 1, [[0, 0, 0]], [0])), 'a title to the last byte of the header');

  const mixed = docOf(about(r), paper('body'), image, picture(r), sound(1, 1, 8, [])), left = docOf(meta(), image);
  const gone = ['title', 'author', 'created'].filter((key) => key !== 'title' && mixed[key]).concat('blocks[0]', 'blocks[2]', 'blocks[3]').map((path) => ['DROPPED', path]);
  left.title = mixed.title = 'Two words';
  holds(codec, mixed, written(left), { losses: gone, left });
  refuses(() => codec.write(docOf(meta('T'), paper('body'))), 'EMPTY', null, 'nothing that fits');
  const broad = (colors, width = 65535) => docOf(meta(), picture(r, { colors, width, height: 1 }));
  for (const doc of [broad(16), broad(17, 65534)]) holds(codec, doc, written(doc), { note: 'as broad as can be' });
  holds(codec, docOf(meta(), ...broad(17).blocks, image), plain, { losses: [['DROPPED', 'blocks[0]']], left: docOf(meta(), image), note: 'a row too long' });
  refuses(() => codec.write(broad(17)), 'EMPTY', null, 'only a row too long');

  measures(codec, plain, { blocks: 1, units: image.width * image.height });
  tooMuch(codec, head({ packed: 1, bits: 1, width: 65535, height: 65535 }), undefined, '128 bytes that claim four thousand million');
  const row = bytesOf(Array(1023).fill([0xff, 0]), 0xfd, 0);
  tooMuch(codec, bytesOf(head({ packed: 1, width: 65534, height: 257 }), Array(257).fill(row), table([[0, 0, 0]])), undefined, 'a whole file that is too large');
});
