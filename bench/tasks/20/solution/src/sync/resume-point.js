// Where the next pull goes on in the hub's log. Every change of the position is stored before it counts.
export function createResumePoint({ replica }) {
  return {
    position: () => replica.position(),

    // A page is in: the next pull starts behind it.
    pageTaken({ entries, next }) {
      replica.takePage(entries.map(entry => entry.op), next);
    },

    // The hub has logged a batch of this notebook as firstSeq to lastSeq. Its ops are in the replica already and need not
    // be sent back over a line that is paid by the kilobyte. That holds only while nobody else's ops stand between the
    // position and firstSeq; else the next pull has to begin where it would have begun.
    ownDelivery({ firstSeq, lastSeq }) {
      if (firstSeq === replica.position() + 1) replica.skipTo(lastSeq);
    },
  };
}
