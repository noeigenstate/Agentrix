// Chapter 7: one table in rows of fixed length.
import { about, breaks, bytesOf, column, cutShort, data, day, docOf, file, holds, laid, le16, le32, LATIN, measures, meta, name, paper, point, range, reads, refuses,
  rounds, sheet, spoiled, table, tooMuch } from './kit.js';

const field = (name, type, width, scale = 0) => laid(32, [[0, name], [11, type], [16, width, scale]]);
const row = (...cells) => [' ', cells];
const sum = (numbers) => numbers.reduce((total, one) => total + one, 0);
// The first 32 bytes for columns of these widths.
const head = (widths, rows, { first = 3, day: [year, month, date] = [0, 0, 0], title = '', long = 33 + 32 * widths.length, wide = 1 + sum(widths), more = [] } = {}) => laid(32, [
  [0, first, year, month, date, le32(rows), le16(long), le16(wide)], [12, title], ...more]);

export function decimal(value, scale) {
  const digits = String(Math.abs(value)).padStart(scale + 1, '0'), whole = digits.length - scale;
  return `${value < 0 ? '-' : ''}${digits.slice(0, whole)}${scale ? '.' : ''}${digits.slice(whole)}`;
}
const spelled = (cell, { type, scale }) => {
  if (type === 'text') return cell ?? '';
  if (type === 'number') return cell === null ? '' : decimal(cell, scale);
  if (type === 'bool') return { true: 'Y', false: 'N', null: '?' }[cell];
  return cell?.replaceAll('-', '') ?? '        ';
};

// A document whose table already fits: rules 7.8 and 7.9 without their changes.
export function written({ created, blocks: [{ name: title, columns, rows }] }) {
  const cells = rows.map((row) => row.map((cell, index) => spelled(cell, columns[index])));
  const widths = columns.map(({ type }, index) => ({ bool: 1, date: 8 }[type] ?? Math.max(1, ...cells.map((row) => row[index].length))));
  const fields = columns.map((one, index) => field(one.name, { text: 'C', number: 'N', bool: 'L', date: 'D' }[one.type], widths[index], one.scale));
  const lines = cells.map((row, r) => [' ', row.map((cell, index) => {
    if (columns[index].type === 'text') return cell.padEnd(widths[index], rows[r][index] === null ? '\0' : ' ');
    return cell.padStart(widths[index]);
  })]);
  const date = created ? [Number(created.slice(0, 4)) - 1900, Number(created.slice(5, 7)), Number(created.slice(8))] : [0, 0, 0];
  return bytesOf(head(widths, rows.length, { day: date, title }), fields, 0x0d, lines, 0x1a);
}

// What rules 7.7 to 7.9 make of a table, and the losses.
function settle(block, path) {
  const losses = [], flat = (text) => [...text].map((letter) => (letter.codePointAt(0) > 255 ? '?' : letter)).join('');
  const change = (place, before, after) => {
    if (before !== after) losses.push(['CHANGED', `${path}.${place}`]);
    return after;
  };
  const title = change('name', block.name, flat(block.name).slice(0, 16).replace(/ +$/, '')), taken = [];
  const columns = block.columns.map((one, index) => {
    const plain = [...one.name].map((letter) => (/[A-Za-z0-9_]/.test(letter) ? letter.toUpperCase() : '_')).join('').slice(0, 10);
    const free = [plain, ...range(1, 300).map((nth) => `${plain.slice(0, 10 - `_${nth}`.length)}_${nth}`)].find((each) => !taken.includes(each));
    taken.push(free);
    return { ...one, name: change(`columns[${index}].name`, one.name, free) };
  });
  const rows = block.rows.map((row, r) => row.map((cell, c) => (typeof cell === 'string' && columns[c].type === 'text'
    ? change(`rows[${r}][${c}]`, cell, flat(cell).slice(0, 254).replace(/ +$/, '')) : cell)));
  return { block: { ...block, name: title, columns, rows }, losses };
}

point(import.meta.url, ['dbf'], '[1.5, 2.5, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6] dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else', ({ codec }) => {
  const widths = [5, 7, 1, 8], fields = [field('NAME', 'C', 5), field('a~b!', 'N', 7, 2), field('OK', 'L', 1), field('DAY', 'D', 8)];
  const columns = [column('NAME'), column('a~b!', 'number', 2), column('OK', 'bool'), column('DAY', 'date')];
  const form = { day: [199, 12, 31], title: 'caf\xe9\0 \0', more: [[28, 1, 2, 3, 4]] };
  const junk = fields.map((one, index) => { const bytes = one.slice(); bytes.fill(0xee, 18); bytes.fill(0x44, 12, 16); if (index === 2) bytes.set(bytesOf('\0zz'), 2); return bytes; });
  junk.forEach((bytes, index) => { bytes[17] = fields[index][17]; });
  reads(codec, file(head(widths, 8, form), junk, 0x0d,
    row('ab   ', '1.5    ', 'Y', '19000101'), row('\0\0\0\0\0', '     7 ', 't', '        '), row(' a\xe9\tb', '-0.00  ', 'N', '20991231'),
    row('\x85\n  .', '△*******', '?', '20240229'), row('     ', ' -12.34', 'f', '        '), row('a b c', '  0.1  ', 'T', '        '),
    row('z    ', '000012 ', 'n', '        '), row('--?--', '       ', 'y', '        '), 0x1a,
  ), docOf(meta('', '', '2099-12-31'), table('caf\xe9', columns, ['ab', 150, true, '1900-01-01'], [null, 700, true, null], [' a\xe9\tb', 0, false, '2099-12-31'],
    ['\x85\n  .', null, null, '2024-02-29'], ['', -1234, false, null], ['a b c', 10, true, null], ['z', 1200, false, null], ['--?--', null, true, null])), 'spellings');

  const good = row('ab  ', '   1.50', 'Y', '20240101'), most = [4, 7, 1, 8], four = [field('A', 'C', 4), field('B', 'N', 7, 2), field('C', 'L', 1), field('D', 'D', 8)];
  const rows = (...all) => [head(most, all.length), four, 0x0d, all, 0x1a];
  const big = (cell) => [head([19], 1), field('N', 'N', 19, 1), 0x0d, ' ▲', cell.padStart(19), 0x1a];
  const heads = (place, more) => [spoiled(head(most, 1, more), place), four, 0x0d, good, 0x1a];
  const second = (bad, place, wide = bad[16]) => [head([4, wide], 1), field('A', 'C', 4), spoiled(bad, place), 0x0d, ' ab  ', ' '.repeat(wide), 0x1a];
  breaks(codec, [
    ['another first byte', 'UNSUPPORTED', heads(0, { first: 0x83 })],
    ['a day there never was', 'SYNTAX', heads(1, { day: [123, 2, 29] })],
    ['a year after 2099', 'SYNTAX', heads(1, { day: [200, 1, 1] })],
    ['a table name with a control byte', 'SYNTAX', heads(12, { title: 'a\x02' })],
    ['a head longer than its columns', 'SYNTAX', heads(8, { long: 161 + 32 })],
    ['rows longer than their columns', 'SYNTAX', heads(10, { wide: 22 })],
    ['a space in a column name', 'SYNTAX', second(field('A B', 'C', 3), 0)],
    ['a column name of eleven', 'SYNTAX', second(field('ABCDEFGHIJK', 'C', 3), 0)],
    ['two columns of one name', 'SYNTAX', second(field('A', 'C', 3), 0)],
    ['a text of no width', 'SYNTAX', second(field('B', 'C', 0), 16)],
    ['a text of 255', 'SYNTAX', second(field('B', 'C', 255), 16)],
    ['a number of 20', 'SYNTAX', second(field('B', 'N', 20), 16)],
    ['a bool of two', 'SYNTAX', second(field('B', 'L', 2), 16)],
    ['a day of ten', 'SYNTAX', second(field('B', 'D', 10), 16)],
    ['seven decimals', 'RANGE', second(field('B', 'N', 9, 7), 17)],
    ['columns of unknown types only', 'UNSUPPORTED', spoiled(bytesOf(head([10], 1), field('M', 'M', 10)), 32), 0x0d, ' '.repeat(11), 0x1a],
    ['a row neither there nor deleted', 'SYNTAX', rows(good, ['▲+', good.slice(1)])],
    ['a text with a control byte', 'SYNTAX', rows(good, row('▲a\x01  ', '   1.50', 'Y', '20240101'))],
    ['a text that is zero bytes in part', 'SYNTAX', rows(row('▲ab\0\0', '   1.50', 'Y', '20240101'))],
    ['three decimals of two', 'SYNTAX', rows(row('ab  ', '▲  1.505', 'Y', '20240101'))],
    ['no digit before the point', 'SYNTAX', rows(row('ab  ', '▲    .50', 'Y', '20240101'))],
    ['a plus sign', 'SYNTAX', rows(row('ab  ', '▲  +1.50', 'Y', '20240101'))],
    ['stars in part', 'SYNTAX', rows(row('ab  ', '▲   **1*', 'Y', '20240101'))],
    ['a bool that is a space', 'SYNTAX', rows(row('ab  ', '   1.50', '▲ ', '20240101'))],
    ['a day with dashes', 'SYNTAX', rows(row('ab  ', '   1.50', 'Y', '▲2024-1-1'))],
    ['a day there never was in a cell', 'SYNTAX', rows(good, row('ab  ', '   1.50', 'Y', '▲20230229'))],
    ['a number that is not safe', 'RANGE', big('900719925474099.2')],
    ['a number made unsafe by its scale', 'RANGE', big('-900719925474100')],
    ['another byte at the end', 'SYNTAX', rows(good).slice(0, -1), '▲', 0x1b],
    ['a byte after the end', 'SYNTAX', rows(good), '▲', 0x1a],
  ]);
  reads(codec, file(big('-900719925474099.1')), docOf(meta(), table('', [column('N', 'number', 1)], [-Number.MAX_SAFE_INTEGER])), 'the last safe number');
  const whole = bytesOf(rows(good, good));
  reads(codec, whole.slice(0, -1), docOf(meta(), table('', [column('A'), column('B', 'number', 2), column('C', 'bool'), column('D', 'date')], ...Array(2).fill(['ab', 150, true, '2024-01-01']))),
    'no end byte');
  cutShort(codec, whole, range(0, whole.length - 1));
});

point(import.meta.url, ['dbf'], '[1.12, 2.2, 2.5, 7.1, 7.2, 7.4, 7.6, 7.9] dbf: a table that fits is written in columns just wide enough and comes back whole', ({ codec, r }) => {
  const edge = Number.MAX_SAFE_INTEGER, all = ['text', 'number', 'bool', 'date'].map((type, index) => column(`C${index}`, type));
  for (const [note, block] of [
    ['no rows', table('T', all)], ['nothing but null', table('', all, [null, null, null, null])], ['empty and null', table('a'.repeat(16), [column('_')], [''], [null], ['x'.repeat(254)])],
    ['largest numbers', table('N', range(0, 7).map((scale) => column(`N${scale}`, 'number', scale)), Array(7).fill(edge), Array(7).fill(-edge), Array(7).fill(-5), Array(7).fill(0))],
    ['255 columns', table('W', range(0, 255).map((nth) => column(`C${nth}`)), range(0, 255).map((nth) => `${nth}`))],
  ]) holds(codec, docOf(meta('', '', '1900-01-01'), block), written(docOf(meta('', '', '1900-01-01'), block)), { note });
  rounds((nth, note) => {
    const doc = docOf(meta('', '', r.chance(0.7) ? day(r) : null), sheet(r, { letters: `${LATIN}\u0085\n\t`, names: (index) => `${r.text('ABZ09_', r.int(1, 8))}${index}` }));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['dbf'], '[1.7, 1.8, 1.11, 7.3, 7.5, 7.7, 7.8, 7.9] dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory', ({ codec, r }) => {
  const four = [field('A', 'C', 2), field('MEMO', 'M', 10), field('B', 'N', 3), field('GENERAL', 'G', 1)], columns = [column('A'), column('B', 'number')];
  const top = [head([2, 10, 3, 1], 4), four[0], '▼', four[1], four[2], '▼', four[3], 0x0d];
  reads(codec, file(top, row('a ', range(0, 10), '  1', 0xff), '▼*', range(0, 16), row('b ', '#'.repeat(10), '△***', '#'), row('\0\0', '#'.repeat(10), '   ', '#'), 0x1a),
    docOf(meta(), table('', columns, ['a', 1], ['b', null], [null, null])), 'unknown columns, a deleted row and an overflow');

  const wild = table('Zoë’s 語 table, the 2nd', ['Prix net', 'prix-net', 'PRIX_NET', 'a very long name', 'A VERY LONG', 'a very long 3', '價😀', 'OK_1', 'Ok', 'ok'].map((each) => column(each)),
    ['😀a', `${'x'.repeat(253)} y`, 'end ', '   ', null, '', 'é', 'x'.repeat(255), '\n', '€ ']);
  const left = table('Zoë?s ? table, t', ['PRIX_NET', 'PRIX_NET_1', 'PRIX_NET_2', 'A_VERY_LON', 'A_VERY_L_1', 'A_VERY_L_2', '__', 'OK_1', 'OK', 'OK_2'].map((each) => column(each)),
    ['?a', 'x'.repeat(253), 'end', '', null, '', 'é', 'x'.repeat(254), '\n', '?']);
  const named = range(0, 10).filter((index) => index !== 7).map((index) => ['CHANGED', `blocks[1].columns[${index}].name`]);
  const changed = [0, 1, 2, 3, 7, 9].map((index) => ['CHANGED', `blocks[1].rows[0][${index}]`]);
  holds(codec, docOf(meta('T', 'A', '2000-02-29'), paper('body', ['x']), wild, sheet(r), data('a', null)), written(docOf(meta('', '', '2000-02-29'), left)), {
    losses: [['DROPPED', 'title'], ['DROPPED', 'author'], ['DROPPED', 'blocks[0]'], ['CHANGED', 'blocks[1].name'], ...named, ...changed, ['DROPPED', 'blocks[2]'], ['DROPPED', 'blocks[3]']],
    left: docOf(meta('', '', '2000-02-29'), left), note: 'by hand',
  });
  rounds((nth, note) => {
    const spare = r.some(8, (index) => name(r, 'abAB_ é語', 13) + (r.chance(0.5) ? index : '')), names = spare.filter((each, index) => spare.indexOf(each) === index);
    const block = sheet(r, { names: (index) => names[index] ?? `n${index}`, longest: 300, title: name(r, undefined, 20) }), { block: kept, losses } = settle(block, 'blocks[0]');
    holds(codec, docOf(meta(), block), written(docOf(meta(), kept)), { losses, left: docOf(meta(), kept), note });
  });
  refuses(() => codec.write(docOf(about(r), data('a', null))), 'EMPTY', null, 'nothing that fits');

  const block = table('', [column('A'), column('B'), column('C')], ...range(0, 7).map(() => ['x', null, 'y']));
  measures(codec, written(docOf(meta(), block)), { blocks: 1, units: 21 });
  tooMuch(codec, bytesOf(head([1], 0xffffffff), field('A', 'C', 1), 0x0d, ' x'), undefined, 'four thousand million rows in 67 bytes');
});
