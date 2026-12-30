// The activity pane's second block, 运行方式与额度: per agent what it has left, and how it runs (通道) only when that is not its native mode. Everything that measures sits in the agent it belongs to:
//   - a subscription shows one bar per limit the account reports, whichever its plan has (Codex also its limit resets), never API spend;
//   - an API connection shows the API spend (today and this month, one row, information only: nothing reads it to decide anything), never the subscription windows;
//   - Claude on the API also has a link to the console's billing page (the spend is an estimate; the console has the bill); a balance rejection brings the same button next to its notice, never two;
//   - the provider's own notice that a limit was reached is said under the agent it belongs to, with when it recovers only if the provider said;
//   - not connected, or not known, says "额度 未知";
//   - an allowance split by model (the manifest's `usage.quotaGroup`) shows the groups of the models the project runs on that agent, each named when there are several;
//   - an account that is signed in while the agent has no main session (the connection's `active` is false) shows its bars or spend as for any plan or API,
//   - no agent shows token counts for this round or this conversation, whatever runs it.
// Windows come from the main process; the current session's agent falls back to what its own screen and records gave when the main process has none.
// Read-only: it only asks the main process (for the current project's scope). A value nobody gave is 未知, never 0. What the main process does not give (a read
// that has not come back, one that failed, a project it cannot answer for) leaves the allowance 未知; the current session's own bars stay.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AgentUsage, AgentsState, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { adapterOf, adapters, agentOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { newerVersion, support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { isSeen } from '../../shared/seen.ts';
import { type LimitsPayload, type NativeAgent, type NativeUsage, nativeBridge } from '../native-session/native-bridge.ts';
import { useUsageRevision } from '../native-session/native-store.ts';
import { BillingLink } from '../native-session/native-billing-link.ts';
import { clockWords, consoleCheck, isMonth, limitMinutes, limitModel, limitSpan, money, noticeWords, windowWords } from '../native-session/native-words';
import { Metric, resetTime } from './Metric';
import { brandIconOf } from './AgentBrandIcon.ts';
import { displayedSeat } from './routing-seats.ts';
import { followSeats } from './routing-store.ts';
import { cliUpdatesSnapshot, openAgentsSettings, subscribeCliUpdates } from '../../shared/cli-updates.ts';
import { nextOf, wakeAt } from '../../shared/useNow.ts';
import './activity-pane.css';

// Read again each minute (the month turns over, a limit recovers) and at most once a second as events say the numbers moved, only while the window is seen.
const REFRESH_MS = 60_000, REVISION_DELAY_MS = 1000;
const AGENTS = adapters().filter(({ manifest }) => support(manifest, 'accountLimits').ok);
type Installations = Partial<Pick<AgentsState, NativeAgent>>;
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

// One quota window as a bar needs it: its length, the model it is for (null: all), how much is used (null when not given), when it starts over.
type QuotaWindow = { key: string; minutes: number | null; model: string | null; percent: number | null; resetsAt: number | null };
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
function limitName(minutes: number | null) {
  if (minutes === 10080) return t('每周额度');
  if (minutes === 1440) return t('每日额度');
  if (isMonth(minutes)) return t('每月额度');
  if (minutes && minutes % 1440 === 0) return t('{n} 天额度', { n: minutes / 1440 });
  if (minutes && minutes % 60 === 0) return t('{n} 小时额度', { n: minutes / 60 });
  return minutes ? t('{n} 分钟额度', { n: minutes }) : t('额度');
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => <div className="api-row"><dt>{label}</dt><dd>{children}</dd></div>;

// The windows a subscription shows: main's; else, for the session's own agent, the ones its screen and records gave (onScreen).
// A screen never tells the limits of one model, so a newer screen leaves those of main standing.
function quotaWindows(limits: LimitsPayload | null | undefined, current: boolean, usage: AgentUsage | null | undefined) {
  const fromMain = limitWindows(limits), fromScreen = current ? windowsFromScreen(usage) : [];
  const newer = fromScreen.length > 0 && typeof usage?.limitsAt === 'number'
    && (typeof limits?.observedAtMs !== 'number' || usage.limitsAt > limits.observedAtMs);
  return fromMain.length && !newer ? { windows: fromMain, onScreen: false }
    : { windows: fromScreen.length ? [...fromScreen, ...fromMain.filter(window => window.model)] : fromScreen, onScreen: fromScreen.length > 0 };
}

// Under the bars only when the session's own windows have no observation time to stand on; null otherwise.
function quotaUnavailable(showUnavailable: boolean, limits: LimitsPayload | null | undefined, current: boolean, usage: AgentUsage | null | undefined) {
  const { windows, onScreen } = quotaWindows(limits, current, usage);
  const unobserved = usage?.limitsAt == null && (windows.length ? onScreen : current && showUnavailable);
  return unobserved ? t('账号额度暂不可用。') : null;
}

// The subscription's windows as bars, what is not known said as such, and the provider's rate-limit lines. With `groups` only those groups' windows, under their names where given.
function QuotaMetrics({ limits, current, usage, groups, now }: { limits: LimitsPayload | null | undefined; current: boolean;
  usage: AgentUsage | null | undefined; groups?: readonly QuotaGroup[]; now: number }) {
  const { windows, onScreen } = quotaWindows(limits, current, usage);
  const observed = onScreen ? usage?.limitsAt : limits?.observedAtMs;
  const updated = typeof observed === 'number' ? t('{time} 更新', { time: resetTime(observed) }) : null;
  const notes = limits && windows.length ? [reachedLine(limits), limits.state === 'stale' ? t('数据可能已过期') : null].filter((line): line is string => !!line) : [];
  const bar = ({ key, model, ...window }: QuotaWindow, _: number, all: QuotaWindow[]) => {
    const length = limitName(window.minutes), name = model ? `${length} · ${model}` : length, expired = window.resetsAt != null && window.resetsAt <= now;
    const percent = expired ? null : window.percent;
    const label = percent == null ? undefined : t('{name}已用 {percent}%', { name, percent: Math.round(percent) });
    // One model's limit goes by the model, which the narrow column has room for; with two lengths for it, the length comes first.
    const short = model && all.filter(other => other.model === model).length > 1 ? `${limitSpan(window.minutes)} · ${model}` : model;
    return <Metric key={key} className="activity-limit" label={short ?? name} labelTitle={model ? name : undefined} percent={percent ?? undefined} meterLabel={label}
      value={percent == null ? t('未知') : `${Math.round(percent)}%`}
      valueTitle={percent == null ? undefined : [`${percent.toFixed(1)}%`, updated].filter(Boolean).join(' · ')}
      note={expired ? t('已到重置时间，等待更新') : window.resetsAt != null ? t('{time} 重置', { time: resetTime(window.resetsAt) }) : undefined} />;
  };
  const grouped = groups?.map(({ id, label }) => label ? <div className="api-quota-group" role="group" aria-label={label} key={id}>
    <h5 className="api-quota-group-title">{label}</h5>
    {limitWindows(limits, id).map(bar)}
  </div> : limitWindows(limits, id).map(bar));
  return <>
    {windows.length ? grouped || windows.map(bar) : <Metric className="activity-tokens" label={t('额度')} note={limitLines(limits).join(' · ')} />}
    {notes.map(line => <Metric key={line} className="activity-tokens" label={t('额度')} note={line} />)}
  </>;
}

// The API spend, today and this month, as one row of information. Agentrix sets no limit of its own to measure it against, so it has no bar.
const ApiSpend = ({ usage }: { usage: NativeUsage }) =>
  <Metric className="activity-tokens" label={t('API 花费')} note={`${t('今天')} ${money(usage.todayUsdMicros)} · ${t('本月 {amount}', { amount: money(usage.monthUsdMicros) })}`} />;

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

// A group of an allowance split by model, and its name when the block shows it.
type QuotaGroup = { id: string; label: string | null };
// The groups main reported that the agent's models draw on, unnamed when there is one. When no model in use matches one, every reported group shows, each named.
function shownGroups(display: UsageDisplay, limits: LimitsPayload | null | undefined, models: readonly string[] = []): QuotaGroup[] {
  const buckets = limits?.limitsById ?? {}, used = new Set(models.map(model => display.quotaGroup!(model)));
  const reported = [...new Set([...Object.keys(display.quotaGroups ?? {}), ...Object.keys(buckets)])].filter(id => limitWindows(limits, id).length);
  const matched = reported.filter(id => used.has(id)), ids = matched.length ? matched : reported;
  const named = ids.length > 1 || !matched.length;
  return ids.map(id => ({ id, label: named ? t(display.quotaGroups?.[id] ?? buckets[id]?.limitName ?? '额度') : null }));
}

// How the agent runs, said only when it is not its native mode: a session in view that still holds a terminal from an older version needs restoring.
const channelOf = (terminal: ProjectTerminal, current: boolean) => current && terminal.sessionId ? t('需用原生模式恢复') : null;

// update: a newer published release of this CLI than the installed one; its mark only opens the agents settings.
export function AgentSection({ agent, usage, terminal, projectId, models, update = null }: {
  agent: NativeAgent; usage: NativeUsage | null; terminal: ProjectTerminal; projectId?: string; models?: readonly string[]; update?: string | null;
}) {
  // The session in view belongs to one agent; only it has screen bars of its own.
  const current = terminal.cliActive && terminal.agent === agent, tokens = terminal.agentUsage;
  const state = usage?.agents[agent], kind = state?.connection?.kind, now = Date.now();
  // A window's reset or the notice's recovery passing changes this section without any new reading: it draws itself again then.
  const reset = nextOf(now, [...windowsOf(state?.limits).map(item => item?.resetsAtMs), ...(current ? windowsFromScreen(tokens) : []).map(item => item.resetsAt),
    state?.limits?.notice?.resetsAtMs]), [woken, wake] = useState(0);
  useEffect(() => wakeAt(reset, () => wake(count => count + 1)), [reset, woken]);
  const notice = noticeWords(state?.limits?.notice, now);
  const manifest = adapterOf(agent)?.manifest, display = manifest?.usage, label = display?.label ?? manifest?.label ?? agent;
  const grouped = !!display?.quotaGroup, useScreen = current && !grouped;
  const unavailable = state?.limits?.state === 'unavailable' ? state.limits.reason || display?.quotaUnavailable : undefined;
  const channel = channelOf(terminal, current);
  // A session that reported plan windows of its own is on a plan even when main could not tell the connection (a terminal session): its bars show, and it is not 额度 未知.
  const plan = !unavailable && (kind === 'subscription' || (kind !== 'api' && (grouped
    ? windowsOf(state?.limits).some(Boolean) : useScreen && windowsFromScreen(tokens).length > 0)));
  const unknown = !unavailable && !plan && kind !== 'api';
  // The console button is the owner's way to check a rejection for balance, shown only next to the notice that says it.
  const checkNotice = !!notice && !!projectId && consoleCheck(state?.limits?.notice);
  // Only Claude on the API, and only once main has a spend record, has a spend row; Codex on the API has nothing of its own, so no empty block.
  const spend = display?.apiSpend && kind === 'api' && !!usage?.apiRecords;
  const quotaNote = plan ? quotaUnavailable(!!display?.showUnavailable, state?.limits, useScreen, tokens) : null;
  const groups = grouped && plan ? shownGroups(display!, state?.limits, models) : undefined;
  const Brand = brandIconOf(agent);
  return <section className="api-agent" aria-label={label}>
    <h4 className="api-agent-title"><Brand size={14} />{label}
      {update && <button type="button" className="api-agent-update" title={t('可更新到 {version}，点击前往设置', { version: update })} onClick={openAgentsSettings}>{t('可更新')}</button>}</h4>
    {(channel || unavailable || unknown) && <dl className="api-usage">
      {channel && <Row label={t('通道')}><span>{channel}</span></Row>}
      {unavailable ? <Row label={t('额度')}><span>{t(unavailable)}</span></Row> : unknown && <Row label={t('额度')}><span>{t('未知')}</span></Row>}
    </dl>}
    {(plan || spend) && <div className="activity-metrics">
      {plan && <QuotaMetrics limits={state?.limits} current={useScreen} usage={tokens} groups={groups} now={now} />}
      {spend && <ApiSpend usage={usage} />}
    </div>}
    {notice && <p className="activity-note" role="status">{[notice.text, notice.resets].filter(Boolean).join(' · ')}</p>}
    {notice && checkNotice && <BillingLink projectId={projectId} />}
    {quotaNote && <p className="activity-note" data-usage-detail>{quotaNote}</p>}
  </section>;
}

export function AgentSections({ usage, terminal, projectId, installations, models = {} }: {
  usage: NativeUsage | null; terminal: ProjectTerminal; projectId?: string; installations?: Installations | null; models?: ModelsInUse;
}) {
  const [updates, setUpdates] = useState(cliUpdatesSnapshot);
  useEffect(() => { const off = subscribeCliUpdates(() => setUpdates(cliUpdatesSnapshot())); setUpdates(cliUpdatesSnapshot()); return off; }, []);
  return <div className="api-agents">{AGENTS.map(({ manifest }) => {
    const agent = manifest.id, current = terminal.cliActive && terminal.agent === agent, state = usage?.agents[agent];
    const hasUsage = installations?.[agent]?.installed !== false && (state?.connection?.active || state?.limits);
    if (manifest.usage?.hideWithoutUsage && !current && !hasUsage) return null;
    const latest = updates?.[agent]?.latest, installed = installations?.[agent];
    const update = installed?.installed && latest && newerVersion(latest, installed.version) ? latest : null;
    return <AgentSection key={agent} agent={agent} usage={usage} terminal={terminal} projectId={projectId} models={models[agent]} update={update} />;
  })}</div>;
}

// The routing the project runs, for the models its roles use; read again when routing changes.
function useSeats(projectId: string | undefined, terminalId: string, sessionId: string | null) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  // A new session of the same terminal keeps the last answer until its own comes.
  useEffect(() => setInfo(null), [projectId, terminalId]);
  useEffect(() => globalThis.window?.agentrix ? followSeats(projectId ?? null, terminalId, setInfo) : undefined,
    [projectId, terminalId, sessionId]);
  return info;
}

// A pane belongs to one project for its whole life (the app keys each project's panel by its id), so the state below never changes project.
export function ApiUsage({ terminal, terminals = [terminal], projectId, installations }: {
  terminal: ProjectTerminal; terminals?: readonly ProjectTerminal[]; projectId?: string; installations?: Installations | null;
}) {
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
    // Reads overlap (minute, revision, visibility); only the newest one may write the card and the cache. In a window nobody sees none is asked for.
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
  const seats = useSeats(projectId, terminal.id, terminal.sessionId);
  // Without the bridge there is no one to ask; the card still tells a running session's bars and tokens.
  if (!bridge && !terminal.cliActive) return null;
  const label = t('运行方式与额度');
  return <section className="activity-card activity-api" aria-label={label}>
    <h3 className="activity-card-title">{label}</h3>
    {error && !usage && <p className="activity-note" role="alert">{t('无法读取额度：{message}', { message: error })}</p>}
    <AgentSections usage={usage} terminal={terminal} projectId={projectId} installations={installations} models={modelsInUse(terminals, seats)} />
  </section>;
}
