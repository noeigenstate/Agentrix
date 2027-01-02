// A notebook's own copy of all readings, and how far along the hub's log it has read. Both live in one journal: the ops of
// a page and the position behind it are one line, so a power cut keeps both or neither.
import { openJournal } from '../disk/journal.js';
import { createTable } from '../merge/table.js';

const FILE = 'replica.jsonl';
const TIDY_AT = 300;

export function openReplica(disk, { stampClock, tidyAt = TIDY_AT }) {
  const journal = openJournal(disk, FILE);
  const [first] = journal.initial;
  const table = createTable(first?.rows);
  let position = first?.rows ? first.position : 0;

  function merge(op) {
    stampClock.observe(op.stamp);
    return table.apply(op).changed;
  }

  // One line of the journal, taken in the same way when it is written and when it is read back.
  function take(line) {
    (line.ops ?? []).forEach(merge);
    position = line.position ?? position;
  }

  function store(line) {
    journal.append(line);
    take(line);
    if (journal.length() >= tidyAt) journal.rewrite([{ rows: table.rows(), position }]);
  }

  for (const row of first?.rows ?? []) stampClock.observe(row.latest);
  journal.initial.slice(first?.rows ? 1 : 0).forEach(take);

  return {
    table,
    position: () => position,

    // An own op, just made or found in the outbox at start.
    takeOwn(op) { store({ ops: [op] }); },

    // A page from the hub: its ops and the position behind them.
    takePage(ops, next) { store({ ops, position: next }); },

    // Moves on without ops.
    skipTo(next) { if (next !== position) store({ position: next }); },
  };
}
