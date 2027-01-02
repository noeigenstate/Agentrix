// Chapter 8: one table as records of text.
import { about, breaks, bytesOf, column, cutShort, data, docOf, file, holds, measures, meta, name, paper, point, range, reads, refuses, rounds, sheet, sound,
  table, tooMuch, WILD } from './kit.js';
import { decimal } from './dbf.js';

const lines = (...all) => all.flat(Infinity).map((line) => `${line}\r\n`).join('');
// Rule 8.13.
const quoted = (text) => `"${[...text].map((letter) => {
  if (letter === '"' || letter === ';') return letter + letter;
  return letter >= ' ' && letter <= '~' ? letter : `\x1b${letter.codePointAt(0).toString(16).toUpperCase()}.`;
}).join('')}"`;
const dayNumber = (date) => (Date.parse(date) - Date.parse('1900-01-01')) / 86400000 + 1;
const CELLS = { text: quoted, number: decimal, bool: (cell) => (cell ? 'TRUE' : 'FALSE'), date: dayNumber };

// Rule 8.12.
export function written({ title, author, created, blocks: [{ name: called, columns, rows }] }) {
  const cells = [columns.map((one) => quoted(one.name)), ...rows.map((row) => row.map((cell, x) => (cell === null ? null : CELLS[columns[x].type](cell, columns[x].scale))))];
  const filled = cells.map((row, y) => row.flatMap((cell, x) => (cell === null ? [] : [`;X${x + 1};K${cell}`])).map((place, nth) => `C${nth ? '' : `;Y${y + 1}`}${place}`));
  return bytesOf(lines(
    `ID;Ppaperport${title && `;N${quoted(title)}`}${author && `;A${quoted(author)}`}${created ? `;D${created}` : ''}`,
    `B;Y${rows.length + 1};X${columns.length}${called && `;N${quoted(called)}`}`,
    columns.map(({ type, scale }, x) => `F;X${x + 1};F${{ text: 'T', number: `N${scale}`, bool: 'B', date: 'D' }[type]}`), filled, 'E'));
}

const names = ['C;X1;Y1;K"A"', 'C;X2;K"B"'];

point(import.meta.url, ['slk'],
  '[1.5, 2.5, 8.1, 8.2, 8.3, 8.5, 8.6, 8.7, 8.8, 8.9, 8.11] slk: fields are taken apart first and then read by their column, and a fault is at its field',
  ({ codec, r }) => {
  reads(codec, file(
    'ID\n\r\nB;X\x1b35.;N"st;;ock ""\x1b1F600.""";Y000000006\r\n', 'F;X2;FN3\nF;FN2;X2\nF;FB;X3\nF;X4;FD\nF;X5;FD\n',
    'C;K"ITE;;M"\nC;X3;K"SOLD"\nC;X2;K"wrong"\nC;K"PRI\x1b43.E"\nC;X4;K"DAY"\nC;X5;K"NO"\n\n',
    'C;X1;Y2\nC;K"a\x1b3B.;;b\x1b0000E9.\x1b9.\x1bA. "\nC;X2;K12\nC;X3;KTRUE\nC;X4;K60\nC;Y3;K73049\nC;X1;K""\nC;K"""";Y4;X1\nC;X2;K-\x1b30..5\nC;X3;KFALSE\nC;X2;Y5;K-0.00\n',
    'C;Y4;X4;K1\nC;X4;K59\n', 'C;Y6;X1;K\x1b22.T\x1b22.\nC;X2;K0007.1\n', 'E\n\r\n\n',
  ), docOf(meta(), table('st;ock "😀"', [column('ITE;M'), column('PRICE', 'number', 2), column('SOLD', 'bool'), column('DAY', 'date'), column('NO', 'date')],
    ['a;;bé\t\n ', 1200, true, '1900-03-01', null], ['', null, null, '2099-12-31', null], ['"', -50, false, '1900-02-28', null], [null, 0, null, null, null], ['T', 710, null, null, null])));

  const top = ['ID;Px', 'B;Y3;X2', 'F;X2;FN1'], all = (...more) => lines(top, names, more, 'E');
  const typed = (type, value) => lines('ID', 'B;Y2;X1', `F;X1;F${type}`, 'C;K"A"', `C;Y2;▲K${value}`, 'E');
  breaks(codec, [
    ['no ID', 'SYNTAX', '▲', lines(top.slice(1), names, 'E')],
    ['a day there never was', 'SYNTAX', lines('ID;N"T";▲D1999-02-30', top.slice(1), names, 'E')],
    ['a title without quotes', 'SYNTAX', lines('ID;▲NTitle', top.slice(1), names, 'E')],
    ['a small letter', 'SYNTAX', all('C;X2;▲y2;K1')],
    ['a field without a letter', 'SYNTAX', all('C;X2;Y2;K1▲;')],
    ['nothing between two semicolons', 'SYNTAX', all('C▲;;X2;Y2;K1')],
    ['an escape without its point', 'SYNTAX', all('C;X1;Y2;K"a▲\x1b41"')],
    ['an escape of seven digits', 'SYNTAX', all('C;X1;Y2;K"a▲\x1b0000041."')],
    ['half a pair', 'SYNTAX', all('C;X1;Y2;K"▲\x1bDE00."')],
    ['a character past the last', 'SYNTAX', all('C;X1;Y2;K"▲\x1b110000."')],
    ['a byte past 7E', 'SYNTAX', all('C;X1;Y2;K"caf▲\xe9"')],
    ['a tab', 'SYNTAX', all('C;X1;Y2;K"a▲\tb"')],
    ['a quote in the text', 'SYNTAX', all('C;X1;Y2;▲K"a"b"')],
    ['a quote in the text, escaped', 'SYNTAX', all('C;X1;Y2;▲K"a\x1b22.b"')],
    ['a text that is not closed', 'SYNTAX', all('C;X1;Y2;▲K"ab')],
    ['B without rows', 'SYNTAX', lines(top[0], '▲B;X1', 'C;K"A"', 'E')],
    ['a second B', 'SYNTAX', lines(top, '▲B;Y3;X2', names, 'E')],
    ['256 columns', 'RANGE', lines(top[0], 'B;Y1;▲X256', 'C;K"A"', 'E')],
    ['no rows at all', 'RANGE', lines(top[0], 'B;▲Y0;X1', 'C;K"A"', 'E')],
    ['ten digits', 'SYNTAX', lines(top[0], 'B;▲Y0000000002;X1', 'C;K"A"', 'E')],
    ['a table name that is none', 'SYNTAX', lines(top[0], 'B;Y1;X1;▲N"a\x1bA.b"', 'C;K"A"', 'E')],
    ['F before B', 'SYNTAX', lines(top[0], '▲F;X1;FT', 'B;Y1;X1', 'C;K"A"', 'E')],
    ['F after C', 'SYNTAX', all('▲F;X1;FT')],
    ['F without a column', 'SYNTAX', lines(top, '▲F;FT', names, 'E')],
    ['seven decimals', 'SYNTAX', lines(top, 'F;X1;▲FN7', names, 'E')],
    ['F for a third column', 'RANGE', lines(top, 'F;▲X3;FT', names, 'E')],
    ['C before B', 'SYNTAX', lines(top[0], '▲C;K"A"', 'B;Y1;X1', 'E')],
    ['a row too many', 'RANGE', all('C;▲Y4;X1')],
    ['column nought', 'RANGE', all('C;Y2;▲X0;K1')],
    ['two columns of one name', 'SYNTAX', lines(top, names[0], 'C;X2;▲K"A"', 'E')],
    ['a column name that is none', 'SYNTAX', lines(top, names[0], 'C;X2;▲K""', 'E')],
    ['a column name without quotes', 'SYNTAX', lines(top, names[0], 'C;X2;▲K12', 'E')],
    ['a column without a name', 'SYNTAX', lines(top[0], '▲B;Y3;X2', names[1], 'E')],
    ['a text without quotes', 'SYNTAX', typed('T', 'abc')],
    ['a number too fine', 'SYNTAX', typed('N2', '1.005')],
    ['a number with an exponent', 'SYNTAX', typed('N2', '1E3')],
    ['a number that is not safe', 'RANGE', typed('N6', '9007199254.740992')],
    ['a bool in small letters', 'SYNTAX', typed('B', 'true')],
    ['day nought', 'RANGE', typed('D', '0')],
    ['the day after 2099', 'RANGE', typed('D', '73050')],
    ['a day as a date', 'SYNTAX', typed('D', '2000-01-01')],
    ['a line after E', 'SYNTAX', all(), '\r\n▲E\r\n'],
    ['no B', 'SYNTAX', lines('ID', '▲E')],
  ]);
  const text = lines(top, names, 'C;X1;Y2;K"T"', 'C;X2;K5'), whole = bytesOf(text, 'E');
  reads(codec, whole, docOf(meta(), table('', [column('A'), column('B', 'number', 1)], ['T', 50], [null, null])), 'no line end after E');
  const open = bytesOf(lines(top, names), 'C;X1;Y2;K"ab\x1b41.c');
  cutShort(codec, open, range(open.length - 7, open.length + 1));
  // After whole lines and just before the ends of lines.
  cutShort(codec, whole, [0, ...[...text.matchAll(/\r\n/g)].flatMap(({ index }) => [index, index + 2])]);
});

point(import.meta.url, ['slk'], '[1.12, 2.2, 8.9, 8.12, 8.13] slk: every table, title and text there can be is written in one way and loses nothing', ({ codec, r }) => {
  const all = [column('T'), column('N', 'number', 6), column('B', 'bool'), column('D', 'date')], edge = Number.MAX_SAFE_INTEGER;
  for (const [note, doc] of [
    ['rows of null', docOf(meta(';;', '"";', '2099-12-31'),
      table('', all, [null, null, null, null], [null, -1, null, null], [null, null, null, null], ['', edge, false, '1900-02-28'], [null, null, null, '1900-03-01']))],
    ['every character', docOf(meta(), table('€;"', [column('\u0085\u00a0";')], ['\n\t ~\u0080😀\u{10ffff}"";;'], [range(32, 127).map((code) => String.fromCharCode(code)).join('')], ['. ']))],
    ['no rows', docOf(meta('T'), table('"', all))],
    ['255 columns', docOf(meta(), table('W', range(0, 255).map((nth) => column(`C${nth}`, 'date')), Array(255).fill('1999-12-31')))],
  ]) holds(codec, doc, written(doc), { note });
  rounds((nth, note) => {
    const doc = docOf(about(r), sheet(r, { names: (index) => `${name(r, WILD, 20)}${index}` }));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['slk'], '[1.7, 1.8, 1.9, 1.11, 8.4, 8.6, 8.10] slk: unknown records and fields are told where they stand, and a table is measured by its B', ({ codec, r }) => {
  reads(codec, file(
    'ID;N" T ";PX;▼N"U";▼Zx;▼A"\x1b7.;;";▼E\r\n', '▼O;L;\xff\x01y;;\n', 'B;▼D0 0;X2;Y3\n', '▼P;PGeneral\n▼P\n', 'F;▼S1;X2;FN0;▼D0\n', '▼NN;Nx\n',
    `${names.join('\n')}\n`, 'C;X2;Y2;▼ERC[-1]*2;K14\n', 'C;Y3;▼S\n', '▼Ex\n▼ c;X0\n', 'C;X1;K"z"\n', 'E\n',
  ), docOf(meta('T'), table('', [column('A'), column('B', 'number')], [null, 14], ['z', null])));

  const mixed = docOf(about(r), sound(1, 1, 8, []), sheet(r), paper('body'), sheet(r)), left = { ...mixed, blocks: [mixed.blocks[1]] };
  holds(codec, mixed, written(left), { losses: [0, 2, 3].map((index) => ['DROPPED', `blocks[${index}]`]), left });
  refuses(() => codec.write(docOf(meta('T'))), 'EMPTY', null, 'no blocks');
  refuses(() => codec.write(docOf(meta(), data('a', 1)), {}), 'EMPTY', null, 'nothing that fits');

  const claim = (rows, columns) => bytesOf(lines('ID;P', `B;Y${rows + 1};X${columns}`, range(1, columns + 1).map((x) => `C;X${x};K"${x}"`), 'E'));
  measures(codec, claim(90, 7), { blocks: 1, units: 630 });
  reads(codec, claim(3, 2), docOf(meta(), table('', [column('1'), column('2')], ...Array(3).fill([null, null]))), 'rows that only B knows of');
  tooMuch(codec, claim(999999998, 1), undefined, 'a thousand million rows in 40 bytes');
  tooMuch(codec, claim(16777217, 1), undefined, 'one row too many');
});
