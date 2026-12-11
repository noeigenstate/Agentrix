// The room's live entries of every pane, as main pushes them (`room:entries` through `window.agentrix.room.onEntries`): one subscription for the window,
// started by the first view that asks, so a small card and its expanded view read the same items. A pane's entries main already holds are asked once
// (`room.entries`, when main has it) after the subscription, so a reopened window still shows the runs of its conversation. The member window reads the
// roles' talk of a run from the same entries (useRunTalk). Nothing is kept in the browser.
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Result } from '../../shared/types';
import { liveItems, mergePacket, paneKey, runTalk, type LiveEntry, type LiveItem, type RoomEntriesPacket, type TalkMessage } from './room-live';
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

// A pane's entries as main last pushed them, those its history draws included: the history takes main's newest word on its own segments from them.
export function usePaneEntries(projectId: string, terminalId: string): ReadonlyMap<string, LiveEntry> {
  useEffect(() => follow(projectId, terminalId), [projectId, terminalId]);
  const key = paneKey(projectId, terminalId);
  return useSyncExternalStore(subscribe, () => panes.get(key) ?? EMPTY, () => EMPTY);
}

// A pane's items in time order, without those its history above the switch line draws.
export function useRoomLive(projectId: string, terminalId: string): LiveItem[] {
  const pane = usePaneEntries(projectId, terminalId);
  const drawn = useSyncExternalStore(subscribeShown, () => historyShown(projectId, terminalId), () => historyShown(projectId, terminalId));
  return useMemo(() => liveItems([...pane.values()].filter(entry => !drawn.has(roomKey(entry.id)))), [pane, drawn]);
}

// The roles' talk one run took part in, from the live entries of the project's panes (main records a talk in the pane of the lead that sent the runs):
// what a member window shows of it. No run, no talk.
export function useRunTalk(projectId: string, terminalIds: readonly string[], runId: string | null): TalkMessage[] {
  const ids = terminalIds.join('\n');
  useEffect(() => { for (const id of terminalIds) follow(projectId, id); }, [projectId, ids]);
  const all = useSyncExternalStore(subscribe, () => panes, () => panes);
  return useMemo(() => runId ? runTalk(terminalIds.flatMap(id => [...all.get(paneKey(projectId, id))?.values() ?? []]), runId) : [], [all, projectId, ids, runId]);
}
