// What the right column tells of each agent's usage, for its settings (SettingsUsage.tsx) and its last line (UsageFoot.tsx). Everything that measures belongs to an agent:
//   - a subscription has the limits the account reports, whichever its plan has, never API spend; an API connection never has the subscription's windows;
//   - not connected, or not known, is no plan: its allowance is 未知;
//   - an allowance split by model (the manifest's `usage.quotaGroup`) shows the groups of the models the project runs on that agent, each named when there are several;
//   - an account that is signed in while the agent has no main session (the connection's `active` is false) counts as any plan or API;
//   - no agent has token counts for this round or this conversation, whatever runs it.
// Windows come from the main process; the current session's agent falls back to what its own screen and records gave when the main process has none.
// Read-only: it only asks the main process (for the current project's scope). A value nobody gave is 未知, never 0. What the main process does not give (a read
// that has not come back, one that failed, a project it cannot answer for) leaves the allowance 未知; the current session's own windows stay.
import { useEffect, useRef, useState } from 'react';
import type { AgentUsage, AgentsState, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { agentShortLabel } from '../../shared/agent-label.ts';
import { adapterOf, adapters, agentOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { newerVersion, support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { isSeen } from '../../shared/seen.ts';
import { type LimitsPayload, type NativeAgent, type NativeUsage, nativeBridge } from '../native-session/native-bridge.ts';
import { useUsageRevision } from '../native-session/native-store.ts';
import { clockWords, isMonth, limitMinutes, limitModel, windowWords } from '../native-session/native-words';
import { displayedSeat } from './routing-seats.ts';
import { followSeats } from './routing-store.ts';
import { cliUpdatesSnapshot, subscribeCliUpdates } from '../../shared/cli-updates.ts';
import { nextOf } from '../../shared/useNow.ts';

// Read again each minute (the month turns over, a limit recovers) and at most once a second as events say the numbers moved, only while the window is seen.
const REFRESH_MS = 60_000, REVISION_DELAY_MS = 1000;
const AGENTS = adapters().filter(({ manifest }) => support(manifest, 'accountLimits').ok);
export type Installations = Partial<Pick<AgentsState, NativeAgent>>;
type UsageDisplay = NonNullable<NonNullable<ReturnType<typeof adapterOf>>['manifest']['usage']>;
type ModelsInUse = Partial<Record<NativeAgent, string[]>>;
// The last usage read per project, shown at once when its pane opens again. Nothing tells this file that a project was removed, so it keeps the most recently read ones.
const HELD_PROJECTS = 32;
const observations = new Map<string, { bridge: ReturnType<typeof nativeBridge>; usage: NativeUsage }>();
function observe(key: string, bridge: NonNullable<ReturnType<typeof nativeBridge>>, usage: NativeUsage) {
  observations.delete(key); observations.set(key, { bridge, usage });
  if (observations.size > HELD_PROJECTS) observations.delete(observations.keys().next().value!);
}

function windowsOf(limits: LimitsPayload | null | undefined, groupId?: string) {
  const groups = limits?.limitsById ?? {};
  return (groupId === undefined ? Object.values(groups) : [groups[groupId]]).flatMap(entry => [entry?.primary, entry?.secondary]);
}
// That the provider says the limit is reached, with when it recovers; null when it does not say so. A notice of the provider's own (below) says it in
// the provider's words, so this line is for a provider that gave only the status. Paid credits that go on covering the work are no stop.
function reachedLine(limits: LimitsPayload) {
  if (limits.notice || limits.usingCredits) return null;
  if (limits.state !== 'rate_limited' && limits.ordinaryUsageAllowed !== false && limits.providerStatus !== 'rejected') return null;
  const at = recoversAt(limits);
  return at === null ? t('已限流，恢复时间未知') : t('已限流，约 {time} 恢复', { time: clockWords(at) });
}
// A limit opens again once its last used-up window does; of several limits the first counts. Where no window is used up, the next to start over is the best guess.
function recoversAt(limits: LimitsPayload) {
  const now = Date.now(), groups = Object.values(limits.limitsById ?? {}).map(entry => [entry?.primary, entry?.secondary].flatMap(item => (item?.resetsAtMs ?? 0) > now ? [item!] : []));
  const usedUp = groups.map(items => items.filter(item => (item.usedPercent ?? 0) >= 100)).filter(items => items.length);
  const times = usedUp.length ? usedUp.map(items => Math.max(...items.map(item => item.resetsAtMs!))) : groups.flat().map(item => item.resetsAtMs!);
  return times.length ? Math.min(...times) : null;
}

// A limit's lines: each window (how much is used, when it starts over) or, when the provider says so, that it is reached; what is not known says so.
export function limitLines(limits: LimitsPayload | null | undefined): string[] {
  if (!limits) return [t('未知')];
  const lines = windowsOf(limits).flatMap(item => windowWords(item) ?? []).map(item => [item.span, t('已用 {percent}', { percent: item.used }), t('{time} 重置', { time: item.resets })].filter(Boolean).join(' · '));
  const reached = reachedLine(limits);
  if (reached) lines.unshift(reached);
  else if (!lines.length) lines.push(limits.state === 'unavailable' || limits.state === 'error' ? t('暂时读不到') : t('未知'));
  if (limits.state === 'stale') lines.push(t('数据可能已过期'));
  return lines;
}

// One quota window: its length, the model it is for (null: all), how much is used (null when not given), when it starts over.
export type QuotaWindow = { key: string; minutes: number | null; model: string | null; percent: number | null; resetsAt: number | null };
// The windows the main process reports, one per length and model in the selected group (whose heading names it) or across all limits, shortest first and those for all models before one model's.
export function limitWindows(limits: LimitsPayload | null | undefined, groupId?: string): QuotaWindow[] {
  const found = new Map<string, QuotaWindow>();
  const groups = Object.entries(limits?.limitsById ?? {}).filter(([id]) => groupId === undefined || id === groupId);
  for (const [id, item, name] of groups.flatMap(([id, entry]) => [entry?.primary, entry?.secondary].map(item => [id, item, entry?.limitName] as const))) {
    if (!item) continue;
    const minutes = limitMinutes(id, item.windowDurationMins), model = groupId === undefined ? limitModel(id, name) : null;
    const key = `${minutes ?? id}:${model ?? ''}`, held = found.get(key);
    const next: QuotaWindow = { key, minutes, model, percent: typeof item.usedPercent === 'number' ? item.usedPercent : null, resetsAt: typeof item.resetsAtMs === 'number' ? item.resetsAtMs : null };
    if (!held || (next.percent ?? -1) > (held.percent ?? -1)) found.set(key, next);
  }
  return [...found.values()].sort((a, b) => (a.minutes ?? Number.MAX_VALUE) - (b.minutes ?? Number.MAX_VALUE) || Number(!!a.model) - Number(!!b.model));
}
const windowsFromScreen = (usage: AgentUsage | null | undefined): QuotaWindow[] => (usage?.limits ?? []).map((limit, index) => ({
  key: `screen:${index}`, model: null, minutes: limit.minutes, percent: limit.percent, resetsAt: limit.resetsAt,
}));

// A rate-limit window by its length: 5 hours, a week, a month; one of unknown length is just the limit.
export function limitName(minutes: number | null) {
  if (minutes === 10080) return t('每周额度');
  if (minutes === 1440) return t('每日额度');
  if (isMonth(minutes)) return t('每月额度');
  if (minutes && minutes % 1440 === 0) return t('{n} 天额度', { n: minutes / 1440 });
  if (minutes && minutes % 60 === 0) return t('{n} 小时额度', { n: minutes / 60 });
  return minutes ? t('{n} 分钟额度', { n: minutes }) : t('额度');
}

// The windows a subscription shows: main's; else, for the session's own agent, the ones its screen and records gave (onScreen).
// A screen never tells the limits of one model, so a newer screen leaves those of main standing.
export function quotaWindows(limits: LimitsPayload | null | undefined, current: boolean, usage: AgentUsage | null | undefined) {
  const fromMain = limitWindows(limits), fromScreen = current ? windowsFromScreen(usage) : [];
  const newer = fromScreen.length > 0 && typeof usage?.limitsAt === 'number'
    && (typeof limits?.observedAtMs !== 'number' || usage.limitsAt > limits.observedAtMs);
  return fromMain.length && !newer ? { windows: fromMain, onScreen: false }
    : { windows: fromScreen.length ? [...fromScreen, ...fromMain.filter(window => window.model)] : fromScreen, onScreen: fromScreen.length > 0 };
}

// Said only when the session's own windows have no observation time to stand on; null otherwise.
export function quotaUnavailable(showUnavailable: boolean, limits: LimitsPayload | null | undefined, current: boolean, usage: AgentUsage | null | undefined) {
  const { windows, onScreen } = quotaWindows(limits, current, usage);
  const unobserved = usage?.limitsAt == null && (windows.length ? onScreen : current && showUnavailable);
  return unobserved ? t('账号额度暂不可用。') : null;
}

// What a plan with known windows says beside them: that its limit is reached, and that the reading is old.
export const limitNotes = (limits: LimitsPayload | null | undefined) =>
  limits ? [reachedLine(limits), limits.state === 'stale' ? t('数据可能已过期') : null].filter((line): line is string => !!line) : [];

// The models the project runs, per agent: its main sessions' (by the agent that runs them) and, with the team on, the enabled roles' seats.
export function modelsInUse(terminals: readonly ProjectTerminal[], seats: SeatsInfo | null) {
  const used: ModelsInUse = {};
  const add = (agent: NativeAgent | null | undefined, model: string | null | undefined) => { if (agent && model) (used[agent] ??= []).push(model); };
  for (const { cliActive, agent, agentUsage, agentSettings } of terminals) if (cliActive) add(agent, agentUsage?.model || agentSettings?.model);
  if (seats?.conductor) for (const role of seats.roles) if (role.enabled !== false) {
    const model = displayedSeat(seats, role.id)?.model;
    add(model ? agentOfModel(model) : null, model);
  }
  return used;
}

// A group of an allowance split by model, and its name when it is shown.
type QuotaGroup = { id: string; label: string | null };
// The groups main reported that the agent's models draw on, unnamed when there is one. When no model in use matches one, every reported group shows, each named.
export function shownGroups(display: UsageDisplay, limits: LimitsPayload | null | undefined, models: readonly string[] = []): QuotaGroup[] {
  const buckets = limits?.limitsById ?? {}, used = new Set(models.map(model => display.quotaGroup!(model)));
  const reported = [...new Set([...Object.keys(display.quotaGroups ?? {}), ...Object.keys(buckets)])].filter(id => limitWindows(limits, id).length);
  const matched = reported.filter(id => used.has(id)), ids = matched.length ? matched : reported;
  const named = ids.length > 1 || !matched.length;
  return ids.map(id => ({ id, label: named ? t(display.quotaGroups?.[id] ?? buckets[id]?.limitName ?? '额度') : null }));
}

// How the agent runs, said only when it is not its native mode: a session in view that still holds a terminal from an older version needs restoring.
export const channelOf = (terminal: ProjectTerminal, current: boolean) => current && terminal.sessionId ? t('需用原生模式恢复') : null;

// What tells an agent's allowance: main's reading, and for the session in view what its own screen gave. Only that session's agent has a screen.
export function allowanceOf(agent: NativeAgent, usage: NativeUsage | null, terminal: ProjectTerminal) {
  const current = terminal.cliActive && terminal.agent === agent, tokens = terminal.agentUsage, state = usage?.agents[agent], kind = state?.connection?.kind;
  const manifest = adapterOf(agent)?.manifest, display = manifest?.usage, grouped = !!display?.quotaGroup, useScreen = current && !grouped;
  const unavailable = state?.limits?.state === 'unavailable' ? state.limits.reason || display?.quotaUnavailable : undefined;
  // A session that reported plan windows of its own is on a plan even when main could not tell the connection (a terminal session): its windows show, and it is not 额度 未知.
  const plan = !unavailable && (kind === 'subscription' || (kind !== 'api' && (grouped
    ? windowsOf(state?.limits).some(Boolean) : useScreen && windowsFromScreen(tokens).length > 0)));
  return { current, tokens, state, kind, manifest, display, grouped, useScreen, unavailable, plan };
}

// The agents the usage speaks of: one that hides without usage only while it is the session's or has some.
export function shownAgents(usage: NativeUsage | null, terminal: ProjectTerminal, installations?: Installations | null) {
  return AGENTS.filter(({ manifest: { id, usage: display } }) => {
    const state = usage?.agents[id];
    return !display?.hideWithoutUsage || terminal.cliActive && terminal.agent === id || installations?.[id]?.installed !== false && (state?.connection?.active || state?.limits);
  }).map(({ manifest }) => manifest.id);
}

/** An account on a plan: how much of its fullest window is used (rounded), and every known window in words. */
export type Fullest = { agent: NativeAgent; name: string; percent: number; windows: string[] };
/** Each account's fullest window, of the groups its models draw on where the allowance is split; reset: when the next of their windows starts over. */
export function fullestWindows({ usage, terminal, installations, models, now }: {
  usage: NativeUsage | null; terminal: ProjectTerminal; installations?: Installations | null; models: ModelsInUse; now: number;
}) {
  const resets: (number | null)[] = [];
  const accounts = shownAgents(usage, terminal, installations).flatMap((agent): Fullest[] => {
    const { state, tokens, display, grouped, useScreen, plan } = allowanceOf(agent, usage, terminal), name = agentShortLabel(agent);
    if (!plan) return [];
    const windows = (grouped ? shownGroups(display!, state?.limits, models[agent]).flatMap(({ id, label }) => limitWindows(state?.limits, id).map(window => ({ ...window, group: label })))
      : quotaWindows(state?.limits, useScreen, tokens).windows.map(window => ({ ...window, group: null })));
    resets.push(...windows.map(({ resetsAt }) => resetsAt));
    const known = windows.flatMap(({ minutes, model, group, percent, resetsAt }) => percent === null || resetsAt !== null && resetsAt <= now ? []
      : [{ name: [name, group, limitName(minutes), model].filter(Boolean).join(' · '), percent: Math.round(percent) }]);
    return known.length ? [{ agent, name, percent: Math.max(...known.map(({ percent }) => percent)), windows: known.map(window => t('{name}已用 {percent}%', window)) }] : [];
  });
  return { accounts, reset: nextOf(now, resets) };
}

// A newer published release of an agent's CLI than the installed one, else null.
export function useNewer(installations?: Installations | null) {
  const [updates, setUpdates] = useState(cliUpdatesSnapshot);
  useEffect(() => { const off = subscribeCliUpdates(() => setUpdates(cliUpdatesSnapshot())); setUpdates(cliUpdatesSnapshot()); return off; }, []);
  return (agent: NativeAgent) => {
    const latest = updates?.[agent]?.latest, installed = installations?.[agent];
    return installed?.installed && latest && newerVersion(latest, installed.version) ? latest : null;
  };
}

// The routing the project runs, for the models its roles use; read again when routing changes.
export function useSeats(projectId: string | undefined, terminalId: string, sessionId: string | null) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  // A new session of the same terminal keeps the last answer until its own comes.
  useEffect(() => setInfo(null), [projectId, terminalId]);
  useEffect(() => globalThis.window?.agentrix ? followSeats(projectId ?? null, terminalId, setInfo) : undefined,
    [projectId, terminalId, sessionId]);
  return info;
}

export type UsageRead = { usage: NativeUsage | null; error: string | null };
/** Main's reading of the project's usage, kept new while the view lives. A view belongs to one project for its whole life
 *  (the app keys each project's panel by its id), so the state below never changes project. */
export function useProjectUsage(projectId: string | undefined): UsageRead {
  const bridge = nativeBridge(), revision = useUsageRevision(projectId);
  const key = projectId || '';
  const [usage, setUsage] = useState<NativeUsage | null>(() => observations.get(key)?.bridge === bridge ? observations.get(key)!.usage : null), [error, setError] = useState<string | null>(null);
  // The reader the timer effect below installs; the revision effect calls it at most once per REVISION_DELAY_MS.
  const reader = useRef<{ read: () => void; last: number; timer: ReturnType<typeof setTimeout> | null }>({ read: () => {}, last: 0, timer: null });
  const seen = useRef(revision);
  useEffect(() => {
    if (!bridge) return;
    let active = true, latest = 0;
    const state = reader.current;
    // Reads overlap (minute, revision, visibility); only the newest one may write the view and the cache. In a window nobody sees none is asked for.
    const read = async () => {
      if (!isSeen()) return;
      const mine = ++latest;
      state.last = Date.now();
      const result = await bridge.usage(projectId).catch((failure: unknown) => ({ ok: false as const, error: failure instanceof Error ? failure.message : String(failure) }));
      if (!active || mine !== latest) return;
      if (result.ok) { observe(key, bridge, result.value); setUsage(result.value); setError(null); } else setError(result.error);
    };
    state.read = () => void read();
    const cancel = () => { clearTimeout(first); if (state.timer) clearTimeout(state.timer); state.timer = null; };
    // Hidden, the minute's read pauses and one that waits is dropped; coming back into view reads once, however often the page tells of it, and starts the minute again.
    let again = isSeen() ? setInterval(state.read, REFRESH_MS) : undefined;
    const onVisibility = () => {
      if (isSeen() === (again !== undefined)) return;
      cancel(); clearInterval(again); again = undefined;
      if (isSeen()) { state.read(); again = setInterval(state.read, REFRESH_MS); }
    };
    const first = setTimeout(state.read, 0);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false; cancel(); clearInterval(again); document.removeEventListener('visibilitychange', onVisibility);
      state.read = () => {};
    };
  }, [projectId]);
  // A change main reports reads at once, unless a read ran within the last second: then one read closes that window. The 60 s timer is not touched.
  useEffect(() => {
    if (revision === seen.current) return;
    seen.current = revision;
    const state = reader.current, wait = state.last + REVISION_DELAY_MS - Date.now();
    if (wait <= 0) state.read();
    else if (!state.timer) state.timer = setTimeout(() => { state.timer = null; state.read(); }, wait);
  }, [revision]);
  return { usage, error };
}
