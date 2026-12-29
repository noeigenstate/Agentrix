// "@" in a message box names team members as well as files: the lead and the roles main lists come first, the files after. A member picked
// becomes a mark beside the words; the roles marked get the message through main's room (window.agentrix.room.send) at once, whatever the
// lead is doing, and it shows as the owner's bubble with whom it went to and main's receipt. A message without marks, or with the lead's,
// goes the box's own way to the lead as well; with the lead's mark the lead's message is the one bubble, its marks naming everyone it went to.
// Pure, without React, so both message boxes and their tests share it.
import { asKnown, CONVERSATION_LEFT, hearWords, isStart, knowTeam, mergeWords, perPerson, ROOM_TOLD, runOf, RUNS_KNOWN, seatOf, type RoomCopy, type RoomDelivery, type RoomDeliveryStatus,
  type RoomHistoryApi, type RoomMember, type RoomTalkApi, type RoomTold } from '../../shared/room-types.ts';
import type { ResourceWait } from '../../shared/types';
import { onWorkspaceGone, showingOf } from '../../shared/workspace-gone.ts';
import { baseSeatId } from '../../shared/role-steps.ts';
import { routingRoleName } from '../../shared/routing-command.ts';
import { validCustomRoleId } from '../../../electron/features/routing/role-rules.mjs';

// The lead is the first member main lists. Its mark carries lead, because main's room refuses the lead's seat: it goes the box's own way.
// copy: one of several copies of a member at work (开发, 开发 #2), its seat and name its own: the message goes to that run alone.
type Copied = { copy?: RoomCopy };
export type MemberMatch = { member: RoomMember & Copied; lead: boolean };
export type MentionTarget = RoomMember & Copied & { lead?: true };
export const mentionTarget = ({ member, lead }: MemberMatch): MentionTarget => lead ? { ...member, lead } : member;

// A member's name as the window shows it: a shipped role's in the owner's language, as the member list says it, a role of the project by its own words.
// Main's name (member.name) stays the one a mark carries and a message is sent with.
type Translate = (key: string) => string;
export const memberLabel = ({ seat, name }: Pick<RoomMember, 'seat' | 'name'>, t: Translate) => validCustomRoleId(baseSeatId(seat)) ? name : shippedLabel(name, t);
// A shipped role by main's name for it alone, the number of a temporary replica ("开发 #2") kept after it.
export const shippedLabel = (name: string, t: Translate) => {
  const [number = ''] = / #[2-9]$/.exec(name) ?? [];
  return routingRoleName(name.slice(0, name.length - number.length), t) + number;
};

// The copies of a member at work, each as a member of its own: main gives a run a seat and a name only while several work (electron/app/room-send.cjs).
// The first is the one main sends a plain "@开发" to.
type CopyRun = RoomMember['running'][number] & Partial<Pick<RoomMember, 'seat' | 'name' | 'awaiting' | 'stuck' | 'waitingFor'>>;
export const copiesOf = (member: RoomMember): MentionTarget[] => member.running?.flatMap(({ runId, title, seat, name, awaiting, stuck, waitingFor }: CopyRun) =>
  seat && name ? [{ ...member, seat, name, running: [{ runId, title }], lastRunId: runId, awaiting, stuck, waitingFor, copy: { runId, of: member.seat, title } }] : []) ?? [];

// Whether the lead is marked, and the roles main's room takes.
export function splitTargets(targets: readonly MentionTarget[]) {
  return { lead: targets.some(target => target.lead), roles: targets.filter(target => !target.lead) };
}

// The words the lead gets when the owner marked it (marks: the lead's name, then the other members marked with it): "@总指挥 @测试 " before them,
// as the box showed them, so the lead's message is the one message of the send and names everyone it went to; unmarked, the words alone.
export const leadMarked = (marks: readonly string[], words: string) => [...marks.map(name => `@${name}`), words].filter(Boolean).join(' ');
// The words after "@name" when they begin with it as a whole word, else null.
const afterMark = (words: string, name: string) => {
  const mark = `@${name}`, next = words.charAt(mark.length);
  return name && words.startsWith(mark) && (!next || /\s/.test(next)) ? words.slice(mark.length).trimStart() : null;
};
// A name of the team: the one shown, with main's own (sent) where the owner's language says it another way.
export type TeamName = string | { sent: string; shown: string };
// The marks the owner's words begin with ("@总指挥 @测试 帮我看下"), drawn as marks: their names as shown and the words after them. They begin with the
// lead's own mark; the members' marks right after it (members: the team's names, the lead's among them) belong to the same send. A mark is read by the
// name shown or by main's, which a message is sent with; a word that is one role's shown name and main's name of another is the former.
// Any other name, or an "@file" word, stays words. copies: the copies the message went to because the owner chose them, by the names
// shown: only theirs take the number after a name ("@开发 #2"); any other "#2" is the owner's own words.
export function leadingMark(words: string, lead: string | null | undefined, members: readonly TeamName[] = [], copies: readonly string[] = []): { names: string[]; rest: string } {
  const team = members.map(name => typeof name === 'string' ? { sent: name, shown: name } : name);
  const spelled = [...team.map(({ shown }) => ({ word: shown, shown })), ...team.map(({ sent, shown }) => ({ word: sent, shown }))];
  const own = lead ? [lead, ...team.flatMap(({ sent, shown }) => shown === lead ? [sent] : [])] : [];
  let rest = own.map(word => afterMark(words, word)).find(left => left !== null) ?? null;
  if (rest === null) return { names: [], rest: words };
  const names = [lead!], longestFirst = spelled.sort((a, b) => b.word.length - a.word.length);
  const next = () => {
    for (const { word, shown } of longestFirst) {
      const left = afterMark(rest!, word), [number = ''] = /^#[2-9](?=\s|$)/.exec(left ?? '') ?? [], numbered = `${shown} ${number}`;
      if (left !== null && copies.includes(numbered) && !names.includes(numbered)) return { name: numbered, left: left.slice(number.length).trimStart() };
      if (left !== null && !names.includes(shown)) return { name: shown, left };
    }
  };
  for (let mark = next(); mark; mark = next()) { rest = mark.left; names.push(mark.name); }
  return { names, rest };
}
// Quoted words with the marks they begin with by the names shown; all the rest, the space after the marks included, stays as it was said.
export function markedWords(words: string, lead: string | null | undefined, members?: readonly TeamName[]) {
  const { names, rest } = leadingMark(words, lead, members), marks = words.slice(0, words.length - rest.length);
  return names.map(name => `@${name}`).join(' ') + marks.slice(marks.trimEnd().length) + rest;
}

// A query with a path's characters in it is a file; otherwise the members whose name (main's or the one shown) or seat holds it, in main's order,
// those already marked left out. While several copies of a member work, each is listed by its own name.
export function memberMatches(members: readonly RoomMember[], query: string, marked: readonly RoomMember[], t: Translate = name => name): MemberMatch[] {
  if (/[\\/.]/.test(query)) return [];
  const needle = query.toLowerCase();
  const found = ({ seat, name }: RoomMember) => [name, memberLabel({ seat, name }, t), seat].some(word => [word, word.replace(' #', '#')].some(spelled => spelled.toLowerCase().includes(needle)));
  return members.flatMap((member, index) => { const copies = copiesOf(member); return (copies.length ? copies : [member]).flatMap(each =>
    marked.some(target => target.seat === each.seat) || !found(each) ? [] : [{ member: each, lead: index === 0 }]); });
}

// The team list beside the conversation asks a message box of its project to mark a member (add), mark or unmark one (toggle), or drop every mark (clear).
export const ROOM_MENTION_EVENT = 'agentrix:room-mention';
export type MentionRequest = { projectId: string; action: 'toggle' | 'add' | 'clear'; seat?: string };

// The marks after such a request: an unknown seat changes nothing (the same list back), a marked member is marked once, and any number may be marked.
export function requestedTargets(targets: readonly MentionTarget[], members: readonly RoomMember[], request: MentionRequest): readonly MentionTarget[] {
  if (request.action === 'clear') return [];
  const at = members.findIndex(member => member.seat === request.seat);
  if (at < 0) return targets;
  if (targets.some(target => target.seat === request.seat)) {
    return request.action === 'toggle' ? targets.filter(target => target.seat !== request.seat) : targets;
  }
  return [...targets, mentionTarget({ member: members[at], lead: at === 0 })];
}

// The draft without the "@…" word being typed, the caret where it began.
export function withoutMention(draft: string, token: { start: number; end: number }) {
  return { draft: draft.slice(0, token.start) + draft.slice(token.end).replace(/^ /, ''), caret: token.start };
}

export const roomTalk = () => globalThis.window?.agentrix?.room as Partial<RoomTalkApi> | undefined;

// One member's receipt as a bubble shows it, by name. seat: the member's, for withdrawing and resending; expiresAt: when main stops waiting for an
// offline member; blockedBy: main's name of the role whose file changes it queues behind (blockedOwn: a role of the project, shown by its own words);
// accessNote: why the role works read-only this time; resentAs: the
// message that sent it to the member again since; receiver: main's name of the copy that got it, while several copies of the member worked;
// copy: the run of the copy the owner chose; runId: the run main names the member by, while nobody knows its seat; startedAs: the run it started or resumed;
// waitingFor: what that run is held for, where the workspace says so. Only main's fields decide it, never its words.
export type DeliveryNote = { name: string; seat?: string | null; runId?: string; status: RoomDeliveryStatus; reason?: string; expiresAt?: number; blockedBy?: string;
  blockedOwn?: true; receiver?: string; accessNote?: RoomDelivery['accessNote']; resentAs?: string; copy?: Pick<RoomCopy, 'runId'>; startedAs?: string; waitingFor?: ResourceWait };
// The owner's message to members, as its bubble shows it: the names it went to (seats: their seats, in the same order), then each one's receipt. messageId:
// the id this window gave it, which main's record of it carries too. lead: the lead's own message of the same send, whose bubble draws these receipts; such
// a message has no bubble of its own. copies: the copies the owner chose among them, each at its member's place, and said: the names its marks were sent with,
// both only where there is one: its name follows its run (asKnown).
export type RoomSent = {
  messageId: string; at: number; text: string; images?: string[]; to: string[]; seats: string[];
  state: 'sending' | 'answered';
  deliveries: readonly DeliveryNote[]; lead?: string; copies?: ReadonlyArray<Pick<RoomCopy, 'runId'> | undefined>; said?: readonly string[];
};

// Main's receipt as a note, the member named by the caller's team (the seat itself when it knows none) and the role it queues behind by main's name.
export const deliveryNote = (delivery: Omit<RoomDelivery, 'target' | 'runId'> & { runId?: string | null }, seat: string | null, nameOf: (seat: string | null) => string): DeliveryNote => {
  const { status, reason, expiresAt, blockedBy, accessNote, resentAs, runId, receiver } = delivery;
  return { name: nameOf(seat), seat, ...(seat === null && runId ? { runId } : {}), ...(runId && isStart(status) ? { startedAs: runId } : {}), status, ...(reason ? { reason } : {}), ...(expiresAt ? { expiresAt } : {}),
    ...(blockedBy ? { blockedBy: blockedBy.name || nameOf(blockedBy.seat) } : {}), ...(validCustomRoleId(baseSeatId(blockedBy?.seat)) ? { blockedOwn: true } : {}),
    ...(receiver ? { receiver } : {}), ...(accessNote ? { accessNote } : {}), ...(resentAs ? { resentAs } : {}) };
};

// The bubbles outlive the view that sent them (a split that remounts keeps them), per terminal, the latest fifty, and go when the terminal closes or the
// owner leaves their conversation for a new one.
const sentByTerminal = new Map<string, readonly RoomSent[]>(), listeners = new Set<() => void>();
const NONE: readonly RoomSent[] = [];
export const roomSent = (terminalId: string) => sentByTerminal.get(terminalId) ?? NONE;
export const watchRoomSent = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const tell = () => listeners.forEach(listener => listener());
onWorkspaceGone(({ terminalIds }) => { terminalIds.forEach(id => sentByTerminal.delete(id)); tell(); });
const change = (terminalId: string, update: (list: readonly RoomSent[]) => readonly RoomSent[]) => {
  const held = roomSent(terminalId), next = update(held);
  if (next !== held) { sentByTerminal.set(terminalId, next.slice(-50)); tell(); }
};
// The terminal is in another conversation (room-types.ts): its bubbles so far were all said in the one before.
const leave = (event: Event) => {
  const { terminalId } = (event as CustomEvent<{ terminalId: string }>).detail;
  if (roomSent(terminalId).length) change(terminalId, () => NONE);
};
// Main's room on the members of a bubble's message, the moment it says it (ROOM_TOLD), before the answer to the send or later: an offline member that came online
// or whose wait ran out, a queued role that started once the files were free, a withdrawn message.
const hear = (event: Event) => {
  const { terminalId, messages } = (event as CustomEvent<RoomTold>).detail;
  for (const { messageId, deliveries } of messages) tellBubble(terminalId, messageId, deliveries);
};
// The number of a copy somebody chose is known, or known only now (RUNS_KNOWN): its bubbles and their receipts name it by that.
const rename = () => { for (const terminalId of [...sentByTerminal.keys()]) change(terminalId, list => {
  const named = list.map(message => {
    if (!message.copies) return message;
    const members = message.to.map((name, index) => ({ name, seat: message.seats[index], copy: message.copies![index] })), now = members.map(asKnown), notes = message.deliveries.map(asKnown);
    return now.some((member, index) => member !== members[index]) || notes.some((note, index) => note !== message.deliveries[index]) ? { ...message, ...sentTo(now), deliveries: notes } : message;
  });
  return named.some((message, index) => message !== list[index]) ? named : list;
}); };
// A receipt keeps the run of the copy it is of, and is named as that one among the members the message went to: two copies may go by one seat.
function noteOf(delivery: RoomDelivery, members: readonly Member[]): DeliveryNote {
  const { runId } = delivery.target, member = runId && members.find(({ copy }) => copy?.runId === runId);
  return { ...deliveryNote(delivery, seatOf(delivery.target), seat => (member || members.find(each => each.seat === seat))?.name ?? seat ?? ''), ...(runId && { copy: { runId } }) };
}
function tellBubble(terminalId: string, messageId: string, deliveries: readonly RoomDelivery[]) {
  const bubble = roomSent(terminalId).find(message => message.messageId === messageId);
  if (!bubble) return;
  const members = bubble.to.map((name, index) => ({ name, seat: bubble.seats[index], copy: bubble.copies?.[index] }));
  const notes = deliveries.map(delivery => noteOf(delivery, members));
  change(terminalId, list => withReceipts(list, new Map([[messageId, notes]])));
}

// deliveries: main's word on each member by itself, which the caller reads instead of any bubble; one main leaves out is left out here too, and where the call
// fails nobody got it. An error takes the bubble away; a receipt where every member failed keeps it with each reason. messageId: the message's id, given
// before it goes, by which main's room tells what becomes of it, also before the answer. The answer is heard in another conversation too, where no bubble is left
// for it; once the terminal closed it says nothing of anybody.
// withLead: the lead got the same message its own way and its conversation draws it with every mark, so main records the send once, as the lead's
// too, and no bubble is added here; missed: the members it never reached, for the caller to name (missedWords), since no bubble shows them. lead: the
// lead's own message of it, whose bubble draws the members' receipts: the message is kept for it (RoomSent.lead) and hears main's room as a bubble does.
// resendOf: the message this one sends again, for main to mark it. An answer under another id than messageId names the message everybody had by then: main sent
// nothing new, so this one's bubble goes, and what main says of each is its word on that message. Where only some had it, the answer holds the others alone, and
// so does this one's bubble from then on.
// The caller keeps the message for whoever refuses it at once (draft-handoff.ts), and the room has the way to send it again to whoever refuses it later
// (RoomLive.tsx), so its bubble never offers it.
type Sent = { error: string | null; deliveries: DeliveryNote[]; missed: DeliveryNote[] };
type Member = Pick<RoomMember, 'seat' | 'name'> & { copy?: Pick<RoomCopy, 'runId'> };
const sentTo = (members: readonly Member[]) => ({ to: members.map(({ name }) => name), seats: members.map(({ seat }) => seat),
  ...(members.some(({ copy }) => copy) && { copies: members.map(({ copy }) => copy) }) });
export async function sendToRoom({ projectId, terminalId, messageId = crypto.randomUUID(), text, images, targets: marked, withLead = false, lead, resendOf }: {
  projectId: string; terminalId: string; messageId?: string; text: string; images?: string[]; targets: ReadonlyArray<Pick<MentionTarget, 'seat' | 'name' | 'running' | 'copy'>>; withLead?: boolean;
  lead?: string; resendOf?: string;
}): Promise<Sent> {
  // A copy is known by its run, and named as that run is by now: again once main answered, which may tell its number.
  knowTeam(marked.filter(({ copy }) => copy));
  let targets = marked.map(asKnown);
  // Members are listed only where main can take the message, so a mark always has a way to go.
  const send = roomTalk()?.send, nobody = (error: string | null): Sent => ({ error, missed: [],
    deliveries: marked.map(asKnown).map(({ name, seat }) => ({ name, seat, status: 'failed' })) });
  if (!send) return nobody(null);
  const pictures = images?.length ? images : undefined, showing = showingOf(terminalId);
  // Adding the same listener again adds nothing.
  globalThis.window?.addEventListener?.(CONVERSATION_LEFT, leave);
  globalThis.window?.addEventListener?.(ROOM_TOLD, hear);
  globalThis.window?.addEventListener?.(RUNS_KNOWN, rename);
  const kept = withLead ? lead && { lead, ...(marked.some(({ copy }) => copy) && { said: marked.map(({ name }) => name) }) } : {};
  if (kept) change(terminalId, list => [...list, { messageId, at: Date.now(), text, images: pictures, ...sentTo(targets), state: 'sending', deliveries: [], ...kept }]);
  const input = { messageId, text, images: pictures, targets: targets.map(({ seat, copy }) => copy ? { runId: copy.runId } : { seat }), ...(withLead && { withLead: true as const }),
    ...(resendOf && { resendOf }) };
  const result = await send(projectId, terminalId, input)
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  if (showingOf(terminalId) !== showing) return { error: null, deliveries: [], missed: [] };
  const isNew = result.ok && result.value.messageId === messageId;
  if (!isNew) change(terminalId, list => list.filter(message => message.messageId !== messageId));
  if (!result.ok) return nobody(result.error);
  knowTeam(targets);
  const told = hearWords(terminalId, result.value.messageId, result.value.deliveries, isNew);
  targets = marked.map(asKnown);
  if (!isNew) tellBubble(terminalId, result.value.messageId, told);
  const deliveries = perPerson(result.value.deliveries).map(delivery => noteOf(delivery, targets));
  const reached = sentTo(targets.filter(target => deliveries.some(delivery => sameMember(delivery, target))));
  if (kept) change(terminalId, list => withReceipts(list, new Map([[messageId, deliveries]]), true)
    .map(message => message.messageId === messageId ? { ...message, ...reached, state: 'answered' } : message));
  return { error: null, deliveries, missed: withLead ? deliveries.filter(delivery => delivery.status === 'failed') : [] };
}

// The bubbles with receipts that came, by the message's id, each member by itself and by the rule the send records follow (mergeWords): no receipt of a whole
// message takes the place of another, and a member it leaves out, or a bubble nothing came for, keeps its own. answer: the answer to the send.
const sameMember = (a: Pick<DeliveryNote, 'seat' | 'copy'>, b: Pick<DeliveryNote, 'seat' | 'copy'>) => a.copy && b.copy ? a.copy.runId === b.copy.runId : a.seat != null && a.seat === b.seat;
export function withReceipts(messages: readonly RoomSent[], receipts: ReadonlyMap<string, readonly DeliveryNote[]>, answer = false): readonly RoomSent[] {
  const fresh = messages.map(message => { const deliveries = mergeWords(message.deliveries, receipts.get(message.messageId) ?? [], sameMember, answer);
    return deliveries === message.deliveries ? message : { ...message, deliveries }; });
  return fresh.some((message, index) => message !== messages[index]) ? fresh : messages;
}

// Takes back a message main keeps for an offline member (by the message's id and the member's seat, or the run of a copy the owner chose). Main's room then pushes the message with that member
// withdrawn; the bubble says so at once. The error is main's sentence, null when it took it back.
const withdrawCall = () => (globalThis.window?.agentrix?.room as Partial<RoomHistoryApi> | undefined)?.withdraw;
// Whether main can take a message back; the 撤回 button shows only then.
export const canWithdraw = () => typeof withdrawCall() === 'function';
export async function withdrawFromRoom({ projectId, terminalId, messageId, seat, runId = seat ? runOf(terminalId, messageId, seat) : undefined }: {
  projectId: string; terminalId: string; messageId: string; seat?: string | null; runId?: string;
}): Promise<string | null> {
  const withdraw = withdrawCall(), showing = showingOf(terminalId);
  if (!withdraw || !seat && !runId) return null;
  const result = await withdraw(projectId, terminalId, messageId, runId ? { runId } : { seat: seat! })
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  if (showingOf(terminalId) !== showing) return null;
  if (!result.ok) return result.error;
  for (const [terminal, list] of sentByTerminal) if (list.some(message => message.messageId === messageId)) change(terminal, messages => messages.map(message =>
    message.messageId !== messageId ? message : { ...message, deliveries: message.deliveries.map(note => (runId && note.copy ? note.copy.runId === runId : seat && note.seat === seat) ? { name: note.name, seat: note.seat, status: 'withdrawn', ...(note.copy && { copy: note.copy }) } : note) }));
  return null;
}
