// The owner's drafts of each terminal, and the copy of them main keeps across a run-mode switch (contract addendum). The drafts live here, in the
// window, by terminal: a switch, a failed one or a new session moves none of them, and no draft is ever sent by this file. Main waits for a copy before
// switching and keeps it current until the switch ends. That copy has one use: a window that holds nothing for the terminal (it was loaded meanwhile)
// takes it once. At any other time a copy that arrives is taken off the entry and its content ignored, so none makes or removes a draft.
// The window keeps a copy of its own across a reload (draft-keep.ts), with the messages still on their way. Main's then only adds the refused messages no draft
// was made of, and the words typed in the box after the window's was last written (revisions).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MentionTarget, MessageQuote } from '../reading/feed-parts';
import { anotherConversation, asKnown, CONVERSATION_LEFT, copyTarget, deliveryTold, isPerson, isStranger, knowTeam, namedNow, ROOM_RETURNED, ROOM_TOLD, RUNS_KNOWN, STRANGER, takesPlace,
  unlisted, wayTo, wordsOn, type DeliveryTold, type RoomMember, type RoomReturned, type RoomTold } from '../../shared/room-types.ts';
import { formatReplicaName, replicaOfSeat } from '../../shared/role-steps.ts';
import type { AttachedFile, KeptTarget, ReturnedDraft } from '../../shared/types';
import { heldFirstMessage, keepWordsWith, moveWords, returnFirstMessage, sendDraft, startFirstMessage } from '../../shared/first-message.ts';
import { onFirstWorkspace, onWorkspaceGone, showingOf, terminalGone } from '../../shared/workspace-gone.ts';
import { nativeBridge, type NativeDraft, type NativeHandoffReceipt, type NativePendingInput, type NativeSnapshot, type ShownTarget, type SwitchState } from './native-bridge.ts';
import { tellBox } from './composer-state.ts';
import { apart, putAway, takenOut, type KeptClip, type VideoClip } from './draft-clip.ts';
import { countRead, dropReads, readsOf, watchReads, type DraftRead } from './draft-reads.ts';
import { dropCopy, dropOthers, hasPictures, isTold, keepCopy, keepWith, readCopy, tellAll, tellOf, wayOf, type TypedWords, type WithClip } from './draft-keep.ts';
export { wayOf };
export { attachedWords, together } from './draft-clip.ts';
export type { VideoClip };
import { resolveSwitch, takeHandoff, useNativeEntry, type NativeEntry } from './native-store.ts';

// ── The drafts of a terminal ──
// One draft of the owner's, always whole: its words, its pictures, its video (clip) and its files (what is still being read is in draft-reads.ts), the message it
// quotes and the members it goes to (none: the lead). It is in the message box or among the unsent ones, and keeps its id on the way; no part of it ever joins another draft.
// missing: how many of its pictures were not kept; nobody: whom it was for cannot be told, so the owner has to say it. Both stay until they see to it.
// from: the send it came back from, for as long as it still is that message: what main says of that send changes the draft (settle), and it goes out as that
// message sent again. ways: the members it stands for. The owner making anything else of it ends that for good (amend).
// why: main's reason for each one who refused it, by its way (A send, below), a sentence or a code the view has words for, empty where main gave none.
// doubt: the same of each one who may have it or not, where main says why nobody can tell: apart, since no refusal is told of them.
// kept: an earlier start left it, the box held it or it was sent and waits, so it is on the disk as long as it is unsent (draft-keep.ts), whoever it came back from.
// waits: what was still being read as it was sent, none for one behind another that waits: it goes by itself in its turn (below).
// notRead: how many of what was attached to it were still being read as an earlier start or page ended, until the owner attaches another.
// first: it is the first message of a pane, sent before its conversation began, and waits for that (The first message, below). at: when it was sent; goes: with a start.
// stands: why it did not go by itself though it was sent, until it is in the box again. Main has this, notRead and unread on the disk too.
// gone: the names of those it was for whom the team has no more, until the owner chooses whom it goes to; unchecked: an earlier start left it for members the team was not asked for yet (nameTargets).
// unread: why something attached to it could not be read, until the owner attaches another or it is sent.
export type Draft = { id: string; text: string; images: string[]; quote: MessageQuote | null; clip: VideoClip | null; files: AttachedFile[]; targets: MentionTarget[];
  missing?: number; nobody?: true;
  from?: From; why?: Reasons; doubt?: Reasons; kept?: true; waits?: readonly DraftRead[]; first?: { at: number; goes: boolean }; notRead?: number; stands?: ReturnedDraft['stands']; unread?: string; gone?: string[]; unchecked?: true };
type Reasons = Readonly<Record<string, string>>;
type From = { send: Sent; ways: readonly string[] };
type DraftPatch = Partial<Pick<Draft, 'text' | 'images' | 'quote' | 'clip' | 'files' | 'targets' | 'notRead' | 'unread' | 'nobody' | 'gone'>>;
export const blankDraft = (): Draft => ({ id: crypto.randomUUID(), text: '', images: [], quote: null, clip: null, files: [], targets: [] });
// Spaces and line breaks are words the owner typed too, and pictures that were not kept are still what the message was.
export const isBlank = ({ id, text, images, quote, clip, files, targets, missing, notRead }: Draft) =>
  !text && !images.length && !quote && !clip && !files.length && !targets.length && !missing && !notRead && !readsOf(id).length;

// hidden: the messages the conversation shows no card of (any more): each waits among the unsent drafts, was sent again or was discarded.
// again: the room's messages (by id) this window sent again, with the members it sent them to. rooms: those it has in hand, sent again or on a draft that still
// is that message: the room offers no second way to send them to those members.
// alone: the room's messages (by id) the lead got as well and refused: no bubble of the lead's shows what became of the members', so the room draws them.
export type TerminalDrafts = { box: Draft; unsent: readonly Draft[]; hidden: ReadonlySet<string>; again: ReadonlyMap<string, readonly string[]>;
  rooms: ReadonlyMap<string, readonly string[]>; alone: ReadonlySet<string> };
const NONE: TerminalDrafts = { box: { id: 'none', text: '', images: [], quote: null, clip: null, files: [], targets: [] }, unsent: [], hidden: new Set(), again: new Map(), rooms: new Map(),
  alone: new Set() };
const held = new Map<string, TerminalDrafts>(), listeners = new Set<() => void>();
// The refused messages a session's conversation shows as cards, of the session last drawn in each terminal.
type Cards = { sessionId: string; messages: readonly ReturnedCard[]; whyOf: (messageId: string) => string };
const cards = new Map<string, Cards>();
// The record of each send of a terminal (A send, below), as long as main may still say something of it.
const sends = new Map<string, readonly Sent[]>();
// The session the owner asked to leave for another conversation, until the window knows that one began (room-types.ts): by its room's push, by another session
// drawn in its place or by main's answer. Those after the first find nothing here and change nothing.
const leaving = new Map<string, string>();
// The terminals whose copy of a page before was looked for, and those it was found for, until main's copy came as well (restoreDrafts).
const looked = new Set<string>(), recalled = new Set<string>();
// What the box held before the app started (askTyped), until the conversation is read and they are in the box (placeTyped), and there until the owner changes them.
// The messages refused before it are drafts as any other from main's answer on.
type TypedBack = Omit<TypedWords, 'clip' | 'files'> & { clip: VideoClip | null; files: AttachedFile[]; at: number; talked: boolean; started: number; placed?: Draft };
const typedBack = new Map<string, TypedBack>();
export const typedOf = (terminalId: string) => typedBack.get(terminalId);
// How often the drafts of a terminal changed, going on across a reload. Main's copies take their versions from it, so of main's and the window's the one with the
// higher count is the newer.
const revisions = new Map<string, number>();
const revisionOf = (terminalId: string) => revisions.get(terminalId) ?? 0;
const reachRevision = (terminalId: string, revision: number) => revisions.set(terminalId, Math.max(revisionOf(terminalId), revision));
// Main's receipts of the lead's messages, of the session each terminal's card was last drawn with.
const receipts = new Map<string, NativeEntry['model']['receipts'] | undefined>();
const tell = () => listeners.forEach(listener => listener());
// Listened to from the start: nothing is kept here before it, so nothing outlives its terminal, whatever was kept first.
function forget(terminalIds: readonly string[]) {
  for (const id of terminalIds) {
    const drafts = everyDraft(id);
    for (const kept of [held, cards, sends, leaving, looked, recalled, typedBack, revisions, receipts, senders, asked]) kept.delete(id);
    // Only then, so the end of a read sends none of those that waited for it.
    drafts.forEach(draft => dropReads(draft.id));
    dropCopy(id);
  }
  tell();
}
onWorkspaceGone(({ terminalIds }) => forget(terminalIds));
onFirstWorkspace(dropOthers);
export const watchDrafts = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const draftsOf = (terminalId: string) => held.get(terminalId) ?? NONE;

// The lead's way; a role's is its seat, or a run where the owner chose one copy of it or nobody knows its seat (wayTo).
export const LEAD = '';
// The members of the room's message a draft stands for: none once that was said in a conversation left, so it is the owner's own message and claims no other.
const rolesOf = ({ send, ways }: From) => send.left ? [] : ways.filter(way => way !== LEAD);
// Those it stands for who may have it already.
const doubtsOf = ({ from }: Draft) => from?.ways.filter(way => from.send.ways.get(way) === 'unknown') ?? [];
const isDoubted = (draft: Draft) => !!draft.doubt || doubtsOf(draft).length > 0;
const linksOf = ({ box, unsent, again }: TerminalDrafts) => [again, box.from, ...unsent.map(({ from }) => from)];
function roomsOf({ box, unsent, again }: TerminalDrafts) {
  const rooms = new Map(again);
  for (const { from } of [box, ...unsent]) if (from && rolesOf(from).length) rooms.set(from.send.roomId, [...new Set([...rooms.get(from.send.roomId) ?? [], ...rolesOf(from)])]);
  return rooms;
}
// Every draft kept names the copies it goes to by their runs' numbers as they are known by then, whichever came first; the same draft when it does already.
function numbered(draft: Draft): Draft {
  const targets = draft.targets.map(asKnown);
  return targets.some((target, index) => target !== draft.targets[index]) ? { ...draft, targets } : draft;
}
function keep(terminalId: string, change: (now: TerminalDrafts) => Partial<Omit<TerminalDrafts, 'rooms'>>) {
  // What comes late for a closed terminal takes nothing back.
  if (terminalGone(terminalId)) return;
  lookUp(terminalId);
  const now = held.get(terminalId) ?? { ...NONE, box: blankDraft() }, next = { ...now, ...change(now) }, before = linksOf(now);
  next.box = numbered(next.box);
  if (next.unsent.some(draft => numbered(draft) !== draft)) next.unsent = next.unsent.map(numbered);
  const links = linksOf(next);
  // The same map as long as it says the same, so a key typed in the box draws nothing of the room again.
  if (links.length !== before.length || links.some((link, index) => link !== before[index])) next.rooms = roomsOf(next);
  held.set(terminalId, next); revisions.set(terminalId, revisionOf(terminalId) + 1);
  const { box } = next, typed = (['id', 'images', 'quote', 'clip', 'files', 'targets'] as const).every(part => box[part] === now.box[part]) && box.text !== now.box.text;
  keepCopy(terminalId, copyOf, next.unsent === now.unsent && typed && !!box.text);
  tell();
}
// Only the sends changed, which the copy has and nothing draws.
function keepSends(terminalId: string) {
  if (terminalGone(terminalId)) return;
  holdBox(terminalId);
  keepCopy(terminalId, copyOf, false);
}

// The list is drawn again for what it shows of the sends.
const listAgain = (terminalId: string) => keep(terminalId, ({ unsent }) => ({ unsent: [...unsent] }));

const swapDraft = (terminalId: string, old: Draft, next: Draft | null) => keep(terminalId, ({ box, unsent }) => box === old ? { box: next ?? blankDraft() }
  : { unsent: unsent.flatMap(draft => draft === old ? next ?? [] : draft) });
// What the owner makes of a draft, in the box or wherever it is by then. Other words, another quote, other members, or one of its pictures, files or its video taken out, make it a
// message of its own at once: it names none it sends again, nothing main says of that one changes it any more, and the room has its way to send that one again.
// A picture more leaves it the message it is, and makes up for those that were not kept. Not so one that may have arrived: main's proof of that takes the draft away, so with
// anything added to it, or being read into it, it is a message of its own too.
function amend(terminalId: string, old: Draft, patch: DraftPatch) {
  const next: Draft = { ...old, ...patch }, to = ({ targets }: Draft) => targets.map(wayOf).sort();
  const own = next.text !== old.text || !same(next.quote, old.quote) || !same(to(next), to(old)) || !old.images.every(image => next.images.includes(image))
    || !!old.clip && !same(next.clip, old.clip) || !old.files.every(file => next.files.includes(file))
    || isDoubted(next) && (readsOf(next.id).length > 0 || !same([next.images, next.clip, next.files], [old.images, old.clip, old.files]));
  if (own) { delete next.from; delete next.why; delete next.doubt; }
  if (next.images.length > old.images.length || next.clip && !old.clip) delete next.missing;
  if (next.images.length > old.images.length || next.clip && !old.clip || next.files.length > old.files.length) delete next.notRead;
  if (next.targets.length || !next.nobody) delete next.nobody;
  if (!next.gone || !patch.gone && !same(to(next), to(old))) delete next.gone;
  if (!next.notRead) delete next.notRead;
  if (!next.unread) delete next.unread;
  if (isBlank({ ...next, missing: undefined, notRead: undefined })) { if (next.notRead) delete next.unread; delete next.missing; delete next.notRead; delete next.nobody; delete next.gone; }
  swapDraft(terminalId, old, next);
  if (old.from && !next.from && old.from.send.resendOf) sentAgain(terminalId, old.from.send.resendOf, rolesOf(old.from), false);
}
export function writeBox(terminalId: string, patch: DraftPatch) { holdBox(terminalId); amend(terminalId, draftsOf(terminalId).box, patch); }
export function reviseDraft(terminalId: string, id: string, change: (draft: Draft) => DraftPatch) {
  const draft = draftOf(terminalId, id);
  if (draft) amend(terminalId, draft, change(draft));
}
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
// The terminal a draft is in now: one of a pane goes along to the pane its box is handed.
export const holderOf = (terminalId: string, id: string) => draftOf(terminalId, id) ? terminalId : [...held.keys()].find(other => draftOf(other, id)) ?? terminalId;
// An unsent draft changes places with what the box holds.
export function takeUnsent(terminalId: string, id: string) {
  leaveTurn(terminalId, id);
  const { box, unsent } = draftsOf(terminalId), found = unsent.find(draft => draft.id === id);
  if (!found) return;
  keep(terminalId, ({ hidden }) => ({ box: ownersAgain(found), unsent: [...unsent.filter(draft => draft !== found), ...isBlank(box) ? [] : [{ ...box, kept: true as const }]],
    hidden: new Set(hidden).add(box.id) }));
}
// An unsent draft goes out of the list whole; none when it is not there (any more).
export function takeOut(terminalId: string, id: string) {
  const found = draftsOf(terminalId).unsent.find(draft => draft.id === id);
  if (found) swapDraft(terminalId, found, null);
  return found;
}

// ── The messages that go by themselves ──
// One sent while something of it is still being read, or behind another such one, waits among the unsent drafts and goes once its reads are over and those before
// it have gone, by whatever view the terminal has then (senders: the last one drawn). It stays there where a read failed, and is the owner's again once taken
// back, in another conversation or after a reload: nothing sends it but they. Those behind one that stays or is taken back stay too, so none goes before it (stands).
const senders = new Map<string, (draftId: string) => void>();
export const sendTurnsBy = (terminalId: string, send: (draftId: string) => void) => { senders.set(terminalId, send); };
const nextTurn = (terminalId: string) => draftsOf(terminalId).unsent.find(({ waits }) => waits);
const ownersAgain = ({ waits: _, stands: __, first: ___, ...draft }: Draft): Draft => draft;
const heldFor = (draft: Draft, stands: Draft['stands']): Draft => draft.waits ? { ...ownersAgain(draft), stands } : draft;
// This one does not go by itself (any more), nor do those that wait behind it.
function holdBehind(terminalId: string, id: string) {
  const at = draftsOf(terminalId).unsent.findIndex(draft => draft.id === id);
  if (at < 0 || !draftsOf(terminalId).unsent.slice(at).some(({ waits }) => waits)) return;
  keep(terminalId, ({ unsent }) => ({ unsent: unsent.map((draft, index) => index < at ? draft : index > at ? heldFor(draft, 'before') : draft.waits ? ownersAgain(draft) : draft) }));
}
// The owner takes this one back. One that does not wait itself is in no turn: whatever waits was sent without regard to it, and still goes.
function leaveTurn(terminalId: string, id: string) { if (draftOf(terminalId, id)?.waits) holdBehind(terminalId, id); }
// What is in the box waits if it has to, and the box begins another one; false where it can go at once.
export function waitTurn(terminalId: string) {
  const { box } = draftsOf(terminalId), waits = readsOf(box.id);
  if (!waits.length && !nextTurn(terminalId)) return false;
  keep(terminalId, now => ({ ...withAside(now, [{ ...box, waits, kept: true }]), box: blankDraft() }));
  return true;
}
// turning: the terminals whose next message is going out. What that changes is heard here again, and must not send the one behind it first.
const turning = new Set<string>();
function takeTurns(terminalId: string) {
  if (turning.has(terminalId)) return;
  turning.add(terminalId);
  try {
    const failed = draftsOf(terminalId).unsent.find(({ waits }) => waits?.some(read => read.failed));
    if (failed) holdBehind(terminalId, failed.id);
    for (let next = nextTurn(terminalId); next && !next.first && !readsOf(next.id).length; next = nextTurn(terminalId)) {
      if (!next.nobody) { swapDraft(terminalId, next, ownersAgain(next)); senders.get(terminalId)?.(next.id); }
      // Still here: it did not go.
      holdBehind(terminalId, next.id);
    }
  } finally { turning.delete(terminalId); }
}
watchReads(() => {
  for (const terminalId of [...held.keys()]) {
    for (const draft of everyDraft(terminalId)) if (isDoubted(draft) && readsOf(draft.id).length) reviseDraft(terminalId, draft.id, () => ({}));
    takeTurns(terminalId);
  }
});
export const hideCard = (terminalId: string, messageId: string) => keep(terminalId, ({ hidden }) => ({ hidden: new Set(hidden).add(messageId) }));
// Adds whole drafts to the unsent ones.
const withAside = ({ unsent, hidden }: TerminalDrafts, added: readonly Draft[]) => ({
  unsent: [...unsent, ...added.filter(draft => !isBlank(draft) && !unsent.some(other => other.id === draft.id))],
  hidden: new Set([...hidden, ...added.map(draft => draft.id)]) });
export const setAside = (terminalId: string, added: readonly Draft[]) => keep(terminalId, now => withAside(now, added));

// A message as a draft of its own, its video and files apart again; what it quoted is in its words already.
// missing: how many of its pictures main's record left out.
// reason: why main refused it.
type PendingInput = NativePendingInput & { reason?: string };
export type ReturnedCard = PendingInput & { missing?: number };
export const asDraft = ({ clientMessageId, text, images = [], missing, reason }: ReturnedCard): Draft =>
  ({ ...blankDraft(), id: clientMessageId, ...apart({ text, images, missing }), ...(reason && { why: { [LEAD]: reason } }) });

// ── A send ──
// One send of the owner's is one record: the draft it was, whole, and how it stands with each one it went to (the lead, a role by its seat). Only what main
// says outright changes that: taken (it has the message or began on it), queued (in a role's inbox), refused, or unknown (main says so, or the lead's
// session is gone). A call without an error, an answer that leaves somebody out and a message main still keeps for somebody say nothing yet: pending.
// Whoever the call itself says refused it, or may not have got it, stands on one draft of it, whole and once. A role that refuses it once the call was answered
// makes no draft: the room says so, with the way to send it again (RoomLive.tsx). The lead has no such place, so its refusal makes one whenever it comes.
export type Told = DeliveryTold;
// session, showing: the lead's and the terminal's (workspace-gone.ts) it went out in; messageId: the lead's message; roomId: the roles', by which the room
// tells what becomes of it. Both are given here, before anything goes out, so whatever main says first finds its record, and are one id (sendOut): a member's answer names
// the room's message, and the quote over it finds the lead's by that after a reload too. Only a record made for what is back from the room has two. answered: the ways the
// answer to the call is in of.
// resendOf: the room's message the roles' one sends again, for main to mark it (RoomSendInput). left: the terminal is in another conversation since (leftBehind).
// cut: the page that made the call is gone, so its answer never comes.
// at: when it went out, for its place in the conversation when it is drawn again (underWay).
// move: the lead's message was sent during a move to another CLI, for the one named here: main holds it until the move is over (heldSends).
export type Sent = { terminalId: string; showing: number; session: string; at: number; draft: Draft; messageId: string; roomId: string; ways: Map<string, Told | 'pending'>;
  answered: Set<string>; resendOf?: string; left?: true; cut?: true; move?: ShownTarget };
const sendsOf = (terminalId: string) => sends.get(terminalId) ?? [];
// Whether the lead's message went out as a send of this window, whose record tells what becomes of it.
export const isRecorded = (terminalId: string, messageId: string) => sendsOf(terminalId).some(send => send.messageId === messageId);
// The lead's messages a page before sent and nobody has answered for yet (cut), the oldest first: the view drawn anew shows them as on their way from here, and sends none.
// One held for a move is in the unsent list (heldSends).
export function underWay(terminalId: string) {
  lookUp(terminalId);
  return sendsOf(terminalId).filter(({ cut, move, ways }) => cut && !move && ways.get(LEAD) === 'pending');
}
const isOf = (send: Sent) => ({ from }: Draft) => from?.send === send;
const everyDraft = (terminalId: string) => { const { box, unsent } = draftsOf(terminalId); return [box, ...unsent]; };
// Whether main may still change something by it: a way it did not settle yet, or a draft of it. The lead can refuse even what was delivered to it, in its session.
const lives = (send: Sent, session = send.session) => [...send.ways.values()].some(state => state === 'pending' || state === 'queued' || state === 'unknown')
  || everyDraft(send.terminalId).some(isOf(send)) || send.ways.has(LEAD) && send.session === session;

// The members of the room's message the window sent it again to, or (here: false) no longer stands for: their draft became a message of its own.
const sentAgain = (terminalId: string, messageId: string, people: readonly string[], here = true) => keep(terminalId, ({ again }) => {
  const others = (again.get(messageId) ?? []).filter(person => !people.includes(person)), next = new Map(again);
  if (here || others.length) next.set(messageId, here ? [...others, ...people] : others); else next.delete(messageId);
  return { again: next };
});
// The window takes the room's message in hand for these members (rooms), and gives back those it had it in hand for not before.
export function standFor(terminalId: string, messageId: string, people: readonly string[]) {
  lookUp(terminalId);
  const before = draftsOf(terminalId).rooms.get(messageId) ?? [], added = people.filter(person => !before.some(name => isPerson(name, person)));
  if (added.length) sentAgain(terminalId, messageId, added);
  return added;
}
// The room's message a draft sends again to its members: the one it came back from where main has that one, else the one that one sent again itself.
const resendOf = (terminalId: string, { from }: Draft) => !from || !rolesOf(from).length ? undefined
  : wordsOn(terminalId, from.send.roomId) ? from.send.roomId : from.send.resendOf ?? from.send.roomId;
// again: the room's message the owner sends again from the room itself (its 重新发送); a draft says it by itself. What main says of the one sent again is then
// nothing for its members any more.
export function sendOut(terminalId: string, session: string, draft: Draft, ways: readonly string[] = [LEAD], again?: string, move?: ShownTarget): Sent {
  const id = crypto.randomUUID(), send = recordOf(terminalId, session, draft, ways, id, id), { from } = draft;
  send.resendOf = again ?? resendOf(terminalId, draft);
  if (from) { from.ways.forEach(way => from.send.ways.delete(way)); if (rolesOf(from).length) sentAgain(terminalId, from.send.roomId, rolesOf(from)); }
  if (move && ways.includes(LEAD)) { send.move = move; listAgain(terminalId); } else keepSends(terminalId);
  return send;
}
// The sends main holds for the end of a move, the oldest first: each is a line of the unsent list until main's answer.
export const heldSends = (terminalId: string) => sendsOf(terminalId).filter(({ move, ways, answered }) => move && ways.get(LEAD) === 'pending' && !answered.has(LEAD));
// Main gave a held one back at the owner's click: it is in the box again, and what the box held waits in its place.
export function takeHeld(send: Sent) {
  answerSend(send, LEAD, 'refused', 'taken_back');
  const back = draftsOf(send.terminalId).unsent.find(({ from }) => from?.send === send && from.ways.includes(LEAD));
  if (back) takeUnsent(send.terminalId, back.id);
}
function recordOf(terminalId: string, session: string, { from, why, doubt, waits, first, notRead, unread, stands, gone, unchecked, ...draft }: Draft,
  ways: readonly string[], roomId: string = crypto.randomUUID(), messageId: string = crypto.randomUUID()): Sent {
  lookUp(terminalId);
  const send: Sent = { terminalId, showing: showingOf(terminalId), session, at: Date.now(), draft, messageId, roomId,
    ways: new Map(ways.map(way => [way, 'pending'])), answered: new Set() };
  if (!terminalGone(terminalId)) sends.set(terminalId, [...sendsOf(terminalId).filter(other => lives(other)), send]);
  return send;
}
// A draft of a send as main's words leave it: for those of its ways alone that refused it or may not have it, in the order it went out to them; none for nobody.
// Of one an earlier start left, whoever the team has no more (gone) comes back on none, and one left for nobody else is for nobody, never for the lead.
function standing(send: Sent, { doubt: _, ...draft }: Draft, of: readonly string[], why: Reasons = {}, doubt: Reasons = {}): Draft | null {
  const on = (...states: string[]) => [...send.ways].flatMap(([way, state]) => of.includes(way) && states.includes(state) ? [way] : []), ways = on('refused', 'unknown');
  const { gone, nobody, ...rest } = draft, targets = send.draft.targets.filter(target => ways.includes(wayOf(target)))
    .flatMap(target => draft.targets.find(other => wayOf(other) === wayOf(target)) ?? (gone ? [] : target));
  const those = !gone ? draft : ways.length > targets.length ? { ...rest, gone, ...(!targets.length && { nobody: true as const }) } : rest;
  const doubted = on('unknown').filter(way => doubt[way]).map(way => [way, doubt[way]]);
  return ways.length ? { ...those, from: { send, ways }, targets, why: Object.fromEntries(on('refused').map(way => [way, why[way] ?? ''])),
    ...(doubted.length && { doubt: Object.fromEntries(doubted) }) } : null;
}
// Of two reasons for one refusal the one that says more stays, whichever came first: a sentence, then a code, then the one that says no more than the refusal.
const saysMore = (reason: string) => !reason ? 0 : reason === 'input_rejected' ? 1 : /^[a-z]+(?:_[a-z0-9]+)+$/.test(reason) ? 2 : 3;
const fuller = (known: string, reason: string) => saysMore(reason) > saysMore(known) ? reason : known;
function standAlone(terminalId: string, roomId: string, refused: boolean) {
  if (draftsOf(terminalId).alone.has(roomId) === refused) return;
  keep(terminalId, ({ alone }) => ({ alone: new Set(refused ? [...alone, roomId] : [...alone].filter(id => id !== roomId)) }));
}
// What main said of one way, by the rule the bubbles follow too (takesPlace). Anything that comes for a terminal closed meanwhile is nobody's.
// The lead's message can be delivered and then in doubt (its connection went before it was read); main says no such thing of one that was read, nor of a member's.
// It changes the draft that stands for the way, wherever that is; one the owner made something else of is theirs, and stands for nobody.
function settle(send: Sent, way: string, told: Told | null, { answer = false, reason = '' } = {}) {
  const { terminalId, ways } = send, state = ways.get(way), before = state === 'pending' ? null : state;
  if (before === undefined || !told || showingOf(terminalId) !== send.showing) return;
  const turns = told !== before && (takesPlace(told, before, answer) || way === LEAD && before === 'taken' && (told === 'refused' || told === 'unknown') && !answer);
  const mine = everyDraft(terminalId).filter(isOf(send)), draft = mine.find(({ from }) => from!.ways.includes(way)), has = told === 'taken' || told === 'queued';
  const said = (of?: Draft) => (told === 'unknown' ? of?.doubt : of?.why)?.[way] ?? '', whyNow = (of?: Draft) => fuller(said(of), reason);
  // The lead's refusal comes as an event and as the answer to the call, in either order: the second one may still say more of why. So may a second word of doubt.
  if (!turns && !(told === before && !has && draft && whyNow(draft) !== said(draft))) return;
  if (turns) ways.set(way, told);
  // A role's inbox owes no draft, but main may still report unknown. A late refusal belongs to the room, even before the call returns.
  const now = (of: Draft, stands: readonly string[]) => standing(send, of, stands, { ...of.why, [way]: whyNow(of) }, { ...of.doubt, [way]: whyNow(of) });
  if (draft) swapDraft(terminalId, draft, now(draft, draft.from!.ways));
  else if (turns && !has && (way === LEAD || told === 'unknown' || answer || before !== 'queued' && !send.answered.has(way))) {
    const listed = mine.find(({ id }) => id !== draftsOf(terminalId).box.id);
    if (listed) swapDraft(terminalId, listed, now(listed, [...listed.from!.ways, way]));
    else setAside(terminalId, [now({ ...send.draft, id: draftOf(terminalId, send.draft.id) ? crypto.randomUUID() : send.draft.id }, [way])!]);
  } else if (!send.left && (told === 'queued' || before === 'queued' || send.move)) {
    // The view offers a new copy when the list changes. A queued send changes the copy without adding a visible draft.
    listAgain(terminalId);
  } else keepSends(terminalId);
  if (way === LEAD && turns && !send.left && send.draft.targets.some(({ lead }) => !lead)) standAlone(terminalId, send.roomId, told === 'refused');
  // Main's card of the same message is that draft too.
  if (way === LEAD && turns && !has) hideCard(terminalId, send.messageId);
  if (!lives(send)) sends.set(terminalId, sendsOf(terminalId).filter(other => other !== send));
}
// The answer to the call that sent it. Main's own record of the message (hearLead, hearRoom) is the later and better word, so this one never undoes it.
export function answerSend(send: Sent, way: string, told: Told | null, reason?: string) {
  settle(send, way, told, { answer: true, reason }); send.answered.add(way);
  if (send.ways.get(way) === 'pending' && showingOf(send.terminalId) === send.showing) (send.move ? listAgain : keepSends)(send.terminalId);
}
// What main's events say of the lead's messages, with why one came back.
export function hearLead(terminalId: string, toldOf: (messageId: string) => Told | null, whyOf: (messageId: string) => string = () => '') {
  for (const send of sendsOf(terminalId)) { const told = toldOf(send.messageId); if (told) settle(send, LEAD, told, { reason: whyOf(send.messageId) }); }
  dropArrived(terminalId);
}
// A message of an earlier start keeps its id and its doubt, and has a send here only where a member may have it too (sentBefore). Main found it in the agent's own saved conversation: it arrived. Once the owner
// made anything else of it the doubt is gone from it, and it is theirs. For members who may lack it, it stays. What the box held may not be in its place yet (placeTyped).
function dropArrived(terminalId: string) {
  const hasArrived = ({ id, from, doubt }: Draft) => doubt?.[LEAD] !== undefined && receipts.get(terminalId)?.[from?.send.messageId ?? id] === 'consumed';
  const back = typedBack.get(terminalId);
  if (back && !back.placed && hasArrived(typedDraft(back))) placeTyped(terminalId, []);
  for (const draft of everyDraft(terminalId).filter(hasArrived)) {
    if (draft.from) { settle(draft.from.send, LEAD, 'taken'); continue; }
    const { doubt, ...rest } = draft, { [LEAD]: _, ...others } = doubt!, left = Object.keys(others).length > 0;
    swapDraft(terminalId, draft, left || draft.why ? { ...rest, ...(left && { doubt: others }), targets: draft.targets.filter(({ lead }) => !lead) } : null);
  }
}
// What its room says of the roles', by the message's id, the moment it comes (ROOM_TOLD): no view need be drawn for it.
function catchUp(send: Sent) {
  for (const word of wordsOn(send.terminalId, send.roomId) ?? []) for (const way of [...send.ways.keys()]) {
    if (way !== LEAD && isPerson(way, wayTo(word.target))) settle(send, way, deliveryTold(word), { reason: word.reason });
  }
}
function hearRoom(event: Event) {
  const { terminalId, messages } = (event as CustomEvent<RoomTold>).detail;
  for (const { messageId } of messages) sendsOf(terminalId).filter(({ roomId }) => roomId === messageId).forEach(catchUp);
}
// The owner sends a message again that cannot go out by itself (RoomReturned): it waits among the unsent drafts for whoever refused it and is not in hand yet,
// with a record of its own, and follows the rules of any other from then on. Who refused it without anybody knowing them has a draft apart, for the owner to say
// whom it goes to.
export function bringBack({ terminalId, messageId, text, images = [], quote, missing, unread, refused }: RoomReturned) {
  lookUp(terminalId);
  const inHand = draftsOf(terminalId).rooms.get(messageId) ?? [], left = refused.filter(({ person }) => !inHand.some(name => isPerson(name, person)));
  for (const known of [true, false]) {
    const those = left.filter(({ member }) => !!member === known), targets = those.flatMap(({ member }) => member ?? []);
    if (!those.length) continue;
    const draft: Draft = { ...blankDraft(), ...apart({ text, images: [...images], missing }), quote, targets, ...(!known && { nobody: true }) };
    const send = recordOf(terminalId, '', draft, those.map(({ person }) => person), messageId);
    for (const { person, reason } of those) answerSend(send, person, 'refused', reason);
    if (unread) reviseDraft(terminalId, draft.id, () => ({ unread }));
  }
}
const hearReturned = (event: Event) => bringBack((event as CustomEvent<RoomReturned>).detail);
// A message an earlier start left that a member may have (room): it is that send of the room's again, under the ids it went out with, so main's words settle it as they
// do any other. They may be here already, and are taken once the draft is in its place (catchUpAll).
// One message can have several unsent entries, each a send of its own by the entry's id: one made again takes the place of its own alone.
function sentBefore(terminalId: string, room: string | undefined, draft: Draft): Draft {
  const { why = {}, doubt = {} } = draft, ways = [...new Set([...Object.keys(why), ...Object.keys(doubt)])];
  if (!room || !Object.keys(doubt).some(way => way !== LEAD)) return draft;
  sends.set(terminalId, sendsOf(terminalId).filter(({ messageId }) => messageId !== draft.id));
  const send = recordOf(terminalId, '', draft, ways, room, draft.id);
  for (const way of ways) { send.ways.set(way, Object.hasOwn(doubt, way) ? 'unknown' : 'refused'); send.answered.add(way); }
  return { ...draft, from: { send, ways } };
}
const catchUpAll = (terminalId: string) => everyDraft(terminalId).forEach(({ from }) => { if (from) catchUp(from.send); });
// The runs a draft was kept for, with nobody known for them, are somebody's now (RUNS_KNOWN): it goes to those members from then on, and is the one way to send them
// the message again. Where the window has it in hand for them already, or main says they have it, nothing is left to keep. A chosen copy's number may be known only now too.
function recognise() {
  for (const terminalId of [...held.keys()]) if (everyDraft(terminalId).some(draft => numbered(draft) !== draft)) keep(terminalId, () => ({}));
  for (const terminalId of [...held.keys()]) for (const draft of everyDraft(terminalId)) {
    const { from, nobody, ...known } = draft;
    // One whose members are known and gone from the team, or cannot be read, is no such draft.
    if (!from || !nobody || draft.gone || from.ways.some(way => !isStranger(way) || isStranger(namedNow(way)))) continue;
    const { send } = from, { nobody: _, ...sent } = send.draft, others = everyDraft(terminalId).flatMap(other => other !== draft && other.from?.send.roomId === send.roomId ? rolesOf(other.from) : []);
    const inHand = [...draftsOf(terminalId).again.get(send.roomId) ?? [], ...others], left = from.ways.filter(way => !inHand.some(name => isPerson(name, way)));
    send.ways = new Map(left.map(way => [way, 'refused'])); send.draft = { ...sent, targets: left.map(way => copyTarget([], { runId: way.slice(STRANGER.length) })) };
    swapDraft(terminalId, draft, standing(send, known, left, draft.why, draft.doubt));
    catchUp(send);
  }
}
// The lead may or may not have what it has not answered for once its connection or its session is gone. Main goes on delivering to the roles across a switch of
// the lead and tells how it ended, so that leaves them pending. of: the sends it is said of, all of the terminal's when left out.
// One held for a move outlives the session it was written in: main still answers for it, or the new session's receipts name it.
export function loseTouch(terminalId: string, of: (send: Sent) => boolean = () => true) {
  const isHeld = (send: Sent) => send.move && (!send.cut && !send.answered.has(LEAD) || !!receipts.get(terminalId)?.[send.messageId]);
  for (const send of sendsOf(terminalId).filter(of)) if (send.ways.get(LEAD) === 'pending' && !isHeld(send)) {
    if (send.cut && nativeBridge()?.snapshot) askMain(send); else settle(send, LEAD, 'unknown');
  }
}
// What a page before sent and no receipt names may still wait in main, for a change of the session or behind a turn: main says so with its snapshot, and nobody is
// offered to send it a second time until it says otherwise. asked: those sends, by terminal, with how often main had no session to answer for.
const ASK_AGAIN = 1000, MOST_SILENT = 5;
const asked = new Map<string, Map<Sent, number>>();
function askMain(send: Sent) {
  const { terminalId } = send, those = asked.get(terminalId);
  if (those) { if (!those.has(send)) those.set(send, 0); return; }
  asked.set(terminalId, new Map([[send, 0]]));
  void hearMain(terminalId);
}
async function hearMain(terminalId: string) {
  const answer = await nativeBridge()?.snapshot(terminalId).catch(() => null), those = asked.get(terminalId);
  const word = answer?.ok ? answer.value as NativeSnapshot & { waiting?: readonly string[] } | null : null;
  if (!those) return;
  for (const [send, silent] of those) {
    const { messageId } = send, said = word?.events.flatMap(event => event.type === 'input.receipt' && event.payload.clientMessageId === messageId ? [event.payload.status] : []).at(-1);
    if (send.ways.get(LEAD) !== 'pending' || !sendsOf(terminalId).includes(send)) those.delete(send);
    else if (word ? word.waiting?.includes(messageId) : silent < MOST_SILENT) those.set(send, word ? 0 : silent + 1);
    // Any other receipt is told as every one is (hearLead).
    else { those.delete(send); if (!said || said === 'queued') settle(send, LEAD, 'unknown'); }
  }
  if (those.size) setTimeout(hearMain, ASK_AGAIN, terminalId); else asked.delete(terminalId);
}
// What a page before had on its way (cut) and main has no record of may have been delivered or not: nobody else can say it. The lead's receipts are there as its
// session is drawn; the room is read only then, so its members' word is waited for (ROOM_WAIT). A message main holds stays on its way, the lead's as long as its session.
const ROOM_WAIT = 5000;
const isUnheard = ({ cut, ways, answered }: Sent, way: string) => !!cut && ways.get(way) === 'pending' && !answered.has(way);
function doubtMembers(terminalId: string) {
  for (const send of sendsOf(terminalId)) {
    catchUp(send);
    if (!wordsOn(terminalId, send.roomId)) for (const way of send.ways.keys()) if (way !== LEAD && isUnheard(send, way)) settle(send, way, 'unknown');
  }
}
// The terminal is in another conversation (CONVERSATION_LEFT): main's late words on what went out in the one before are nobody's. The drafts that are there are the
// owner's words and stay, each a message of its own from now on. A send whose call is not answered yet still hears that answer, so the words of one that never went
// out come back too, as a message of their own.
function leftBehind(event: Event) {
  const { terminalId } = (event as CustomEvent<{ terminalId: string }>).detail;
  for (const { from } of everyDraft(terminalId)) from?.ways.forEach(way => from.send.ways.delete(way));
  for (const send of sendsOf(terminalId)) {
    send.left = true;
    for (const [way, state] of send.ways) if (state === 'queued') send.ways.set(way, 'taken');
  }
  for (const kept of [sends, leaving]) kept.delete(terminalId);
  const own = ({ from, ...draft }: Draft): Draft => heldFor(draft, 'left');
  if (held.has(terminalId)) keep(terminalId, ({ box, unsent }) => ({ box: own(box), unsent: unsent.map(own), again: new Map(), alone: new Set() }));
}
// The owner asks for another conversation from this session; what comes back is called with whether main began it, and says whether the window learns of it
// only now. The new one can be drawn, and written in, before main's answer arrives: the window is in it by then, and the answer changes nothing.
export function leaveConversation(terminalId: string, session: string) {
  leaving.set(terminalId, session);
  return (begun: boolean) => {
    const still = leaving.get(terminalId) === session;
    if (still) leaving.delete(terminalId);
    if (still && begun) anotherConversation(terminalId);
    return still && begun;
  };
}
// Whether the draft stands for somebody who may have got it.
export const isUnsure = (terminalId: string, { id }: Draft) => { const draft = draftOf(terminalId, id); return !!draft && (doubtsOf(draft).length > 0 || draft.doubt?.[LEAD] === ''); };
// The same, or an earlier start left it in doubt: its line in the list says that in main's words (whyUnsent), and the box of a pane has no other place for it.
export const mayHaveArrived = isDoubted;

// messages: the refused ones a session's conversation shows as cards, none of them a send of this window; whyOf: why each came back. They go with the conversation: once another session
// is drawn in the terminal they wait among the unsent drafts, and a lead that has not answered by then is not sure to have the sends of the one before.
export function keepCards(terminalId: string, sessionId: string, messages: readonly ReturnedCard[], whyOf: (messageId: string) => string = () => '') {
  listen();
  if (terminalGone(terminalId)) return;
  const before = cards.get(terminalId);
  cards.set(terminalId, { sessionId, messages, whyOf });
  loseTouch(terminalId, send => !!send.cut && send.session !== sessionId || isUnheard(send, LEAD) && !send.move && !receipts.get(terminalId)?.[send.messageId]);
  if (!before && sendsOf(terminalId).some(({ cut }) => cut)) setTimeout(doubtMembers, ROOM_WAIT, terminalId);
  if (!before || before.sessionId === sessionId) return;
  if (leaving.get(terminalId) === before.sessionId) anotherConversation(terminalId);
  cardsAside(terminalId, before);
  loseTouch(terminalId, send => send.session !== sessionId);
  sends.set(terminalId, sendsOf(terminalId).filter(send => lives(send, sessionId)));
}
function cardsAside(terminalId: string, { messages, whyOf }: Cards) {
  const { hidden } = draftsOf(terminalId);
  setAside(terminalId, messages.filter(({ clientMessageId }) => !hidden.has(clientMessageId)).map(message => ({ ...asDraft(message), why: { [LEAD]: whyOf(message.clientMessageId) } })));
}
// ── A pane without a conversation (terminal/LeadStart) ──
// Its box sends the lead words and what is attached to them (inPane). A draft that is more stays in the box for the conversation, which may be on its way back; one that
// came back waits in the list, where it is seen, as does one that lacks what was attached to it, until the owner takes it (kept). readPane is called as the pane is
// drawn, settlePane after.
export const readPane = (terminalId: string) => { recall(terminalId); return draftsOf(terminalId); };
export const inPane = (draft: Draft) => fitsPane(draft) && !draft.quote;
const paneWords = (box: Draft) => inPane(box) ? box.text : '';
const hasAttached = ({ id, images, clip, files, missing, notRead }: Draft) => !!(images.length || clip || files.length || missing || notRead || readsOf(id).length);
export function settlePane(terminalId: string) {
  const before = cards.get(terminalId);
  if (before?.messages.length) { cards.set(terminalId, { ...before, messages: [] }); cardsAside(terminalId, before); }
  const back = typedBack.get(terminalId);
  if (back && (back.why || back.doubt || back.notRead || inPane(typedDraft(back)))) placeTyped(terminalId, []);
  const { box } = draftsOf(terminalId);
  if (inPane(box) ? box.notRead && !box.kept : box.why || box.doubt || box.notRead) beginBox(terminalId, '');
}
// The draft in the box, by its id, for what the owner attaches there (holdBox): never one the pane does not show.
export function holdPane(terminalId: string) {
  if (!inPane(draftsOf(terminalId).box)) beginBox(terminalId, '');
  return holdBox(terminalId);
}
// The box begins another draft with these words; what it held waits whole in the list.
const beginBox = (terminalId: string, text: string) => keep(terminalId, now => ({ ...withAside(now, [{ ...now.box, kept: true }]), box: { ...blankDraft(), text } }));
// What is typed there is the draft itself, so the conversation goes on with it. One the pane does not show is never written over, and one without words keeps what is attached.
keepWordsWith({ read: terminalId => paneWords(draftsOf(terminalId).box), write(terminalId, text) {
  const { box } = draftsOf(terminalId);
  if (!inPane(box)) beginBox(terminalId, text);
  else if (text || hasAttached(box)) writeBox(terminalId, { text });
  else emptyBox(terminalId);
}, keepHeld: keepSends });
// ── The first message ──
// Words alone are held by first-message.ts for the conversation that opens, and are in the copy of the pane's drafts meanwhile (copyOf). A message that is more, with anything
// attached or sent before and maybe delivered, waits whole among the pane's unsent drafts instead, on the disk like any of them, and goes by itself once its conversation is
// open and all of it is read. After a reload either is the owner's again (stands).
const isMore = (draft: Draft) => hasAttached(draft) || isDoubted(draft);
const firstsOf = (terminalId: string) => draftsOf(terminalId).unsent.filter(({ first }) => first);
export const firstDraft = (terminalId: string): Draft | undefined => firstsOf(terminalId)[0];
export const isReading = ({ id }: Draft) => readsOf(id).length > 0;
export const hasFirst = (terminalId: string) => !!heldFirstMessage(terminalId) || !!firstDraft(terminalId);
// Whether it goes with a start, and does not wait to know whether the CLI can start.
export const firstGoes = (terminalId: string) => heldFirstMessage(terminalId)?.waits === false || !!firstDraft(terminalId)?.first!.goes;
// The box is sent: pane, waits as sendDraft has them. False: nothing to send, or one waits already.
export function sendFirst(terminalId: string, pane: string, waits: boolean) {
  const { box } = draftsOf(terminalId);
  if (hasFirst(pane) || !inPane(box)) return false;
  if (!isMore(box)) return sendDraft(terminalId, pane, waits);
  setAside(pane, [{ ...box, kept: true, waits: readsOf(box.id), first: { at: Date.now(), goes: !waits } }]); emptyBox(terminalId);
  return true;
}
function passFirst(from: string, to: string, goes: boolean) {
  if (terminalGone(to)) return;
  for (const draft of firstsOf(from)) {
    const next = { ...draft, first: { ...draft.first!, goes } };
    if (from === to) swapDraft(from, draft, next); else { setAside(to, [next]); takeOut(from, draft.id); }
  }
}
// It goes with a start, which goes to this pane or to a split of its own.
export function startFirst(terminalId: string, pane = terminalId) { startFirstMessage(terminalId, pane); passFirst(terminalId, pane, true); }
// One that will not go is in the box again, the pane's own or the one that shows it for that pane, or in the list where that box holds something.
export function returnFirst(terminalId: string, box = terminalId) {
  returnFirstMessage(terminalId, box);
  for (const draft of firstsOf(terminalId)) {
    const back = ownersAgain(draft);
    keep(box, now => {
      const unsent = now.unsent.filter(each => each !== draft);
      return isBlank(now.box) ? { box: back, unsent } : withAside({ ...now, unsent }, [back]);
    });
    if (box !== terminalId) takeOut(terminalId, draft.id);
  }
}
// Its conversation is open.
export function openFirst(terminalId: string) {
  keep(terminalId, ({ unsent }) => ({ unsent: unsent.map(({ first: _, ...draft }) => draft) }));
  takeTurns(terminalId);
}
// The box is handed another pane (moveWords): a draft that is more than words goes along whole, and what that pane's box holds waits in its list.
export function moveBox(from: string, to: string) {
  const { box } = draftsOf(from), goes = firstGoes(to);
  if (inPane(box) && isMore(box) && !terminalGone(to)) {
    keep(to, now => ({ ...withAside(now, [{ ...now.box, kept: true }]), box })); emptyBox(from);
  }
  moveWords(from, to);
  if (!firstGoes(from)) passFirst(from, to, goes);
}
// Everything the owner has not sent in a conversation they cannot write to any more goes to another one: a lead split into two positions, or joined again. Each draft becomes a message
// of its own there, for that conversation's lead alone; one that may have arrived keeps saying so. The box goes to the box where that is empty, else with the others to the list.
const handed = (draft: Draft): Draft => {
  const { from: _, why: __, nobody: ___, gone: ____, unchecked: _____, ...own } = ownersAgain(draft);
  return { ...own, targets: [], kept: true, ...(isDoubted(draft) && { doubt: { [LEAD]: draft.doubt?.[LEAD] ?? '' } }) };
};
function passDrafts(from: string, to: string) {
  if (from === to || terminalGone(to)) return;
  lookUp(from);
  if (hasFirst(from)) returnFirst(from);
  const { box, unsent } = draftsOf(from), typed = handed(box), others = unsent.map(handed);
  if (isBlank(typed) && !others.length) return;
  // There before it is gone here, so the disk is never without it.
  keep(to, now => isBlank(now.box) && !isBlank(typed) ? { ...withAside(now, others), box: typed } : withAside(now, [typed, ...others]));
  keep(from, ({ hidden }) => ({ box: blankDraft(), unsent: [], hidden: new Set([...hidden, ...unsent.map(({ id }) => id)]) }));
}
// Once, from a conversation that is ending. What its lead has not read goes too, as one that may have arrived: main's word on it can come after the pane is gone, when nobody hears it.
export function handDrafts(from: string, to: string) {
  lookUp(from);
  const unread = sendsOf(from).filter(({ ways, messageId }) => ways.get(LEAD) === 'pending' || ways.get(LEAD) === 'taken' && receipts.get(from)?.[messageId] === 'delivered');
  for (const send of unread) settle(send, LEAD, 'unknown');
  passDrafts(from, to);
  for (const send of unread) send.ways.delete(LEAD);
}
// Now, and whenever a message comes back there later; what it gives ends that.
export function handsDrafts(from: string, to: string) {
  // What it writes there is told before it is gone here: that is no news to hand on again.
  let handing = false;
  const hand = () => { if (handing) return; handing = true; try { passDrafts(from, to); } finally { handing = false; } };
  hand();
  return watchDrafts(hand);
}
// Where the owner was typing in a box that goes: another box of the terminal that takes its place in the same commit goes on from there, so a key typed as a
// conversation opens or a switch ends lands where the last one did.
let typingAt: { terminalId: string; start: number; end: number } | null = null;
export function leaveTyping(terminalId: string, box: HTMLTextAreaElement | null) {
  if (!box || document.activeElement !== box) return;
  const left = typingAt = { terminalId, start: box.selectionStart, end: box.selectionEnd };
  queueMicrotask(() => { if (typingAt === left) typingAt = null; });
}
export function goOnTyping(terminalId: string, box: HTMLTextAreaElement | null) {
  if (typingAt?.terminalId === terminalId) { box?.focus(); box?.setSelectionRange(typingAt.start, typingAt.end); }
}
// Whether a draft can go out from there: what it quotes goes in its words, but members need the conversation.
export const fitsPane = ({ nobody, targets }: Draft) => !nobody && targets.every(({ lead }) => lead);
// It takes the place of what the box holds, which waits in the list; withQuote: the feed's. In one change, so the disk is never without either.
export function takeInPane(terminalId: string, id: string, withQuote: (excerpt: string | undefined, text: string, who?: string) => string) {
  leaveTurn(terminalId, id);
  const { box, unsent } = draftsOf(terminalId), found = unsent.find(draft => draft.id === id);
  if (!found || !fitsPane(found)) return;
  const aside = isBlank(box) ? [] : [{ ...box, kept: true as const }], words = { ...ownersAgain(found), text: withQuote(found.quote?.excerpt, found.text, found.quote?.who), quote: null, targets: [] };
  keep(terminalId, ({ hidden }) => ({ box: words, unsent: [...unsent.filter(draft => draft !== found), ...aside], hidden: new Set(hidden).add(box.id) }));
}

// ── The copy a reload leaves ──
// The drafts as they are, with the sends they came back from, so what main says of those after the reload still finds them: a draft that may have been delivered
// keeps its warning and goes once main says so. Of the other sends it has the ways main may still refuse: on their way, or in a role's inbox. It stays, with no
// words in it, once nothing is unsent: a copy main still has from an earlier switch then brings nothing back.
type KeptDraft = Omit<Draft, 'from' | 'clip' | 'files' | 'waits' | 'first'> & { clip?: KeptClip; files?: AttachedFile[]; reading?: number; from?: { send: number; ways: readonly string[] } };
type KeptSend = Omit<Sent, 'terminalId' | 'showing' | 'draft' | 'ways' | 'answered' | 'cut'> & { draft: KeptDraft; ways: Array<[string, Told | 'pending']>; answered: string[] };
type KeptCopy = { box: KeptDraft; unsent: KeptDraft[]; hidden: string[]; again: Array<[string, readonly string[]]>; alone: string[]; sends: KeptSend[]; revision: number;
  typed?: Omit<TypedBack, 'clip' | 'files' | 'placed'> & { clip?: KeptClip; files?: AttachedFile[] } };
function copyOf(terminalId: string): KeptCopy {
  const typed = typedBack.get(terminalId);
  const { box, unsent, hidden, again, alone } = draftsOf(terminalId), linked = [...new Set([box, ...unsent].flatMap(({ from }) => from?.send ?? []))];
  const keptSend = ({ session, at, draft, messageId, roomId, answered, resendOf, left, move }: Sent, ways: KeptSend['ways']): KeptSend =>
    ({ session, at, draft: keptDraft(draft), messageId, roomId, answered: [...answered], resendOf, left, move, ways });
  // The end of the page or of the app ends every read and every wait, so the draft says there what it lacks and why it stands. reading: how many are read now, which alone
  // holds an update up; whoever takes the copy counts those as not read (ended).
  const lostOf = ({ id, unread }: Draft) => readsOf(id).length ? { reading: countRead(readsOf(id)), unread: [...unread ? [unread] : [], ...readsOf(id).map(({ lost }) => lost)].join('\n') } : {};
  const keptDraft = ({ from, waits, first: _, ...draft }: Draft): KeptDraft => ({ ...putAway(draft), ...lostOf(draft), ...(waits && { stands: 'restart' as const }),
    ...(from && { from: { send: linked.indexOf(from.send), ways: from.ways } }) });
  // The first message, words alone, is one that waits as well (first-message.ts).
  const words = heldFirstMessage(terminalId), waiting = words ? [...unsent, { ...blankDraft(), id: words.id, text: words.text, kept: true as const, waits: [] }] : unsent;
  const open = sendsOf(terminalId).filter(send => !linked.includes(send))
    .map(send => keptSend(send, [...send.ways].filter(([, state]) => state === 'pending' || state === 'queued'))).filter(({ ways }) => ways.length);
  return { box: keptDraft(box), unsent: waiting.map(keptDraft), hidden: [...hidden], again: [...again], alone: [...alone], revision: revisionOf(terminalId),
    ...(typed && !typed.placed && { typed: putAway(typed) }),
    sends: [...linked.map(send => keptSend(send, [...send.ways])), ...open] };
}
const ended = <T extends { reading?: number; notRead?: number }>({ reading, ...draft }: T) => ({ ...draft, ...(reading && { notRead: reading + (draft.notRead ?? 0) }) });
// Each card asks as it is first drawn. Whatever writes a draft before that looks for the page's own copy first, and what it writes is kept from main meanwhile.
function recall(terminalId: string) {
  askTyped();
  lookUp(terminalId);
}
// The room is heard before any draft or send is in its place, whichever view is drawn: the start screen may read it first, and once. Adding the same listener again adds nothing.
function listen() {
  const heard = [[ROOM_TOLD, hearRoom], [ROOM_RETURNED, hearReturned], [CONVERSATION_LEFT, leftBehind], [RUNS_KNOWN, recognise]] as const;
  for (const [event, hear] of heard) globalThis.window?.addEventListener?.(event, hear);
}
function lookUp(terminalId: string) {
  if (looked.has(terminalId)) return;
  looked.add(terminalId); listen();
  if (held.has(terminalId) || terminalGone(terminalId)) return;
  const copy = readCopy<KeptCopy>(terminalId);
  if (!copy) return;
  if (copy.typed) typedBack.set(terminalId, takenOut(copy.typed));
  const back = copy.sends.map(({ ways, answered, draft, ...send }): Sent => ({
    ...send, draft: takenOut(draft) as Draft, terminalId, showing: showingOf(terminalId), ways: new Map(ways), answered: new Set(answered), cut: true }));
  const draft = ({ from, ...rest }: KeptDraft): Draft => numbered({ ...takenOut(ended(rest)), ...(from && { from: { send: back[from.send], ways: from.ways } }) });
  const drafts = { ...NONE, box: draft(copy.box), unsent: copy.unsent.map(draft), hidden: new Set(copy.hidden), again: new Map(copy.again), alone: new Set(copy.alone) };
  sends.set(terminalId, back.filter(({ left }) => !left)); held.set(terminalId, { ...drafts, rooms: roomsOf(drafts) }); revisions.set(terminalId, copy.revision); recalled.add(terminalId);
  if ([copy.box, ...copy.unsent].some(({ reading }) => reading)) keepCopy(terminalId, copyOf, false);
  // What the room said before is taken next: a card being drawn looks here, and must not have others drawn meanwhile.
  queueMicrotask(() => sendsOf(terminalId).forEach(catchUp));
}
// A message main kept, whole. Its members go by the names they had until the team is read, which says who of them is still there (nameTargets).
const keptTarget = ({ seat, name, lead, copy }: KeptTarget): MentionTarget => ({ ...(copy ? copyTarget([], copy) : unlisted(seat)), seat, name, ...(lead && { lead }) });
const keptFor = (targets: readonly KeptTarget[] = []) => ({ targets: targets.map(keptTarget), ...(targets.some(({ lead }) => !lead) && { unchecked: true as const }) });
const picturesOf = ({ pictures = [] }: Pick<ReturnedDraft, 'pictures'>) => pictures.flatMap(({ data }) => data ?? []);
// Its video has its own files; that of a message main had is a note in its words, among its pictures.
function clipOf({ clip }: WithClip): KeptClip | undefined {
  if (!clip) return undefined;
  const { pictures, ...facts } = clip, images = picturesOf({ pictures });
  return { ...facts, images, ...(images.length < pictures.length && { missing: pictures.length - images.length }) };
}
function keptDraft({ pictures, targets, clip, room: _, ...kept }: ReturnedDraft & WithClip): Draft {
  const draft = ended(kept), whole = { ...draft, images: picturesOf({ pictures }) };
  // One main had carries its files' note in its words; one of the page's has them beside.
  return { ...blankDraft(), kept: true, ...(clip || draft.files ? takenOut({ ...whole, clip: clipOf({ clip }) }) : { ...whole, ...apart(whole) }), ...keptFor(targets) };
}
const typedDraft = ({ at, talked, started, placed, revision, targets, room: _, ...draft }: TypedBack): Draft => numbered({ ...blankDraft(), ...draft, ...keptFor(targets) });
// The app was started again: what the box held and was not sent before, and the messages refused, are all there is, and main has them. A page loaded again has its own copy, which has
// them too unless that page ended before they came. Until they are here main is told nothing that would replace them (draft-keep.ts).
let askedTyped = false;
function askTyped() {
  const bridge = nativeBridge();
  if (askedTyped || !bridge?.typedDrafts) return;
  askedTyped = true; keepWith(bridge);
  void bridge.typedDrafts().then(result => {
    if (!result.ok) { askedTyped = false; return; }
    // A main terminal the owner closed is shown on under its id: its drafts go as those of one that is gone, and what main still says of its sends is nobody's.
    bridge.onDraftsClosed?.(id => { for (const send of sendsOf(id)) send.ways.clear(); forget([id]); });
    const { started, kept } = result.value;
    for (const [id, { returned = [], pictures, clip, ...typed }] of kept as Array<[string, typeof kept[number][1] & WithClip]>) if (!terminalGone(id)) {
      lookUp(id); hasPictures(id, [{ pictures, clip }, ...returned]);
      const lacks = [typed, ...returned].some(({ missing }) => missing);
      // The page before may have had what main lacks: whether this one still has it, main hears now.
      if (isTold(id)) { if (lacks) keepCopy(id, copyOf, false); continue; }
      typedBack.set(id, takenOut({ ...ended(typed), images: picturesOf({ pictures }), clip: clipOf({ clip }), started })); reachRevision(id, typed.revision); tellOf(id);
      const back = returned.map(draft => sentBefore(id, draft.room, keptDraft(draft)));
      if (back.length) keep(id, ({ unsent }) => ({ unsent: [...back, ...unsent] })); else if (typed.reading || lacks) keepCopy(id, copyOf, false);
      catchUpAll(id); dropArrived(id);
    }
    tellAll(); tell();
  }, () => { askedTyped = false; });
}
// Called with the owner's messages of the conversation once it is read, and as it changes. Words it has as sent after they were kept are no draft, whatever the
// disk says: they are dropped. The others go in the box, or among the unsent drafts where the owner wrote something else meanwhile.
export function placeTyped(terminalId: string, messages: readonly { at: number; text: string }[]) {
  const back = typedBack.get(terminalId), { box } = draftsOf(terminalId);
  if (!back) return;
  const { at, started, placed } = back, words = back.text.trim(), forMembers = back.nobody || !!back.targets?.length;
  if (placed && placed !== box) { typedBack.delete(terminalId); return; }
  // A message replayed without its time (Codex) has one of this start: only the last can be the kept words, an older one was there before them. The lead's message
  // names the members before the words (leadMarked).
  const since = (message: { at: number }, index: number) => message.at >= at && (message.at < started || index === messages.length - 1);
  if (words && messages.some((message, index) => since(message, index) && (message.text === words || forMembers && message.text.startsWith('@') && message.text.endsWith(` ${words}`)))) {
    typedBack.delete(terminalId);
    keep(terminalId, () => placed || isBlank(box) ? { box: blankDraft() } : {});
  } else if (!placed) {
    const draft = sentBefore(terminalId, back.room, typedDraft(back)), here = isBlank(box);
    if (here) typedBack.set(terminalId, { ...back, placed: draft }); else typedBack.delete(terminalId);
    keep(terminalId, now => here ? { box: draft } : withAside(now, [{ ...draft, kept: true }]));
    catchUpAll(terminalId);
  }
}

// ── The copy main takes ──
// text, images and undelivered are the lead's inputs, as main gives them to it: the box's, and the messages it never got, the cards among them. A draft that is
// more than its words and pictures is one entry of rooms, which main keeps and gives back as it is. key: its short id; seats: the roles it goes to; runs: the run
// of each copy the owner chose, whose member's seat stands at the same place among the seats, before all others; withLead:
// whether it goes to the lead, alone or as well (neither, and no seat: nobody can tell whom it was for; runs: the runs main names them by); resendOf: the room's message it
// still is; missingImages: how many of its pictures were not kept; reading: how much of what was attached is not read whole;
// stands: as a draft's; box: it was in the message box; unsure: those of them who may have it already; why: main's
// reason for each one who refused it or may have it, by its way (LEAD, a seat or `run:<id>`), only where main gave one.
export type RoomDraft = { key: string; text: string; quote?: MessageQuote; clip?: VideoClip; files?: AttachedFile[]; seats: string[]; withLead: boolean; runs?: string[];
  resendOf?: string; images: string[];
  missingImages?: number; reading?: number; stands?: Draft['stands']; box?: true; unsure?: { seats: string[]; withLead: boolean }; why?: Reasons };
export type HandoffDraft = NativeDraft & { rooms?: RoomDraft[] };
// As the window offers it, undelivered holds both kinds, the oldest first; carriable makes main's copy of it. offeredAt: the revision each was made at.
export type DraftOffer = Pick<NativeDraft, 'text' | 'images'> & { undelivered: Array<PendingInput | RoomDraft>; queued?: RoomDraft[] };
const offeredAt = new WeakMap<DraftOffer, number>();
// withLead also holds for an unmarked quote or missing picture. Tag the draft's short key when the lead alone was explicitly marked.
// A queued send goes in rooms under its message id, for the window to hear later receipts without offering it to the owner yet.
const LEAD_MARK = 'lead:', QUEUED_MARK = 'queued:', SHORT_ID = 8;
// Main takes a reason of 2,000 characters and a hundred of them (validate.cjs).
const MAX_REASON = 2000, MAX_REASONS = 100;
function reasonsOf({ why, doubt }: Draft): Reasons | undefined {
  const given = Object.entries({ ...why, ...doubt }).filter(([, reason]) => reason).slice(0, MAX_REASONS).map(([way, reason]) => [way, reason.slice(0, MAX_REASON)]);
  return given.length ? Object.fromEntries(given) : undefined;
}
export function forMain(terminalId: string, { box, unsent }: TerminalDrafts, refused: readonly ReturnedCard[]): DraftOffer {
  if (box === NONE.box && !refused.length) return NO_DRAFT;
  const cutIn = ({ id, notRead = 0 }: Draft) => countRead(readsOf(id)) + notRead, standsIn = ({ waits, stands }: Draft) => waits ? 'restart' : stands;
  const plainly = (draft: Draft) => !cutIn(draft) && !standsIn(draft)
    && !draft.quote && !draft.clip && !draft.files.length && !draft.targets.length && !draft.missing && !draft.nobody && !doubtsOf(draft).length;
  const rolesIn = (ways: readonly string[]) => ({ seats: ways.filter(way => way !== LEAD), withLead: ways.includes(LEAD) });
  const asRoom = (draft: Draft): RoomDraft => {
    const { id, text, quote, clip, files, targets, images, missing, nobody, from } = draft, again = resendOf(terminalId, draft), doubts = doubtsOf(draft), why = reasonsOf(draft);
    // The same on both copies main has, so a window that lost its own shows it once (restoreDrafts isOwn).
    const known = doubts.includes(LEAD) ? from!.send.messageId : id;
    const reading = cutIn(draft), stands = standsIn(draft);
    const key = (targets.length === 1 && targets[0].lead ? LEAD_MARK : '') + known.slice(0, SHORT_ID);
    const chosen = targets.flatMap(({ copy }) => copy ?? []), others = rolesIn(nobody ? [] : targets.length ? targets.filter(({ copy }) => !copy).map(wayOf) : [LEAD]);
    const runs = nobody ? from?.ways.map(way => way.slice(STRANGER.length)) : chosen.length ? chosen.map(({ runId }) => runId) : undefined;
    return { key, text, ...(quote && { quote }), ...(clip && { clip }), ...(files.length && { files }),
      seats: [...chosen.map(({ of }) => of), ...others.seats], withLead: others.withLead, ...(runs && { runs }),
      ...(again && { resendOf: again }), images, ...(missing && { missingImages: missing }), ...(reading && { reading }), ...(stands && { stands }),
      ...(draft === box && { box: true as const }), ...(doubts.length && { unsure: rolesIn(doubts) }), ...(why && { why }) };
  };
  const queued = sendsOf(terminalId).flatMap(({ roomId, draft, ways }) => {
    const targets = draft.targets.filter(target => !target.lead && ways.get(wayOf(target)) === 'queued');
    return targets.length ? [{ ...asRoom({ ...draft, targets }), key: QUEUED_MARK + roomId }] : [];
  });
  const { text, images } = plainly(box) ? box : blankDraft();
  const offer: DraftOffer = { text, images, ...(queued.length && { queued }), undelivered: [...plainly(box) ? [] : [asRoom(box)],
    ...unsent.map(draft => { const reason = reasonsOf(draft)?.[LEAD];
      return plainly(draft) ? { clientMessageId: draft.id, text: draft.text, images: draft.images, ...(reason && { reason }) } : asRoom(draft); }),
    // Only an entry of rooms can say that it lacks pictures; its whole id tells joinCopies that it was a card.
    ...refused.map(({ missing, ...card }) => missing ? { key: card.clientMessageId, text: card.text, seats: [], withLead: true, images: card.images ?? [], missingImages: missing } : card)] };
  offeredAt.set(offer, revisionOf(terminalId));
  return offer;
}
// Main's copy, for a window that holds nothing for the terminal: its members go by their seats until the team is read (needsTeam). A draft that still is a message
// of the room's stands as that message's: for whoever main's words, those here already included, leave it to.
export function restoreDrafts(terminalId: string, { version = 0, text, images, undelivered, rooms = [] }: HandoffDraft) {
  const newer = version > revisionOf(terminalId), typed = typedBack.get(terminalId);
  reachRevision(terminalId, version);
  // Main's copy goes before the words an earlier start left, as long as those are untouched and not the newer ones.
  const now = draftsOf(terminalId).box, before = typed && (typed.placed ? typed.placed === now : isBlank(now)) ? typed : null;
  // The unsent ones of this window are as new as main's, and say why each came back.
  const own = before ? draftsOf(terminalId).unsent : [];
  const isOwn = (key: string) => own.some(({ id }) => id === key || id.slice(0, SHORT_ID) === key.slice(-SHORT_ID));
  if (before) { held.delete(terminalId); if (newer) typedBack.delete(terminalId); else typedBack.set(terminalId, { ...before, placed: undefined }); }
  if (held.has(terminalId)) { if (recalled.delete(terminalId)) joinCopies(terminalId, rooms.find(({ box }) => box)?.text ?? text, newer, undelivered, rooms); return; }
  keep(terminalId, ({ box }) => ({ box: { ...box, text, images } }));
  setAside(terminalId, [...own, ...undelivered.filter(({ clientMessageId }) => !isOwn(clientMessageId)).map(asDraft)]);
  for (const room of rooms) {
    const draft = isOwn(room.key) ? null : restored(terminalId, room);
    if (!draft) continue;
    if (room.box) keep(terminalId, () => ({ box: draft })); else setAside(terminalId, [draft]);
    if (draft.from) catchUp(draft.from.send);
  }
  if (before && !newer) emptyBox(terminalId);
  recognise();
}
// Loaded again during a switch, the window has its own copy. Only words typed in the box may have come to main alone, as all else is in the window's at once; a box
// main could not take whole has none there. The refused messages the session before showed as cards are in main's alone, one with pictures left out among its rooms
// under its whole id; hidden names every one a draft was made of, and one this window sent is that send's.
function joinCopies(terminalId: string, words: string, newer: boolean, undelivered: readonly PendingInput[], rooms: readonly RoomDraft[]) {
  if (newer && words) amend(terminalId, draftsOf(terminalId).box, { text: words });
  const cut = rooms.filter(({ key }) => !key.startsWith(QUEUED_MARK) && key.length > LEAD_MARK.length + SHORT_ID);
  const refused = [...undelivered.map(asDraft), ...cut.map(({ key, text, images, missingImages: missing }): Draft => ({ ...blankDraft(), id: key, ...apart({ text, images, missing }) }))];
  hearLead(terminalId, id => refused.some(draft => draft.id === id) ? 'refused' : null, id => refused.find(draft => draft.id === id)?.why?.[LEAD] ?? '');
  const { hidden } = draftsOf(terminalId), missed = refused.filter(({ id }) => !hidden.has(id) && !draftOf(terminalId, id));
  if (missed.length) setAside(terminalId, missed);
}
function restored(terminalId: string, { key, text, quote, clip, files = [], seats, withLead, runs = [], resendOf: again, images,
  missingImages, reading, stands, unsure, why }: RoomDraft): Draft | null {
  const chosen = seats.length ? runs.map((runId, index) => copyTarget([], { runId, of: seats[index] })) : [];
  const members = [...chosen, ...[...new Set(seats.slice(chosen.length))].map(unlisted)], roles = members.map(wayOf);
  const nobody = !roles.length && !withLead, ways = nobody ? runs.map(run => STRANGER + run) : [...withLead ? [LEAD] : [], ...roles];
  const marked = withLead && (roles.length || key.startsWith(LEAD_MARK));
  const draft: Draft = { ...blankDraft(), text, images, quote: quote ?? null, clip: clip ?? null, files, targets: [...marked ? [{ ...unlisted('lead'), lead: true as const }] : [], ...members],
    ...(missingImages && { missing: missingImages }), ...(reading && { notRead: reading }), ...(stands && { stands }), ...(nobody && { nobody }), ...(why && { why }) };
  if (key.startsWith(QUEUED_MARK)) {
    const send = recordOf(terminalId, '', draft, roles, key.slice(QUEUED_MARK.length));
    for (const role of roles) send.ways.set(role, 'queued');
    catchUp(send);
    return null;
  }
  if (!ways.length || !again && !unsure) return draft;
  const send = recordOf(terminalId, '', draft, ways, again), doubted = (way: string) => way === LEAD ? unsure?.withLead : unsure?.seats.includes(way);
  for (const way of ways) { send.ways.set(way, doubted(way) ? 'unknown' : 'refused'); send.answered.add(way); }
  return standing(send, draft, ways, why, why);
}
// Whether a draft is for a member that goes by its seat or may be gone, or for a run nobody is known for, so the team has to be read for it.
export const needsTeam = ({ box, unsent }: TerminalDrafts) => [box, ...unsent].some(({ targets, nobody, unchecked }) => nobody || unchecked || targets.some(({ name, seat, copy }) =>
  name === (copy ? formatReplicaName(copy.of, replicaOfSeat(seat)) : seat)));
// Main lists nobody while team mode is off, which says nothing of who is on the team: a draft then stays for whom it was, until a team names them.
export function nameTargets(terminalId: string, team: readonly RoomMember[]) {
  if (!team.length) return;
  knowTeam(team);
  const isHere = ({ lead, seat, copy }: MentionTarget) => lead || team.some(member => member.seat === (copy?.of ?? seat));
  // Of a draft an earlier start left, a member the team has no more is named and taken off it; with none left it is for nobody until the owner chooses.
  const present = ({ unchecked, ...draft }: Draft): Draft => {
    const targets = unchecked ? draft.targets.filter(isHere) : draft.targets;
    if (targets.length === draft.targets.length) return draft;
    return { ...draft, targets, gone: [...draft.gone ?? [], ...draft.targets.filter(target => !isHere(target)).map(({ name }) => name)], ...(!targets.length && { nobody: true }) };
  };
  const named = (draft: Draft) => { const here = present(draft); return { ...here, targets: here.targets.map(target => ({ ...target,
    ...(target.lead ? team[0] : target.copy ? copyTarget(team, target.copy) : team.find(({ seat }) => seat === target.seat)) })) }; };
  const back = typedBack.get(terminalId), before = draftsOf(terminalId).box;
  keep(terminalId, ({ box, unsent }) => ({ box: named(box), unsent: unsent.map(named) }));
  // Named, the words of an earlier start are still those (placeTyped).
  if (back?.placed === before) typedBack.set(terminalId, { ...back, placed: draftsOf(terminalId).box });
}
// A card nobody offers a draft for (the raw terminal has no message box) hands over this one, so its switch is never left waiting for a draft.
const NO_DRAFT: DraftOffer = { text: '', images: [], undelivered: [] };
// Main refuses a copy beyond its limits (validate.cjs `validImages`, `validHandoff`) and its switch then fails, so the copy stays within them and the rest
// is in the window only: the last 100 messages of either kind, 262,144 characters each, these picture formats, 10 MiB each, eight a message and 32 MiB for the whole answer.
const TRANSFERABLE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_UNSENT = 100, MAX_TEXT = 262144, MAX_IMAGES = 8, MAX_IMAGE = 10 * 1024 * 1024, MAX_ANSWER = 32 * 1024 * 1024;
// Room for the answer around the draft (`handoff`, `changeId`, `version`); each picture also takes its two quotes and a comma.
const FRAME = 256, PER_IMAGE = 3;
const plain = (text: string) => text.length <= MAX_TEXT && !text.includes('\0');
// A draft goes whole or not at all, but for its pictures: words come before pictures, the box before the messages, and a newer message before an older one.
// Pictures go whole too, the box's first and then each message's in their order, until one has no room: that one and all after it stay here, and their draft
// says how many it lacks. Only an entry of rooms can say that, so an input of the lead's that lacks one becomes one.
export const carriable = (offer: DraftOffer): Omit<HandoffDraft, 'version'> & { version?: number } => {
  const { text, images, undelivered, queued = [] } = offer, version = offeredAt.get(offer);
  type Item = { room: RoomDraft; input?: PendingInput | 'box' };
  const asRoom = (key: string, text: string, images: string[] = [], reason = ''): RoomDraft => ({ key, text, seats: [], withLead: true, images, ...(reason && { why: { [LEAD]: reason } }) });
  const all = undelivered.map((each): Item => 'key' in each ? { room: each } : { room: asRoom(each.clientMessageId, each.text, each.images, each.reason), input: each }), boxed = all.find(({ room }) => room.box);
  const box = boxed ?? { room: { ...asRoom('box', plain(text) ? text : '', images), box: true as const }, input: 'box' as const };
  const limit = boxed || images.length ? MAX_UNSENT - 1 : MAX_UNSENT;
  const messages = all.filter(item => item !== boxed && (!item.input || item.room.text || item.room.images.length)).slice(-limit);
  let left = MAX_ANSWER - FRAME, full = false;
  const fits = ({ room }: Item) => {
    const size = JSON.stringify({ ...room, images: [], ...(room.clip && { clip: { ...room.clip, poster: '', sheets: [] } }), missingImages: MAX_TEXT }).length + 1;
    const taken = [room.text, room.quote?.who ?? '', room.quote?.excerpt ?? '', room.clip?.said ?? ''].every(plain) && size <= left;
    if (taken) left -= size;
    return taken;
  };
  const carry = ({ room, input }: Item): Item => {
    const kept: string[] = [];
    for (const image of room.images) {
      if (kept.length === MAX_IMAGES || image.length > MAX_IMAGE || !TRANSFERABLE.test(image)) continue;
      full ||= image.length + PER_IMAGE > left;
      if (!full) { kept.push(image); left -= image.length + PER_IMAGE; }
    }
    // A video goes with all its pictures or not at all.
    const { clip, ...rest } = room, parts = clip ? [clip.poster, ...clip.sheets] : [], size = parts.reduce((sum, image) => sum + image.length + PER_IMAGE, 0);
    const goes = !parts.some(image => image.length > MAX_IMAGE || !TRANSFERABLE.test(image)) && !(full ||= size > left);
    if (goes) left -= size;
    const lost = room.images.length - kept.length + (room.missingImages ?? 0) + (clip && !goes ? clip.sheets.length : 0);
    if (clip && !goes) return { room: { ...rest, images: kept, ...(lost && { missingImages: lost }) }, input };
    return lost ? { room: { ...room, images: kept, missingImages: lost } } : { room, input };
  };
  const carried = [...[box].filter(fits), ...messages.reverse().filter(fits).reverse()].map(carry);
  // Only spare places and bytes after the owner's drafts and pictures go to queued sends.
  const spare = limit - messages.length;
  if (spare) carried.push(...queued.slice(-spare).map(room => ({ room })).filter(fits).map(carry));
  const whole = carried.find(({ input }) => input === 'box')?.room, entries = carried.flatMap(({ room, input }) => input ? [] : [room]);
  return { ...(version !== undefined && { version }), text: whole?.text ?? '', images: whole?.images ?? [], undelivered: carried.flatMap(({ input }) => input && input !== 'box' ? [input] : []),
    ...(entries.length && { rooms: entries }) };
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

// What a view reads and calls. `locked`: a switch is under way (any phase but stable: the old session is being stopped, asked about or replaced), so
// nothing goes to the old session, no message and no answer to its requests (the draft can still be written); `offer` states the drafts as they are now
// (call it when they change); `incoming` is main's copy and `take` takes it off the terminal's entry.
export type Handoff = { locked: boolean; offer(draft: DraftOffer): void; incoming: HandoffDraft | null; take(): HandoffDraft | null };
const acceptedBy = (value: unknown, changeId: number, version: number) => {
  const receipt = value as Partial<NativeHandoffReceipt> | null;
  return receipt?.accepted === true && receipt.changeId === changeId && receipt.version === version;
};

export function useHandoff(terminalId: string, sessionId: string | null, switchState: SwitchState | null | undefined): Handoff {
  recall(terminalId);
  const entry = useNativeEntry(terminalId), state = resolveSwitch(switchState, entry);
  receipts.set(terminalId, entry?.model.receipts);
  const changeId = state?.phase === 'preparing' || state?.phase === 'switching' ? state.changeId : null;
  // Events can arrive before the workspace broadcast changes its runtime id. Use the binding of this change,
  // and retry when that binding catches up rather than waiting for another switch-state event.
  const runtimeId = (entry?.model.switchState?.changeId === state?.changeId ? entry?.model.identity?.runtimeSessionId : null)
    ?? sessionId ?? entry?.model.identity?.runtimeSessionId ?? terminalId;
  // Continue from main's version after a reload. Only changes during the handoff need to render the parent.
  const offered = useRef({ draft: NO_DRAFT, version: 0 }), copying = useRef(false), [woken, wake] = useState(0);
  const asking = useRef(''), accepted = useRef('');
  if (entry?.handoff?.changeId === changeId) offered.current.version = Math.max(offered.current.version, entry.handoff.draft.version);
  copying.current = changeId !== null;
  const offer = useCallback((draft: DraftOffer) => {
    if (same(offered.current.draft, draft)) return;
    const version = Math.max(offered.current.version + 1, offeredAt.get(draft) ?? 0);
    offered.current = { draft, version }; reachRevision(terminalId, version);
    if (copying.current && !asking.current) wake(count => count + 1);
  }, [terminalId]);
  // One answer at a time for a change: what is typed while main takes one goes in the next, so the pictures are not sent again for every key. One main
  // did not accept is offered again with the next update of the switch.
  useEffect(() => {
    const bridge = nativeBridge(), { draft, version } = offered.current, to = `${runtimeId}/${changeId}`, key = `${changeId}/${version}`;
    if (changeId === null || !bridge || asking.current === to || accepted.current === key) return;
    // A newly loaded box has no draft until it reads main's copy. An edit that clears the box has a draft of its own.
    if (state?.phase === 'switching' && draft === NO_DRAFT) return;
    asking.current = to;
    const settled = (taken: boolean) => {
      if (asking.current !== to) return;
      asking.current = '';
      if (taken) accepted.current = key;
      if (offered.current.version !== version) wake(count => count + 1);
    };
    void bridge.answer(terminalId, runtimeId, `handoff-${changeId}`, { handoff: { changeId, draft: { ...carriable(draft), version } } })
      .then(result => settled(result.ok && acceptedBy(result.value, changeId, version)), () => settled(false));
  }, [terminalId, changeId, runtimeId, state, woken]);
  useEffect(() => tellBox(terminalId, () => { const { box, unsent } = draftsOf(terminalId); return unsent.length > 0 || !isBlank(box); }, watchDrafts), [terminalId]);
  return { locked: !!state && state.phase !== 'stable', offer, incoming: entry?.handoff?.draft ?? null, take: () => takeHandoff(terminalId) };
}
