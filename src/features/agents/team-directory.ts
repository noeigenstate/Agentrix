// The Agent tab's member list in conductor mode: every enabled role of the team (idle ones too) with its live calls, sorted the way a chat app sorts
// contacts — waiting for the owner first, then working or failed, then a fresh reply the owner has not looked at, then idle in routing order — and
// calls of roles outside the enabled team as 临时 members at the end. Pure apart from the small in-memory stores at the bottom (the unread marks
// and the read of the team), so the tests drive it directly. Nothing here writes project.unread or touches completion notifications.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Phase, RunStepsChange, SeatsInfo, TeamRole } from '../../shared/types';
import { callModelName } from '../../shared/call-model-name';
import { knownTime } from '../../shared/time.ts';
import { memberMark, stuckMinutes, timeRuns, type MemberPresence, type MemberStuck } from '../../shared/member-state.ts';
import { modelLabel, routingRoleName } from '../../shared/routing-command.ts';
import { callRoleName, callSeatRole } from './routing-seats.ts';
import { isLiveRow, leftOpenStep, stoppedEnd, type MemberWindowRequest } from './member-window.ts';
import { followSeats } from './routing-store.ts';
import type { CallRow } from './subagent-splits.ts';

// The card's one mark (src/shared/member-state.ts): a live call waiting for the owner is amber; stuck and failed are both red; idle is online.
// resources: all it has to do is held until the computer has room for it, so it is not at work yet (a neutral grey).
export type MemberStatus = 'awaiting' | 'stuck' | 'failed' | 'working' | 'resources' | 'offline' | 'idle';
export type Member = {
  seat: string; name: string; temporary: boolean; status: MemberStatus; unread: boolean;
  // active: calls in progress (the ×N count); failed: ended failures main still lists for the lead to read; finished: the newest other ended call,
  // done, stopped or within 最近完成's window.
  active: CallRow[]; failed?: CallRow[]; finished: CallRow | null; order: number;
  // stuck: the run main judged stuck, with its call; presence: main's word on whether the member can take work (none: online).
  stuck?: { row: CallRow; stuck: MemberStuck } | null; presence?: MemberPresence | null;
};
type Translate = (key: string, values?: Record<string, string | number>) => string;
// A real failure: a run someone stopped (the lead, the owner, a dropped connection) ended as asked and is no red mark (member-window stoppedEnd).
const failedRow = (row: CallRow | null | undefined) => !!row?.item.failure && !stoppedEnd(row.item.failure);

// An ended failure that a later finished run of the same member, begun after it and not failed, has left behind.
const outdone = (row: CallRow, later: CallRow) => row.item.endedAt != null && !later.item.failure && (later.item.startedAt ?? -Infinity) >= row.item.endedAt;
const newestEnd = (a: CallRow, b: CallRow) => (b.item.endedAt ?? Number.MAX_VALUE) - (a.item.endedAt ?? Number.MAX_VALUE);

// Sort tiers: waiting for the owner, then stuck, failed, working or starting, then an unread reply, then idle or offline.
const tierOf = (member: Member) => member.status === 'awaiting' ? 0 : member.status !== 'idle' && member.status !== 'offline' ? 1 : member.unread ? 2 : 3;

// The enabled roles after the lead, in the team's order (the selected terminal's frozen roles when it has them).
export function teamRoles(info: SeatsInfo | null | undefined): TeamRole[] {
  const roles = info?.currentRoles ?? info?.roles ?? [];
  return roles.filter(role => role.enabled !== false && role.id !== info?.lead);
}

// The Orchestrator's presence: main's word on the team's lead role, in the same team teamRoles reads (none: online).
export const leadPresence = (info: SeatsInfo | null | undefined): MemberPresence | null =>
  (info?.currentRoles ?? info?.roles)?.find(role => role.id === info?.lead)?.presence ?? null;

export const roleTitle =(role: Pick<TeamRole, 'name' | 'source'>, t: Translate) => role.source === 'custom' ? role.name : routingRoleName(role.name, t);

// The seat a call belongs to: its declared role when the team has it; a call outside the enabled team is a temporary member under its recorded
// role name (a built-in one in the language shown), and a call that names no role (an in-session helper) under its model's name.
function seatOf(row: CallRow, roles: readonly TeamRole[], t: Translate) {
  const { item } = row;
  if (!item.seat) {
    const name = callModelName({ model: row.call.model });
    return { seat: `model:${name}`, name, temporary: true };
  }
  const { role } = callSeatRole(roles, item), known = roles.find(candidate => candidate.id === role.id);
  if (known && !item.offTeam) return { seat: known.id, name: roleTitle(known, t), temporary: false };
  return { seat: `temporary:${role.id}`, name: callRoleName(role, t), temporary: true };
}

// The member a called model's row belongs to, by the team it was drawn with (the Agent tab's model list and the chip open its window by it).
export const memberSeat = (row: CallRow, info: SeatsInfo | null | undefined, t: Translate) => seatOf(row, teamRoles(info), t).seat;

type Unread = (seat: string, finished: CallRow) => boolean;

// Every member with its calls and state. `active` are the calls the Agent tab lists as live (projectCalls' groups), `finished` its 最近完成 calls, newest first.
export function directoryMembers({ roles, active, finished, unread, t }: {
  roles: readonly TeamRole[]; active: readonly CallRow[]; finished: readonly CallRow[]; unread: Unread; t: Translate;
}): Member[] {
  const members = new Map<string, Member>();
  roles.forEach((role, order) => members.set(role.id, { seat: role.id, name: roleTitle(role, t), temporary: false, status: 'idle', unread: false, active: [], finished: null,
    order, presence: role.presence ?? null }));
  const memberOf = (row: CallRow) => {
    const { seat, name, temporary } = seatOf(row, roles, t);
    let member = members.get(seat);
    if (!member) members.set(seat, member = { seat, name, temporary, status: 'idle', unread: false, active: [], finished: null, order: roles.length + members.size });
    return member;
  };
  // A failure from before this start of the app is no member's state and brings no temporary member; its window and the conversation keep it.
  const current = (row: CallRow) => !row.item.earlier;
  // Main lists a run that failed, was stopped or is under review a while after its end: nobody is at work on it.
  const over = [...active.filter(row => !isLiveRow(row) && !failedRow(row)), ...finished].filter(current).sort(newestEnd);
  for (const row of active.filter(current)) {
    const member = memberOf(row);
    if (isLiveRow(row)) member.active.push(row);
    else if (failedRow(row) && !over.some(later => outdone(row, later) && memberOf(later) === member)) (member.failed ??= []).push(row);
  }
  for (const row of over) memberOf(row).finished ??= row;
  for (const member of members.values()) {
    member.unread = !!member.finished && unread(member.seat, member.finished);
    const stuckRow = [...member.active, ...member.finished ? [member.finished] : []].find(row => row.item.stuck);
    member.stuck = stuckRow?.item.stuck ? { row: stuckRow, stuck: stuckRow.item.stuck } : null;
    // A failure shows even beside parallel work: one still listed, or a finished one the owner has not looked at yet.
    const failed = !!member.failed || member.active.some(failedRow) || failedRow(member.finished) && member.unread;
    const awaiting = member.active.some(row => !!row.item.awaiting);
    const mark = memberMark({ awaiting, stuck: !!member.stuck || failed, working: member.active.length > 0, presence: member.presence });
    const held = mark === 'working' && member.active.every(row => row.item.waitingFor);
    member.status = held ? 'resources' : mark === 'stuck' ? member.stuck ? 'stuck' : 'failed' : mark === 'online' ? 'idle' : mark;
  }
  return [...members.values()].sort((a, b) => Number(a.temporary) - Number(b.temporary) || tierOf(a) - tierOf(b) || a.order - b.order);
}

// A call whose clock runs (src/shared/member-state.ts); the directory ticks for it alone.
export { timeRuns };

// The one indicator at the right of a card's first line: 等你确认, how long it has been stuck (in minutes), else how long it has run or when
// it last finished. An unread reply has no mark of its own here: its time and line are drawn stronger (TeamDirectory.tsx), so the avatar
// keeps the card's only dot.
export function memberIndicator(member: Member, now: number): { kind: 'awaiting' | 'stuck' | 'elapsed' | 'time' | 'none'; at?: number } {
  if (member.status === 'awaiting') return { kind: 'awaiting' };
  if (member.status === 'stuck' && member.stuck) return { kind: 'stuck', at: stuckMinutes(member.stuck.stuck, now) };
  // The time belongs to the call the card's line names: how long it has run, or when it ended.
  const row = leadingRow(member), started = knownTime(row?.item.startedAt), ended = knownTime(row?.item.endedAt) ?? knownTime(member.finished?.item.endedAt);
  if (row?.item.waitingFor) return { kind: 'none' };
  if (row && timeRuns(row.item) && started !== null) return { kind: 'elapsed', at: now - started };
  return ended !== null ? { kind: 'time', at: ended } : { kind: 'none' };
}

// When the stuck minutes a card shows next go up, so the directory at rest draws itself again then instead of every second.
export const stuckChange = (member: Member, now: number) => member.stuck ? member.stuck.stuck.since + (stuckMinutes(member.stuck.stuck, now) + 1) * 60_000 : null;

// What the owner most needs to know about a call: waiting for the owner, then stuck or failed, then running, then still starting or held.
const urgency = (row: CallRow) => row.item.awaiting && row.item.endedAt == null ? 4 : row.item.stuck || failedRow(row) ? 3
  : row.item.state === 'starting' || row.item.waitingFor ? 1 : row.item.endedAt == null ? 2 : 0;
const before = (a: CallRow, b: CallRow) => urgency(a) - urgency(b) || (a.item.startedAt ?? -Infinity) - (b.item.startedAt ?? -Infinity);
// The call a card speaks for: the most pressing one in progress or failed (the newest of its kind), and a failure the owner has not seen ahead of
// calls that are only running or starting. The order main lists calls in says nothing about which one matters.
export function leadingRow(member: Member) {
  const live = [...member.active, ...member.failed ?? []].reduce<CallRow | null>((best, row) => !best || before(best, row) <= 0 ? row : best, null);
  const unseenFailure = member.unread && failedRow(member.finished) ? member.finished : null;
  return live && (urgency(live) >= 3 || !unseenFailure) ? live : unseenFailure ?? live;
}

// What a member's window is asked for: a failed member's opens on the failed task its card speaks for, one with nothing to do on the last task it
// ended, and any other's on what it is doing.
export function memberRequest(projectId: string, member: Member, trigger: HTMLElement | null): MemberWindowRequest {
  const last = member.status === 'failed' ? leadingRow(member) : member.status === 'idle' || member.status === 'offline' ? member.finished : null;
  return { projectId, seat: member.seat, ...(last && { last }), trigger };
}
// An ended task the owner may still have to act on (it failed, or left a step open): its window stays on it when the member starts another.
export const staysShown = (row: CallRow) => failedRow(row) || leftOpenStep(row.item);

// The idle line's model: the seat's accepted model, shortened to its catalog label.
export function seatModel(info: SeatsInfo | null | undefined, seat: string) {
  const model = (info?.current ?? info?.effective)?.[seat]?.model;
  return model ? modelLabel(info?.catalog ?? [], model) : null;
}

// ---- unread replies: this window's own marks, never the project's unread count ---------------------------------------------------------
// A reply is unread when it finished after the owner last looked at that member. Opening the member's window counts as looking. Kept over restarts in this
// window's storage, by project, so what ended while the project or the window was closed is unread too. since: of a project not kept yet, when the page began.
type Looked = { since: number; seats: Readonly<Record<string, number>> };
const LOOKED = 'agentrix:seen-members:', PAGE_BEGAN = Date.now(), looked = new Map<string, Looked>(), listeners = new Set<() => void>();
let version = 0;
function keepLooked(projectId: string, next: Looked) {
  looked.set(projectId, next);
  try { window.localStorage.setItem(LOOKED + projectId, JSON.stringify(next)); } catch { /* Refused: known until the window closes. */ }
}
export function watchedSince(projectId: string) {
  if (!looked.has(projectId)) {
    let saved: Partial<Looked> | null = null;
    try { saved = JSON.parse(window.localStorage.getItem(LOOKED + projectId) ?? 'null'); } catch { /* Unreadable or no storage: as a project not seen before. */ }
    keepLooked(projectId, { since: saved?.since ?? PAGE_BEGAN, seats: saved?.seats ?? {} });
  }
  return looked.get(projectId)!.since;
}
const lookedAt = (projectId: string, seat: string) => looked.get(projectId)?.seats[seat] ?? -Infinity;
export function isUnread(projectId: string, seat: string, finished: CallRow) {
  const ended = finished.item.endedAt;
  return ended != null && ended > Math.max(looked.get(projectId)?.since ?? Infinity, lookedAt(projectId, seat));
}
export function markSeen(projectId: string, member: Pick<Member, 'seat' | 'finished'>) {
  const ended = member.finished?.item.endedAt;
  if (ended == null || lookedAt(projectId, member.seat) >= ended) return;
  const since = watchedSince(projectId);
  keepLooked(projectId, { since, seats: { ...looked.get(projectId)!.seats, [member.seat]: ended } });
  version++; listeners.forEach(listener => listener());
}
const subscribeSeen = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useSeenVersion = () => useSyncExternalStore(subscribeSeen, () => version, () => version);

// ---- the composer's @ (the reading view listens; this side only asks) ------------------------------------------------------------------
export const ROOM_MENTION = 'agentrix:room-mention';
export type RoomMention = { projectId: string; action: 'toggle' | 'add' | 'clear'; seat?: string };
export function roomMention(detail: RoomMention) {
  window.dispatchEvent(new CustomEvent<RoomMention>(ROOM_MENTION, { detail }));
}

// The team as the selected terminal runs it, read once for every view that shows it and again when the routing changes. A read that fails keeps the
// team shown.
export function useDirectorySeats(projectId: string, terminalId: string | undefined) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  // One listener for as long as the view lives: followSeats knows a view that follows again by it, and asks anew for that one.
  const [listener] = useState(() => (next: SeatsInfo | null, ok: boolean) => { if (ok) setInfo(next); });
  useEffect(() => followSeats(projectId, terminalId ?? null, listener), [projectId, terminalId, listener]);
  return info;
}

// The phase each run is in, as main tells it with the run's steps (run-steps:changed), heard by one listener from the first row at work on; a run that
// ended has none. Nothing is read for it: one that began before has its phase with its next step.
const phases = new Map<string, Phase>(), phaseListeners = new Set<() => void>();
let stopPhases: (() => void) | undefined;
function hearPhase({ runId, current }: RunStepsChange) {
  if ((phases.get(runId) ?? null) === current) return;
  if (current) phases.set(runId, current); else phases.delete(runId);
  phaseListeners.forEach(listener => listener());
}
export function subscribePhases(listener: () => void) {
  stopPhases ??= window.agentrix.onRunSteps?.(hearPhase);
  phaseListeners.add(listener);
  return () => { phaseListeners.delete(listener); };
}
export function useRunPhase(runId: string): Phase | null {
  const read = () => phases.get(runId) ?? null;
  return useSyncExternalStore(subscribePhases, read, read);
}
