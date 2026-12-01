// "@" in a message box names team members as well as files: the lead and the roles main lists come first, the files after. A member picked
// becomes a mark beside the words; the roles marked get the message through main's room (window.agentrix.room.send) at once, whatever the
// lead is doing, and it shows as the owner's bubble with whom it went to and main's receipt. A message without marks, or with the lead's,
// goes the box's own way to the lead as well. Pure, without React, so both message boxes and their tests share it.
import type { RoomDeliveryStatus, RoomMember, RoomTalkApi, RoomTarget } from '../../shared/room-types.ts';

export const MAX_TARGETS = 3;

// The lead is the first member main lists. Its mark carries lead, because main's room refuses the lead's seat: it goes the box's own way.
export type MemberMatch = { member: RoomMember; lead: boolean };
export type MentionTarget = RoomMember & { lead?: true };
export const mentionTarget = ({ member, lead }: MemberMatch): MentionTarget => lead ? { ...member, lead } : member;

// Whether the lead is marked, and the roles main's room takes.
export function splitTargets(targets: readonly MentionTarget[]) {
  return { lead: targets.some(target => target.lead), roles: targets.filter(target => !target.lead) };
}

// The words the lead gets when the owner marked it (lead: its name): "@总指挥 " before them, as the box showed them; unmarked, the words alone.
export const leadMarked = (lead: string | null | undefined, words: string) => lead ? [`@${lead}`, words].filter(Boolean).join(' ') : words;
// The lead's mark the owner's words begin with ("@总指挥 帮我看下"), drawn as a mark: its name and the words after it. Only the lead's own name
// counts, so an "@file" word stays words.
export function leadingMark(words: string, lead: string | null | undefined): { names: string[]; rest: string } {
  const mark = lead ? `@${lead}` : '', next = words.charAt(mark.length);
  if (!mark || !words.startsWith(mark) || next && !/\s/.test(next)) return { names: [], rest: words };
  return { names: [lead!], rest: words.slice(mark.length).trimStart() };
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

// The marks after such a request: an unknown seat changes nothing, and a fourth is refused (full).
export function requestedTargets(targets: readonly MentionTarget[], members: readonly RoomMember[], request: MentionRequest): { targets: readonly MentionTarget[]; full: boolean } {
  if (request.action === 'clear') return { targets: [], full: false };
  const at = members.findIndex(member => member.seat === request.seat);
  if (at < 0) return { targets, full: false };
  if (targets.some(target => target.seat === request.seat)) {
    return { targets: request.action === 'toggle' ? targets.filter(target => target.seat !== request.seat) : targets, full: false };
  }
  return targets.length >= MAX_TARGETS ? { targets, full: true } : { targets: [...targets, mentionTarget({ member: members[at], lead: at === 0 })], full: false };
}

// The draft without the "@…" word being typed, the caret where it began.
export function withoutMention(draft: string, token: { start: number; end: number }) {
  return { draft: draft.slice(0, token.start) + draft.slice(token.end).replace(/^ /, ''), caret: token.start };
}

export const roomTalk = () => globalThis.window?.agentrix?.room as Partial<RoomTalkApi> | undefined;

// The owner's message to members, as its bubble shows it: the names it went to, then each one's receipt. messageId: main's, once it answered.
export type RoomSent = {
  id: string; messageId: string | null; at: number; text: string; images?: string[]; to: string[];
  state: 'sending' | 'answered';
  deliveries: { name: string; status: RoomDeliveryStatus; reason?: string }[];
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

// delivered: main took it for at least one member. A refusal or an error takes the bubble away (the caller gives the words back with the reason);
// a receipt where every member failed keeps the bubble with each reason, and the words go back as well.
export async function sendToRoom({ projectId, terminalId, text, images, targets }: {
  projectId: string; terminalId: string; text: string; images?: string[]; targets: readonly RoomMember[];
}): Promise<{ delivered: boolean; error: string | null }> {
  // Members are listed only where main can take the message, so a mark always has a way to go.
  const send = roomTalk()?.send;
  if (!send) return { delivered: false, error: null };
  const id = `room-${crypto.randomUUID()}`, pictures = images?.length ? images : undefined;
  change(terminalId, list => [...list, { id, messageId: null, at: Date.now(), text, images: pictures, to: targets.map(member => member.name), state: 'sending', deliveries: [] }]);
  const result = await send(projectId, terminalId, { text, images: pictures, targets: targets.map(member => ({ seat: member.seat })) })
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  if (!result.ok) {
    change(terminalId, list => list.filter(message => message.id !== id));
    return { delivered: false, error: result.error };
  }
  const nameOf = (target: RoomTarget) => 'seat' in target ? targets.find(member => member.seat === target.seat)?.name ?? target.seat
    : targets.find(member => member.running.some(run => run.runId === target.runId))?.name ?? target.runId;
  const deliveries = result.value.deliveries.map(delivery => ({ name: nameOf(delivery.target), status: delivery.status, ...(delivery.reason ? { reason: delivery.reason } : {}) }));
  change(terminalId, list => list.map(message => message.id === id ? { ...message, messageId: result.value.messageId, state: 'answered', deliveries } : message));
  return { delivered: deliveries.some(delivery => delivery.status !== 'failed'), error: null };
}
