// Reads comma separated text into rows of cells, with the line each row begins on.
import { invalid } from '../errors.js';

export function readCsv(source) {
  const text = source.replace(/^\uFEFF/, '');
  const rows = [];
  let cells = [], cell = '', line = 1, startedAt = 1, quoted = false, closed = false;

  const endCell = () => { cells.push(cell); cell = ''; closed = false; };
  const endRow = () => {
    endCell();
    if (cells.length > 1 || cells[0] !== '') rows.push({ line: startedAt, cells });
    cells = [];
  };

  for (let at = 0; at < text.length; at++) {
    const sign = text[at];
    if (sign === '\n') line += 1;
    if (quoted) {
      if (sign !== '"') cell += sign;
      else if (text[at + 1] === '"') { cell += '"'; at += 1; }
      else { quoted = false; closed = true; }
    } else if (sign === ',') endCell();
    else if (sign === '\n' || (sign === '\r' && text[at + 1] === '\n')) {
      if (sign === '\r') { at += 1; line += 1; }
      endRow();
      startedAt = line;
    } else if (closed || (sign === '"' && cell !== '')) throw invalid(`line ${line}: a quote in the wrong place`, { line });
    else if (sign === '"') quoted = true;
    else cell += sign;
  }
  if (quoted) throw invalid(`line ${startedAt}: a quote is never closed`, { line: startedAt });
  if (cells.length || cell !== '' || closed) endRow();
  return rows;
}
