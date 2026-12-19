// The room's live entries of every pane, as main pushes them (`room:entries` through `window.agentrix.room.onEntries`): one subscription for the window,
// started by the first view that asks, so a small card and its expanded view read the same items. A pane's entries main already holds are asked once
// (`room.entries`, when main has it) after the subscription, so a reopened window still shows the runs of its conversation. The member window reads the
// roles' talk of a run from the same entries (useRunTalk). Nothing is kept in the browser.
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { CONVERSATION_LEFT, conversationIn, deliveryTold, hearWords, isCurrent, knowTeam, nowIn, ROOM_TOLD, RUNS_KNOWN, type RoomMember } from '../../shared/room-types.ts';
import type { Result } from '../../shared/types';
import { onWorkspaceGone, terminalGone, type Gone } from '../../shared/workspace-gone.ts';
import { asHeld, bySeat, liveItems, mergePacket, paneKey, paneTerminal, runTalk, toldBy, usable, type LiveEntry, type LiveItem, type RoomEntriesPacket, type SayItem,
  type SeatDelivery, type TalkMessage } from './room-live';
import { forgetShown, historyShown, roomKey, subscribeShown } from './room-shown';

export type RoomLiveApi = {
  onEntries(listener: (packet: RoomEntriesPacket) => void): () => void;
  entries?(projectId: string, terminalId: string): Promise<Result<LiveEntry[] | Pick<RoomEntriesPacket, 'entries' | 'conversation'>>>;
};

type Pane = ReadonlyMap<string, LiveEntry>;
const EMPTY: Pane = new Map();
let panes: ReadonlyMap<string, Pane> = new Map();
let subscribed = false, listening = false;
// asked: the panes whose one read of main's held entries went out, each with that read; its answer is taken only while it is still the one here.
const asked = new Map<string, symbol>(), listeners = new Set<() => void>();
const tell = () => listeners.forEach(listener => listener());
// The terminal's one count of conversations (room-types.ts), under the name the room's views read it by.
export { conversationIn as roomConversation };
const bridge = () => (window as { agentrix?: { room?: Partial<RoomLiveApi> } }).agentrix?.room;

// What entries say of the owner's messages of this conversation goes at once to who keeps it (the send records and the bubbles, ROOM_TOLD): no view need be drawn
// for it. The entries come back with main's newest word on each member by now (hearWords).
function say(terminalId: string, entries: readonly LiveEntry[]) {
  const heard = entries.map(entry => entry.speaker.kind === 'owner' && entry.deliveries && isCurrent(terminalId, entry)
    ? { ...entry, deliveries: [...hearWords(terminalId, roomKey(entry.id), entry.deliveries)] } : entry);
  const told = toldBy(terminalId, heard.filter(entry => isCurrent(terminalId, entry)));
  if (told) window.dispatchEvent(new CustomEvent(ROOM_TOLD, { detail: told }));
  return heard;
}
// A push for a terminal the workspace no longer has comes late: it takes no pane back until the workspace shows the terminal again. The owner's messages of another
// conversation stay in the pane for the history above alone (isCurrent).
function accept(packet: unknown) {
  const { projectId, terminalId, entries, replace, conversation } = (packet ?? {}) as Partial<RoomEntriesPacket>;
  if (typeof projectId !== 'string' || typeof terminalId !== 'string' || !Array.isArray(entries) || terminalGone(terminalId)) return;
  nowIn(terminalId, conversation, replace);
  // A read that is still out may hold the conversation before; what is pushed from here on is all of the new one.
  if (replace === true) { const key = paneKey(projectId, terminalId); asked.set(key, Symbol(key)); }
  const next = mergePacket(panes, { projectId, terminalId, entries: say(terminalId, asHeld(entries.filter(usable))), replace });
  if (next === panes) return;
  panes = next;
  tell();
}

// Another run is known to be whose it is (RUNS_KNOWN): the messages that name a member by it name the member, each once, and who keeps them hears it anew.
function renamed() {
  const changed = [...panes].flatMap(([key, pane]) => {
    const named = [...pane].map(([id, entry]) => [id, bySeat(entry)] as const), said = named.flatMap(([id, entry]) => entry === pane.get(id) ? [] : [entry]);
    return said.length ? [{ key, pane: new Map(named), said }] : [];
  });
  if (!changed.length) return;
  panes = new Map([...panes, ...changed.map(({ key, pane }) => [key, pane] as const)]);
  changed.forEach(({ key, said }) => say(paneTerminal(key), said));
  tell();
}

// The window's one subscription, then the pane's held entries once; a read that fails or a main without the call leaves the pane to what is pushed, and one
// that answers in another conversation adds nothing.
function follow(projectId: string, terminalId: string) {
  const room = bridge();
  if (!listening) {
    listening = true;
    window.addEventListener?.(CONVERSATION_LEFT, left); window.addEventListener?.(NEW_CONVERSATION, left); window.addEventListener?.(RUNS_KNOWN, renamed); onWorkspaceGone(closed);
  }
  if (!subscribed && typeof room?.onEntries === 'function') { subscribed = true; room.onEntries(accept); }
  const key = paneKey(projectId, terminalId), read = Symbol(key);
  if (!subscribed || asked.has(key) || typeof room?.entries !== 'function') return;
  asked.set(key, read);
  void room.entries(projectId, terminalId).then(result => {
    if (result.ok && asked.get(key) === read) accept({ projectId, terminalId, ...(Array.isArray(result.value) ? { entries: result.value } : result.value) });
  }, () => {});
}

// The terminal is in another conversation: its live entries go at once, a read of them still on its way is dropped, and the next view of the pane asks
// main again. A switch of the lead in the same conversation never calls this, so its room stays. The native view tells its /new as a window event
// of its own as well ({ projectId, terminalId }), once the window is in the new one.
const NEW_CONVERSATION = 'agentrix:new-conversation';
function left(event: Event) {
  const { terminalId } = (event as CustomEvent<{ terminalId: string }>).detail, mine = (key: string) => paneTerminal(key) === terminalId;
  for (const key of [...asked.keys()]) if (mine(key)) asked.delete(key);
  const gone = [...panes].filter(([key, pane]) => mine(key) && pane.size);
  if (!gone.length) return;
  panes = new Map([...panes, ...gone.map(([key]) => [key, EMPTY] as const)]);
  tell();
}

// Terminals the workspace no longer has (closed, or their project removed): their panes go whole.
function closed({ terminalIds }: Gone) {
  const gone = new Set(terminalIds), kept = new Map([...panes].filter(([key]) => !gone.has(paneTerminal(key))));
  for (const key of [...asked.keys()]) if (gone.has(paneTerminal(key))) asked.delete(key);
  forgetShown(gone);
  if (kept.size === panes.size) return;
  panes = kept;
  tell();
}

function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

// A pane's entries as main last pushed them, those its history draws included: the history takes main's newest word on its own segments from them.
export function usePaneEntries(projectId: string, terminalId: string): Pane {
  useEffect(() => follow(projectId, terminalId), [projectId, terminalId]);
  const key = paneKey(projectId, terminalId);
  return useSyncExternalStore(subscribe, () => panes.get(key) ?? EMPTY, () => EMPTY);
}

// A pane's items in time order, without those its history above the switch line draws and the owner's messages of an earlier segment (useSaidElsewhere).
export function useRoomLive(projectId: string, terminalId: string): LiveItem[] {
  const pane = usePaneEntries(projectId, terminalId);
  const drawn = useSyncExternalStore(subscribeShown, () => historyShown(projectId, terminalId), () => historyShown(projectId, terminalId));
  return useMemo(() => liveItems([...pane.values()].filter(entry => isCurrent(terminalId, entry) && !entry.earlier && !drawn.has(roomKey(entry.id)))), [pane, drawn, terminalId]);
}

// The owner's messages to members in this conversation as items, the lead's as well.
const ownerSaid = (terminalId: string, pane: Pane) => liveItems([...pane.values()].filter(entry => isCurrent(terminalId, entry)).map(entry => ({ ...entry, withLead: undefined })))
  .flatMap(item => item.kind === 'say' && item.speaker.kind === 'owner' ? [item] : []);
// Those the room draws no bubble of, since the lead's conversation has them (withLead), an earlier segment does (earlier), the history above draws them (drawn) or
// this window's own bubble does (sent): the room still says who refused one, with the way to send it again (RoomLive.tsx).
export function useSaidElsewhere(projectId: string, terminalId: string, sent: ReadonlyArray<{ messageId: string }>, drawn: ReadonlySet<string>): Array<SayItem & { earlier?: true }> {
  const pane = usePaneEntries(projectId, terminalId);
  return useMemo(() => ownerSaid(terminalId, pane).flatMap(item => {
    const id = roomKey(item.key), { withLead, earlier } = pane.get(id)!;
    return withLead || earlier || drawn.has(id) || sent.some(({ messageId }) => messageId === id) ? [{ ...item, earlier }] : [];
  }), [pane, drawn, sent, terminalId]);
}
// Whom main's newest record still owes a message: they refused it and were not sent it again since.
export function owedNow(projectId: string, terminalId: string, messageId: string, team: readonly RoomMember[]): SeatDelivery[] {
  knowTeam(team);
  const said = ownerSaid(terminalId, panes.get(paneKey(projectId, terminalId)) ?? EMPTY).find(({ key }) => roomKey(key) === messageId);
  return (said?.deliveries ?? []).filter(delivery => deliveryTold(delivery) === 'refused');
}

// The roles' talk one run took part in, from the live entries of the project's panes (main records a talk in the pane of the lead that sent the runs):
// what a member window shows of it. No run, no talk.
export function useRunTalk(projectId: string, terminalIds: readonly string[], runId: string | null): TalkMessage[] {
  const ids = terminalIds.join('\n');
  useEffect(() => { for (const id of terminalIds) follow(projectId, id); }, [projectId, ids]);
  const all = useSyncExternalStore(subscribe, () => panes, () => panes);
  return useMemo(() => runId ? runTalk(terminalIds.flatMap(id => [...all.get(paneKey(projectId, id))?.values() ?? []]), runId) : [], [all, projectId, ids, runId]);
}
