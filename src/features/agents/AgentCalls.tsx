import { modelLabel, openSeats, routingModelName, routingRoleName } from '../../shared/routing-command.ts';
import { createContext, Fragment, useEffect, useState, type ReactNode, type RefObject } from 'react';
import {
  CaretDown, CaretRight, CheckCircle, Circle, CircleNotch, DotsThreeCircle, GearSix, Record as RecordDot, Stop, Terminal, WarningCircle,
} from '@phosphor-icons/react';
import type { AgentCall, FastMode, ProjectTerminal, SeatsInfo, SeatRole, TokenRate } from '../../shared/types';
import { t } from '../../shared/i18n';
import { fastWord } from '../../shared/fast-mode.ts';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { callModelName } from '../../shared/call-model-name';
import { modelName } from '../../shared/model-name';
import { brandIconOf } from './AgentBrandIcon';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { agentIdForLabel } from '../../shared/agent-label.ts';
import { exactCount } from './Metric';
import { wakeAt } from '../../shared/useNow.ts';
import { callSeatRole, modelRow, roleGroups, routeVerdict } from './routing-seats.ts';
import {
  type BackgroundRow, type CallRow, type CallSource, type RowState, backgroundCallId, backgroundEnd, callSources, isSplitOpen, noticeShown,
  openCall, projectCalls, hasWaitTimer, isFinishedOpen, recentChange, setStopState, startingWord, stopState, toggleFinished, toggleSplit, useClock, useSplits,
  useUiVersion, waitMore
} from './subagent-splits.ts';
import './activity-pane.css';
import './agent-calls.css';
import './team-directory.css';

// How fast a model writes, at the right end of its head: the average over its recent replies (output tokens per second of the time it spent writing). The column is a fixed width, so
// a figure arriving or changing moves nothing. Not yet a finished reply: waiting. Records that cannot be read: a dash, and the tooltip says so.
// Output tokens per second of the time the replies took; null until a reply has finished.
export const rateValue = (rate: TokenRate | null | undefined) => rate && rate.samples > 0 && rate.activeMs > 0 ? Math.round(1000 * rate.outputTokens / rate.activeMs) : null;

function Rate({ rate, quiet }: { rate: TokenRate | null | undefined; quiet?: boolean }) {
  const partial = rate?.partial ? '\n' + t('（部分记录）') : '';
  const value = rateValue(rate);
  if (rate && value !== null) {
    const title = t('平均输出速率：最近 {samples} 条回复，共 {tokens} token，用时 {seconds} 秒', { samples: rate.samples, tokens: exactCount(rate.outputTokens), seconds: (rate.activeMs / 1000).toFixed(1) }) + partial;
    return <span className="activity-row-end activity-rate is-live" title={title}>{value} token/s</span>;
  }
  if (rate) return <span className="activity-row-end activity-rate" title={t('还没有完成一条回复，暂时没有速率。') + partial}>{t('等待中')}</span>;
  // The Agent tab shows nothing where there is no rate; the main model's block keeps its dash and the tooltip that says why.
  return quiet ? null : <span className="activity-row-end activity-rate" title={t('这个模型的记录在这里读不到，所以没有速率。')}>— token/s</span>;
}

// A head row: the name, recorded effort and speed, any non-default service (which gives way first), and a fixed rate column.
export function ModelHead({ agent, name, effort, fast, ultracode, provider, title, rate, quiet }: {
  agent: string; name: string; effort?: string | null; fast?: FastMode | null; ultracode?: boolean | null;
  provider: string | null | undefined; title: string; rate: TokenRate | null | undefined; quiet?: boolean;
}) {
  const id = agentIdForLabel(agent);
  const Mark = id ? brandIconOf(id) : Circle;
  const visibleProvider = provider === (agent === 'Codex' ? 'OpenAI' : agent === 'Claude Code' ? 'Anthropic' : undefined) ? null : provider;
  const how = [effort === 'default' ? t('默认') : effort, fast != null && fastWord(fast, t, t('普通')), ultracode === true && 'Ultracode'].filter(Boolean).join(' · ');
  return <li className="activity-call-head" title={[title, how].filter(Boolean).join('\n')}>
    <span className="activity-row-icon"><Mark size={16} /></span>
    <p><b>{name}</b>{how && <span className="activity-call-settings">{how}</span>}{visibleProvider && <span className="activity-call-provider">{visibleProvider}</span>}</p>
    <Rate rate={rate} quiet={quiet} />
  </li>;
}

// A call's state: the icon in the row's 16px box and the word at its right. Running is the one colour (the spinner).
export const CALL_STATES = {
  preparing: { word: '准备中', icon: <Circle size={14} aria-hidden="true" /> },
  running: { word: '运行中', icon: <CircleNotch size={14} weight="bold" className="loading-spinner" aria-hidden="true" /> },
  reviewing: { word: '审核中', icon: <RecordDot size={14} aria-hidden="true" /> },
  done: { word: '已完成', icon: <CheckCircle size={14} weight="fill" aria-hidden="true" /> },
  // A dispatched worker the dispatcher admitted but that has not confirmed it started; a row words it by `stateWord`, and after 15 s it
  // carries a notice.
  starting: { word: '正在启动', icon: <Circle size={14} aria-hidden="true" /> },
} as const;
// A row's state word: a starting call by the member list's rule (未确认 only once main marked it), every other state by its table entry.
const stateWord = (item: CallRow['item']) => item.state === 'starting' ? startingWord(item) : CALL_STATES[item.state as RowState].word;
const AWAITING_WORD = '等待你确认';
const awaitingIcon = <DotsThreeCircle size={14} aria-hidden="true" />;
const MAX_CALL_ITEMS = 4;

// One task line, the same in the Orchestrator's block and in a role group (a plain function, so the element tree stays one level): the state icon in the 16px column,
// the state word and a one-line subject (whole in the tooltip), the time at the right. With `onOpen` the line is one button whose cells keep the row's columns.
export function taskRow({ key, icon, className, word, subject, title, time, label, onOpen }: {
  key: string; icon: ReactNode; className: string; word: string; subject: string; title: string; time: string; label?: string; onOpen?: () => void;
}) {
  const cells = <><span className="activity-row-icon">{icon}</span><p>{word && <span className="activity-call-role">{word}</span>}{subject}</p><time>{time}</time></>;
  return <li key={key} className={className} title={title}>
    {onOpen ? <button type="button" className="activity-call-open activity-task-open" aria-label={label} onClick={onOpen}>{cells}</button> : cells}
  </li>;
}

// A block's tasks: the first four, the rest folded into 「还有 N 条」; a new `foldKey` (another conversation) folds them again. `children` follow the fold.
export function TaskList({ rows, foldKey, label, children }: { rows: ReactNode[]; foldKey: string; label: string; children?: ReactNode }) {
  const [fold, setFold] = useState<string | null>(null);
  const expanded = fold === foldKey, hidden = Math.max(0, rows.length - MAX_CALL_ITEMS);
  return <ul className="activity-call-rows activity-main-tasks" data-expanded={expanded || undefined} aria-label={label}>
    {expanded ? rows : rows.slice(0, MAX_CALL_ITEMS)}
    {hidden > 0 && <li className="activity-task-fold"><button type="button" aria-expanded={expanded} onClick={() => setFold(expanded ? null : foldKey)}>
      <CaretDown size={14} aria-hidden="true" />{expanded ? t('收起') : t('还有 {count} 条', { count: hidden })}
    </button></li>}
    {children}
  </ul>;
}

function refusalWord(code?: string) {
  switch (code) {
    case 'outside_scope': return t('未完成：尝试修改范围外的文件');
    case 'outside_worktree': return t('未完成：尝试修改项目外的文件');
    case 'read_only': return t('未完成：只读角色尝试修改');
    case 'git_forbidden': return t('未完成：尝试执行禁止的 Git 操作');
    case 'commands_disabled': return t('未完成：此角色不能执行命令');
    case 'unsupported_tool':
    case 'unknown_tool': return t('未完成：使用了不允许的工具');
    case 'invalid_path': return t('未完成：目标路径无效');
    case 'invalid_command': return t('未完成：命令无法验证');
    case 'approval_required':
    case 'needs approval': return t('未完成：操作需要你确认');
    default: return t('未完成：操作被拒绝');
  }
}

// A dispatched worker that did not finish cleanly, in words in the state column (skills/agent-dispatch).
// How a run ended badly, from main's end reason: a live row's failure, or a kept run's (memory runView, which has no exit code).
type FailureFacts = { reason: string; exitCode?: number | null; refusal?: string; detail?: string | null };
export function failureWord(failure: FailureFacts) {
  // A clean exit without the role's handback (finish_role) is a failure, not an error exit with code 0.
  if (failure.reason === 'no-result') return t('没交回结果');
  if (failure.reason === 'lost') return t('已失去联系');
  // Main closed a run that was still going when Agentrix quit and came back.
  if (failure.reason === 'restart-interrupted') return t('应用重启时中断');
  if (failure.reason === 'unconfirmed') return t('未能启动');
  if (failure.reason === 'capacity') return t('模型满载');
  if (failure.reason === 'killed') return t('已停止');
  if (failure.reason === 'scope') return t('越界');
  if (failure.reason === 'permission') return refusalWord(failure.refusal);
  return failure.exitCode == null ? t('出错退出') : t('出错退出（代码 {code}）', { code: failure.exitCode });
}

// The failure with what main says about it; for a run that did not hand back, that is the role's last words.
export function failureText(failure: FailureFacts) {
  const word = failureWord(failure), detail = failure.detail;
  if (!detail) return word;
  return failure.reason === 'no-result' ? t('{word} · 最后说：{words}', { word, words: detail }) : `${word} · ${detail}`;
}

// 停止 on a starting worker: the button waits while the request is out, and a refusal is said in words beside it.
async function stopWorker(terminalId: string, callId: string) {
  setStopState(terminalId, callId, { pending: true });
  const result = await window.agentrix.stopAgent(terminalId, callId).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  setStopState(terminalId, callId, result.ok ? null : { pending: false, refusal: result.error });
}

// The 15-second notice under a starting worker, with 停止 and 再等等. title names the run where the notice is not drawn in that run's own row
// (a member card speaks for one of its runs and can hold several).
export function lateNotice(terminalId: string, callId: string, now: number, title?: string) {
  const stop = stopState(terminalId, callId);
  return <div className="activity-call-notice" role="status">
    <WarningCircle size={14} aria-hidden="true" />
    <span>{title ? t('{title}：已等 15 秒仍未确认，可能没有启动。', { title }) : t('已等 15 秒仍未确认，可能没有启动。')}</span>
    <span className="activity-call-notice-actions">
      <button type="button" className="button secondary small" disabled={stop?.pending} onClick={() => void stopWorker(terminalId, callId)}>{t('停止')}</button>
      <button type="button" className="button secondary small" disabled={stop?.pending} onClick={() => waitMore(terminalId, callId, now)}>{t('再等等')}</button>
    </span>
    {stop?.refusal && <span role="alert">{t('没能停止它：{message}', { message: stop.refusal })}</span>}
  </div>;
}

// Opening a called model's row: its member's window on that run, with what takes focus back when it closes (null: what has focus then).
type OpenRow = (row: CallRow, trigger: HTMLElement | null) => void;

// A model's row for one call (a plain function, so the card's element tree stays one level): its state in words (a starting or waiting one says so), the tags 继续 and 自启动, and, in the project's list, the terminal it belongs to.
// The row is one button: it opens its member's window, which says what it is doing step by step (or why it has no steps).
export function callItem({ row, now, label, onOpen }: { row: CallRow; now: number; label: boolean; onOpen: OpenRow }) {
  const { item, terminalId, number } = row;
  const state = item.state as RowState, awaiting = item.awaiting === 'owner' && state !== 'done';
  const failure = item.failure ? failureWord(item.failure) : null, word = failure ?? t(awaiting ? AWAITING_WORD : stateWord(item));
  // A dispatched worker that runs other settings than the lead declared says so in its tooltip.
  const declared = item.declared && t('分派时声明 {model} · {effort} · {mode}', { model: modelName(item.declared.model), effort: item.declared.effort ?? t('未报告'),
    mode: item.declared.fast == null ? t('未报告') : fastWord(item.declared.fast, t, t('普通')) });
  const outside = item.failure?.files?.length ? t('改了允许范围之外的文件：{files}', { files: item.failure.files.join('、') }) : null;
  const cells = <>
    <span className="activity-row-icon">{failure ? <WarningCircle size={14} weight="fill" aria-hidden="true" /> : awaiting ? awaitingIcon : CALL_STATES[state].icon}</span>
    <span className="activity-call-text"><p>{item.title}</p><small className="activity-call-sub">{t(item.role)} · {word}
      {item.resumed && <span className="activity-call-pill" title={t('这一行由规划员续派唤醒。')}>{t('继续')}</span>}
      {item.source === 'intercepted' && <span className="activity-call-pill" title={t('由脚本自行启动，不是分派器启动。')}>{t('自启动')}</span>}</small></span>
    {label && <span className="activity-call-terminal">{row.title ?? t('终端 {number}', { number })}</span>}
  </>;
  const title = [item.title, failure, outside, declared, t('看它在做什么')].filter(Boolean).join('\n');
  return <li key={label ? `${terminalId}/${item.id}` : item.id} className={`activity-call-item is-${state}${failure ? ' is-failed' : ''}${awaiting ? ' is-awaiting' : ''}`} title={title}>
    <button type="button" className={`activity-call-open activity-call-body${label ? ' has-terminal' : ''}`} aria-haspopup="dialog"
      aria-label={t('{role} {title}，{state}', { role: t(item.role), title: item.title, state: word })} onClick={event => onOpen(row, event.currentTarget)}>{cells}</button>
    {noticeShown(terminalId, item, now) && lateNotice(terminalId, item.id, now)}
  </li>;
}

// How long ago a background task last wrote: seconds, then minutes.
const outputAge = (ms: number) => ms < 120000 ? t('最后输出 {count} 秒前', { count: Math.max(0, Math.floor(ms / 1000)) }) : t('最后输出 {count} 分钟前', { count: Math.floor(ms / 60000) });

// A background task of a terminal (a command the agent left running): one row like a worker's, read-only in its split.
export function backgroundItem({ row, open, now, label }: { row: BackgroundRow; open: ReturnType<typeof useSplits>; now: number; label: boolean }) {
  const { task, terminalId, number } = row, running = task.state === 'running', callId = backgroundCallId(task.id), opened = isSplitOpen(open, terminalId, callId);
  const took = elapsedClock((running ? now : backgroundEnd(task)) - task.startedAt);
  const word = running ? [t('运行中'), took, task.lastOutputAt == null ? t('还没有输出') : outputAge(now - task.lastOutputAt)].join(' · ')
    : task.exitCode ? t('已结束，退出码 {code} · 用时 {time}', { code: task.exitCode, time: took }) : t('已完成 · 用时 {time}', { time: took });
  return <li key={`${terminalId}/${task.id}`} className={`activity-call-item is-${running ? 'running' : 'done'}${task.exitCode ? ' is-failed' : ''}`} title={[task.command, t(opened ? '点击关闭旁边的分屏' : '点击在旁边查看它的输出')].join('\n')}>
    <button type="button" className={`activity-call-open activity-call-body${label ? ' has-terminal' : ''}`} aria-pressed={opened} aria-label={t('后台任务 {command}，{state}', { command: task.command, state: word })} onClick={() => toggleSplit(terminalId, callId)}>
      <span className="activity-row-icon">{task.exitCode ? <WarningCircle size={14} weight="fill" aria-hidden="true" /> : CALL_STATES[running ? 'running' : 'done'].icon}</span>
      <span className="activity-call-text"><p>{task.command}</p><small className="activity-call-sub">{word}</small></span>
      {label && <span className="activity-call-terminal">{row.title ?? t('终端 {number}', { number })}</span>}
    </button>
  </li>;
}

// The sub-agents the agent called, listed in the left bar's Agent tab and in the narrow window's header popover. With `terminals` the list is the whole project's: every terminal's
// calls, per model one head (its mark, name, settings, service and rate) and two lines for each call (what it does; its role and state in words, the terminal at the right when the project
// has several), then a 「后台任务」 group of commands left running, and a collapsed 「最近完成 N 个」 (the last 10, none older than 30 minutes). Without `terminals` it is the one terminal's calls.
// A model's calls past the fourth fold into "+N". With nothing to list there is one quiet line saying what will appear. Hidden calls are left out and not counted in "+N".
export const AgentTabScope = createContext<string | null>(null);

type TeamInfo = Record<string, SeatsInfo | null>;
function TeamSeats({ projectId, terminals, children }: {
  projectId: string; terminals: readonly ProjectTerminal[]; children: (info: TeamInfo) => ReactNode;
}) {
  const [info, setInfo] = useState<TeamInfo>({});
  const sessions = JSON.stringify(terminals.map(terminal => [terminal.id, terminal.sessionId, terminal.nativeRuntimeSessionId]));
  useEffect(() => {
    const api = window.agentrix;
    if (!api?.routingSeats) return;
    let active = true, request = 0;
    const load = async () => {
      const mine = ++request;
      const entries = await Promise.all(terminals.map(async ({ id }) => [id, await api.routingSeats(projectId, id).catch(() => null)] as const));
      if (active && request === mine) setInfo(Object.fromEntries(entries));
    };
    setInfo({}); void load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId, sessions]);
  return children(info);
}

const VERDICTS = { mismatch: '核对不符', unknown: '核对未确认' } as const;
const TEAM_STATUS_ICONS = {
  awaiting: awaitingIcon,
  failed: <Circle size={8} weight="fill" aria-hidden="true" />,
  stopped: <Stop size={14} weight="fill" aria-hidden="true" />,
};

// A role call's state: its class (the icon's colour), icon and word, the words the rest of the Agent tab uses.
function teamCallState(item: CallRow['item']) {
  const { failure } = item;
  const state = failure ? (failure.reason === 'killed' ? 'stopped' : 'failed')
    : item.awaiting === 'owner' && item.state !== 'done' ? 'awaiting' : item.state;
  const word = failure ? failureWord(failure) : t(state === 'awaiting' ? AWAITING_WORD : stateWord(item));
  const icon = state === 'awaiting' || state === 'failed' || state === 'stopped' ? TEAM_STATUS_ICONS[state] : CALL_STATES[state].icon;
  return { state, word, icon };
}

function teamCallModel({ call }: CallRow, info?: SeatsInfo | null) {
  const catalogLabel = call.model && modelRow(info?.catalog ?? [], call.model)?.label;
  const name = callModelName({ ...call, model: call.model && (catalogLabel ? modelLabel(info?.catalog ?? [], call.model) : routingModelName(call.model)) });
  return { name, label: [name, call.effort ?? '—', call.fast == null ? '—' : fastWord(call.fast, t, t('普通'))].join(' · ') };
}

// A role call: the Orchestrator's task line (a click opens its worker session), then a quiet note line only for what the line cannot say — its specialty or other
// seat, the model in 最近完成, the terminal when the project has several, an actionable routing check — and the 15-second notice of a starting worker.
function teamTask({ row, roles, info, now, labels, heading, model, onOpen }: {
  row: CallRow; roles: readonly SeatRole[]; info?: SeatsInfo | null; now: number; labels: boolean; heading?: string; model: ReturnType<typeof teamCallModel>; onOpen: OpenRow;
}) {
  const { item, terminalId } = row, { state, word, icon } = teamCallState(item);
  const age = item.startedAt == null ? '—' : elapsedClock(Math.max(0, (item.endedAt ?? now) - item.startedAt));
  const verdict = routeVerdict(row, info);
  const routingNote = verdict === 'mismatch' || verdict === 'unknown' && (item.endedAt != null || item.state === 'done') ? t(VERDICTS[verdict]) : null;
  const { role, inferred } = callSeatRole(roles, item), seat = item.seatName ?? routingRoleName(role.name, t);
  const showName = !heading || (item.seatName && item.seatName !== heading);
  const specialty = item.specialty;
  const specialtyRole = specialty && (info?.currentRoles ?? info?.roles ?? roles).find(role => role.id === specialty);
  const specialtyLabel = specialty && (specialtyRole ? routingRoleName(specialtyRole.name, t) : specialty[0].toUpperCase() + specialty.slice(1));
  const facts = [showName && seat, specialtyLabel, !heading && item.offTeam && t('未在团队中'), inferred && t('推断'), !heading && model.label,
    labels && (row.title ?? t('终端 {number}', { number: row.number }))].filter(Boolean).join(' · ');
  const subject = item.title || model.name;
  const title = [subject, `${word} · ${age}`, routingNote, facts, heading && model.label, item.worktree, t('看它在做什么')].filter(Boolean).join('\n');
  const key = JSON.stringify([terminalId, item.id]);
  return <Fragment key={key}>
    {taskRow({ key: 'task', icon, className: `is-${state}`, word, subject, title, time: age,
      label: t('{role} {title}，{state}', { role: seat, title: subject, state: word }), onOpen: () => onOpen(row, null) })}
    {(facts || routingNote) && <li className="activity-call-note" title={[routingNote, facts].filter(Boolean).join('\n')}><span /><p>
      {routingNote && <span data-routing-verdict={verdict}>{routingNote}</span>}{routingNote && facts && ' · '}{facts}
    </p><span /></li>}
    {noticeShown(terminalId, item, now) && <li className="activity-task-notice">{lateNotice(terminalId, item.id, now)}</li>}
  </Fragment>;
}

// A role group's model lines, as the Orchestrator's: one per model setting its calls run (mark, name, effort and mode), with the rate once one is known.
function roleHeads(entries: readonly { row: CallRow; model: ReturnType<typeof teamCallModel> }[]) {
  const heads = new Map<string, { call: CallRow['call']; name: string; rate: TokenRate | null | undefined }>();
  for (const { row: { call }, model } of entries) {
    const head = heads.get(model.label);
    if (!head) heads.set(model.label, { call, name: model.name, rate: call.rate });
    else head.rate ??= call.rate;
  }
  return [...heads].map(([label, { call, name, rate }]) => <ModelHead key={label} agent={call.agent} name={name} effort={call.effort} fast={call.fast}
    provider={call.provider} title={[call.agent, call.provider, name].filter(Boolean).join(' / ')} rate={rate} quiet />);
}

// A routing file waiting for confirmation, not applied or unreadable: the owner has to open model routing to settle it.
const routingUnsettled = (info: SeatsInfo | null) => info?.routing?.state === 'pending' || info?.routing?.state === 'invalid' || !!info?.routing?.error;

// 团队与模型 opens the model-routing dialog; an unsettled routing file puts an amber dot on it. The member directory's foot uses it too.
export function TeamButton({ projectId, terminalId, info, describedBy }: { projectId: string; terminalId?: string; info: SeatsInfo | null; describedBy?: string }) {
  const pending = routingUnsettled(info);
  const label = pending ? `${t('团队与模型')} · ${t('路由文件待确认')}` : t('团队与模型');
  return <button type="button" className="team-config" aria-label={label} aria-describedby={describedBy} title={label} aria-haspopup="dialog"
    onClick={() => openSeats({ projectId, terminalId })}>
    <GearSix size={16} aria-hidden="true" /><span>{t('团队与模型')}</span>{pending && <i className="team-config-dot" aria-hidden="true" />}
  </button>;
}

// The routing of the terminal in use (the project's when none is), read again whenever the routing changes.
function useRoutingInfo(projectId: string, terminalId: string) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!api?.routingSeats) return;
    let active = true, request = 0;
    const load = () => {
      const mine = ++request;
      void api.routingSeats(projectId, terminalId || null).then(next => { if (active && request === mine) setInfo(next); }, () => {});
    };
    load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId, terminalId]);
  return info;
}

// The Agent tab's foot without a team: 团队与模型 stays at the bottom, so a routing file waiting for confirmation can always be opened and
// confirmed (the activity pane's routing card is read-only), with the reason in words above the button.
function TeamFoot({ projectId, terminalId }: { projectId: string; terminalId: string }) {
  const info = useRoutingInfo(projectId, terminalId), pending = routingUnsettled(info), hint = `team-config-hint-${projectId}`;
  return <div className="agent-team-foot">
    {pending && <p id={hint} className="team-config-hint">{t('路由文件待确认：点「团队与模型」查看并确认。')}</p>}
    <TeamButton projectId={projectId} terminalId={terminalId || undefined} info={info} describedBy={pending ? hint : undefined} />
  </div>;
}

// `opener` is where focus goes back when a window a row opened closes, for a list that does not outlive the click (the chip's popover).
export function CallsCard({ calls, terminalId, terminals, opener }: {
  calls: AgentCall[]; terminalId: string; terminals?: readonly ProjectTerminal[]; opener?: RefObject<HTMLElement | null>;
}) {
  const open = useSplits(), project = !!terminals, sources: CallSource[] = terminals ? callSources(terminals) : [{ id: terminalId, number: 1, calls, background: [] }];
  useUiVersion();
  const projectKey = sources[0]?.id ?? terminalId, finishedOpen = isFinishedOpen(projectKey);
  // Tick for elapsed worker times, running background tasks and wait timers.
  const moving = sources.some(source => source.background.some(task => task.state === 'running')
    || source.calls.some(call => call.items.some(item => !!item.seat && item.startedAt != null && item.endedAt == null)));
  const live = moving || hasWaitTimer(Date.now()), clock = useClock(live), now = live ? clock : Date.now();
  const { groups, background, recent } = projectCalls(sources, open, now, project), label = sources.length > 1;
  // At rest nothing ticks: the card draws itself again when a finished call ages out of 最近完成.
  const aging = live ? null : recentChange(recent), [woken, wake] = useState(0);
  useEffect(() => wakeAt(aging, () => wake(count => count + 1)), [aging, woken]);
  const empty = !groups.length && !background.length, nothing = empty && !recent.length;
  const render = (info?: TeamInfo) => {
    const selectedSeats = info?.[terminalId];
    const roles = selectedSeats?.currentRoles ?? selectedSeats?.roles ?? [];
    const selectedRoles = selectedSeats?.currentRoles === null ? [] : roles;
    const named = (row: CallRow) => row.item.seatName || row.item.offTeam;
    const team = !!info && (roles.length > 0 || groups.some(group => group.rows.some(named)) || recent.some(entry => entry.call && named(entry.call)));
    const modelOf = (row: CallRow) => teamCallModel(row, info?.[row.terminalId]);
    // A row names its member by the team it was drawn with (the selected terminal's), as the member window does.
    const onOpen: OpenRow = (row, trigger) => openCall({ row, info: selectedSeats ?? null, trigger: opener?.current ?? trigger });
    const renderRow = (row: CallRow, heading?: string, model = modelOf(row)) => teamTask({ row, roles, info: info?.[row.terminalId], now, labels: label, heading, model, onOpen });
    return <section className="activity-card activity-calls" aria-label={t('调用的模型')}>
    {nothing && <p className="activity-empty">{t('还没有调用其他模型。规划员分派任务后，会显示在这里。')}</p>}
    {!empty && <ul className="activity-call-groups">
      {team ? roleGroups(roles, groups.flatMap(group => group.rows), selectedRoles).map(({ role, rows, offTeam, recordedName }) => {
        const entries = rows.map(row => ({ row, model: modelOf(row) }));
        const key = JSON.stringify([role.id, offTeam]), RoleMark = roleIconOf(role.id);
        const name = role.source === 'custom' || recordedName && !role.source ? role.name : routingRoleName(role.name, t);
        return <li key={key} className="agent-team-group" data-role={role.id} data-off-team={offTeam || undefined}>
          <h4 className="agent-team-heading">
            <span className="activity-row-icon"><RoleMark size={16} aria-hidden="true" /></span>
            <span>{name}{offTeam && <> · {t('未在团队中')}</>}</span>
          </h4>
          <ul className="activity-call-rows">{roleHeads(entries)}</ul>
          <TaskList rows={entries.map(({ row, model }) => renderRow(row, role.name, model))} foldKey={projectKey + key} label={name} />
        </li>;
      }) : groups.map(({ call, rate, rows }) => {
        const name = callModelName({ model: call.model }); // the head does not repeat 「未确认」: the starting row says it
        return <li key={JSON.stringify([call.agent, call.provider, call.model, call.modelUnconfirmed, call.effort, call.fast])}>
          <ul className="activity-call-rows">
            <ModelHead agent={call.agent} name={name} effort={call.effort} fast={call.fast} provider={call.provider} title={[call.agent, call.provider, name].filter(Boolean).join(' / ')} rate={rate} quiet />
            {rows.slice(0, MAX_CALL_ITEMS).map(row => callItem({ row, now, label, onOpen }))}
            {rows.length > MAX_CALL_ITEMS && <li className="activity-call-more"><span /><p>{t('+{count} 个', { count: rows.length - MAX_CALL_ITEMS })}</p></li>}
          </ul>
        </li>;
      })}
      {background.length > 0 && <li key="background"><ul className="activity-call-rows">
        <li className="activity-call-head"><span className="activity-row-icon"><Terminal size={16} aria-hidden="true" /></span><p><b>{t('后台任务')}</b><span className="activity-call-settings">{t('{count} 个运行中', { count: background.length })}</span></p><span /></li>
        {background.map(row => backgroundItem({ row, open, now, label }))}
      </ul></li>}
    </ul>}
    {recent.length > 0 && <div className="activity-finished">
      <button type="button" className="activity-finished-head" aria-expanded={finishedOpen} onClick={() => toggleFinished(projectKey)}><CaretRight size={14} aria-hidden="true" />{t('最近完成 {count} 个', { count: recent.length })}</button>
      {finishedOpen && <ul className="activity-call-rows">
        {recent.map(entry => entry.call ? (team ? renderRow(entry.call) : callItem({ row: entry.call, now, label, onOpen })) : backgroundItem({ row: entry.background!, open, now, label }))}
      </ul>}
    </div>}
    </section>;
  };
  if (!terminals) return render();
  // In the Agent tab (not the narrow window's chip) 团队与模型 follows the list in every mode.
  const foot = <AgentTabScope.Consumer>{projectId => projectId && <TeamFoot projectId={projectId} terminalId={terminalId} />}</AgentTabScope.Consumer>;
  if (!sources.some(source => source.calls.some(call => call.items.some(item => !!item.seat)))) return <>{render()}{foot}</>;
  return <>
    <AgentTabScope.Consumer>{projectId => projectId ? <TeamSeats projectId={projectId} terminals={terminals}>{render}</TeamSeats> : render()}</AgentTabScope.Consumer>
    {foot}
  </>;
}
