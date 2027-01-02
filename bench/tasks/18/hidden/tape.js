// Chapter 9: tables on a tape of records, in EBCDIC.
import { about, be32, breaks, bytesOf, column, cutShort, docOf, file, holds, measures, meta, name, paper, picture, point, range, reads, rounds, sheet, spoiled,
  table, tooMuch } from './kit.js';

const CODE = new Map(Object.entries({
  0x40: ' ', 0x4b: '.<(+|&', 0x5a: '!$*);^-/', 0x6b: ',%_>?', 0x79: '`:#@\'="', 0x81: 'abcdefghi', 0x91: 'jklmnopqr', 0xa1: '~stuvwxyz', 0xad: '[', 0xbd: ']',
  0xc0: '{ABCDEFGHI', 0xd0: '}JKLMNOPQR', 0xe0: '\\', 0xe2: 'STUVWXYZ', 0xf0: '0123456789',
}).flatMap(([from, letters]) => [...letters].map((letter, index) => [letter, Number(from) + index])));
const ebcdic = (text) => Uint8Array.from(text, (letter) => CODE.get(letter));

const rec = (...pieces) => {
  const { length } = bytesOf(pieces);
  return [be32(length), pieces, length % 2 ? 0 : [], be32(length)];
};
const MARK = new Uint8Array(4);
// 80 bytes: the kind, then texts or bytes at their places.
const label = (kind, ...places) => {
  const bytes = new Uint8Array(80).fill(0x40);
  for (const [at, piece] of [[0, kind], ...places]) bytes.set(typeof piece === 'string' ? ebcdic(piece) : piece, at);
  return bytes;
};
const wide = (value, width) => String(value).padStart(width, '0');
const volume = (title = '', author = '', date = '') => label('VOL1', [4, title], [34, author], [64, date]);
const head = (title, columns, rows) => label('HDR1', [4, title], [34, wide(columns, 3)], [37, wide(rows, 8)]);
const field = (title, type, width, scale = 0) => label('FLD1', [4, title], [34, type], [35, wide(width, 3)], [38, `${scale}`]);

const packed = (value, width, sign = value < 0 ? 'd' : 'c') => new Uint8Array(Buffer.from(sign + wide(Math.abs(value), width * 2 - 1), 'hex'));
const TYPES = { text: 'C', number: 'P', bool: 'L', date: 'D' };

// Tables that already fit: rules 9.10 and 9.11 without their changes.
export function written({ title, author, created, blocks }) {
  const tables = blocks.map(({ name: called, columns, rows }) => {
    const widths = columns.map(({ type }, x) => {
      const longest = Math.max(1, ...rows.map((row) => (row[x] === null ? 0 : String(type === 'number' ? Math.abs(row[x]) : row[x]).length)));
      return { text: longest, number: Math.ceil((longest + 1) / 2), bool: 1, date: 8 }[type];
    });
    const lines = rows.map((row) => bytesOf(row.map((cell, x) => {
      if (cell === null) return new Uint8Array(widths[x]);
      if (columns[x].type === 'number') return packed(cell, widths[x]);
      if (columns[x].type === 'bool') return ebcdic(cell ? '1' : '0');
      return ebcdic(columns[x].type === 'date' ? cell.replaceAll('-', '') : cell.padEnd(widths[x]));
    })));
    const each = Math.max(1, Math.floor(4096 / widths.reduce((sum, width) => sum + width)));
    return [rec(head(called, columns.length, rows.length)), columns.map((one, x) => rec(field(one.name, TYPES[one.type], widths[x], one.scale))), MARK,
      range(0, rows.length, each).map((at) => rec(lines.slice(at, at + each))), MARK];
  });
  return bytesOf(rec(volume(title, author, created?.replaceAll('-', '') ?? '')), tables, MARK);
}

const plain = (text) => [...text].map((letter) => (CODE.has(letter) ? letter : '?')).join('');
// What rule 9.10 makes of a document of tables, and the losses.
function settle(doc) {
  const losses = [];
  const change = (place, before, longest) => {
    const after = plain(before).slice(0, longest).replace(/ +$/, '');
    if (before !== after) losses.push(['CHANGED', place]);
    return after;
  };
  const words = { title: change('title', doc.title, 30), author: change('author', doc.author, 30) };
  const blocks = doc.blocks.map((block, index) => {
    const path = `blocks[${index}]`, title = change(`${path}.name`, block.name, 30), taken = [];
    const columns = block.columns.map((one, x) => {
      const short = plain(one.name).slice(0, 30).replace(/ +$/, '');
      const free = [short, ...range(2, 300).map((nth) => `${short.slice(0, 30 - `#${nth}`.length)}#${nth}`)].find((each) => !taken.includes(each));
      taken.push(free);
      if (free !== one.name) losses.push(['CHANGED', `${path}.columns[${x}].name`]);
      return { ...one, name: free };
    });
    const rows = block.rows.map((row, r) => row.map((cell, c) => (typeof cell === 'string' && columns[c].type === 'text' ? change(`${path}.rows[${r}][${c}]`, cell, 120) : cell)));
    return { ...block, name: title, columns, rows };
  });
  return { doc: { ...doc, ...words, blocks }, losses };
}

const PAIR = [column('A'), column('B', 'number', 2)], pair = (text, value, sign) => [ebcdic(text), packed(value, 3, sign)];
const fields = [rec(field('A', 'C', 4)), rec(field('B', 'P', 3, 2))];

point(import.meta.url, ['tape'],
  '[1.5, 9.1, 9.2, 9.3, 9.5, 9.6, 9.7, 9.8, 9.9] tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits',
  ({ codec, r }) => {
  const every = [...CODE.keys()].join(''), columns = [column('ALL'), column('N', 'number', 1), column('OK', 'bool'), column('DAY', 'date'), column('BIG', 'number')];
  const line = (...cells) => [cells[0] === null ? new Uint8Array(95) : ebcdic(cells[0].padEnd(95)), cells.slice(1)], none = (width) => new Uint8Array(width), big = Number.MAX_SAFE_INTEGER;
  reads(codec, file(rec(volume('Tape one', '{me}', '20240229')), rec(head('first', 5, 6)), rec(field('ALL', 'C', 95, '9')), rec(field('N', 'P', 2, 1)), rec(field('OK', 'L', 1)),
    rec(field('DAY', 'D', 8)), rec(field('BIG', 'P', 9)), MARK,
    rec(line(every, packed(5, 2, 'a'), ebcdic('1'), ebcdic('19000101'), packed(big, 9, 'f')), line(null, packed(0, 2, 'd'), ebcdic('0'), none(8), packed(big, 9, 'b'))),
    rec(line('', none(2), none(1), ebcdic('20991231'), none(9))), rec(line(' x', packed(999, 2, 'e'), none(1), none(8), packed(0, 9)), line('', packed(1, 2, 'b'), none(1), none(8), packed(0, 9)),
      line('', packed(1, 2, 'd'), none(1), none(8), packed(0, 9))), MARK,
    rec(head('', 2, 0)), fields, MARK, MARK, MARK,
  ), docOf(meta('Tape one', '{me}', '2024-02-29'), table('first', columns, [every.trimEnd(), 5, true, '1900-01-01', big], [null, 0, false, null, -big], ['', null, null, '2099-12-31', null],
    [' x', 999, null, null, 0], ['', -1, null, null, 0], ['', -1, null, null, 0]), table('', PAIR)));

  const start = rec(volume()), row = pair('ab  ', 150), one = (...records) => [start, rec(head('t', 2, records.length)), fields, MARK, records, MARK, MARK];
  const labels = (...records) => [start, records, MARK, rec(row), MARK, MARK];
  const second = (bad, place) => labels(rec(head('t', 2, 1)), fields[0], rec(spoiled(bad, place)));
  const broken = rec(row);
  breaks(codec, [
    ['two lengths that differ', 'SYNTAX', one([...broken.slice(0, -1), '▲', be32(8)])],
    ['a record too long', 'RANGE', start, rec(head('t', 2, 4681)), fields, MARK, '▲', rec(Array(4681).fill(row)), MARK, MARK],
    ['no volume', 'SYNTAX', '▲', rec(head('t', 2, 0)), fields, MARK, MARK, MARK],
    ['a volume label of 79', 'SYNTAX', '▲', rec(volume().slice(1)), MARK],
    ['a day there never was', 'SYNTAX', rec(spoiled(volume('', '', '20230229'), 64)), MARK],
    ['a second volume', 'SYNTAX', start, '▲', start, MARK],
    ['a field without its head', 'SYNTAX', start, '▲', fields, MARK, MARK, MARK],
    ['a label of 82', 'SYNTAX', start, '▲', rec(head('t', 2, 0), 0x40, 0x40), fields, MARK, MARK, MARK],
    ['a mark before the last field', 'SYNTAX', start, rec(head('t', 2, 1)), fields[0], '▲', MARK, rec(row), MARK, MARK],
    ['another label among the fields', 'SYNTAX', labels(rec(head('t', 2, 1)), fields[0], '▲', rec(label('UHL1')), fields[1])],
    ['a field too many', 'SYNTAX', labels(rec(head('t', 2, 1)), fields, '▲', rec(field('C', 'C', 1)))],
    ['no columns', 'RANGE', labels(rec(spoiled(head('t', 0, 1), 34)))],
    ['a number of rows with a space', 'SYNTAX', labels(rec(spoiled(label('HDR1', [34, '002'], [37, '       1']), 37)), fields)],
    ['a letter that is none', 'SYNTAX', labels(rec(spoiled(label('HDR1', [4, Uint8Array.of(0x81, 0x4a)], [34, '00200000001']), 5)), fields)],
    ['two columns of one name', 'SYNTAX', second(field('A', 'P', 3, 2), 4)],
    ['a column without a name', 'SYNTAX', second(field('', 'P', 3, 2), 4)],
    ['an unknown type', 'UNSUPPORTED', second(field('B', 'X', 3, 2), 34)],
    ['a number of ten bytes', 'SYNTAX', second(field('B', 'P', 10), 35)],
    ['a text of 121', 'SYNTAX', second(field('B', 'C', 121), 35)],
    ['a day of six', 'SYNTAX', second(field('B', 'D', 6), 35)],
    ['seven decimals', 'RANGE', second(field('B', 'P', 3, 7), 38)],
    ['a record of a row and a half', 'SYNTAX', one(rec(row), ['▲', rec(row, row.slice(0, 1))])],
    ['a row too many', 'SYNTAX', start, rec(head('t', 2, 2)), fields, MARK, rec(row), '▲', rec(row, row), MARK, MARK],
    ['a row too few', 'SYNTAX', start, rec(head('t', 2, 3)), fields, MARK, rec(row, row), '▲', MARK, MARK],
    ['a zero byte in a text', 'SYNTAX', one(rec(ebcdic('ab'), '▲', 0, 0x40, packed(1, 3)))],
    ['the sign at the end', 'SYNTAX', one(rec(ebcdic('ab  '), '▲', 0x00, 0x15, 0x0c))],
    ['a digit that is none', 'SYNTAX', one(rec(row), rec(ebcdic('ab  '), '▲', 0xc0, 0x1a, 0x00))],
    ['a bool that is a letter', 'SYNTAX', start, rec(head('t', 1, 1)), rec(field('A', 'L', 1)), MARK, rec('▲', ebcdic('Y')), MARK, MARK],
    ['a day in words', 'SYNTAX', start, rec(head('t', 1, 1)), rec(field('A', 'D', 8)), MARK, rec('▲', ebcdic('20230931')), MARK, MARK],
    ['a number that is not safe', 'RANGE', start, rec(head('t', 1, 1)), rec(field('A', 'P', 9)), MARK, rec('▲', packed(2 ** 53, 9)), MARK, MARK],
    ['something after the last mark', 'SYNTAX', one(rec(row)), '▲', MARK],
  ]);
  const whole = bytesOf(one(rec(row), rec(pair('abc ', -7))));
  cutShort(codec, whole, [...range(0, 100), ...range(100, whole.length, r.int(1, 3)), whole.length - 1]);
});

point(import.meta.url, ['tape'], '[1.12, 2.2, 9.1, 9.2, 9.6, 9.9, 9.11] tape: written tables pack their numbers and fill their records up to 4096 bytes', ({ codec, r }) => {
  const all = ['text', 'number', 'bool', 'date'].map((type, index) => column(`C${index}`, type)), edge = Number.MAX_SAFE_INTEGER, long = (count) => 'y'.repeat(count);
  const filled = (columns, width, rows) => table('F', range(0, columns).map((nth) => column(`C${nth}`)), ...range(0, rows).map(() => Array(columns).fill(long(width))));
  for (const [note, ...blocks] of [
    ['no tables'], ['null, empty and nothing', table('', all, [null, null, null, null], ['', 0, false, '1900-01-01']), table('T', all)],
    ['numbers of every length', table('N', [column('L', 'number', 6)], ...range(0, 16).map((digits) => [10 ** digits])),
      ...[1, 12, 123, -1234, edge].map((value) => table('N', [column('V', 'number')], [value], [null]))],
    ['rows that fill a record', filled(1, 64, 130), filled(1, 65, 130), filled(34, 120, 3), filled(35, 120, 3), filled(255, 120, 2)],
  ]) holds(codec, docOf(meta('T', 'A'), ...blocks), written(docOf(meta('T', 'A'), ...blocks)), { note });
  const letters = [...CODE.keys()].join('');
  rounds((nth, note) => {
    const doc = docOf(about(r, letters), ...r.some(r.int(0, 3), () => sheet(r, { letters })));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['tape'], '[1.6, 1.8, 1.9, 1.11, 9.4, 9.5, 9.10] tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand', ({ codec, r }) => {
  reads(codec, file(rec(volume('  Two words', '')), '▼', rec(label('UVL1', [4, Uint8Array.of(0xff, 0)])), '▼', rec(label('HDR2')), rec(head('t', 2, 1)), fields, MARK, rec(pair('ab  ', 150)), MARK,
    '▼', rec(label('EOF1')), rec(head('u', 2, 0)), fields, MARK, MARK, '▼', rec(label('    ')), MARK),
  docOf(meta('Two words'), table('t', PAIR, ['ab', 150]), table('u', PAIR)));

  const line = 'twenty-nine letters and more:', names = [`${line}1`, `${line}1 and on`, `${line}1 and off`, 'é', '語', '😀', '?#2', 'a b'];
  const wild = table(`${line} 1`, names.map((each) => column(each)), ['é€😀', 'x'.repeat(121), `${'x'.repeat(119)} y`, ' ', '\n\t', null, '', 'ok']);
  const left = table(line, [`${line}1`, `${line.slice(0, 28)}#2`, `${line.slice(0, 28)}#3`, '?', '?#2', '?#3', '?#2#2', 'a b'].map((each) => column(each)),
    ['???', 'x'.repeat(120), 'x'.repeat(119), '', '??', null, '', 'ok']);
  const doc = docOf(meta(`${line}é`, `${line}   and`, '1950-01-01'), paper('body'), wild, picture(r)), kept = docOf(meta(`${line}?`, line, '1950-01-01'), left);
  holds(codec, doc, written(kept), { left: kept, note: 'by hand', losses: [['CHANGED', 'title'], ['CHANGED', 'author'], ['DROPPED', 'blocks[0]'], ['CHANGED', 'blocks[1].name'],
    ...range(1, 7).map((index) => ['CHANGED', `blocks[1].columns[${index}].name`]), ...range(0, 5).map((index) => ['CHANGED', `blocks[1].rows[0][${index}]`]), ['DROPPED', 'blocks[2]']] });
  rounds((nth, note) => {
    const spare = r.some(8, () => name(r, 'abé語?', r.pick([3, 40]))), names = spare.filter((each, index) => spare.indexOf(each) === index);
    const wilder = docOf({ ...about(r), title: name(r, undefined, 50) }, ...r.some(2, () => sheet(r, { names: (index) => names[index] ?? `n${index}`, longest: 150, title: name(r, undefined, 45) })));
    const { doc: fits, losses } = settle(wilder);
    holds(codec, wilder, written(fits), { losses, left: fits, note });
  });

  const many = (rows) => table('m', [column('A', 'bool'), column('B', 'bool')], ...range(0, rows).map(() => [true, null]));
  measures(codec, written(docOf(meta(), many(3), many(5000), many(2))), { blocks: 3, units: 10010 });
  tooMuch(codec, bytesOf(rec(volume()), rec(head('t', 2, 99999999)), fields, MARK, MARK, MARK), undefined, 'a hundred million rows and none there');
});
