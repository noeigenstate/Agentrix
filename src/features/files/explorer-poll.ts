import type { FileEntry } from '../../shared/types';
import { isSeen } from '../../shared/seen.ts';

export const POLL_MS = 3000, POLL_MAX_MS = 30_000, QUIET_TICKS = 3;
// The wait before the next read: 3 s while things change; after QUIET_TICKS reads in a row that found nothing new, twice as long each time, up to 30 s.
export const nextPoll = (quiet: number) => quiet < QUIET_TICKS ? POLL_MS : Math.min(POLL_MAX_MS, POLL_MS * 2 ** (quiet - QUIET_TICKS + 1));
// What a folder's listing shows, compared between reads: a file Git ignores still changes it, so its change brings the 3 s pace back as well.
export const listingKey = (entries: readonly FileEntry[]) => JSON.stringify(entries.map(({ path, kind, size, mtimeMs }) => [path, kind, size, mtimeMs]));

// A folder's next page added to those listed. One that grew since they were read gives a file listed already once more.
export const addPage = (listed: readonly FileEntry[], page: readonly FileEntry[]) => [...new Map([...listed, ...page].map(entry => [entry.path, entry])).values()];

// Seen and used: behind others the page may still count as visible (always on macOS and Linux, on Windows until it is covered whole), but it never has the focus.
export const inFront = () => isSeen() && !!globalThis.document?.hasFocus();

// The explorer's reading of its folders and Git status while the window is in front: one at once, then none while it is hidden or another window has
// the focus, and one at once when it comes back. `restart` is a change the last read found or the owner's own file action: the wait is 3 s again.
export function foregroundPoll(refresh: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined, quiet = 0;
  const stop = () => { clearTimeout(timer); timer = undefined; };
  const arm = () => { clearTimeout(timer); timer = setTimeout(tick, nextPoll(quiet)); };
  function tick() {
    if (!inFront()) { stop(); return; }
    quiet += 1; refresh(); arm();
  }
  // Back in front after a pause: read at once. The focus and the visibility change of one return read once.
  const wake = () => {
    if (!inFront()) stop();
    else if (timer === undefined) { quiet = 0; refresh(); arm(); }
  };
  // visibilitychange bubbles from the document to the window.
  window.addEventListener('focus', wake); window.addEventListener('visibilitychange', wake); window.addEventListener('blur', stop);
  refresh(); arm();
  return {
    restart() { quiet = 0; if (timer !== undefined) arm(); },
    dispose() {
      stop();
      window.removeEventListener('focus', wake); window.removeEventListener('visibilitychange', wake); window.removeEventListener('blur', stop);
    },
  };
}
