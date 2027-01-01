// One status mark per team member, the same in the member list, the member window and the composer's @ list: waiting for the owner (amber),
// stuck or failed (red), working (blue), offline (a clock, the avatar faded), online (green). Main reports a stuck run and a member's
// presence; a member without them is online and not stuck. Pure: the words take the caller's translate function.

import type { Position } from './position-panes.ts';
import { WAIT_WORDS } from './wait-words.ts';
import OFFLINE_WORDS from '../../electron/features/routing/offline-reasons.json' with { type: 'json' };

export type StuckReason = 'silent' | 'not_ending' | 'start_failed';
// A run main judged stuck: since when, why, and which run (the stop and the resume act on it).
export type MemberStuck = { since: number; reason: StuckReason; runId: string };
export type OfflineReason = 'no_model' | 'not_installed' | 'cli_too_old' | 'not_logged_in' | 'model_unavailable' | 'quota_exhausted'
  | 'launch_cooldown' | 'no_lead' | 'ssh';
// resetsAt: when a used-up allowance comes back; usingCredits: included quota is exhausted and pay-as-you-go credits cover requests.
export type MemberPresence = { state: 'online' | 'offline'; reason?: OfflineReason; resetsAt?: number; usingCredits?: boolean };
export type MemberMark = 'awaiting' | 'stuck' | 'working' | 'offline' | 'online';
type Translate = (key: string, values?: Record<string, string | number>) => string;

// The one mark a member shows, the most pressing first.
export function memberMark({ awaiting, stuck, working, presence }: {
  awaiting?: boolean; stuck?: boolean; working?: boolean; presence?: MemberPresence | null;
}): MemberMark {
  if (awaiting) return 'awaiting';
  if (stuck) return 'stuck';
  if (working) return 'working';
  return presence?.state === 'offline' ? 'offline' : 'online';
}

export const MARK_WORDS: Record<MemberMark, string> = { awaiting: WAIT_WORDS.permission, stuck: '卡住了', working: '干活中', offline: '离线', online: '在线' };

// A call whose clock runs: in progress (not ended, done or under review), neither stuck nor waiting for the owner, nor held until the computer has room for it. Only this is working
// time: the member list, the member window, the Agent tab's model list and the activity pane tick for it, or count it as working, alone.
export const timeRuns = (item: { endedAt: number | null; state?: string; stuck?: MemberStuck | null; awaiting?: string | boolean | null; waitingFor?: object | null }) =>
  item.endedAt == null && item.state !== 'done' && item.state !== 'reviewing' && !item.stuck && !item.awaiting && !item.waitingFor;

export const stuckMinutes = (stuck: MemberStuck, now: number) => Math.max(1, Math.floor((now - stuck.since) / 60_000));

// The stuck run in one plain sentence.
export function stuckWords(stuck: MemberStuck, now: number, t: Translate) {
  if (stuck.reason === 'silent') return t('已 {minutes} 分钟没有动静', { minutes: stuckMinutes(stuck, now) });
  return t(stuck.reason === 'not_ending' ? '任务已经停下，但没能正常结束' : '没能启动');
}

const clock = (at: number) => { const date = new Date(at); return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; };

// "离线 · why", the allowance's return time when main gives one; an unknown reason is plain 离线. lead: the position the member waits for where the lead is two (true: the team's, the manager).
export function offlineWords(presence: MemberPresence, t: Translate, lead: Position | boolean = false) {
  const reason = presence.reason && Object.hasOwn(OFFLINE_WORDS, presence.reason) ? presence.reason : null;
  if (!reason) return t('离线');
  const why = reason === 'quota_exhausted' && presence.resetsAt ? t('额度用完了，{time} 恢复', { time: clock(presence.resetsAt) })
    : lead && reason === 'no_lead' ? t(lead === 'researcher' ? '研究员没在运行' : '工程经理没在运行') : t(OFFLINE_WORDS[reason]);
  return t('离线 · {reason}', { reason: why });
}
