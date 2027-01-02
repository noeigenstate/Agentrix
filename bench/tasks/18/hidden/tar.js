// Chapter 3: archives of files.
import { about, breaks, bytesOf, CHANGED, cutShort, data, docOf, DROPPED, FAULT, file, fileName, holds, laid, measures, meta, moment, noise, paper, picture,
  point, range, reads, rounds, spoiled, tooMuch, utf } from './kit.js';

const octal = (value, width) => value.toString(8).padStart(width, '0');
const padded = (bytes) => laid(Math.ceil(bytes.length / 512) * 512, [[0, bytes]]);
const END = new Uint8Array(512);

// One header. Fields are what stands in the file; `sum` spells the checksum, `more` lays further pieces over it first.
function head({ name = 'a', prefix = '', size = 0, mtime = null, type = '0', link = '', more = [], sum = (total) => `${octal(total, 7)}\0` } = {}) {
  const block = laid(512, [
    [0, utf(name)], [100, '0000644\0'], [108, '0000000\0'], [116, '0000000\0'], [124, `${octal(size, 11)}\0`],
    [136, mtime === null ? '' : `${octal(mtime, 11)}\0`], [156, type], [157, utf(link)], [257, 'ustar\x0000'], [345, utf(prefix)], ...more,
  ]);
  if (!more.some(([at]) => at === 148)) block.set(bytesOf(sum(block.reduce((total, byte) => total + byte, 0))), 148);
  return block;
}
const entry = (fields, ...content) => {
  const bytes = bytesOf(content);
  return [head({ size: bytes.length, ...fields }), padded(bytes)];
};
const record = (text) => bytesOf(`${utf(text).length + 2} `, utf(text), '\n');
// An `x` or `g` entry, whose records may have marks between them.
const extra = (type, ...records) => {
  const { length } = bytesOf(records);
  return [head({ type, name: 'any/thing', size: length }), records, new Uint8Array(-length & 511)];
};

function splitName(name) {
  const whole = utf(name);
  if (whole.length <= 100) return { name };
  const at = [...whole.keys()].find((index) => whole[index] === 0x2f && whole.length - index - 1 <= 100);
  if (at === undefined || at > 155) return null;
  const [prefix, rest] = [whole.slice(0, at), whole.slice(at + 1)].map((part) => new TextDecoder().decode(part));
  return { prefix, name: rest };
}

// Rules 3.11 and 3.12 for a document of files alone.
export function written(doc) {
  const records = ['title', 'author', 'created'].filter((key) => doc[key]).map((key) => record(`${key}=${doc[key]}`));
  const files = doc.blocks.map(({ name, modified, bytes }) => {
    const place = splitName(name);
    return [place ? [] : entry({ type: 'x', name: 'paperport' }, record(`path=${name}`)), entry({ ...(place ?? { name: '' }), mtime: modified }, bytes)];
  });
  return bytesOf(records.length ? entry({ type: 'g', name: 'paperport' }, records) : [], files, END);
}

const long = (letter, count) => letter.repeat(count);

point(import.meta.url, ['tar'], '[1.5, 3.2, 3.3, 3.4, 3.9, 3.10] tar: headers, records and the end are read by their own numbers, and a fault is where it stands', ({ codec, r }) => {
  const junk = [[265, long('j', 80)], [500, '\xff\xfe']];
  reads(codec, file(
    extra('g', record('created=2001-02-03'), record('title= Old & new=x '), record('author=Zoë 😀')),
    entry({ name: 'b.txt', prefix: 'deep/er', mtime: 8589934591, more: [[124, '     5 \0 \0  '], [100, 'rw-r--r--'], [108, '-000001\0'], [116, 0x80, 1, 2], ...junk] }, 'hello'),
    entry({ type: '\0', name: long('n', 100), more: [[124, new Uint8Array(12)]] }),
    extra('x', record('path=語/long'), record('mtime=000000012345678')),
    entry({ name: 'ignored', prefix: 'too', mtime: 5 }, long('z', 512)),
    END, new Uint8Array(r.int(0, 1500)),
  ), docOf(meta('Old & new=x', 'Zoë 😀', '2001-02-03'), data('deep/er/b.txt', 8589934591, 'hello'), data(long('n', 100), null), data('語/long', 12345678, long('z', 512))));

  const at = (place, fields) => [...entry({ name: 'first' }, 'some bytes'), spoiled(head(fields), place), END];
  const field = (place, ...pieces) => at(place, { more: [[place, ...pieces]] });
  breaks(codec, [
    ['the mark', 'SYNTAX', field(257, 'ustar ')],
    ['a checksum that counts its own field as spaces', 'CHECKSUM', at(148, { sum: (total) => `${octal(total + 256, 7)}\0` })],
    ['a checksum one off', 'CHECKSUM', at(148, { sum: (total) => `${octal(total + r.pick([-1, 1]), 6)}\0 ` })],
    ['letters in the checksum', 'SYNTAX', at(148, { sum: () => '00x0000\0' })],
    ['an 8 in the size', 'SYNTAX', field(124, '00000000018\0')],
    ['digits after the end of a number', 'SYNTAX', field(136, '00017 1\0\0\0\0\0')],
    ['a size in binary', 'UNSUPPORTED', field(124, 0x80, new Uint8Array(11))],
    ['a time in binary', 'UNSUPPORTED', field(136, 0xff, new Uint8Array(11).fill(0xff))],
    ['a second too late', 'RANGE', field(136, '100000000000')],
    ['a name that is not UTF-8', 'SYNTAX', field(0, 'caf\xe9')],
    ['a prefix that is not UTF-8', 'SYNTAX', field(345, 'x\xc3')],
    ['a link target that is not UTF-8', 'SYNTAX', at(157, { type: '1', more: [[157, 'x\xff']] })],
    ['something after the end', 'SYNTAX', entry({}, 'abc'), END, new Uint8Array(r.int(0, 700)), FAULT, 1, new Uint8Array(40)],
    ['a length that counts its own digits', 'SYNTAX', extra('g', record('author=B'), FAULT, '10 title=A\n'), END],
    ['a length with a zero in front', 'SYNTAX', extra('g', FAULT, '09 title=A\n'), END],
    ['a length beyond the entry', 'SYNTAX', extra('g', record('title=A'), FAULT, '90 author=B\n'), END],
    ['no equals sign', 'SYNTAX', extra('g', FAULT, record('title')), END],
    ['no key', 'SYNTAX', extra('x', FAULT, record('=a')), entry({}), END],
    ['a record that is not UTF-8', 'SYNTAX', extra('g', record('title=A'), FAULT, '10 author=\xe9\n'), END],
    ['a day there never was', 'SYNTAX', extra('g', record('title=A'), FAULT, record('created=1999-02-29')), END],
    ['a time in words', 'SYNTAX', extra('x', record('path=b'), FAULT, record('mtime=-5')), entry({}), END],
    ['a time of 16 digits', 'SYNTAX', extra('x', FAULT, record('mtime=0000000000000005')), entry({}), END],
    ['a time too late', 'RANGE', extra('x', record('path=b'), FAULT, record('mtime=8589934592')), entry({}), END],
    ['x before x', 'SYNTAX', FAULT, entry({ type: 'x' }, record('path=b')), entry({ type: 'x' }, record('mtime=1')), entry({}), END],
    ['x before g', 'SYNTAX', entry({}), FAULT, entry({ type: 'x' }, record('path=b')), entry({ type: 'g' }, record('title=b')), entry({}), END],
    ['x before the end', 'SYNTAX', entry({}), FAULT, entry({ type: 'x' }, record('path=b')), END],
  ]);
  const whole = bytesOf(entry({ type: 'g' }, record('title=A')), entry({}, r.bytes(700)), entry({ name: 'b' }), END);
  cutShort(codec, whole, [0, 1, 511, 512, 515, 1024, 1536, 1540, 2047, 2560, 3071, 3072, 3583, ...r.some(20, () => r.int(1, 3583))]);
});

point(import.meta.url, ['tar'], '[1.12, 3.1, 3.4, 3.9, 3.11, 3.12] tar: a written archive has one form, long names split at the leftmost slash that will do', ({ codec, r }) => {
  const names = [
    long('a', 100), `p/${long('a', 100)}`, `${long('é', 50)}`, `${long('a', 30)}/${long('b', 30)}/${long('c', 69)}`, `${long('é', 77)}a/${long('é', 50)}`,
    long('b', 101), `${long('é', 78)}/b`, `${long('é', 77)}a/${long('é', 50)}b`, `${long('a', 40)}/${long('語', 34)}`, `a/${long('b', 99)}/c`, `${long('😀', 30)}/${long('x', 20)}/y`,
  ];
  for (const name of names) {
    const doc = docOf(meta(), data(name, 1, 'x'));
    holds(codec, doc, written(doc), { note: name });
  }
  const empty = docOf(meta());
  holds(codec, empty, END, { note: 'nothing at all' });
  rounds((nth, note) => {
    const deep = () => r.some(r.int(1, 6), () => r.text('abcé', r.int(1, 60))).join('/').slice(0, 199).replace(/\/$/, '');
    const doc = docOf(about(r), ...r.some(r.int(0, 4), () => data(r.chance(0.5) ? deep() : fileName(r), moment(r), r.pick([noise(r, 3), r.bytes(512), r.bytes(513), '']))));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['tar'],
  '[1.6, 1.8, 1.9, 1.11, 3.5, 3.6, 3.7, 3.8] tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits',
  ({ codec, r }) => {
  const link = (name, target, mtime = null, content = '') => entry({ type: '1', name, link: target, mtime }, content);
  reads(codec, file(
    entry({ type: 'g' }, record('title=One')),
    extra('g', DROPPED, record('title=Two'), record('author=Me'), DROPPED, record('colour=red')),
    entry({ name: 'a', mtime: 1 }, 'old'),
    CHANGED, entry({ name: './b//c/', mtime: 2 }, 'bee'),
    entry({ name: 'a', mtime: 3 }, 'new'),
    CHANGED, link('copy', 'a', 4),
    CHANGED, link('again', './copy', null, 'not'),
    DROPPED, link('lost', 'later'),
    DROPPED, entry({ type: '5', name: 'dir/' }),
    DROPPED, entry({ type: 'S', name: 'odd' }, long('?', 600)),
    DROPPED, entry({ name: 'x/../a' }, 'never'),
    DROPPED, entry({ name: 'a\\b' }, 'never'),
    DROPPED, entry({ name: './/.' }),
    DROPPED, entry({ name: long('x', 100), prefix: long('y', 101) }, 'never'),
    extra('x', record('path=later'), DROPPED, record('path=two'), CHANGED, record('mtime=77.99'), DROPPED, record('size=5555555')),
    entry({ name: '../nobody', mtime: 9 }, 'L'),
    CHANGED, link('end', 'later'),
    END,
  ), docOf(meta('One', 'Me'), data('a', 1, 'old'), data('b/c', 2, 'bee'), data('a', 3, 'new'), data('copy', 4, 'new'), data('again', null, 'new'),
    data('later', 77, 'L'), data('end', null, 'L')));

  const mixed = docOf(meta('', 'Ann'), paper('body', ['gone']), data('a', null, 'A'), picture(r), data('b/c', 0, ''));
  const left = docOf(meta('', 'Ann'), mixed.blocks[1], mixed.blocks[3]);
  holds(codec, mixed, written(left), { losses: [['DROPPED', 'blocks[0]'], ['DROPPED', 'blocks[2]']], left });

  measures(codec, bytesOf(entry({ name: 'a' }, r.bytes(700)), range(0, 3).map((nth) => link(`l${nth}`, 'a')), END), { blocks: 4, units: 2800 });
  const mega = 1048576, links = (count) => bytesOf(entry({ name: 'a' }, new Uint8Array(mega)), range(1, count).map((nth) => link(`l${nth}`, 'a')), END);
  measures(codec, links(16), { blocks: 16, units: 16 * mega });
  tooMuch(codec, links(17), undefined, '17 MiB out of one');
  tooMuch(codec, bytesOf(head({ size: 8589934591 }), 'abc'), undefined, 'three bytes of eight thousand million');
});
