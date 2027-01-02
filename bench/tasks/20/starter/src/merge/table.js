// The readings as they stand, built op by op. The hub and every notebook hold one each.
import { byText } from '../util/text.js';
import { emptyRow, isListed, mergeOp, viewOf } from './merge.js';

export function createTable(initial = []) {
  const rows = new Map(initial.map(row => [row.reading, row]));

  return {
    // Merges one op; `changed` tells the caller whether there is anything new to store or show.
    apply(op) {
      const before = rows.get(op.reading) ?? emptyRow(op.reading);
      // Pages come again after a restart or a lost answer, and most of what they hold is here already.
      if (before.latest !== null && op.stamp <= before.latest) return { row: before, changed: false };
      const row = mergeOp(before, op);
      if (row !== before) rows.set(op.reading, row);
      return { row, changed: row !== before };
    },

    row: reading => rows.get(reading) ?? null,
    rows: () => [...rows.values()].sort((a, b) => byText(a.reading, b.reading)),
    size: () => rows.size,

    // Recorded readings as views, by id. Withdrawn ones only when asked for.
    views({ withdrawn = false } = {}) {
      return this.rows().filter(row => row.recorded && (withdrawn || isListed(row))).map(viewOf);
    },
  };
}
