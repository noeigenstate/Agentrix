// The owner's drafts of each terminal, and the copy of them main keeps across a run-mode switch (contract addendum). The drafts live here, in the
// window, by terminal: a switch, a failed one or a new session moves none of them, and no draft is ever sent by this file. Main takes a copy while a
// switch is preparing, since its switch waits for one. That copy has one use: a window that holds nothing for the terminal (it was loaded meanwhile)
// takes it once. At any other time a copy that arrives is taken off the entry and its content ignored, so none makes or removes a draft.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MentionTarget, MessageQuote } from '../reading/feed-parts';
import { takeFirstMessage } from '../../shared/first-message.ts';
import { anotherConversation, deliveryTold, ROOM_TOLD, takesPlace, type DeliveryTold, type RoomTold } from '../../shared/room-types.ts';
import { onWorkspaceGone, showingOf, terminalGone } from '../../shared/workspace-gone.ts';
import { nativeBridge, type NativeDraft, type NativeHandoffReceipt, type NativePendingInput, type SwitchState } from './native-bridge.ts';
import { resolveSwitch, takeHandoff, useNativeEntry } from './native-store.ts';

// ── The drafts of a terminal ──
// One draft of the owner's, always whole: its words, its pictures, the message it quotes and the members it goes to (none: the lead). It is in the
// message box or among the unsent ones, and keeps its id on the way; no part of it ever joins another draft.
export type Draft = { id: string; text: string; images: string[]; quote: MessageQuote | null; targets: MentionTarget[] };
type DraftPatch = Partial<Omit<Draft, 'id'>>;
export const blankDraft = (): Draft => ({ id: crypto.randomUUID(), text: '', images: [], quote: null, targets: [] });
// Spaces and line breaks are words the owner typed too.
export const isBlank = ({ text, images, quote, targets }: Draft) => !text && !images.length && !quote && !targets.length;

// hidden: the messages the conversation shows no card of (any more): each waits among the unsent drafts, was sent again or was discarded.
// rooms: the room's messages (by id) the sends of this window stand for, from before they go out, each with its members: one who refuses waits among the
// unsent drafts, so the bubble offers no second way to send it. Kept once a send is over too, as long as its terminal.
export type TerminalDrafts = { box: Draft; unsent: readonly Draft[]; hidden: ReadonlySet<string>; rooms: ReadonlyMap<string, readonly string[]> };
const NONE: TerminalDrafts = { box: { id: 'none', text: '', images: [], quote: null, targets: [] }, unsent: [], hidden: new Set(), rooms: new Map() };
const held = new Map<string, TerminalDrafts>(), listeners = new Set<() => void>();
// The refused messages a session's conversation shows as cards, of the session last drawn in each terminal.
const cards = new Map<string, { sessionId: string; messages: readonly NativePendingInput[] }>();
// The record of each send of a terminal (A send, below), as long as main may still say something of it.
const sends = new Map<string, Sent[]>();
// Each message to the roles and the session it went out in, answered or not, until its conversation is left: its bubble goes with that one alone.
type Said = Pick<Sent, 'session' | 'roomId'>;
const said = new Map<string, readonly Said[]>(), saidIn = (terminalId: string) => said.get(terminalId) ?? [];
// The session the owner asked to leave for another conversation, until the window knows that one began: by its room's push, by another session drawn in its
// place or by main's answer. The first of them moves the terminal on (conversationIn, room-types.ts); those after it find nothing here and change nothing.
const leaving = new Map<string, string>();
const moveOn = (terminalId: string) => { leaving.delete(terminalId); anotherConversation(terminalId); };
const tell = () => listeners.forEach(listener => listener());
// Listened to from the start: nothing is kept here before it, so nothing outlives its terminal, whatever was kept first. A first message still waiting for
// the session to start (first-message.ts) goes as well.
onWorkspaceGone(({ terminalIds }) => {
  for (const id of terminalIds) { for (const kept of [held, cards, sends, said, leaving]) kept.delete(id); takeFirstMessage(id); }
  tell();
});
export const watchDrafts = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const draftsOf = (terminalId: string) => held.get(terminalId) ?? NONE;

function keep(terminalId: string, change: (now: TerminalDrafts) => Partial<TerminalDrafts>) {
  // What comes late for a closed terminal takes nothing back.
  if (terminalGone(terminalId)) return;
  const now = held.get(terminalId) ?? { ...NONE, box: blankDraft() };
  held.set(terminalId, { ...now, ...change(now) }); tell();
}

export const writeBox = (terminalId: string, patch: DraftPatch) => keep(terminalId, ({ box }) => ({ box: { ...box, ...patch } }));
// The draft in the box was sent: the box begins another one.
export const emptyBox = (terminalId: string) => keep(terminalId, () => ({ box: blankDraft() }));
// The id of the draft in the box, for an answer that comes later (the team, a picture read, dictation): it changes that draft only, with `reviseDraft`.
export function holdBox(terminalId: string) {
  if (!held.has(terminalId)) keep(terminalId, () => ({}));
  return draftsOf(terminalId).box.id;
}
// The draft with this id wherever it is now, in the box or among the unsent ones; none once it was sent or is gone.
export function draftOf(terminalId: string, id: string) {
  const { box, unsent } = draftsOf(terminalId);
  return box.id === id ? box : unsent.find(draft => draft.id === id);
}
const swapDraft = (terminalId: string, old: Draft, next: Draft | null) => keep(terminalId, ({ box, unsent }) => box === old ? { box: next ?? blankDraft() }
  : { unsent: unsent.flatMap(draft => draft === old ? next ?? [] : draft) });
export function reviseDraft(terminalId: string, id: string, change: (draft: Draft) => DraftPatch) {
  const draft = draftOf(terminalId, id);
  if (draft) swapDraft(terminalId, draft, { ...draft, ...change(draft) });
}
export const hideCard = (terminalId: string, messageId: string) => keep(terminalId, ({ hidden }) => ({ hidden: new Set(hidden).add(messageId) }));
// Adds whole drafts to the unsent ones.
export const setAside = (terminalId: string, added: readonly Draft[]) => keep(terminalId, ({ unsent, hidden }) => ({
  unsent: [...unsent, ...added.filter(draft => !isBlank(draft) && !unsent.some(other => other.id === draft.id))],
  hidden: new Set([...hidden, ...added.map(draft => draft.id)]) }));

// A message as a draft of its own; what it quoted is in its words already.
export const asDraft = ({ clientMessageId, text, images = [] }: NativePendingInput): Draft => ({ ...blankDraft(), id: clientMessageId, text, images });

// ── A send ──
// One send of the owner's is one record: the draft it was, whole, and how it stands with each one it went to (the lead, a role by its seat). Only what main
// says outright changes that: taken (it has the message or began on it), refused, or unknown (main says so, or nothing more will come of it: loseTouch).
// A call without an error, an answer that leaves somebody out and a message main still keeps for somebody say nothing yet, so the way stays pending.
// The unsent drafts follow from the records: whoever refused a send, or may not have got it, stands on one draft of it, whole and once, from then on.
export const LEAD = '';
export type Told = DeliveryTold;
// A draft of the send the owner took back: as it was then, the ways it stood for (the owner's to deal with from there), and as it went out again.
type TakenBack = { draft: Draft; ways: Set<string>; sent?: Draft };
// session: the one it went out in, which tells its conversation; messageId: the lead's message; roomId: the roles', by which the room tells what becomes of
// it. Both ids are given here, before anything goes out, so whatever main says first finds its record. listed: the id of its draft among the unsent ones.
export type Sent = { terminalId: string; showing: number; session: string; draft: Draft; messageId: string; roomId: string; ways: Map<string, Told | 'pending'>;
  listed: string; back: TakenBack[] };
const sendsOf = (terminalId: string) => sends.get(terminalId) ?? [];
// Whether the lead's message went out as a send of this window, whose record tells what becomes of it.
export const isRecorded = (terminalId: string, messageId: string) => sendsOf(terminalId).some(send => send.messageId === messageId);
const isOpen = ({ ways }: Sent) => [...ways.values()].some(state => state === 'pending' || state === 'unknown');
// The ways its draft among the unsent ones stands for.
const owed = ({ ways, back }: Sent) => [...ways.keys()].filter(way => ['refused', 'unknown'].includes(ways.get(way)!) && !back.some(taken => taken.ways.has(way)));

const wayOf = (target: MentionTarget) => target.lead ? LEAD : target.seat;
// A draft with no marks is the lead's.
const goesTo = ({ targets }: Draft, way: string) => targets.length ? targets.some(target => wayOf(target) === way) : way === LEAD;
const sameWords = (a: Draft, b: Draft) => same([a.text, a.images, a.quote], [b.text, b.images, b.quote]);
function without(draft: Draft, way: string): Draft | null {
  const targets = draft.targets.filter(target => wayOf(target) !== way);
  return targets.length ? { ...draft, targets } : null;
}

export function sendOut(terminalId: string, session: string, draft: Draft, ways: readonly string[] = [LEAD]): Sent {
  for (const { back } of sendsOf(terminalId)) for (const taken of back) if (taken.draft.id === draft.id) taken.sent ??= draft;
  const send: Sent = { terminalId, showing: showingOf(terminalId), session, draft, messageId: crypto.randomUUID(), roomId: crypto.randomUUID(),
    ways: new Map(ways.map(way => [way, 'pending'])), listed: draft.id, back: [] };
  if (terminalGone(terminalId)) return send;
  sends.set(terminalId, [...sendsOf(terminalId), send]);
  const seats = ways.filter(way => way !== LEAD);
  if (!seats.length) return send;
  standFor(terminalId, send.roomId, seats);
  said.set(terminalId, [...saidIn(terminalId), { session, roomId: send.roomId }]);
  return send;
}
// From now on the records stand for these members of the room's message: one a send went out as, or one from before them the owner sends again.
export const standFor = (terminalId: string, roomId: string, seats: readonly string[]) => keep(terminalId, ({ rooms }) =>
  ({ rooms: new Map(rooms).set(roomId, [...rooms.get(roomId) ?? [], ...seats]) }));
// Its draft among the unsent ones as the record has it now; main's card of the same message is that draft too. A member the owner added to it stays.
function list(send: Sent) {
  const { terminalId, draft, messageId, listed, ways } = send, stands = owed(send);
  keep(terminalId, ({ unsent, hidden }) => {
    const now = unsent.find(other => other.id === listed), added = now?.targets.filter(target => !ways.has(wayOf(target))) ?? [];
    const next = stands.length || added.length ? { ...now ?? draft, id: listed, targets: [...draft.targets.filter(target => stands.includes(wayOf(target))), ...added] } : null;
    return { unsent: now ? unsent.flatMap(other => other === now ? next ?? [] : other) : next ? [...unsent, next] : unsent,
      hidden: stands.includes(LEAD) ? new Set(hidden).add(messageId) : hidden };
  });
}
// What main said of one way, by the rule the bubbles follow too (takesPlace). Anything that comes for a terminal closed meanwhile is nobody's, also when its
// id shows again. On a draft the owner took back and left as it was, whoever has the message goes off it, and whoever refused it is simply no longer unknown; one the owner made something else of is
// theirs, so a refusal then stands as a draft of its own, as the message was sent.
function settle(send: Sent, way: string, told: Told | null, answer = false) {
  const { terminalId, ways, back } = send, state = ways.get(way), before = state === 'pending' ? null : state;
  if (before === undefined || !told || told === before || !takesPlace(told, before, answer) || showingOf(terminalId) !== send.showing) return;
  ways.set(way, told);
  const mine = back.find(taken => taken.ways.has(way));
  if (mine) {
    const now = mine.sent ?? draftOf(terminalId, mine.draft.id), asItWas = !!now && sameWords(now, mine.draft) && goesTo(now, way);
    if (told === 'taken' || !asItWas) mine.ways.delete(way);
    if (told === 'taken' && asItWas && !mine.sent) swapDraft(terminalId, now, without(now, way));
  }
  list(send);
  // The lead's message can still be refused once it was delivered (its record goes with its conversation); roles that all answered are done.
  if (!isOpen(send) && !ways.has(LEAD)) sends.set(terminalId, sendsOf(terminalId).filter(other => other !== send));
}
// The answer to the call that sent it. Main's own record of the message (hearLead, hearRoom) is the later and better word, so this one never undoes it.
export const answerSend = (send: Sent, way: string, told: Told | null) => settle(send, way, told, true);
// What main's events say of the lead's messages.
export function hearLead(terminalId: string, toldOf: (messageId: string) => Told | null) {
  for (const send of sendsOf(terminalId)) { const told = toldOf(send.messageId); if (told) settle(send, LEAD, told); }
}
// What its room says of the roles', by the message's id, the moment it comes (ROOM_TOLD): no view need be drawn for it.
function hearRoom(event: Event) {
  const { terminalId, messages, renewed } = (event as CustomEvent<RoomTold>).detail;
  for (const { messageId, deliveries } of messages) for (const delivery of deliveries) {
    const send = sendsOf(terminalId).find(other => other.roomId === messageId);
    if (send && 'seat' in delivery.target) settle(send, delivery.target.seat, deliveryTold(delivery));
  }
  // The room moved the terminal on already (useRoomLive.ts).
  if (renewed) leaving.delete(terminalId);
}
// Whoever is still pending may or may not have the message: the lead once its connection or its session is gone (only), and everybody once the owner
// begins another conversation. Main goes on delivering to the roles across a switch of the lead and tells how it ended, so that alone leaves them pending.
// of: the sends it is said of, all of the terminal's when left out. A conversation left takes its messages to the roles off the screen too: the window event
// agentrix:conversation-left names them to the stores that draw them (their bubbles, room-mentions.ts, and the room's own copies, useRoomLive.ts).
export function loseTouch(terminalId: string, of: (send: Said) => boolean = () => true, only?: typeof LEAD) {
  for (const send of sendsOf(terminalId).filter(of)) for (const [way, state] of send.ways) {
    if (state === 'pending' && (only === undefined || way === only)) settle(send, way, 'unknown');
  }
  const left = only === undefined ? saidIn(terminalId).filter(of) : [];
  if (!left.length) return;
  said.set(terminalId, saidIn(terminalId).filter(message => !left.includes(message)));
  window.dispatchEvent(new CustomEvent('agentrix:conversation-left', { detail: { terminalId, messageIds: left.map(({ roomId }) => roomId) } }));
}
// The owner asks for another conversation from this session; what comes back is called with whether main began it, and says whether the window learns of it
// only now. The new one can be drawn, and written in, before main's answer arrives, so only the old one's messages are left: those sent when it was asked
// for, and any that went out from the same session after.
export function leaveConversation(terminalId: string, session: string) {
  const out = new Set([...sendsOf(terminalId), ...saidIn(terminalId)].map(({ roomId }) => roomId));
  leaving.set(terminalId, session);
  return (begun: boolean) => {
    const still = leaving.get(terminalId) === session;
    if (!begun) { if (still) leaving.delete(terminalId); return false; }
    if (still) moveOn(terminalId);
    loseTouch(terminalId, send => out.has(send.roomId) || send.session === session);
    return still;
  };
}
// Whether the draft stands for somebody who may have got it.
export const isUnsure = (terminalId: string, draft: Draft) => sendsOf(terminalId).some(({ ways, listed, back }) => {
  const taken = back.find(other => !other.sent && other.draft.id === draft.id && sameWords(other.draft, draft));
  return [...listed === draft.id ? ways.keys() : taken?.ways ?? []].some(way => ways.get(way) === 'unknown' && goesTo(draft, way));
});

// An unsent draft changes places with what the box holds; whoever it stood for is the owner's to deal with from then on.
export function takeUnsent(terminalId: string, id: string) {
  const { box, unsent } = draftsOf(terminalId), found = unsent.find(draft => draft.id === id), send = sendsOf(terminalId).find(({ listed }) => listed === id);
  if (!found) return;
  if (send) { send.back.push({ draft: found, ways: new Set(owed(send)) }); send.listed = crypto.randomUUID(); }
  keep(terminalId, () => ({ box: found, unsent: [...unsent.filter(draft => draft !== found), ...isBlank(box) ? [] : [box]] }));
}

// messages: the refused ones a session's conversation shows as cards, none of them a send of this window. They go with the conversation: once another session
// is drawn in the terminal they wait among the unsent drafts, and a lead that has not answered by then is not sure to have the sends of the one before.
export function keepCards(terminalId: string, sessionId: string, messages: readonly NativePendingInput[]) {
  // Every session drawn comes by here, so the room is heard before anything is sent. Adding the same listener again adds nothing.
  window.addEventListener?.(ROOM_TOLD, hearRoom);
  if (terminalGone(terminalId)) return;
  const before = cards.get(terminalId);
  cards.set(terminalId, { sessionId, messages });
  if (!before || before.sessionId === sessionId) return;
  if (leaving.get(terminalId) === before.sessionId) moveOn(terminalId);
  const { hidden } = draftsOf(terminalId);
  setAside(terminalId, before.messages.filter(({ clientMessageId }) => !hidden.has(clientMessageId)).map(asDraft));
  loseTouch(terminalId, send => send.session !== sessionId, LEAD);
  sends.set(terminalId, sendsOf(terminalId).filter(isOpen));
}
// Main's copy, for a window that holds nothing for the terminal; it has no quote and no @ marks.
export function restoreDrafts(terminalId: string, { text, images, undelivered }: NativeDraft) {
  if (held.has(terminalId)) return;
  writeBox(terminalId, { text, images });
  setAside(terminalId, undelivered.map(asDraft));
}

// ── The copy main takes ──
export type DraftOffer = Omit<NativeDraft, 'version'>;
// The unsent drafts as main takes them; one with neither words nor pictures it would refuse.
export const forMain = (unsent: readonly Draft[]): NativePendingInput[] => unsent.filter(({ text, images }) => !!text || images.length > 0)
  .map(({ id, text, images }) => ({ clientMessageId: id, text, images }));
// A card nobody offers a draft for (the raw terminal has no message box) hands over this one, so its switch is never left waiting for a draft.
const NO_DRAFT: DraftOffer = { text: '', images: [], undelivered: [] };
// Main refuses a copy beyond its limits (validate.cjs `validImages`, `validHandoff`) and its switch then fails, so the copy stays within them and the rest
// is in the window only: the last 100 messages, 262,144 characters each, these picture formats, 10 MiB each, eight a message and 32 MiB for the whole answer.
const TRANSFERABLE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_UNSENT = 100, MAX_TEXT = 262144, MAX_IMAGES = 8, MAX_IMAGE = 10 * 1024 * 1024, MAX_ANSWER = 32 * 1024 * 1024;
// Room for the answer around the draft (`handoff`, `changeId`, `version`); each picture also takes its two quotes and a comma.
const FRAME = 256, PER_IMAGE = 3;
const plain = (text: string) => text.length <= MAX_TEXT && !text.includes('\0');
// Words come before pictures, the box before the messages, and a newer message before an older one.
const carriable = (draft: DraftOffer): DraftOffer => {
  const text = plain(draft.text) ? draft.text : '';
  let room = MAX_ANSWER - FRAME - JSON.stringify(text).length;
  const newest = draft.undelivered.slice(-MAX_UNSENT).reverse().filter(message => {
    const size = JSON.stringify({ ...message, images: [] }).length + 1, fits = plain(message.text) && size <= room;
    if (fits) room -= size;
    return fits;
  });
  const fit = (images: string[]) => {
    const kept: string[] = [];
    for (const image of images) {
      if (kept.length === MAX_IMAGES || image.length > MAX_IMAGE || image.length + PER_IMAGE > room || !TRANSFERABLE.test(image)) continue;
      kept.push(image); room -= image.length + PER_IMAGE;
    }
    return kept;
  };
  const images = fit(draft.images);
  // A message left with neither words nor pictures is one main would refuse.
  const undelivered = newest.flatMap(message => {
    if (!message.images) return [message];
    const kept = fit(message.images);
    return message.text || kept.length ? [{ ...message, images: kept }] : [];
  }).reverse();
  return { text, images, undelivered };
};
// Whether two drafts hold the same words and pictures. A picture is a long data URL the box keeps as the same string while the owner
// types, so comparing field by field (=== on each string) costs nothing per key, where serializing the draft copied every picture each time.
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, index) => same(value, b[index]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
};

// What a view reads and calls. `locked`: a switch is under way, so main takes no message (the draft can still be written); `offer` states the drafts as
// they are now (call it when they change); `incoming` is main's copy and `take` takes it off the terminal's entry.
export type Handoff = { locked: boolean; offer(draft: DraftOffer): void; incoming: NativeDraft | null; take(): NativeDraft | null };
const UNDER_WAY: ReadonlySet<string> = new Set(['preparing', 'switching', 'rolling-back']);
const acceptedBy = (value: unknown, changeId: number, version: number) => {
  const receipt = value as Partial<NativeHandoffReceipt> | null;
  return receipt?.accepted === true && receipt.changeId === changeId && receipt.version === version;
};

export function useHandoff(terminalId: string, sessionId: string | null, switchState: SwitchState | null | undefined): Handoff {
  const entry = useNativeEntry(terminalId), state = resolveSwitch(switchState, entry);
  const changeId = state?.phase === 'preparing' ? state.changeId : null;
  // Events can arrive before the workspace broadcast changes its runtime id. Use the binding of this change,
  // and retry when that binding catches up rather than waiting for another switch-state event.
  const runtimeId = (entry?.model.switchState?.changeId === state?.changeId ? entry?.model.identity?.runtimeSessionId : null)
    ?? sessionId ?? entry?.model.identity?.runtimeSessionId ?? terminalId;
  // The offered draft is kept in a ref, so typing does not render the parent; each change of it is a new version (main says which it accepted),
  // and only while preparing does a change wake the sender below.
  const offered = useRef({ draft: NO_DRAFT, version: 0 }), preparing = useRef(false), [woken, wake] = useState(0);
  const asking = useRef(''), accepted = useRef('');
  preparing.current = changeId !== null;
  const offer = useCallback((draft: DraftOffer) => {
    if (same(offered.current.draft, draft)) return;
    offered.current = { draft, version: offered.current.version + 1 };
    if (preparing.current && !asking.current) wake(count => count + 1);
  }, []);
  // One answer at a time for a change: what is typed while main takes one goes in the next, so the pictures are not sent again for every key. One main
  // did not accept is offered again with the next update of the switch.
  useEffect(() => {
    const bridge = nativeBridge(), { draft, version } = offered.current, to = `${runtimeId}/${changeId}`, key = `${to}/${version}`;
    if (changeId === null || !bridge || asking.current === to || accepted.current === key) return;
    asking.current = to;
    const settled = (taken: boolean) => {
      if (asking.current !== to) return;
      asking.current = '';
      if (taken) accepted.current = key;
      if (offered.current.version !== version) wake(count => count + 1);
    };
    void bridge.answer(terminalId, runtimeId, `handoff-${changeId}`, { handoff: { changeId, draft: { version, ...carriable(draft) } } })
      .then(result => settled(result.ok && acceptedBy(result.value, changeId, version)), () => settled(false));
  }, [terminalId, changeId, runtimeId, state, woken]);
  return { locked: !!state && UNDER_WAY.has(state.phase), offer, incoming: entry?.handoff?.draft ?? null, take: () => takeHandoff(terminalId) };
}
