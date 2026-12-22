// The routing a project's or a terminal's views read, shared: one read and one answer for all the views that follow the same project and terminal, and one
// routing listener for them all. An entry lives only while a view follows it. No imports at run time, so plain Node loads it.
import type { SeatsInfo } from '../../shared/types';

type RoutingBridge = { routingSeats?(projectId: string | null, terminalId: string | null): Promise<SeatsInfo | null>; onRouting?(listener: () => void): () => void };
// ok: false when the read failed; the view decides whether it keeps what it shows.
export type SeatsListener = (info: SeatsInfo | null, ok: boolean) => void;
type Entry = { projectId: string | null; terminalId: string | null; listeners: SeatsListener[]; request: number; asking: boolean; info?: SeatsInfo | null; text?: string };
type Store = { entries: Set<Entry>; stop?: () => void };

// By bridge, so another window's (a test's) answers never show here.
const stores = new WeakMap<RoutingBridge, Store>();

function read(api: RoutingBridge, entry: Entry) {
  const mine = ++entry.request, { projectId } = entry;
  // The views one commit mounts or moves to a new session follow in the same turn: the first one's read is new enough for all of them.
  entry.asking = true;
  queueMicrotask(() => { entry.asking = false; });
  const answer = (info: SeatsInfo | null, ok: boolean) => {
    if (entry.request !== mine) return;
    // Asked without a project, main finds it by the terminal's running lead; with none it answers for no project, so a project learnt since asks again.
    if (projectId === null && entry.projectId !== null && !info?.current) { read(api, entry); return; }
    const text = ok ? JSON.stringify(info) : undefined;
    // An answer that says the same stays the same object, so no view draws again for it.
    if (!ok || text !== entry.text) Object.assign(entry, { info: ok ? info : undefined, text });
    for (const listener of [...entry.listeners]) listener(entry.info ?? null, ok);
  };
  void api.routingSeats!(projectId, entry.terminalId).then(info => answer(info, true), () => answer(null, false));
}

// A terminal belongs to one project, so a view that knows only the terminal shares the read of one that knows both.
const matches = (entry: Entry, projectId: string | null, terminalId: string | null) => entry.terminalId === terminalId
  && (entry.projectId === projectId || terminalId !== null && (entry.projectId === null || projectId === null));

// Follows the routing of a project and terminal: the last answer at once when another view has it, then a new one, and again whenever the routing changes.
// Returns the stop.
export function followSeats(projectId: string | null, terminalId: string | null, listener: SeatsListener) {
  const api = typeof window === 'undefined' ? undefined : (window as { agentrix?: RoutingBridge }).agentrix;
  if (!api?.routingSeats) return () => {};
  if (!stores.has(api)) stores.set(api, { entries: new Set() });
  const store = stores.get(api)!;
  let entry = [...store.entries].find(item => matches(item, projectId, terminalId));
  if (!entry) store.entries.add(entry = { projectId, terminalId, listeners: [], request: 0, asking: false });
  const own = entry;
  own.projectId ??= projectId;
  // A view that follows again without leaving asks for something newer than its last read, unlike another view of the same commit.
  const again = own.listeners.includes(listener);
  own.listeners.push(listener);
  store.stop ??= api.onRouting?.(() => { for (const item of store.entries) read(api, item); });
  if (own.info !== undefined) listener(own.info, true);
  if (again || !own.asking) read(api, own);
  return () => {
    const at = own.listeners.indexOf(listener);
    if (at >= 0) own.listeners.splice(at, 1);
    if (own.listeners.length) return;
    // A late answer finds no view.
    store.entries.delete(own);
    if (!store.entries.size) { store.stop?.(); store.stop = undefined; }
  };
}
