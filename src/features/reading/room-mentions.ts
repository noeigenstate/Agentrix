// "@" in a message box names team members as well as files: the lead and the roles main lists come first, the files after. A member picked
// becomes a mark beside the words; the roles marked get the message through main's room (window.agentrix.room.send) at once, whatever the
// lead is doing, and it shows as the owner's bubble with whom it went to and main's receipt. A message without marks, or with the lead's,
// goes the box's own way to the lead as well; with the lead's mark the lead's message is the one bubble, its marks naming everyone it went to.
// Pure, without React, so both message boxes and their tests share it.
import type { RoomDelivery, RoomDeliveryStatus, RoomHistoryApi, RoomMember, RoomTalkApi, RoomTarget } from '../../shared/room-types.ts';

// The lead is the first member main lists. Its mark carries lead, because main's room refuses the lead's seat: it goes the box's own way.
export type MemberMatch = { member: RoomMember; lead: boolean };
export type MentionTarget = RoomMember & { lead?: true };
export const mentionTarget = ({ member, lead }: MemberMatch): MentionTarget => lead ? { ...member, lead } : member;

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
// The marks the owner's words begin with ("@总指挥 @测试 帮我看下"), drawn as marks: their names and the words after them. They begin with the lead's
// own mark; the members' marks right after it (members: the team's names) belong to the same send. Any other name, or an "@file" word, stays words.
export function leadingMark(words: string, lead: string | null | undefined, members: readonly string[] = []): { names: string[]; rest: string } {
  let rest = lead ? afterMark(words, lead) : null;
  if (rest === null) return { names: [], rest: words };
  const names = [lead!], longestFirst = [...members].sort((a, b) => b.length - a.length);
  const next = () => longestFirst.find(name => !names.includes(name) && afterMark(rest!, name) !== null);
  for (let name = next(); name; name = next()) { rest = afterMark(rest, name)!; names.push(name); }
  return { names, rest };
}

// A query with a path's characters in it is a file; otherwise the members whose name or seat holds it, in main's order, those already
// marked left out.
export function memberMatches(members: readonly RoomMember[], query: string, marked: readonly RoomMember[]): MemberMatch[] {
  if (/[\\/.]/.test(query)) return [];
  const needle = query.toLowerCase();
  return members.flatMap((member, index) => marked.some(target => target.seat === member.seat)
    || !member.name.toLowerCase().includes(needle) && !member.seat.toLowerCase().includes(needle) ? [] : [{ member, lead: index === 0 }]);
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
// offline member; blockedBy: the name of the role whose file changes it queues behind; accessNote: why the role works read-only this time. Only main's
// fields decide it, never its words.
export type DeliveryNote = { name: string; seat?: string | null; status: RoomDeliveryStatus; reason?: string; expiresAt?: number; blockedBy?: string;
  accessNote?: RoomDelivery['accessNote'] };
// The owner's message to members, as its bubble shows it: the names it went to, then each one's receipt. messageId: main's, once it answered.
export type RoomSent = {
  id: string; messageId: string | null; at: number; text: string; images?: string[]; to: string[];
  state: 'sending' | 'answered';
  deliveries: DeliveryNote[];
};

// Main took the message for the member now: it is with the role, queued for it, or it started or resumed the role for it.
const REACHED: ReadonlySet<RoomDeliveryStatus> = new Set(['delivered', 'queued', 'started', 'resumed']);
export const reached = (status: RoomDeliveryStatus) => REACHED.has(status);

// Main's receipt as a note, the member named by the caller's team (the seat itself when it knows none) and the role it queues behind by main's name.
export const deliveryNote = (delivery: Omit<RoomDelivery, 'target' | 'runId'>, seat: string | null, nameOf: (seat: string | null) => string): DeliveryNote => {
  const { status, reason, expiresAt, blockedBy, accessNote } = delivery;
  return { name: nameOf(seat), seat, status, ...(reason ? { reason } : {}), ...(expiresAt ? { expiresAt } : {}),
    ...(blockedBy ? { blockedBy: blockedBy.name || nameOf(blockedBy.seat) } : {}), ...(accessNote ? { accessNote } : {}) };
};

// The bubbles outlive the view that sent them (a split that remounts keeps them), per terminal, the latest fifty.
const sentByTerminal = new Map<string, readonly RoomSent[]>(), listeners = new Set<() => void>();
const NONE: readonly RoomSent[] = [];
export const roomSent = (terminalId: string) => sentByTerminal.get(terminalId) ?? NONE;
export const watchRoomSent = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const change = (terminalId: string, update: (list: readonly RoomSent[]) => readonly RoomSent[]) => {
  sentByTerminal.set(terminalId, update(roomSent(terminalId)).slice(-50));
  for (const listener of listeners) listener();
};

// delivered: main took it for at least one member now; waiting: main keeps it for at least one offline member until it comes online (or the wait
// runs out). Either way the words stay out of the box. A refusal or an error takes the bubble away (the caller gives the words back with the reason);
// a receipt where every member failed keeps the bubble with each reason, and the words go back as well.
// withLead: the lead got the same message its own way and its conversation draws it with every mark, so main records the send once, as the lead's
// too, and no bubble is added here; missed: the members it never reached, for the caller to name (missedWords), since no bubble shows them.
type Missed = RoomSent['deliveries'];
type Sent = { delivered: boolean; waiting: boolean; error: string | null; missed: Missed };
export async function sendToRoom({ projectId, terminalId, text, images, targets, withLead = false }: {
  projectId: string; terminalId: string; text: string; images?: string[]; targets: ReadonlyArray<Pick<RoomMember, 'seat' | 'name' | 'running'>>; withLead?: boolean;
}): Promise<Sent> {
  // Members are listed only where main can take the message, so a mark always has a way to go.
  const send = roomTalk()?.send;
  if (!send) return { delivered: false, waiting: false, error: null, missed: [] };
  const id = `room-${crypto.randomUUID()}`, pictures = images?.length ? images : undefined;
  if (!withLead) change(terminalId, list => [...list, { id, messageId: null, at: Date.now(), text, images: pictures, to: targets.map(member => member.name), state: 'sending', deliveries: [] }]);
  const input = { text, images: pictures, targets: targets.map(member => ({ seat: member.seat })), ...(withLead && { withLead: true as const }) };
  const result = await send(projectId, terminalId, input)
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  if (!result.ok) {
    change(terminalId, list => list.filter(message => message.id !== id));
    return { delivered: false, waiting: false, error: result.error, missed: [] };
  }
  const seatOf = (target: RoomTarget) => 'seat' in target ? target.seat
    : targets.find(member => member.running.some(run => run.runId === target.runId))?.seat ?? null;
  const nameOf = (seat: string | null) => targets.find(member => member.seat === seat)?.name ?? seat ?? '';
  const deliveries = result.value.deliveries.map(delivery => deliveryNote(delivery, seatOf(delivery.target), nameOf));
  const delivered = deliveries.some(delivery => reached(delivery.status)), waiting = deliveries.some(delivery => delivery.status === 'waiting');
  if (withLead) return { delivered, waiting, error: null, missed: deliveries.filter(delivery => delivery.status === 'failed') };
  change(terminalId, list => list.map(message => message.id === id ? { ...message, messageId: result.value.messageId, state: 'answered', deliveries } : message));
  return { delivered, waiting, error: null, missed: [] };
}

// The receipts main pushed later for a bubble's message (the room's own copy of it, by main's message id): an offline member that came online or whose
// wait ran out, a queued role that started once the files were free, a withdrawn message. A bubble main pushed nothing for keeps its own.
export function withReceipts(messages: readonly RoomSent[], receipts: ReadonlyMap<string, readonly DeliveryNote[]>): readonly RoomSent[] {
  const fresh = messages.map(message => { const pushed = message.messageId ? receipts.get(message.messageId) : undefined;
    return pushed?.length ? { ...message, deliveries: [...pushed] } : message; });
  return fresh.some((message, index) => message !== messages[index]) ? fresh : messages;
}

// Takes back a message main keeps for an offline member (messageId: main's; seat: the member's). Main's room then pushes the message with that member
// withdrawn; the bubble says so at once. The error is main's sentence, null when it took it back.
const withdrawCall = () => (globalThis.window?.agentrix?.room as Partial<RoomHistoryApi> | undefined)?.withdraw;
// Whether main can take a message back; the 撤回 button shows only then.
export const canWithdraw = () => typeof withdrawCall() === 'function';
export async function withdrawFromRoom({ projectId, terminalId, messageId, seat }: {
  projectId: string; terminalId: string; messageId: string; seat: string;
}): Promise<string | null> {
  const withdraw = withdrawCall();
  if (!withdraw) return null;
  const result = await withdraw(projectId, terminalId, messageId, { seat })
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  if (!result.ok) return result.error;
  for (const [terminal, list] of sentByTerminal) if (list.some(message => message.messageId === messageId)) change(terminal, messages => messages.map(message =>
    message.messageId !== messageId ? message : { ...message, deliveries: message.deliveries.map(note => note.seat === seat ? { name: note.name, seat, status: 'withdrawn' } : note) }));
  return null;
}
