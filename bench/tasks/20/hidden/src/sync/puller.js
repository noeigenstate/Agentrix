// Fetches what others have changed, page by page. A page is stored before the next one is asked for.
export function createPuller({ resumePoint, ask, limits, report = () => {} }) {
  return {
    // Pulls until the hub has nothing more and returns how many ops came.
    async pull() {
      let received = 0;
      for (;;) {
        const after = resumePoint.position();
        const page = await ask(session => ({ type: 'pull', session, after, limit: limits.pageSize }));
        // Own changes come along after a lost receipt; merging them again does no harm.
        // A page without entries still moves on: its numbers belong to ops that compaction has dropped.
        if (page.next !== after) {
          resumePoint.pageTaken(page);
          report('page', { after, next: page.next, entries: page.entries.length });
        }
        received += page.entries.length;
        if (!page.more) return received;
      }
    },
  };
}
