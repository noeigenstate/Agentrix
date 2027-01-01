// The usage in the right column's settings: an account on a plan, or each pool of one, is a row of a table with 5 小时 and 每周 as columns. What no column holds stands
// under it in short rows, one agent a row: a limit of another length, how it runs, its API spend, what is not known and the provider's notices. What is shown of whom is
// ApiUsage.tsx's; this only reads.
import { useEffect, useState, type ReactNode } from 'react';
import type { ProjectTerminal } from '../../shared/types';
import { t } from '../../shared/i18n';
import { usageLevel } from '../../shared/usage-level.ts';
import { openAgentsSettings } from '../../shared/cli-updates.ts';
import { nextOf, wakeAt } from '../../shared/useNow.ts';
import { nativeBridge, type NativeAgent } from '../native-session/native-bridge.ts';
import { BillingLink } from '../native-session/native-billing-link.ts';
import { consoleCheck, limitSpan, money, noticeWords } from '../native-session/native-words';
import { resetTime } from './Metric';
import { brandIconOf } from './AgentBrandIcon.ts';
import { allowanceOf, channelOf, limitLines, limitName, limitNotes, limitWindows, modelsInUse, quotaUnavailable, quotaWindows, shownAgents, shownGroups, useNewer, useSeats,
  type Installations, type QuotaWindow, type UsageRead } from './ApiUsage';

const COLUMNS = [300, 10080];
const inColumn = ({ minutes }: QuotaWindow) => minutes !== null && COLUMNS.includes(minutes);

type Pool = { name: string | null; windows: QuotaWindow[] };
// A plan's windows by pool: the groups of an allowance split by model; else those for all models, then each model's own.
function poolsOf({ state, tokens, display, grouped, useScreen }: ReturnType<typeof allowanceOf>, models: readonly string[] | undefined) {
  if (grouped) return shownGroups(display!, state?.limits, models).map(({ id, label }): Pool => ({ name: label, windows: limitWindows(state?.limits, id) }));
  const { windows } = quotaWindows(state?.limits, useScreen, tokens);
  return [...new Set(windows.map(({ model }) => model))].map((name): Pool => ({ name, windows: windows.filter(({ model }) => model === name) }));
}

function Figure({ window: { percent, resetsAt }, updated, now }: { window: QuotaWindow; updated: string | null; now: number }) {
  const expired = resetsAt !== null && resetsAt <= now, known = expired || percent === null ? null : percent;
  return <>{known === null ? <b>{t('未知')}</b> : <b data-level={usageLevel(Math.round(known))} title={[`${known.toFixed(1)}%`, updated].filter(Boolean).join(' · ')}>{Math.round(known)}%</b>}
    {' '}{resetsAt !== null && <small>{expired ? t('已到重置时间，等待更新') : t('{time} 重置', { time: resetTime(resetsAt) })}</small>}</>;
}

/** read: the reading of the column the settings stand beside. */
export function SettingsUsage({ terminal, terminals = [terminal], projectId, installations, read: { usage, error } }: {
  terminal: ProjectTerminal; terminals?: readonly ProjectTerminal[]; projectId?: string; installations?: Installations | null; read: UsageRead;
}) {
  const models = modelsInUse(terminals, useSeats(projectId, terminal.id, terminal.sessionId)), newer = useNewer(installations), now = Date.now();
  const agents = shownAgents(usage, terminal, installations).map(agent => {
    const allowance = allowanceOf(agent, usage, terminal), { current, tokens, state, kind, manifest, display, useScreen, unavailable, plan } = allowance, limits = state?.limits;
    const pools = plan ? poolsOf(allowance, models[agent]) : [], notice = noticeWords(limits?.notice, now), channel = channelOf(terminal, current);
    const observed = useScreen && quotaWindows(limits, useScreen, tokens).onScreen ? tokens?.limitsAt : limits?.observedAtMs;
    const updated = typeof observed === 'number' ? t('{time} 更新', { time: resetTime(observed) }) : null;
    const said = unavailable ? [t(unavailable)] : !plan ? kind === 'api' ? [] : [t('未知')] : pools.length ? limitNotes(limits) : [limitLines(limits).join(' · ')];
    const line = (label: string, text: ReactNode, key = label) => <p key={key}>{label} <span>{text}</span></p>;
    const lines = [
      channel && line(t('通道'), channel),
      ...pools.flatMap(({ name, windows }) => windows.filter(window => !inColumn(window)).map(window =>
        line([limitName(window.minutes), name].filter(Boolean).join(' · '), <Figure window={window} updated={updated} now={now} />, `${name}:${window.key}`))),
      ...said.map(text => line(t('额度'), text, text)),
      display?.apiSpend && kind === 'api' && usage?.apiRecords && line(t('API 花费'), `${t('今天')} ${money(usage.todayUsdMicros)} · ${t('本月 {amount}', { amount: money(usage.monthUsdMicros) })}`),
      notice && <p key="notice" role="status">{[notice.text, notice.resets].filter(Boolean).join(' · ')}</p>,
      notice && projectId && consoleCheck(limits?.notice) && <BillingLink key="billing" projectId={projectId} />,
      plan && quotaUnavailable(!!display?.showUnavailable, limits, useScreen, tokens),
    ].filter(Boolean);
    return { agent, label: display?.label ?? manifest?.label ?? agent, pools: pools.filter(({ windows }) => windows.some(inColumn)), updated, lines,
      times: [...pools.flatMap(({ windows }) => windows.map(({ resetsAt }) => resetsAt)), limits?.notice?.resetsAtMs] };
  });
  // A window that starts over, or a notice that runs out, changes the words without any new reading.
  const reset = nextOf(now, agents.flatMap(({ times }) => times)), [woken, wake] = useState(0);
  useEffect(() => wakeAt(reset, () => wake(count => count + 1)), [reset, woken]);
  // Without the bridge there is no one to ask; a running session's own windows are still told.
  if (!nativeBridge() && !terminal.cliActive) return null;
  const named = (agent: NativeAgent, label: string, first: boolean) => {
    const Brand = brandIconOf(agent), update = first && newer(agent);
    return <span className="usage-name"><Brand size={14} /><span>{label}</span>
      {update && <button type="button" className="api-agent-update" title={t('可更新到 {version}，点击前往设置', { version: update })} onClick={openAgentsSettings}>{t('可更新')}</button>}</span>;
  };
  const rows = agents.flatMap(({ agent, label, pools, updated }) => pools.map(({ name, windows }, index) => <tr key={`${agent}:${name}`}>
    <th scope="row">{named(agent, label, !index)}{name && <> <small title={windows[0].model ?? undefined}>{name}</small></>}</th>
    {COLUMNS.map(minutes => { const window = windows.find(window => window.minutes === minutes); return <td key={minutes}>{window ? <Figure window={window} updated={updated} now={now} /> : '—'}</td>; })}
  </tr>)), rest = agents.filter(({ pools, lines }) => lines.length || !pools.length);
  return <>
    {error && !usage && <p className="activity-note" role="alert">{t('无法读取额度：{message}', { message: error })}</p>}
    {rows.length > 0 && <table className="usage-table"><thead><tr>{[t('已用'), ...COLUMNS.map(limitSpan)].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead><tbody>{rows}</tbody></table>}
    {rest.length > 0 && <dl className="usage-more">{rest.map(({ agent, label, pools, lines }) => <div key={agent}><dt>{named(agent, label, !pools.length)}</dt><dd>{lines}</dd></div>)}</dl>}
  </>;
}
