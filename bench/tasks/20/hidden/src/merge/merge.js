// How ops become a reading. Each field keeps the change with the latest stamp, whoever made it and whenever it arrives, so
// two places that have met the same ops hold the same reading.
import { isLater } from '../clock/stamps.js';
import { FIELD_NAMES } from '../domain/fields.js';

// A row before its first op. An amendment can be met before the record it belongs to; until that comes, the row is not
// listed anywhere.
export const emptyRow = reading =>
  ({ reading, recorded: null, fields: {}, withdrawn: null, latest: null });

// The row with one op merged in; the same object when the op changes nothing.
export function mergeOp(row, op) {
  const next = { ...row, fields: { ...row.fields } };
  let changed = false;
  if (op.type === 'record' && !row.recorded) {
    next.recorded = { well: op.well, takenAt: op.takenAt, measure: op.measure, by: op.notebook };
    changed = true;
  }
  if (op.type === 'withdraw' && isLater(op.stamp, row.withdrawn)) {
    next.withdrawn = op.stamp;
    changed = true;
  }
  for (const [name, value] of Object.entries(op.fields ?? {})) {
    if (!isLater(op.stamp, row.fields[name]?.stamp)) continue;
    next.fields[name] = { value, stamp: op.stamp };
    changed = true;
  }
  if (!changed) return row;
  if (isLater(op.stamp, row.latest)) next.latest = op.stamp;
  return next;
}

export const isListed = row => row.recorded !== null && row.withdrawn === null;

// A reading as callers see it.
export function viewOf(row) {
  const fields = Object.fromEntries(FIELD_NAMES.map(name => [name, row.fields[name]?.value ?? null]));
  return { id: row.reading, ...row.recorded, ...fields, withdrawn: row.withdrawn !== null };
}
