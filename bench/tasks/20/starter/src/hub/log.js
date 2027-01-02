// The hub's log: every op it has taken, numbered from 1 in the order it came. It is cut into segments; only the last one,
// the open segment, still grows. The sealed ones before it may be compacted.
import { openSegment, segmentName, FOLDER } from './segment.js';

export function openLog(disk, { segmentOps }) {
  const segments = disk.list(FOLDER).map(name => openSegment(disk, name));
  const lastSeq = () => segments.at(-1)?.lastSeq ?? 0;

  function openOne() {
    const open = segments.at(-1);
    if (open && open.lastSeq - open.firstSeq + 1 < segmentOps) return open;
    segments.push(openSegment(disk, segmentName(lastSeq() + 1)));
    return segments.at(-1);
  }

  // The entries numbered above `after`, up to and including `upTo`.
  const between = (after, upTo) => segments
    .filter(segment => segment.lastSeq > after && segment.firstSeq <= upTo)
    .flatMap(segment => segment.entries)
    .filter(entry => entry.seq > after && entry.seq <= upTo);

  return {
    lastSeq,
    segments: () => [...segments],
    sealed: () => segments.slice(0, -1),
    deliveries: () => segments.flatMap(segment => segment.deliveries),

    // Logs one delivery as a whole and returns the numbers it got.
    append({ key, notebook, at, ops }) {
      const segment = openOne(), firstSeq = lastSeq() + 1;
      const entries = ops.map((op, offset) => ({ seq: firstSeq + offset, op }));
      segment.add({ first: firstSeq, last: entries.at(-1).seq, key, notebook, at, entries });
      return { firstSeq, lastSeq: entries.at(-1).seq };
    },

    entriesAfter: after => between(after, lastSeq()),

    // The next `limit` numbers behind `after`. A number whose entry was compacted away counts like any other, so a page
    // may hold fewer entries than `limit`, even none, and still not be the last.
    page(after, limit) {
      const next = Math.max(after, Math.min(after + limit, lastSeq()));
      return { entries: between(after, next), next, more: next < lastSeq() };
    },
  };
}
