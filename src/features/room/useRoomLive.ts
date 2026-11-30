// The room's live entries of every pane, as main pushes them (`room:entries` through `window.agentrix.room.onEntries`): one subscription for the window,
// started by the first view that asks, so a small card and its expanded view read the same items. A pane's entries main already holds are asked once
// (`room.entries`, when main has it) after the subscription, so a reopened window still shows the runs of its conversation. Nothing is kept in the browser.
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Result } from '../../shared/types';
import { liveItems, mergePacket, paneKey, type LiveEntry, type LiveItem, type RoomEntriesPacket } from './room-live';
import { historyShown, roomKey, subscribeShown } from './room-shown';

export type RoomLiveApi = {
  onEntries(listener: (packet: RoomEntriesPacket) => void): () => void;
  entries?(projectId: string, terminalId: string): Promise<Result<LiveEntry[]>>;
};

const EMPTY: ReadonlyMap<string, LiveEntry> = new Map();
let panes: ReadonlyMap<string, ReadonlyMap<string, LiveEntry>> = new Map();
let subscribed = false;
const asked = new Set<string>(), listeners = new Set<() => void>();
const bridge = () => (window as { agentrix?: { room?: Partial<RoomLiveApi> } }).agentrix?.room;

function accept(packet: unknown) {
  const next = mergePacket(panes, packet);
  if (next === panes) return;
  panes = next;
  listeners.forEach(listener => listener());
}

// The window's one subscription, then the pane's held entries once; a read that fails or a main without the call leaves the pane to what is pushed.
function follow(projectId: string, terminalId: string) {
  const room = bridge();
  if (!subscribed && typeof room?.onEntries === 'function') { subscribed = true; room.onEntries(accept); }
  const key = paneKey(projectId, terminalId);
  if (!subscribed || asked.has(key) || typeof room?.entries !== 'function') return;
  asked.add(key);
  void room.entries(projectId, terminalId).then(result => { if (result.ok) accept({ projectId, terminalId, entries: result.value }); }, () => {});
}

function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

// A pane's items in time order, without those its history above the switch line draws.
export function useRoomLive(projectId: string, terminalId: string): LiveItem[] {
  useEffect(() => follow(projectId, terminalId), [projectId, terminalId]);
  const key = paneKey(projectId, terminalId);
  const pane = useSyncExternalStore(subscribe, () => panes.get(key) ?? EMPTY, () => EMPTY);
  const drawn = useSyncExternalStore(subscribeShown, () => historyShown(projectId, terminalId), () => historyShown(projectId, terminalId));
  return useMemo(() => liveItems([...pane.values()].filter(entry => !drawn.has(roomKey(entry.id)))), [pane, drawn]);
}
