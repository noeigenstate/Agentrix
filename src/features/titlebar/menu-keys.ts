// The keys of a menu that hangs from the title bar.
/** Moves the focus through the items by the arrows, Home and End, round their ends; any other key is left alone. */
export function moveThrough(items: readonly HTMLElement[], event: Pick<KeyboardEvent, 'key' | 'preventDefault'>) {
  const at = items.indexOf(document.activeElement as HTMLElement);
  const moves: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at < 0 ? items.length - 1 : at - 1, Home: 0, End: items.length - 1 }, target = moves[event.key];
  if (target === undefined || !items.length) return;
  event.preventDefault();
  items[(target + items.length) % items.length].focus();
}
