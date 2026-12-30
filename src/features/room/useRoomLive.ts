// The room's live entries of every pane, as main pushes them (`room:entries` through `window.agentrix.room.onEntries`): one subscription for the window,
// started by the first view that asks, so a small card and its expanded view read the same items. A pane's entries main already holds are asked once
// (`room.entries`, when main has it) after the subscription, so a reopened window still shows the runs of its conversation. The member window reads the
// roles' talk of a run from the same entries (useRunTalk). Nothing is kept in the browser.
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { CONVERSATION_LEFT, conversationIn, deliveryTold, hearWords, isCurrent, knowTeam, nowIn, ROOM_TOLD, RUNS_KNOWN, type RoomMember } from '../../shared/room-types.ts';
import type { Result } from '../../shared/types';
import { onWorkspaceGone, terminalGone, type Gone } from '../../shared/workspace-gone.ts';
import { asHeld, bySeat, entryKey, liveItems, mergePacket, paneKey, paneTerminal, runTalk, toldBy, usable, type LiveEntry, type LiveItem, type RoomEntriesPacket,
  type SayItem, type SeatDelivery, type TalkMessage } from './room-live';
import { forgetRead, forgetShown, historyShown, roomKey, subscribeShown } from './room-shown';

export type RoomLiveApi = {
  onEntries(listener: (packet: RoomEntriesPacket) => void): () => void;
  entries?(projectId: string, terminalId: string): Promise<Result<LiveEntry[] | Pick<RoomEntriesPacket, 'entries' | 'conversation'>>>;
};

type Pane = ReadonlyMap<string, LiveEntry>;
const EMPTY: Pane = new Map();
let panes: ReadonlyMap<string, Pane> = new Map();
let subscribed = false, listening = false;
// asked: the panes whose one read of main's held entries went out, each with that read; its answer is taken only while it is still the one here.
// pushed: ids to compare with the read's answer, collected until it arrives.
type Read = { pushed: Set<string> | null };
type PaneLive = { items: LiveItem[]; owner: SayItem[] };
const EMPTY_LIVE: PaneLive = { items: [], owner: [] };
const NOOP_UNSUB = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUB;
const asked = new Map<string, Read>(), listeners = new Map<string, Set<() => void>>();
const terminalRevisions = new Map<string, number>(), paneLiveCache = new WeakMap<Pane, WeakMap<ReadonlySet<string>, PaneLive>>();
let revision = 0;
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  for (const key of Object.keys(left)) if (left[key] !== undefined && !sameValue(left[key], right[key])) return false;
  for (const key of Object.keys(right)) if (right[key] !== undefined && left[key] === undefined) return false;
  return true;
}
function samePane(a: Pane | undefined, b: Pane | undefined): boolean {
  const left = a ?? EMPTY, right = b ?? EMPTY;
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [id, entry] of right) if (!left.has(id) || !sameValue(left.get(id), entry)) return false;
  return true;
}
function wake(terminalIds: Iterable<string>) {
  const seen = new Set<() => void>();
  for (const id of terminalIds) listeners.get(id)?.forEach(listener => { if (!seen.has(listener)) { seen.add(listener); listener(); } });
}
function tell(terminalIds: Iterable<string>) {
  const ids = [...new Set(terminalIds)];
  for (const id of ids) terminalRevisions.set(id, ++revision);
  wake(ids);
}
function subscribeTerminal(terminalId: string, listener: () => void) {
  const set = listeners.get(terminalId) ?? new Set<() => void>();
  listeners.set(terminalId, set.add(listener));
  return () => { set.delete(listener); if (!set.size) listeners.delete(terminalId); };
}
function subscribeTerminals(terminalIds: readonly string[], listener: () => void) {
  const stops = [...new Set(terminalIds)].map(id => subscribeTerminal(id, listener));
  return () => { for (const stop of stops) stop(); };
}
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
// conversation stay in the pane for the history above alone (isCurrent). Only the read's answer brings the ids pushed while it was out.
function accept(packet: unknown, pushed?: ReadonlySet<string>) {
  const { projectId, terminalId, entries, replace, conversation } = (packet ?? {}) as Partial<RoomEntriesPacket>;
  if (typeof projectId !== 'string' || typeof terminalId !== 'string' || !Array.isArray(entries) || terminalGone(terminalId)) return;
  const activating = typeof conversation === 'string' && !isCurrent(terminalId, { speaker: { kind: 'owner' }, conversation });
  nowIn(terminalId, conversation, replace);
  const key = paneKey(projectId, terminalId), fresh = entries.filter(usable);
  let base = panes, refreshed = false;
  if (activating) {
    const copy = new Map(panes);
    for (const [paneId, held] of panes) {
      if (paneTerminal(paneId) !== terminalId || !held.size) continue;
      paneLiveCache.delete(held);
      copy.set(paneId, new Map(held));
      refreshed = true;
    }
    if (refreshed) base = copy;
  }
  // A read that is still out may hold the conversation before; what is pushed from here on is all of the new one.
  if (replace === true) asked.set(key, { pushed: null });
  else if (!pushed) for (const entry of fresh) asked.get(key)?.pushed?.add(entryKey(entry));
  const next = mergePacket(base, { projectId, terminalId, entries: say(terminalId, asHeld(fresh)), replace }, pushed);
  if (!refreshed && (next === panes || samePane(panes.get(key), next.get(key)))) return;
  panes = next;
  tell([terminalId]);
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
  tell(changed.map(({ key }) => paneTerminal(key)));
}

// The window's one subscription, then the pane's held entries once; a read that fails or a main without the call leaves the pane to what is pushed, and one
// that answers in another conversation adds nothing.
function follow(projectId: string, terminalId: string) {
  const room = bridge();
  if (!listening) {
    listening = true;
    window.addEventListener?.(CONVERSATION_LEFT, left); window.addEventListener?.(NEW_CONVERSATION, left); window.addEventListener?.(RUNS_KNOWN, renamed); onWorkspaceGone(closed);
  }
  if (!subscribed && typeof room?.onEntries === 'function') { subscribed = true; room.onEntries(packet => accept(packet)); }
  const key = paneKey(projectId, terminalId);
  if (!subscribed || asked.has(key) || typeof room?.entries !== 'function') return;
  const read: Read = { pushed: new Set() };
  asked.set(key, read);
  void room.entries(projectId, terminalId).then(result => {
    const { pushed } = read;
    read.pushed = null;
    if (result.ok && pushed && asked.get(key) === read) accept({ projectId, terminalId, ...(Array.isArray(result.value) ? { entries: result.value } : result.value) }, pushed);
  }, () => { read.pushed = null; });
}

// The terminal is in another conversation: its live entries go at once, a read of them still on its way is dropped, and the next view of the pane asks
// main again. A switch of the lead in the same conversation never calls this, so its room stays. The native view tells its /new as a window event
// of its own as well ({ projectId, terminalId }), once the window is in the new one.
const NEW_CONVERSATION = 'agentrix:new-conversation';
function left(event: Event) {
  const { terminalId } = (event as CustomEvent<{ terminalId: string }>).detail, mine = (key: string) => paneTerminal(key) === terminalId;
  forgetRead(new Set([terminalId]));
  for (const key of [...asked.keys()]) if (mine(key)) asked.delete(key);
  const gone = [...panes].filter(([key, pane]) => mine(key) && pane.size);
  if (!gone.length) return;
  panes = new Map([...panes, ...gone.map(([key]) => [key, EMPTY] as const)]);
  tell([terminalId]);
}

// Terminals the workspace no longer has (closed, or their project removed): their panes go whole.
function closed({ terminalIds }: Gone) {
  const gone = new Set(terminalIds), removed: string[] = [];
  const kept = new Map([...panes].filter(([key]) => {
    const id = paneTerminal(key);
    if (!gone.has(id)) return true;
    removed.push(id);
    return false;
  }));
  for (const key of [...asked.keys()]) if (gone.has(paneTerminal(key))) asked.delete(key);
  forgetShown(gone);
  if (kept.size === panes.size) return;
  panes = kept;
  for (const id of removed) terminalRevisions.delete(id);
  wake(removed);
}

// The conversation views skip the room while its props stay the same, so what it draws hears of a new interface language by itself: applyLanguage
// (src/shared/i18n.ts) writes each one on <html lang>. For useSyncExternalStore, with currentLanguage as its snapshot.
export function subscribeLanguage(listener: () => void) {
  if (typeof MutationObserver === 'undefined') return NOOP_UNSUB;
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  return () => observer.disconnect();
}

// Subscribes while active and freezes the last snapshot while paused, reading the latest value immediately on resume.
export function usePausableStore<T>(subscribe: (listener: () => void) => () => void, read: () => T, empty: T, paused: boolean, key?: string): T {
  const held = useMemo(() => ({ ready: false, value: empty }), [key]);
  const sub = useMemo(() => (paused ? NOOP_SUBSCRIBE : subscribe), [paused, subscribe]);
  const snapshot = () => {
    if (paused) return held.ready ? held.value : empty;
    const next = read();
    held.ready = true;
    held.value = next;
    return next;
  };
  return useSyncExternalStore(sub, snapshot, snapshot);
}

// A pane's entries as main last pushed them, those its history draws included: the history takes main's newest word on its own segments from them.
export function usePaneEntries(projectId: string, terminalId: string, paused = false): Pane {
  useEffect(() => follow(projectId, terminalId), [projectId, terminalId]);
  const key = paneKey(projectId, terminalId);
  const subscribe = useMemo(() => (listener: () => void) => subscribeTerminal(terminalId, listener), [terminalId]);
  return usePausableStore(subscribe, () => panes.get(key) ?? EMPTY, EMPTY, paused, key);
}

// Runs liveItems once for a pane: returns both the visible live items (without withLead, earlier, or history-drawn entries)
// and every current owner message (withLead / earlier / drawn included, for refused-delivery lines in useSaidElsewhere).
function computePaneLive(terminalId: string, pane: Pane, drawn: ReadonlySet<string>): PaneLive {
  if (!pane.size) return EMPTY_LIVE;
  const input: LiveEntry[] = [];
  for (const entry of pane.values()) {
    if (!isCurrent(terminalId, entry)) continue;
    if (entry.speaker.kind === 'owner') input.push(entry.withLead ? { ...entry, withLead: undefined } : entry);
    else if (!entry.earlier && !drawn.has(roomKey(entry.id))) input.push(entry);
  }
  if (!input.length) return EMPTY_LIVE;
  const items: LiveItem[] = [], owner: SayItem[] = [];
  for (const item of liveItems(input)) {
    if (item.kind === 'say' && item.speaker.kind === 'owner') {
      owner.push(item);
      const id = roomKey(item.key), source = pane.get(id);
      if (source && !source.withLead && !source.earlier && !drawn.has(id)) items.push(item);
    } else items.push(item);
  }
  return { items, owner };
}

function cachedPaneLive(terminalId: string, pane: Pane, drawn: ReadonlySet<string>): PaneLive {
  if (!pane.size) return EMPTY_LIVE;
  let byDrawn = paneLiveCache.get(pane);
  const hit = byDrawn?.get(drawn);
  if (hit) return hit;
  const value = computePaneLive(terminalId, pane, drawn);
  if (!byDrawn) { byDrawn = new WeakMap(); paneLiveCache.set(pane, byDrawn); }
  byDrawn.set(drawn, value);
  return value;
}

// alone: the messages the lead got as well and refused, which the room draws itself (draft-handoff.ts).
const NO_IDS: ReadonlySet<string> = new Set();
function saidElsewhere(pane: Pane, owner: readonly SayItem[], sent: ReadonlyArray<{ messageId: string }>, drawn: ReadonlySet<string>, alone = NO_IDS): Array<SayItem & { earlier?: true }> {
  if (!owner.length) return [];
  const sentIds = sent.length ? new Set(sent.map(({ messageId }) => messageId)) : null;
  return owner.flatMap(item => {
    const id = roomKey(item.key), { withLead, earlier } = pane.get(id)!;
    return withLead && !alone.has(id) || earlier && !withLead || drawn.has(id) || sentIds?.has(id) ? [{ ...item, earlier }] : [];
  });
}

// A pane's items in time order, without those its history above the switch line draws and the owner's messages of an earlier segment (useSaidElsewhere).
export function useRoomLive(projectId: string, terminalId: string): LiveItem[] {
  const pane = usePaneEntries(projectId, terminalId);
  const drawn = useSyncExternalStore(subscribeShown, () => historyShown(projectId, terminalId), () => historyShown(projectId, terminalId));
  return useMemo(() => cachedPaneLive(terminalId, pane, drawn).items, [pane, drawn, terminalId]);
}

// Those the room draws no bubble of, since the lead's conversation has them (withLead), an earlier segment does (earlier), the history above draws them (drawn) or
// this window's own bubble does (sent): the room still says who refused one, with the way to send it again (RoomLive.tsx).
export function useSaidElsewhere(projectId: string, terminalId: string, sent: ReadonlyArray<{ messageId: string }>, drawn: ReadonlySet<string>): Array<SayItem & { earlier?: true }> {
  const pane = usePaneEntries(projectId, terminalId);
  return useMemo(() => saidElsewhere(pane, cachedPaneLive(terminalId, pane, drawn).owner, sent, drawn), [pane, drawn, sent, terminalId]);
}

// Both a pane's live items and its owner messages drawn elsewhere, from one terminal subscription and one liveItems pass.
export function usePaneLive(projectId: string, terminalId: string, sent: ReadonlyArray<{ messageId: string }>, drawn: ReadonlySet<string>, paused = false, alone = NO_IDS) {
  const pane = usePaneEntries(projectId, terminalId, paused);
  const { items: live, owner } = useMemo(() => cachedPaneLive(terminalId, pane, drawn), [pane, drawn, terminalId]);
  const items = useMemo(() => { const own = owner.filter(({ key }) => { const id = roomKey(key); return alone.has(id) && !drawn.has(id) && pane.get(id)!.withLead; });
    return own.length ? [...live, ...own] : live; }, [live, owner, drawn, alone, pane]);
  const elsewhere = useMemo(() => saidElsewhere(pane, owner, sent, drawn, alone), [pane, owner, sent, drawn, alone]);
  return { items, elsewhere };
}

// Whom main's newest record still owes a message: they refused it and were not sent it again since.
export function owedNow(projectId: string, terminalId: string, messageId: string, team: readonly RoomMember[]): SeatDelivery[] {
  knowTeam(team);
  const entry = (panes.get(paneKey(projectId, terminalId)) ?? EMPTY).get(roomKey(messageId));
  if (!entry || entry.speaker.kind !== 'owner' || !isCurrent(terminalId, entry)) return [];
  const [said] = liveItems([entry.withLead ? { ...entry, withLead: undefined } : entry]);
  return (said?.kind === 'say' ? said.deliveries : []).filter(delivery => deliveryTold(delivery) === 'refused');
}

// The roles' talk one run took part in, from the live entries of the project's panes (main records a talk in the pane of the lead that sent the runs):
// what a member window shows of it. No run, no talk.
export function useRunTalk(projectId: string, terminalIds: readonly string[], runId: string | null): TalkMessage[] {
  const ids = terminalIds.join('\n');
  useEffect(() => { for (const id of terminalIds) follow(projectId, id); }, [projectId, ids]);
  const subscribe = useMemo(() => (listener: () => void) => subscribeTerminals(terminalIds, listener), [ids]);
  const stamp = useSyncExternalStore(subscribe, () => terminalIds.map(id => terminalRevisions.get(id) ?? 0).join(','), () => '');
  return useMemo(() => runId ? runTalk(terminalIds.flatMap(id => [...panes.get(paneKey(projectId, id))?.values() ?? []]), runId) : [], [stamp, projectId, ids, runId]);
}
