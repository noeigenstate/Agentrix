// What a pane's history draws, so its live items leave those entries to it: one thing said is drawn once, in its own segment above the switch line.
// Main names a record of the room by its message as `<segment>:room:<message>` and a live entry by the message alone; both are the same entry (roomKey).
import { paneKey, paneTerminal, roomKey } from './room-live';

export { roomKey };

const EMPTY: ReadonlySet<string> = new Set();
let shown = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

// The entries a pane's history now draws (replacing what it drew before: a new session starts its history again).
export function showInHistory(projectId: string, terminalId: string, ids: readonly string[]) {
  const key = paneKey(projectId, terminalId), next = new Set(ids.map(roomKey)), before = shown.get(key) ?? EMPTY;
  if (next.size === before.size && [...next].every(id => before.has(id))) return;
  shown = new Map(shown).set(key, next);
  listeners.forEach(listener => listener());
}

// The panes of terminals that are gone: what their history drew is forgotten with them.
export function forgetShown(terminalIds: ReadonlySet<string>) {
  const kept = new Map([...shown].filter(([key]) => !terminalIds.has(paneTerminal(key))));
  if (kept.size === shown.size) return;
  shown = kept;
  listeners.forEach(listener => listener());
}

export const historyShown = (projectId: string, terminalId: string) => shown.get(paneKey(projectId, terminalId)) ?? EMPTY;
export function subscribeShown(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
