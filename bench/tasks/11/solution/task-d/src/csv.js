// CSV import and export for the ledger.

export class CsvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CsvError';
  }
}

function parseRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false, started = false, quotedInRow = false, index = 0;
  const endField = () => { row.push(field); field = ''; started = false; };
  const endRow = () => {
    endField();
    // A line of nothing but spaces is skipped; a quoted empty field is a row.
    if (quotedInRow || !(row.length === 1 && row[0].trim() === '')) rows.push(row);
    row = []; quotedInRow = false;
  };
  while (index < text.length) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index += 2; continue; }
        quoted = false; index += 1; continue;
      }
      field += char; index += 1; continue;
    }
    if (char === '"' && !started) { quoted = true; started = true; quotedInRow = true; index += 1; continue; }
    if (char === ',') { endField(); index += 1; continue; }
    if (char === '\r' && text[index + 1] === '\n') { endRow(); index += 2; continue; }
    if (char === '\n') { endRow(); index += 1; continue; }
    field += char; started = true; index += 1;
  }
  if (quoted) throw new CsvError('Unclosed quote');
  if (started || row.length) endRow();
  return rows;
}

export function parseCSV(text, options = {}) {
  const rows = parseRows(text);
  if (!options.header) return rows;
  const [head = [], ...body] = rows;
  return body.map((row, number) => {
    if (row.length > head.length) throw new CsvError(`Row ${number + 2} has more fields than the header`);
    return Object.fromEntries(head.map((name, index) => [name, row[index] ?? '']));
  });
}

const needsQuotes = value => /[",\r\n]/.test(value) || value !== value.trim() || value === '';

export function toCSV(rows) {
  return rows.map(row => row.map(value => {
    const text = String(value);
    return needsQuotes(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(',')).join('\n');
}
