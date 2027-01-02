// Readings as a table for a spreadsheet: CRLF behind every line, quotes only where they are needed.
const COLUMNS = ['id', 'well', 'takenAt', 'measure', 'value', 'quality', 'by', 'note'];
const QUOTED = /[",\r\n]/;

const cell = text => (QUOTED.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

// A note that begins like a formula would be worked out by a spreadsheet; an apostrophe keeps it a text.
const harmless = text => (/^[=+\-@]/.test(text) ? `'${text}` : text);

const CELLS = {
  takenAt: value => new Date(value).toISOString(),
  value: String,
  note: harmless,
};

const rowOf = reading => COLUMNS.map(name => cell((CELLS[name] ?? String)(reading[name]))).join(',');

export const readingsCsv = readings => [COLUMNS.join(','), ...readings.map(rowOf)].map(line => `${line}\r\n`).join('');
