// The batches that are on their way, written down before the first of them is sent. After a lost answer or a restart the
// same cuts are sent again, even if more ops have been made since or the limits have changed.
import { readCell, writeCell } from '../disk/cell.js';

const FILE = 'in-flight.json';

export function openInFlight(disk) {
  let ranges = readCell(disk, FILE)?.ranges ?? [];
  const store = next => {
    writeCell(disk, FILE, { ranges: next });
    ranges = next;
  };

  return {
    // The first range still unanswered, as { from, to } in op numbers, or null.
    current: () => ranges[0] ?? null,
    plan(batches) { store(batches.map(batch => ({ from: batch[0].number, to: batch.at(-1).number }))); },
    // The current range has been dealt with.
    advance() { store(ranges.slice(1)); },
  };
}
