// One file of the hub's log. A line is one delivery: the numbers it was given, its key, and its entries. Compaction takes
// entries out of a line but leaves the line, so the key of a delivery is known for as long as the log exists.
import { openJournal } from '../disk/journal.js';

const DIGITS = 9;
export const FOLDER = 'log/';

export const segmentName = firstSeq => `${FOLDER}${String(firstSeq).padStart(DIGITS, '0')}.jsonl`;

export function openSegment(disk, name) {
  const journal = openJournal(disk, name);
  const firstSeq = Number(name.slice(FOLDER.length, FOLDER.length + DIGITS));
  let lines = [...journal.initial];

  return {
    firstSeq,
    get lastSeq() { return lines.at(-1)?.last ?? firstSeq - 1; },
    get entries() { return lines.flatMap(line => line.entries); },
    get deliveries() { return lines; },

    add(line) {
      journal.append(line);
      lines.push(line);
    },

    // Leaves only the entries `wanted` accepts and returns how many went.
    keep(wanted) {
      const next = lines.map(line => ({ ...line, entries: line.entries.filter(wanted) }));
      const dropped = lines.reduce((sum, line, at) => sum + line.entries.length - next[at].entries.length, 0);
      if (dropped) {
        journal.rewrite(next);
        lines = next;
      }
      return dropped;
    },
  };
}
