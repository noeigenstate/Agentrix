// Chapter 10: one sound in chunks.
import { about, be16, be32, be64, breaks, bytesOf, cutShort, data, docOf, file, holds, measures, meta, paper, point, range, reads, refuses, rounds, sound, spoiled,
  tooMuch, tune, utf } from './kit.js';

// A length counts its own 8 bytes; an odd one is followed by a byte more.
const chunk = (id, ...content) => {
  const { length } = bytesOf(content);
  return [id, be32(length + 8), content, length % 2 ? 0 : []];
};
const form = (type, ...chunks) => ['FORM', be32(bytesOf(chunks).length + 12), type, chunks];
// The rate as a whole number with the exponent that leaves it so, or with its highest bit first.
const loose = (rate) => [be16(16446), be64(rate)];
const firm = (rate) => {
  const power = Math.floor(Math.log2(rate));
  return [be16(16383 + power), be64(BigInt(rate) << BigInt(63 - power))];
};
const comm = (channels, frames, bits, rate, ...more) => chunk('COMM', be16(channels), be32(frames), be16(bits), rate, more);
const ssnd = (samples, gap = []) => chunk('SSND', be32(bytesOf(gap).length), 0, 0, 0, 0, gap, samples);

const stored = ({ bits, samples }) => {
  const bytes = new Uint8Array((samples.length * bits) / 8), view = new DataView(bytes.buffer);
  samples.forEach((sample, at) => (bits === 8 ? view.setUint8(at, sample + 128) : view.setInt16(at * 2, sample)));
  return bytes;
};

// Rule 10.9.
export function written({ title, author, created, blocks: [block] }) {
  const { rate, channels, bits, samples } = block, body = stored(block), frame = (channels * bits) / 8, most = Math.floor(32768 / frame) * frame;
  return bytesOf(form('AIFF', title ? chunk('NAME', utf(title)) : [], author ? chunk('AUTH', utf(author)) : [], created ? chunk('CRDT', created.replaceAll('-', '')) : [],
    comm(channels, samples.length / channels, bits, firm(rate)), body.length ? range(0, body.length, most).map((at) => ssnd(body.slice(at, at + most))) : ssnd([])));
}

point(import.meta.url, ['aiff'],
  '[1.5, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8] aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound',
  ({ codec, r }) => {
  reads(codec, file(form('AIFF', ssnd([0, 255, 128], [9, 9]), chunk('CRDT', '19000228'), chunk('NAME', utf(' Zoë ')),
    ssnd([]), comm(3, 2, 8, loose(8000)), chunk('AUTH', 'A'), ssnd([127, 1, 129], 7))),
    docOf(meta('Zoë', 'A', '1900-02-28'), sound(8000, 3, 8, [-128, 127, 0, -1, -127, 1])), 'bytes without a sign, in three chunks');
  reads(codec, file(form('AIFC', comm(1, 3, 16, firm(192000), 'sowt', 4, 'name'), ssnd([0x34, 0x12, 0xff, 0xff, 0]), ssnd([0x80]))),
    docOf(meta(), sound(192000, 1, 16, [0x1234, -1, -32768])), 'sowt');
  reads(codec, file(form('AIFC', comm(1, 2, 8, firm(1), 'sowt'), ssnd([0, 200]))), docOf(meta(), sound(1, 1, 8, [-128, 72])), 'sowt of one byte');
  reads(codec, file(form('AIFC', comm(2, 1, 16, firm(44100), 'NONE', 0, 0), ssnd([0x80, 1, 0x7f, 0xff]))), docOf(meta(), sound(44100, 2, 16, [-32767, 32767])), 'NONE');
  reads(codec, file(form('AIFC', comm(1, 8, 16, firm(8000), 'ulaw'), ssnd([0x00, 0x80, 0xff, 0x7f, 0xfe, 0xef, 0x70, 0xab]))),
    docOf(meta(), sound(8000, 1, 16, [-32124, 32124, 0, 0, 8, 132, -120, 5116])), 'ulaw');
  rounds((nth, note) => {
    const made = tune(r), shift = r.int(0, 7), parts = r.cut(stored(made), 1, 999).map((part) => ssnd(part, r.bytes(r.int(0, 5))));
    const common = comm(made.channels, made.samples.length / made.channels, made.bits, [be16(16446 - shift), be64(BigInt(made.rate) << BigInt(shift))]);
    parts.splice(r.int(0, parts.length), 0, common);
    reads(codec, file(form('AIFF', parts)), docOf(meta(), made), note);
  });

  const good = comm(1, 2, 8, loose(8000)), two = ssnd([1, 2]), all = (...chunks) => form('AIFF', chunks), packed = (...chunks) => form('AIFC', chunks);
  const at = (place, ...fields) => all(two, spoiled(bytesOf(comm(...fields)), place));
  breaks(codec, [
    ['another first name', 'SYNTAX', '▲RIFF', form('AIFF', good, two).slice(1)],
    ['another kind', 'SYNTAX', 'FORM', be32(12 + bytesOf(good, two).length), '▲WAVE', good, two],
    ['a whole of 11 bytes', 'SYNTAX', 'FORM', '▲', be32(11), 'AIFF', good, two],
    ['a chunk of 7 bytes', 'SYNTAX', all(good, two, ['junk', '▲', be32(7), 0])],
    ['a byte after the whole', 'SYNTAX', all(good, two), '▲', 0],
    ['a title that is not UTF-8', 'SYNTAX', all(good, '▲', chunk('NAME', 'caf\xe9'), two)],
    ['a day there never was', 'SYNTAX', all(good, '▲', chunk('CRDT', '20230229'), two)],
    ['a day with dashes', 'SYNTAX', all(good, two, '▲', chunk('CRDT', '2023-01-02'))],
    ['no COMM', 'SYNTAX', 'FORM', be32(12 + bytesOf(ssnd([])).length), '▲AIFF', ssnd([])],
    ['a second COMM', 'SYNTAX', all(good, two, '▲', good)],
    ['a COMM of 28 in AIFF', 'SYNTAX', at(4, 1, 2, 8, loose(8000), 0, 0)],
    ['a COMM of 26 in AIFC', 'SYNTAX', packed(two, spoiled(bytesOf(good), 4))],
    ['no channels', 'RANGE', at(8, 0, 2, 8, loose(8000))],
    ['nine channels', 'RANGE', at(8, 9, 2, 8, loose(8000))],
    ['no bits', 'SYNTAX', at(14, 1, 2, 0, loose(8000))],
    ['33 bits', 'SYNTAX', at(14, 1, 2, 33, loose(8000))],
    ['24 bits', 'UNSUPPORTED', at(14, 1, 2, 24, loose(8000))],
    ['a rate below nothing', 'RANGE', at(16, 1, 2, 8, [be16(0x8000 + 16446), be64(8000)])],
    ['a rate without end', 'RANGE', at(16, 1, 2, 8, [be16(0x7fff), be64(1n << 63n)])],
    ['a rate of nothing', 'RANGE', at(16, 1, 2, 8, [be16(16446), be64(0)])],
    ['a rate that rounds to nothing', 'RANGE', at(16, 1, 2, 8, [be16(16446 - 2), be64(1)])],
    ['a rate that rounds to 192001', 'RANGE', at(16, 1, 2, 8, [be16(16446 - 1), be64(384001)])],
    ['a rate past all numbers', 'RANGE', at(16, 1, 2, 8, [be16(0x7ffe), be64(1)])],
    ['an unknown way to store', 'UNSUPPORTED', packed(two, spoiled(bytesOf(comm(1, 2, 8, loose(8000), 'alaw')), 26))],
    ['samples without their gap', 'SYNTAX', all(comm(1, 0, 8, loose(8000)), 'SSND', '▲', be32(12), 0, 0, 0, 0)],
    ['a gap past its chunk', 'SYNTAX', all(good, spoiled(bytesOf(chunk('SSND', be32(3), 0, 0, 0, 0, 1, 2)), 8))],
    ['a sample missing', 'SYNTAX', all(spoiled(bytesOf(comm(2, 2, 8, loose(1))), 10), ssnd([1, 2, 3]))],
    ['a frame more than said', 'SYNTAX', all(two, spoiled(bytesOf(comm(1, 2, 8, loose(1))), 10), two)],
    ['a chunk past the end', 'TRUNCATED', all(good, two, 'junk', be32(9))],
  ]);
  const whole = bytesOf(all(good, chunk('NAME', 'T'), two));
  cutShort(codec, whole, range(0, whole.length));
});

point(import.meta.url, ['aiff'], '[1.12, 10.2, 10.3, 10.6, 10.9] aiff: a written sound has its chunks in order and 32768 bytes of whole frames in each', ({ codec, r }) => {
  const steps = (count) => range(0, count).map((at) => ((at * 37) % 256) - 128);
  for (const [note, made] of [
    ['no samples', sound(1, 8, 16, [])], ['one sample', sound(192000, 1, 8, [-128])], ['32768 samples', sound(65536, 1, 8, steps(32768))], ['one more', sound(65535, 1, 8, steps(32769))],
    ['three channels of two bytes', sound(44100, 3, 16, steps(3 * 11000))], ['seven channels', sound(3, 7, 8, steps(7 * 9363))],
  ]) holds(codec, docOf(meta('T', '', '2000-01-01'), made), written(docOf(meta('T', '', '2000-01-01'), made)), { note });
  rounds((nth, note) => {
    const doc = docOf(about(r), tune(r));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['aiff'], '[1.6, 1.7, 1.8, 1.9, 1.11, 10.3, 10.5, 10.6] aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped', ({ codec, r }) => {
  const marked = (mark, place, ...fields) => { const bytes = bytesOf(comm(...fields)); return [bytes.slice(0, place), mark, bytes.slice(place)]; };
  const halves = (rate) => [be16(16446 - 1), be64(rate * 2)], quarters = (rate) => [be16(16446 - 2), be64(rate * 4)];
  reads(codec, file(form('AIFF', '▼', chunk('MARK', 1, 2, 3), chunk('NAME', 'T'), marked('△', 14, 1, 2, 12, firm(8000)), '▼', chunk('NAME', 'T'), ssnd([0x07, 0xff, 0xf8, 0]), '▼', chunk('comm', 1))),
    docOf(meta('T'), sound(8000, 1, 16, [2047, -2048])), 'twelve bits in two bytes');
  reads(codec, file(form('AIFF', marked('△', 14, 1, 1, 1, firm(8000)), '▼', chunk('AUTH', 'a\0b'), ssnd([131]))), docOf(meta(), sound(8000, 1, 8, [3])), 'one bit in a byte');
  for (const [given, kept] of [[halves(22050.5), 22051], [halves(191999.5), 192000], [halves(0.5), 1], [quarters(11025.25), 11025], [quarters(192000.25), 192000], [quarters(7.75), 8]]) {
    reads(codec, file(form('AIFF', marked('△', 16, 1, 0, 8, given))), docOf(meta(), sound(kept, 1, 8, [])), `a rate kept as ${kept}`);
  }

  const first = tune(r), mixed = docOf(about(r), paper('body'), first, tune(r), data('a', null)), left = { ...mixed, blocks: [first] };
  holds(codec, mixed, written(left), { losses: [0, 2, 3].map((index) => ['DROPPED', `blocks[${index}]`]), left });
  refuses(() => codec.write(docOf(meta(), data('a', null))), 'EMPTY', null, 'nothing that fits');

  const bytes = written(docOf(meta(), sound(8000, 4, 16, Array(4000).fill(5))));
  measures(codec, bytes, { blocks: 1, units: 4000 });
  tooMuch(codec, written(docOf(meta(), sound(8000, 1, 8, new Int16Array(16777217)))), undefined, 'a whole file that is too large');
  tooMuch(codec, bytes.slice(0, -1), { units: 3999 }, 'a file cut short');
  tooMuch(codec, bytesOf(form('AIFF', comm(8, 0xffffffff, 8, firm(8000)), ssnd([1]))), undefined, 'one sample of thousands of millions');
});
