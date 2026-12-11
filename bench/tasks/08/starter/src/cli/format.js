// Columns padded to their widest cell and separated by two spaces, no trailing spaces, every line ends with `\n`.
export function formatTable(headers, rows) {
  const cells = [headers, ...rows].map(row => row.map(cell => String(cell)));
  const widths = headers.map((_, column) => Math.max(...cells.map(row => row[column].length)));
  return cells.map(row => `${row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()}\n`).join('');
}

export function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function writeError(stream, message) {
  stream.write(`error: ${message}\n`);
}

// With --json the value goes out as JSON, otherwise `text` is written as given.
export function writeResult(ctx, value, text) {
  if (ctx.json) writeJson(ctx.stdout, value);
  else ctx.stdout.write(text);
}
