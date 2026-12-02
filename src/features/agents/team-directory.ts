// The Agent tab's member list in conductor mode: every enabled role of the team (idle ones too) with its live calls, sorted the way a chat app sorts
// contacts — waiting for the owner first, then working or failed, then a fresh reply the owner has not looked at, then idle in routing order — and
// calls of roles outside the enabled team as 临时 members at the end. Pure apart from the small in-memory stores at the bottom (the unread marks
// and the read of the team), so the tests drive it directly. Nothing here writes project.unread or touches completion notifications.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { SeatsInfo, TeamRole } from '../../shared/types';
import { callModelName } from '../../shared/call-model-name';
import { knownTime } from '../../shared/time.ts';
import { modelLabel, routingRoleName } from '../../shared/routing-command.ts';
import { callSeatRole } from './routing-seats.ts';
import { isSplitOpen, type CallRow, type SubagentSplit } from './subagent-splits.ts';

export type MemberStatus = 'awaiting' | 'working' | 'failed' | 'idle';
export type Member = {
  seat: string; name: string; temporary: boolean; status: MemberStatus; unread: boolean;
  // active: calls in progress (the ×N count); finished: the newest finished call within 最近完成's window.
  active: CallRow[]; finished: CallRow | null; order: number;
};
type Translate = (key: string, values?: Record<string, string | number>) => string;

// Sort tiers: waiting for the owner, then working, starting or failed, then an unread reply, then idle.
const tierOf = (member: Member) => member.status === 'awaiting' ? 0 : member.status !== 'idle' ? 1 : member.unread ? 2 : 3;
const isAwaiting = (row: CallRow) => row.item.awaiting === 'owner' && row.item.state !== 'done';

// The enabled roles after the lead, in the team's order (the selected terminal's frozen roles when it has them).
export function teamRoles(info: SeatsInfo | null | undefined): TeamRole[] {
  const roles = info?.currentRoles ?? info?.roles ?? [];
  return roles.filter(role => role.enabled !== false && role.id !== info?.lead);
}

export const roleTitle = (role: Pick<TeamRole, 'name' | 'source'>, t: Translate) => role.source === 'custom' ? role.name : routingRoleName(role.name, t);

// The seat a call belongs to: its declared role when the team has it; a call outside the enabled team is a temporary member under its recorded
// role name, and a call that names no role (an in-session helper) under its model's name.
function seatOf(row: CallRow, roles: readonly TeamRole[], t: Translate) {
  const { item } = row;
  if (!item.seat) {
    const name = callModelName({ model: row.call.model });
    return { seat: `model:${name}`, name, temporary: true };
  }
  const { role } = callSeatRole(roles, item), known = roles.find(candidate => candidate.id === role.id);
  if (known && !item.offTeam) return { seat: known.id, name: roleTitle(known, t), temporary: false };
  return { seat: `temporary:${role.id}`, name: item.seatName ?? routingRoleName(role.name, t), temporary: true };
}

type Unread = (seat: string, finished: CallRow) => boolean;

// Every member with its calls and state. `active` are the calls the Agent tab lists as live (projectCalls' groups), `finished` its 最近完成 calls, newest first.
export function directoryMembers({ roles, active, finished, unread, t }: {
  roles: readonly TeamRole[]; active: readonly CallRow[]; finished: readonly CallRow[]; unread: Unread; t: Translate;
}): Member[] {
  const members = new Map<string, Member>();
  roles.forEach((role, order) => members.set(role.id, { seat: role.id, name: roleTitle(role, t), temporary: false, status: 'idle', unread: false, active: [], finished: null, order }));
  const memberOf = (row: CallRow) => {
    const { seat, name, temporary } = seatOf(row, roles, t);
    let member = members.get(seat);
    if (!member) members.set(seat, member = { seat, name, temporary, status: 'idle', unread: false, active: [], finished: null, order: roles.length + members.size });
    return member;
  };
  for (const row of active) memberOf(row).active.push(row);
  for (const row of finished) { const member = memberOf(row); member.finished ??= row; }
  for (const member of members.values()) {
    member.unread = !!member.finished && unread(member.seat, member.finished);
    // A failure shows even beside parallel work: a live call that failed, or a finished one the owner has not looked at yet.
    const failed = member.active.some(row => !!row.item.failure) || !!member.finished?.item.failure && member.unread;
    member.status = member.active.some(isAwaiting) ? 'awaiting' : failed ? 'failed' : member.active.length ? 'working' : 'idle';
  }
  return [...members.values()].sort((a, b) => Number(a.temporary) - Number(b.temporary) || tierOf(a) - tierOf(b) || a.order - b.order);
}

// The one indicator at the right of a card's first line: 等你确认, else an unread dot, else how long it has run or when it last finished.
export function memberIndicator(member: Member, now: number): { kind: 'awaiting' | 'unread' | 'elapsed' | 'time' | 'none'; at?: number } {
  if (member.status === 'awaiting') return { kind: 'awaiting' };
  if (member.unread) return { kind: 'unread' };
  // The time belongs to the call the card's line names: how long it has run, or when it ended.
  const row = leadingRow(member), started = knownTime(row?.item.startedAt), ended = knownTime(row?.item.endedAt) ?? knownTime(member.finished?.item.endedAt);
  if (row && row.item.endedAt == null && started !== null) return { kind: 'elapsed', at: now - started };
  return ended !== null ? { kind: 'time', at: ended } : { kind: 'none' };
}

// What the owner most needs to know about a call: waiting for them, then failed, then running, then still starting.
const urgency = (row: CallRow) => isAwaiting(row) ? 4 : row.item.failure ? 3 : row.item.state === 'starting' ? 1 : row.item.endedAt == null ? 2 : 0;
const before = (a: CallRow, b: CallRow) => urgency(a) - urgency(b) || (a.item.startedAt ?? -Infinity) - (b.item.startedAt ?? -Infinity);
// The call a card speaks for: the most pressing one in progress (the newest of its kind), and a failure the owner has not seen ahead of
// calls that are only running or starting. The order main lists calls in says nothing about which one matters.
export function leadingRow(member: Member) {
  const live = member.active.reduce<CallRow | null>((best, row) => !best || before(best, row) <= 0 ? row : best, null);
  const unseenFailure = member.unread && member.finished?.item.failure ? member.finished : null;
  return live && (urgency(live) >= 3 || !unseenFailure) ? live : unseenFailure ?? live;
}
// The call a card's 分屏 opens: the leading live call, else the last finished one, when its record can be read.
export function splitRow(member: Member) {
  const row = leadingRow(member) ?? member.finished;
  return row?.item.viewable ? row : null;
}

// The idle line's model: the seat's accepted model, shortened to its catalog label.
export function seatModel(info: SeatsInfo | null | undefined, seat: string) {
  const model = (info?.current ?? info?.effective)?.[seat]?.model;
  return model ? modelLabel(info?.catalog ?? [], model) : null;
}

// The newest thing the room heard from a member, for the group chat's preview: a question for the owner, a handback or a failure. A question
// whose start main does not know has no time and sorts as the oldest.
export function latestNews(members: readonly Member[], t: Translate): { at: number | null; text: string } | null {
  const news = members.flatMap(member => {
    const asking = member.active.find(isAwaiting), done = member.finished, ended = knownTime(done?.item.endedAt);
    return [
      asking && { at: knownTime(asking.item.startedAt), text: t('{role} 等你确认：{title}', { role: member.name, title: asking.item.title }) },
      done && ended !== null && { at: ended, text: t(done.item.failure ? '{role} 出错：{title}' : '{role} 交回：{title}', { role: member.name, title: done.item.title }) },
    ].filter((entry): entry is { at: number | null; text: string } => !!entry);
  });
  return news.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity))[0] ?? null;
}

// ---- unread replies: this window's own marks, never the project's unread count ---------------------------------------------------------
// A reply is unread when it finished after the directory first saw the project and after the owner last looked at that member. Opening its
// split counts as looking.
const since = new Map<string, number>(), seen = new Map<string, number>(), listeners = new Set<() => void>();
let version = 0;
const seenKey = (projectId: string, seat: string) => JSON.stringify([projectId, seat]);
export const watchedSince = (projectId: string, now = Date.now()) => { if (!since.has(projectId)) since.set(projectId, now); return since.get(projectId)!; };
export function isUnread(projectId: string, seat: string, finished: CallRow, open: readonly SubagentSplit[]) {
  const ended = finished.item.endedAt;
  if (ended == null || isSplitOpen(open, finished.terminalId, finished.item.id)) return false;
  return ended > Math.max(since.get(projectId) ?? Infinity, seen.get(seenKey(projectId, seat)) ?? -Infinity);
}
export function markSeen(projectId: string, member: Member) {
  const ended = member.finished?.item.endedAt;
  if (ended == null || (seen.get(seenKey(projectId, member.seat)) ?? -Infinity) >= ended) return;
  seen.set(seenKey(projectId, member.seat), ended);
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

// The team as the selected terminal runs it, read again when the routing changes.
export function useDirectorySeats(projectId: string, terminalId: string | undefined) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!api?.routingSeats) return;
    let active = true, request = 0;
    const load = () => {
      const mine = ++request;
      void api.routingSeats(projectId, terminalId ?? null).then(next => { if (active && request === mine) setInfo(next); }, () => {});
    };
    load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId, terminalId]);
  return info;
}
