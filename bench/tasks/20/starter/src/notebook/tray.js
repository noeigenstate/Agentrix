// Ops the hub refused for good. They stay on the device until somebody has looked at them; nothing sends them again.
import { openJournal } from '../disk/journal.js';

const FILE = 'tray.jsonl';

export function openTray(disk) {
  const journal = openJournal(disk, FILE);
  const entries = [...journal.initial];

  return {
    // Puts ops aside with the hub's reason; an op that is here already, because power went before it left the outbox, is
    // not put in twice.
    put(ops, reason) {
      const here = new Set(entries.map(entry => entry.op.number));
      const added = ops.filter(op => !here.has(op.number)).map(op => ({ op, reason }));
      for (const entry of added) {
        journal.append(entry);
        entries.push(entry);
      }
    },
    entries: () => [...entries],
    size: () => entries.length,
  };
}
