// Chapter 6: pictures as streams of codes that grow.
import { about, breaks, bytesOf, cutShort, data, docOf, file, holds, le16, measures, meta, picture, point, range, reads, rounds, sheet, spoiled, tooMuch,
  utf } from './kit.js';

const screen = (width, height, flags = 0, ...colors) => ['GIF89a', le16(width), le16(height), flags, 0, 0, colors];
const table = (colors) => [colors.length - 1, colors];
// Data in sub-blocks of the sizes drawn, with the fault mark before the byte `mark`.
function subs(bytes, size = () => 255, mark = -1) {
  const made = [];
  for (let at = 0; at < bytes.length;) {
    const part = bytes.subarray(at, at + size());
    made.push(part.length, mark >= at && mark < at + part.length ? spoiled(part, mark - at) : part);
    at += part.length;
  }
  return [made, 0];
}
const note = (text, type = 0xfe) => [0x21, type, subs(typeof text === 'string' ? utf(text) : text)];
const image = ({ left = 0, top = 0, width = 1, height = 1, flags = 0, palette = null, least = 2 }, ...stream) => [
  0x2c, le16(left), le16(top), le16(width), le16(height), flags | (palette ? 0x80 : 0), palette ? table(palette) : [], least, stream];

// Codes as bits, as wide as the reading side takes them by rules 6.7 and 6.8.
function codes(least) {
  const clear = 1 << least, made = [];
  let width, next, first, held = 0, bits = 0, total = 0;
  const reset = () => [width, next, first] = [least + 1, clear + 2, true];
  reset();
  const stream = {
    next: () => next,
    place: () => total >> 3,
    emit(...all) {
      for (const code of all) {
        held |= code << bits;
        bits += width;
        total += width;
        for (; bits >= 8; bits -= 8, held >>= 8) made.push(held & 255);
        if (code === clear) reset();
        else if (first) first = false;
        else if (next < 4096 && code !== clear + 1) {
          next += 1;
          if (next === 2 ** width - 1 && width < 12) width += 1;
        }
      }
      return stream;
    },
    bytes: () => Uint8Array.from(bits ? [...made, held] : made),
  };
  return stream;
}

// Rule 6.12; `lazy` also takes shorter matches, clears when nothing calls for it and goes on with a full table.
function pack(pixels, least, lazy = null) {
  const clear = 1 << least, stream = codes(least).emit(clear), known = new Map();
  for (let at = 0; at < pixels.length;) {
    let code = pixels[at];
    for (at += 1; at < pixels.length && !lazy?.chance(0.05); at += 1) {
      const longer = known.get((code << 8) | pixels[at]);
      if (longer === undefined) break;
      code = longer;
    }
    stream.emit(code);
    if (at === pixels.length) break;
    if (lazy ? lazy.chance(0.0001) : stream.next() === 4096) {
      stream.emit(clear);
      known.clear();
    } else if (stream.next() < 4096 && !known.has((code << 8) | pixels[at])) known.set((code << 8) | pixels[at], stream.next());
  }
  return stream.emit(clear + 1).bytes();
}
const leastFor = (colors) => Math.max(2, Math.ceil(Math.log2(colors)));
const woven = ({ width, height, pixels }) => bytesOf([0, 1].flatMap((first) => range(first, height, 2).map((y) => pixels.slice(y * width, (y + 1) * width))));

export function written(doc) {
  const largest = (side) => Math.max(0, ...doc.blocks.map((block) => block[side]));
  return bytesOf(screen(largest('width'), largest('height')), ['title', 'author', 'created'].filter((key) => doc[key]).map((key) => note(`${key}=${doc[key]}`)),
    doc.blocks.map(({ width, height, palette, pixels }) => image({ width, height, palette, least: leastFor(palette.length) }, subs(pack(pixels, leastFor(palette.length))))), 0x3b);
}

const shape = (width, height, palette, pixels) => ({ kind: 'picture', width, height, palette, pixels: Uint8Array.from(pixels) });
const four = [[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]];

point(import.meta.url, ['gif'], '[1.5, 6.1, 6.2, 6.3, 6.5, 6.6, 6.7, 6.8, 6.9] gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte', ({ codec, r }) => {
  const own = [[0, 0, 0], [255, 0, 0]], few = codes(2).emit(4, 1, 6, 7, 8, 4, 4, 2, 5).bytes();
  reads(codec, file(screen(9, 5, 0xf7, table(four)), image({ width: 9, height: 3, flags: 0x40 }, subs(pack(range(0, 27).map((at) => (at * at) % 4), 2), () => 1)),
    image({ width: 9, flags: 0x27, palette: own }, subs(codes(2).emit(4, 1, 6, 7, 0, 1, 1, 5).bytes(), () => 2)),
    image({ width: 9 }, subs(codes(2).emit(4, 1, 6, 7, 4, 4, 2, 0, 3, 5).bytes()).slice(0, 1), 3, 'end', 0), 0x3b,
  ), docOf(meta(), shape(9, 3, four, [...range(0, 9), ...range(18, 27), ...range(9, 18)].map((at) => (at * at) % 4)),
    shape(9, 1, own, [1, 1, 1, 1, 1, 1, 0, 1, 1]), shape(9, 1, four, [1, 1, 1, 1, 1, 1, 2, 0, 3])));
  reads(codec, file(screen(13, 1, 0x80, table(four)), image({ width: 11 }, subs(few)), 0x3b), docOf(meta(), shape(11, 1, four, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2])));
  rounds((nth, where) => {
    const made = [picture(r), picture(r, nth ? {} : { colors: 256, width: 90, height: 90 })], common = r.chance(0.5) ? made[0].palette : null;
    if (!nth) made[1].pixels = r.bytes(8100);
    const blocks = made.map((one, index) => {
      const flags = r.pick([0, 0x40]), least = r.int(leastFor(one.palette.length), 8);
      return image({ ...one, flags, palette: common && index === 0 ? null : one.palette, least }, subs(pack(flags ? woven(one) : one.pixels, least, r), () => r.int(1, 255)));
    });
    const size = (side) => Math.max(made[0][side], made[1][side]) + r.int(0, 3);
    reads(codec, file(screen(size('width'), size('height'), common ? 0x80 : 0x7f, common ? table(common) : []), blocks, 0x3b), docOf(meta(), ...made), where);
  });

  const pixels = (count) => subs(codes(2).emit(4, ...Array(count).fill(1), 5).bytes()), good = pixels(1);
  const one = (...pieces) => [screen(4, 4, 0x80, table(four)), pieces, 0x3b];
  const at = (fields, place, count = 1) => one(spoiled(bytesOf(image(fields)), place), pixels(count));
  const counted = (fields, ...all) => one(image(fields).slice(0, -2), '▲', fields.least ?? 2, subs(codes(2).emit(...all).bytes()));
  const wrong = (least, stream, code) => {
    const place = stream.place();
    return [screen(64, 1, 0x80, table(four)), image({ width: 64, least }, subs(stream.emit(code, (1 << least) + 1).bytes(), () => r.int(1, 3), place)), 0x3b];
  };
  const noisy = codes(2).emit(4, ...r.some(r.int(4, 30), () => r.int(0, 3)));
  breaks(codec, [
    ['another name', 'SYNTAX', '▲GIX89a', new Uint8Array(7), 0x3b],
    ['another year', 'UNSUPPORTED', 'GIF▲87a', new Uint8Array(7), 0x3b],
    ['an unknown block', 'SYNTAX', one(image({}, good), '▲', 0x2d)],
    ['a byte after the end', 'SYNTAX', one(image({}, good)), '▲', 0],
    ['no width', 'RANGE', at({ width: 0 }, 5, 0)],
    ['no height', 'RANGE', at({ height: 0 }, 7, 0)],
    ['over the right side', 'SYNTAX', at({ left: 4 }, 1)],
    ['over the lower side', 'SYNTAX', at({ top: 1, height: 4 }, 3, 4)],
    ['no colours anywhere', 'SYNTAX', screen(1, 1), '▲', image({}, good), 0x3b],
    ['a code size of 1', 'SYNTAX', counted({ least: 1 }, 4, 1, 5)],
    ['a code size of 9', 'SYNTAX', counted({ least: 9 }, 4, 1, 5)],
    ['a start without clearing', 'SYNTAX', wrong(2, codes(2), 1)],
    ['an entry right after clearing', 'SYNTAX', wrong(2, codes(2).emit(4, 1, 2, 3, 4), 6)],
    ['a code not yet made', 'SYNTAX', wrong(2, noisy, noisy.next() + 1)],
    ['a code one too far', 'SYNTAX', wrong(3, codes(3).emit(8, 1, 2, 3), 13)],
    ['too few pixels', 'SYNTAX', counted({ width: 3 }, 4, 1, 1, 5)],
    ['too many pixels', 'SYNTAX', counted({ width: 2 }, 4, 1, 1, 1, 5)],
    ['no end code', 'SYNTAX', counted({ width: 1 }, 4, 1)],
    ['a colour the table has not', 'RANGE', one(image({ palette: four.slice(1) }).slice(0, -2), '▲', 2, subs(codes(2).emit(4, 3, 5).bytes()))],
    ['a day there never was', 'SYNTAX', screen(0, 0), note('title=a'), '▲', note('created=2023-02-29'), 0x3b],
  ]);
  const whole = written(docOf(meta('T'), picture(r, { most: 9 })));
  cutShort(codec, whole, range(0, whole.length));
});

point(import.meta.url, ['gif'], '[1.12, 6.2, 6.5, 6.7, 6.8, 6.11, 6.12] gif: a written stream takes the longest match each time and clears the moment the table is full', ({ codec, r }) => {
  const flat = (width, height, color = 1) => shape(width, height, four, new Uint8Array(width * height).fill(color));
  const loud = { ...picture(r, { colors: 256, width: 97, height: 91 }), pixels: r.bytes(97 * 91) };
  for (const [note, ...blocks] of [['no picture'], ['one pixel', flat(1, 1)], ['one colour', flat(300, 40), flat(2, 80, 3)], ['a table filled twice', loud]]) {
    const doc = docOf(meta(), ...blocks);
    holds(codec, doc, written(doc), { note });
  }
  // 3839 codes fill the table: here just as the pixels end, one pixel before and one after.
  for (const length of [3838, 3839, 3840]) {
    const pixels = new Uint8Array(length);
    // No two neighbours come twice, so every code is one pixel.
    for (let at = 0, step = 1, color = 0; at < length; at += 1) {
      pixels[at] = color & 255;
      if (at % 256 === 255) step += 2;
      color += step;
    }
    const doc = docOf(meta(), shape(length, 1, loud.palette, pixels));
    holds(codec, doc, written(doc), { note: `${length} different pairs` });
  }
  rounds((nth, note) => {
    const doc = docOf(about(r), ...r.some(r.int(1, 3), () => picture(r, { most: 70 })));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['gif'],
  '[1.8, 1.9, 1.11, 6.3, 6.4, 6.5, 6.10] gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked',
  ({ codec, r }) => {
  const dot = subs(codes(2).emit(4, 1, 5).bytes());
  reads(codec, file(screen(9, 9, 0x80, table(four)),
    '▼', note('title=b', 0xf9), '▼', note('Title=x'), note('title= Zoë = 😀 '), '▼', note('title=again'),
    '△', image({ left: 8 }, dot), '▼', note('author=\x01'), note('author='), note(`author=${'y'.repeat(200)}`),
    '▼', note('created'), '▼', note(Uint8Array.of(0xff, 0xfe)), '▼', [0x21, 0xff, 3, 'abc', 2, 'de', 0], '△', image({ top: 8 }, dot),
    note('created=2000-02-29'), '▼', note('created=2001-01-01'), '▼', [0x21, 0xfe, 0], image({}, dot), 0x3b,
  ), docOf(meta('Zoë = 😀', 'y'.repeat(200), '2000-02-29'), ...Array(3).fill(shape(1, 1, four, [1]))));
  const longNote = [0x21, 0xfe, 3, 'tit', 5, 'le=ab', 1, 'c', 0];
  reads(codec, file(screen(0, 0), longNote, 0x3b), docOf(meta('abc')), 'a note in three pieces');

  const mixed = docOf(about(r), data('a', null), picture(r), sheet(r), picture(r)), left = { ...mixed, blocks: [mixed.blocks[1], mixed.blocks[3]] };
  holds(codec, mixed, written(left), { losses: [['DROPPED', 'blocks[0]'], ['DROPPED', 'blocks[2]']], left });
  holds(codec, docOf(mixed, data('a', null)), written(docOf(mixed)), { losses: [['DROPPED', 'blocks[0]']], left: docOf(mixed), note: 'nothing but words' });

  const sizes = [picture(r), picture(r), picture(r)];
  measures(codec, written(docOf(meta(), ...sizes)), { blocks: 3, units: sizes.reduce((sum, { pixels }) => sum + pixels.length, 0) });
  tooMuch(codec, bytesOf(screen(65535, 65535, 0x80, table(four)), image({ width: 65535, height: 65535 }, dot), 0x3b), undefined, '50 bytes that claim four thousand million');
});
