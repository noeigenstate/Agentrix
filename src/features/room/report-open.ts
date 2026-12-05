// The long reports the owner opened in full, kept for the window's life outside the feed, so a report scrolled out of the drawn window and back, or
// drawn again, stays as the owner left it. Nothing is written to the browser's storage.
const opened = new Set<string>(), listeners = new Set<() => void>();

export const reportOpen = (key: string) => opened.has(key);

export function setReportOpen(key: string, open: boolean) {
  if (opened.has(key) === open) return;
  if (open) opened.add(key); else opened.delete(key);
  for (const listener of listeners) listener();
}

export function watchReportOpen(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
