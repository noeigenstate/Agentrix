// Table text. Reading keeps the line each record starts on; writing ends every record with CRLF.

// Reads the cells of the record that starts at `at`. `bad` marks wrong quoting.
function readRecord(text, at) {
  const cells = [];
  let bad = false;
  for (;;) {
    let cell = '';
    if (text[at] === '"') {
      at += 1;
      while (at < text.length && !(text[at] === '"' && text[at + 1] !== '"')) {
        cell += text[at];
        at += text[at] === '"' ? 2 : 1;
      }
      if (at >= text.length) bad = true;
      at += 1;
    }
    const from = at;
    while (at < text.length && text[at] !== ',' && text[at] !== '\n' && !(text[at] === '\r' && text[at + 1] === '\n')) at += 1;
    const plain = text.slice(from, at);
    if (plain.includes('"') || (plain && text[from - 1] === '"')) bad = true;
    cells.push(cell + plain);
    if (text[at] !== ',') break;
    at += 1;
  }
  return { cells, bad, next: at + (text[at] === '\r' ? 2 : 1) };
}

// Every record that is not an empty line, as { line, cells, bad }. Lines count from 1, also inside quoted cells.
export function parseCsv(text) {
  const records = [];
  let at = text.startsWith('\uFEFF') ? 1 : 0, line = 1;
  while (at < text.length) {
    const { cells, bad, next } = readRecord(text, at);
    const source = text.slice(at, next);
    if (source.trim() !== '') records.push({ line, cells, bad });
    line += source.split('\n').length - 1;
    at = next;
  }
  return records;
}

const cellText = (value) => {
  const text = value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const formatCsv = (rows) => rows.map((row) => `${row.map(cellText).join(',')}\r\n`).join('');
