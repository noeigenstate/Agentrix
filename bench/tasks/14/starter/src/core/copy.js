export function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

export function cloneRows(rows) {
  return rows.map((row) => ({ ...row, body: clone(row.body) }));
}
