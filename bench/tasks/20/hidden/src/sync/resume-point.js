// Where the next pull goes on in the hub's log. Every change of the position is stored before it counts.
export function createResumePoint({ replica }) {
  return {
    position: () => replica.position(),

    // A page is in: the next pull starts behind it.
    pageTaken({ entries, next }) {
      replica.takePage(entries.map(entry => entry.op), next);
    },

    // The hub has logged a batch of this notebook as firstSeq to lastSeq. Its ops are in the replica already and need not
    // be sent back over a line that is paid by the kilobyte. A repeated receipt names old numbers and moves nothing.
    ownDelivery({ firstSeq, lastSeq }) {
      if (firstSeq <= replica.position() + 1 && lastSeq > replica.position()) replica.skipTo(lastSeq);
    },
  };
}
