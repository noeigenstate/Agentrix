// The ops the hub has not confirmed yet, in the order they were made. An op is safe once it is in here.
import { openJournal } from '../disk/journal.js';
import { invalid } from '../errors.js';

const FILE = 'outbox.jsonl';

export function openOutbox(disk) {
  const journal = openJournal(disk, FILE);
  let ops = [...journal.initial];

  return {
    add(op) {
      if (ops.length && op.number <= ops.at(-1).number) throw invalid(`op ${op.number} is not after op ${ops.at(-1).number}`);
      journal.append(op);
      ops.push(op);
    },

    pending: () => [...ops],
    size: () => ops.length,

    // The waiting ops numbered `from` to `to`, both included.
    range: (from, to) => ops.filter(op => op.number >= from && op.number <= to),

    // Forgets every op up to and including `number`: the hub has them.
    confirm(number) {
      const rest = ops.filter(op => op.number > number);
      if (rest.length === ops.length) return;
      journal.rewrite(rest);
      ops = rest;
    },
  };
}
