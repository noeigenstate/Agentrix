// CSV import and export for the ledger.

export class CsvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CsvError';
  }
}

export function parseCSV(text, options = {}) {
  const rows = text.split('\n').filter(line => line !== '').map(line => line.split(','));
  if (!options.header) return rows;
  const [head, ...body] = rows;
  return body.map(row => Object.fromEntries(head.map((name, index) => [name, row[index]])));
}

export function toCSV(rows) {
  return rows.map(row => row.join(',')).join('\n');
}
