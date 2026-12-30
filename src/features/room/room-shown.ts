// What a pane's history draws, so its live items leave those entries to it: one thing said is drawn once, in its own segment above the switch line.
// Main names a record of the room by its message as `<segment>:room:<message>` and a live entry by the message alone; both are the same entry (roomKey).
import { paneKey, paneTerminal, roomKey } from './room-live';
import type { RoomGroup } from './room-entries';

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

// What the start screen read of a pane's room: the view drawn in its place (the card expanded, the conversation that opens) begins with it while main is
// asked anew. It goes once that conversation has read a page of its own, and with the conversation left.
const read = new Map<string, readonly RoomGroup[]>(), NOTHING: readonly RoomGroup[] = [];
export const readBefore = (projectId: string, terminalId: string) => read.get(paneKey(projectId, terminalId)) ?? NOTHING;
export function keepRead(projectId: string, terminalId: string, groups: readonly RoomGroup[]) {
  if (groups.length) read.set(paneKey(projectId, terminalId), groups); else read.delete(paneKey(projectId, terminalId));
}
export function forgetRead(terminalIds: ReadonlySet<string>) {
  for (const key of [...read.keys()]) if (terminalIds.has(paneTerminal(key))) read.delete(key);
}

// The panes of terminals that are gone: what their history drew and read is forgotten with them.
export function forgetShown(terminalIds: ReadonlySet<string>) {
  forgetRead(terminalIds);
  const kept = new Map([...shown].filter(([key]) => !terminalIds.has(paneTerminal(key))));
  if (kept.size === shown.size) return;
  shown = kept;
  listeners.forEach(listener => listener());
}

export const historyShown = (projectId: string, terminalId: string) => shown.get(paneKey(projectId, terminalId)) ?? EMPTY;
export function subscribeShown(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
