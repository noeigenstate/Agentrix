import { flushSync } from 'react-dom';

type SetStop = (path: string) => void;
type List = { current: HTMLElement | null };

const rowsOf = (list: HTMLElement | null) => [...(list?.querySelectorAll<HTMLElement>('[data-node-path]') ?? [])];
const pathOf = (row: HTMLElement) => row.getAttribute('data-node-path')!;
const within = (path: string, gone: string[]) => gone.some(each => path === each || path.startsWith(`${each}/`));
const onNothing = (at: Element | null) => !at || at === document.body;

// The row is drawn as the Tab stop before it takes the focus: away from the view it is not.
export function focusRow(row: HTMLElement, setStop: SetStop) {
  flushSync(() => setStop(pathOf(row)));
  row.focus();
}

// The rows to go on at once these paths are gone, the nearest first: those after them, then those before.
export function placesBeside(list: HTMLElement | null, gone: string[]) {
  const paths = rowsOf(list).map(pathOf), at = Math.max(0, paths.findIndex(path => within(path, gone)));
  return [...paths.slice(at), ...paths.slice(0, at).reverse()].filter(path => !within(path, gone));
}

function land(list: HTMLElement | null, places: string[], setStop: SetStop) {
  const rows = new Map(rowsOf(list).map(row => [pathOf(row), row])), place = places.find(path => rows.has(path));
  if (place === undefined) list?.focus(); else focusRow(rows.get(place)!, setStop);
}

// Deleted files leave the page (`close`), and the view of an open one with them. The conversation under that view takes the focus as it shows again, its
// message box or start box at once and a terminal in the next frame, and the owner's next Enter would send what is written there. So the list takes the
// focus back each time, before a key can come. A focus the owner put elsewhere meanwhile stays, unless it was in the view that closed.
export function closeDeleted(list: List, gone: string[], places: string[], setStop: SetStop, close: () => void) {
  const at = document.activeElement as HTMLElement | null, own = at?.getAttribute('data-node-path');
  flushSync(close);
  if (!gone.length || !onNothing(at) && at!.isConnected && !list.current?.contains(at)) return;
  const left = (own ? [own, ...places] : places).filter(path => !within(path, gone));
  // Let go of first, so that the message box hears of a focus given elsewhere even when the row had it all along.
  (document.activeElement as HTMLElement | null)?.blur();
  land(list.current, left, setStop);
  requestAnimationFrame(() => { if (!list.current?.contains(document.activeElement)) land(list.current, left, setStop); });
}

// A renamed row goes when its folder is read again, with the focus on it, and the one of its new name comes with the same read: the focus goes on there.
// Returns what stops the wait.
export function followRename(list: HTMLElement, from: string, places: string[], setStop: SetStop) {
  const look = () => {
    if (rowsOf(list).some(row => pathOf(row) === from)) return;
    observer.disconnect();
    if (onNothing(document.activeElement)) land(list, places, setStop);
  };
  const observer = new MutationObserver(look);
  observer.observe(list, { childList: true, subtree: true });
  look();
  return () => observer.disconnect();
}
