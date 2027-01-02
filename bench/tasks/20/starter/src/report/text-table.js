import { padLeft, padRight } from '../util/text.js';

// A plain text table: `columns` are { title, right? }, `rows` arrays of texts. The last column is not padded.
export function textTable(columns, rows) {
  const sizes = columns.map(({ title }, at) => Math.max(...[title, ...rows.map(row => row[at])].map(cell => [...cell].length)));
  const line = cells => cells
    .map((cell, at) => {
      if (columns[at].right) return padLeft(cell, sizes[at]);
      return at === columns.length - 1 ? cell : padRight(cell, sizes[at]);
    })
    .join('  ').trimEnd();
  return [line(columns.map(({ title }) => title)), line(sizes.map(size => '-'.repeat(size))), ...rows.map(line)]
    .map(text => `${text}\n`).join('');
}
