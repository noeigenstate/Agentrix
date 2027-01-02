// Chapter 11: sounds as blocks to be played in order.
import { about, breaks, bytesOf, cutShort, data, docOf, file, holds, le16, le24, le32, measures, meta, paper, point, range, reads, rounds, sheet, sound, spoiled,
  tooMuch, tune, utf } from './kit.js';

const head = ({ mark = 'Creative Voice File\x1a', start = 26, version = 0x0114, off = 0 } = {}) => bytesOf(mark, le16(start), le16(version), le16((~version + 0x4321 + off) & 0xffff));
const block = (type, ...content) => [type, le24(bytesOf(content).length), content];
const fresh = (rate, bits, channels, ...samples) => block(9, le32(rate), bits, channels, le16(bits === 8 ? 0 : 4), 0, 0, 0, 0, samples);
const old = (constant, ...samples) => block(1, constant, 0, samples);
const quiet = (frames) => block(3, le32(frames));
const note = (text) => block(5, utf(text));
const from = (times) => block(6, le16(times)), to = block(7);

const stored = (bits, samples) => {
  const bytes = new Uint8Array((samples.length * bits) / 8), view = new DataView(bytes.buffer);
  samples.forEach((sample, at) => (bits === 8 ? view.setUint8(at, sample + 128) : view.setInt16(at * 2, sample, true)));
  return bytes;
};

// Rule 11.11: stretches of silence of 256 frames or more, and what stands between them in the fewest blocks.
function soundBlocks({ rate, channels, bits, samples }) {
  const frames = samples.length / channels, silent = (frame) => samples.subarray(frame * channels, (frame + 1) * channels).every((sample) => sample === 0);
  const stretches = [];
  let loud = 0;
  for (let at = 0; at < frames;) {
    let end = at;
    while (end < frames && silent(end)) end += 1;
    if (end - at >= 256) {
      stretches.push({ loud, end: at }, { quiet: end - at });
      loud = end;
    }
    at = end + 1;
  }
  stretches.push({ loud, end: frames });
  const most = Math.floor((65535 * 8) / (channels * bits)), made = [];
  for (const stretch of stretches) {
    if (stretch.quiet) made.push(...(made.length ? [] : [fresh(rate, bits, channels)]), quiet(stretch.quiet));
    else {
      for (let at = stretch.loud; at < stretch.end; at += most) {
        const part = stored(bits, samples.subarray(at * channels, Math.min(stretch.end, at + most) * channels));
        made.push(made.length ? block(2, part) : fresh(rate, bits, channels, part));
      }
    }
  }
  return made.length ? made : [fresh(rate, bits, channels)];
}
export const written = (doc) => bytesOf(head(), ['title', 'author', 'created'].filter((key) => doc[key]).map((key) => note(`${key}=${doc[key]}`)), doc.blocks.map(soundBlocks), 0);

point(import.meta.url, ['voc'],
  '[1.5, 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8] voc: sounds are put together from blocks, silence and loops, and a block out of place is refused',
  ({ codec, r }) => {
  const two = Uint8Array.of(0x34, 0x12, 0, 0x80);
  reads(codec, file(head({ start: 30, version: 0x010a }), 1, 2, 3, 4, fresh(44100, 16, 2, two), block(2, two, two), quiet(2), from(3), block(2, two),
    note('title=In a loop'), quiet(1), to, from(1), to,
    old(131, 128, 255, 0), block(2, 129), from(2), quiet(1), to, block(8, le16(65536 - 5805), 0, 1), old(255, 1, 2, 3, 4), block(8, le16(0), 0, 0), old(0),
    fresh(192000, 8, 8), fresh(1, 8, 1, 5), old(165), old(250), 0),
  docOf(meta('In a loop'), sound(44100, 2, 16, [...Array(3).fill([0x1234, -32768]).flat(), 0, 0, 0, 0, ...Array(3).fill([0x1234, -32768, 0, 0]).flat()]), sound(8000, 1, 8, [0, 127, -128, 1, 0, 0]),
    sound(22050, 2, 8, [-127, -126, -125, -124]), sound(3906, 1, 8, []), sound(192000, 8, 8, []), sound(1, 1, 8, [-123]), sound(10989, 1, 8, []), sound(166667, 1, 8, [])));
  rounds((nth, where) => {
    const made = r.some(2, () => tune(r)), blocks = made.map(({ rate, channels, bits, samples }) => {
      const frames = range(0, samples.length, channels).map((at) => samples.slice(at, at + channels));
      const body = r.cut(frames, 1, 400).map((part) => {
        const flat = part.flatMap((frame) => [...frame]), times = part.length % 2 === 0 ? 2 : 1;
        return flat.every((sample) => sample === 0) && r.chance(0.7) ? [from(times), quiet(part.length / times), to] : block(2, stored(bits, flat));
      });
      return [fresh(rate, bits, channels), body];
    });
    reads(codec, file(head(), blocks, 0), docOf(meta(), ...made), where);
  });

  const one = fresh(8000, 8, 1, 1, 2), all = (...blocks) => [head(), one, blocks, 0], bad = (place, ...pieces) => all(spoiled(bytesOf(pieces), place));
  breaks(codec, [
    ['another name', 'SYNTAX', '▲', head({ mark: 'Creative Voice file\x1a' }), one, 0],
    ['a start inside the head', 'SYNTAX', spoiled(head({ start: 25 }), 20), one, 0],
    ['the check of other programs', 'CHECKSUM', spoiled(head({ off: 0x1234 - 0x4321 }), 24), one, 0],
    ['version 2', 'UNSUPPORTED', spoiled(head({ version: 0x0200 }), 22), one, 0],
    ['a byte after the end', 'SYNTAX', all(), '▲', 0],
    ['a silence of three bytes', 'SYNTAX', bad(1, block(3, le16(5), 8))],
    ['a loop with a length of one', 'SYNTAX', all(spoiled(bytesOf(block(6, 2)), 1), to)],
    ['a loop end with a byte', 'SYNTAX', all(from(2), spoiled(bytesOf(block(7, 0)), 1))],
    ['a format of three bytes', 'SYNTAX', all(spoiled(bytesOf(block(8, le16(5), 0)), 1), old(0))],
    ['a sound of 11 bytes', 'SYNTAX', bad(1, block(9, le32(8000), 8, 1, le16(0), 0, 0, 0))],
    ['an old sound of one byte', 'SYNTAX', bad(1, block(1, 131))],
    ['no rate', 'RANGE', bad(4, fresh(0, 8, 1))],
    ['a rate of 192001', 'RANGE', bad(4, fresh(192001, 8, 1))],
    ['nine channels', 'RANGE', bad(9, fresh(8000, 8, 9))],
    ['a packing of 1', 'UNSUPPORTED', bad(10, block(9, le32(8000), 8, 1, le16(1), 0, 0, 0, 0))],
    ['8 bits said to be 16', 'SYNTAX', bad(8, block(9, le32(8000), 16, 1, le16(0), 0, 0, 0, 0))],
    ['half a frame', 'SYNTAX', all(fresh(8000, 16, 2, 1, 2, 3, 4), '▲', block(2, 1, 2))],
    ['half a frame at once', 'SYNTAX', all('▲', fresh(8000, 8, 2, 1))],
    ['an old sound packed', 'UNSUPPORTED', bad(5, block(1, 131, 1, 5))],
    ['an old sound too fast', 'RANGE', bad(4, old(251))],
    ['a format packed', 'UNSUPPORTED', all(spoiled(bytesOf(block(8, le16(5), 1, 0)), 6), old(0))],
    ['a format of three channels', 'RANGE', all(spoiled(bytesOf(block(8, le16(5), 0, 2)), 7), old(0))],
    ['a format too fast', 'RANGE', all(spoiled(bytesOf(block(8, le16(65536 - 1000), 0, 0)), 4), old(0))],
    ['a format packed, in the sound itself', 'UNSUPPORTED', all(block(8, le16(5), 0, 0), spoiled(bytesOf(block(1, 0, 2)), 5))],
    ['a format before another block', 'SYNTAX', all('▲', block(8, le16(5), 0, 0), quiet(1), old(0))],
    ['a format at the end', 'SYNTAX', all('▲', block(8, le16(5), 0, 0))],
    ['more of nothing', 'SYNTAX', head(), '▲', block(2, 1), one, 0],
    ['silence in nothing', 'SYNTAX', head(), note('title=a'), '▲', quiet(1), one, 0],
    ['a loop in nothing', 'SYNTAX', head(), '▲', from(2), one, to, 0],
    ['a loop without end', 'UNSUPPORTED', all(spoiled(bytesOf(from(0xffff)), 4), to)],
    ['a loop of no rounds', 'RANGE', all(spoiled(bytesOf(from(0)), 4), to)],
    ['a loop in a loop', 'SYNTAX', all(from(2), '▲', from(2), to)],
    ['a new sound in a loop', 'SYNTAX', all(from(2), '▲', one, to)],
    ['the end of no loop', 'SYNTAX', all(from(2), to, '▲', to)],
    ['a loop never ended', 'SYNTAX', all('▲', from(2), quiet(1))],
  ]);
  const whole = bytesOf(all(from(2), quiet(3), to, note('title=x')));
  cutShort(codec, whole, range(0, whole.length));
});

point(import.meta.url, ['voc'], '[1.12, 11.1, 11.3, 11.4, 11.7, 11.10, 11.11] voc: written sounds turn 256 silent frames and more into one block and count the others anew', ({ codec, r }) => {
  const hush = (frames, channels = 1) => Array(frames * channels).fill(0), hum = (count) => range(0, count).map((at) => (at % 120) + 1);
  for (const [where, ...blocks] of [
    ['no sound'], ['nothing in it', sound(1, 1, 8, []), sound(192000, 8, 16, [])], ['255 silent frames', sound(8000, 1, 8, hush(255))], ['256 silent frames', sound(8000, 2, 16, hush(256, 2))],
    ['silence first, last and between', sound(8000, 1, 8, [...hush(300), 5, ...hush(255), 6, ...hush(256)])],
    ['frames half silent', sound(8000, 2, 8, [...hush(255, 2), 0, 1, ...hush(256, 2), 1, 0])],
    ['65535 bytes', sound(8000, 1, 8, hum(65535))], ['one more, then again', sound(8000, 1, 8, [...hum(65536), ...hush(256), ...hum(65536)])],
    ['frames of four bytes', sound(8000, 2, 16, hum(2 * 16384))], ['long silence', sound(8000, 1, 8, hush(70000))],
  ]) holds(codec, docOf(meta(), ...blocks), written(docOf(meta(), ...blocks)), { note: where });
  rounds((nth, where) => {
    const doc = docOf(about(r), ...r.some(r.int(0, 3), () => tune(r)));
    holds(codec, doc, written(doc), { note: where });
  });
});

point(import.meta.url, ['voc'], '[1.8, 1.9, 1.11, 11.7, 11.8, 11.9] voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits', ({ codec, r }) => {
  const one = fresh(8000, 8, 1, 129);
  reads(codec, file(head(), note('author=Me'), '▼', block(4, 1, 0), '▼', note('author=You'), one, '▼', note('by=Me'), '▼', block(5, 0xff),
    note('created=2000-02-29'), '▼', note('created=1999-01-01'), '▼', block(10),
    '▼', note('title=a\x07'), note('title= 語 '), from(2), '▼', block(200, 7, 7), block(2, 130), to, 0), docOf(meta('語', 'Me', '2000-02-29'), sound(8000, 1, 8, [1, 2, 2])));
  breaks(codec, [['a day there never was', 'SYNTAX', head(), one, '▲', note('created=1900-02-29'), 0]]);

  const mixed = docOf(about(r), tune(r), paper('body'), tune(r), data('a', null), sheet(r)), left = { ...mixed, blocks: [mixed.blocks[0], mixed.blocks[2]] };
  holds(codec, mixed, written(left), { losses: [1, 3, 4].map((index) => ['DROPPED', `blocks[${index}]`]), left });

  const played = (...blocks) => bytesOf(head(), blocks, 0);
  measures(codec, played(fresh(1, 8, 2, 1, 1), quiet(10), from(4), block(2, 3, 3), quiet(4), to, fresh(1, 8, 1, 1)), { blocks: 2, units: 63 });
  measures(codec, played(one, quiet(16777215)), { blocks: 1, units: 16777216 });
  tooMuch(codec, played(one, quiet(0xffffffff)), undefined, 'hours of silence in four bytes');
  tooMuch(codec, played(one, from(65534), block(2, new Uint8Array(1000)), to), undefined, 'a thousand bytes 65534 times');
  tooMuch(codec, played(one, range(0, 5).map(() => quiet(4000000))), undefined, 'silence upon silence');
});
