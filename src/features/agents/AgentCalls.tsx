import { modelLabel, openSeats, routingModelName, routingRoleName } from '../../shared/routing-command.ts';
import { createContext, Fragment, useEffect, useState, type ReactNode, type RefObject } from 'react';
import {
  CaretDown, CaretRight, CheckCircle, Circle, CircleNotch, GearSix, HourglassMedium, Record as RecordDot, Stop, WarningCircle,
} from '@phosphor-icons/react';
import type { AgentCall, FastMode, ProjectTerminal, SeatsInfo, SeatRole, TokenRate } from '../../shared/types';
import { t } from '../../shared/i18n';
import { effortWord as effortText, fastWord } from '../../shared/fast-mode.ts';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { timeRuns } from '../../shared/member-state.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { callModelName } from '../../shared/call-model-name';
import { modelName } from '../../shared/model-name';
import { brandIconOf } from './AgentBrandIcon';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { agentIdForLabel } from '../../shared/agent-label.ts';
import { exactCount } from './Metric';
import { leftOpenStep, openStepWord, stoppedEnd } from './member-window.ts';
import { wakeAt } from '../../shared/useNow.ts';
import { callSeatRole, modelRow, roleGroups, routeVerdict } from './routing-seats.ts';
import { followSeats } from './routing-store.ts';
import { formatReplicaName, replicaOfSeat } from '../../shared/role-steps.ts';
import {
  type CallRow, type CallSource, type RowState, callSources, noticeShown,
  openCall, projectCalls, hasWaitTimer, isFinishedOpen, recentChange, setStopState, startingWord, stopState, toggleFinished, useClock, useSplits,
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
    const facts = { samples: rate.samples, tokens: exactCount(rate.outputTokens), seconds: (rate.activeMs / 1000).toFixed(1) };
    const title = (rate.samples === 1 ? t('平均输出速率：最近 1 条回复，共 {tokens} token，用时 {seconds} 秒', facts)
      : t('平均输出速率：最近 {samples} 条回复，共 {tokens} token，用时 {seconds} 秒', facts)) + partial;
    return <span className="activity-row-end activity-rate is-live" title={title}>{value} token/s</span>;
  }
  if (rate) return <span className="activity-row-end activity-rate" title={t('还没有完成一条回复，暂时没有速率。') + partial}>{t('等待中')}</span>;
  // The Agent tab shows nothing where there is no rate; the main model's block keeps its dash and the tooltip that says why.
  return quiet ? null : <span className="activity-row-end activity-rate" title={t('这个模型的记录在这里读不到，所以没有速率。')}>— token/s</span>;
}

// The shared word for a thinking level, for the Agent tab's files whose boundary does not list fast-mode.ts.
export const effortWord = (effort: string | null | undefined) => effortText(effort, t);

// A head row: the name, recorded effort and speed, any non-default service (which gives way first), and a fixed rate column.
export function ModelHead({ agent, name, effort, fast, ultracode, provider, title, rate, quiet }: {
  agent: string; name: string; effort?: string | null; fast?: FastMode | null; ultracode?: boolean | null;
  provider: string | null | undefined; title: string; rate: TokenRate | null | undefined; quiet?: boolean;
}) {
  const id = agentIdForLabel(agent);
  const Mark = id ? brandIconOf(id) : Circle;
  const visibleProvider = provider === (agent === 'Codex' ? 'OpenAI' : agent === 'Claude Code' ? 'Anthropic' : undefined) ? null : provider;
  const how = [effortWord(effort), fast != null && fastWord(fast, t, t('普通')), ultracode === true && 'Ultracode'].filter(Boolean).join(' · ');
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
// A row's state word: a starting call by the member list's rule (未确认 only once main marked it), every other state by its table entry. One held
// until the computer has room for it says that, and is drawn as one that has not begun.
const stateWord = (item: CallRow['item']) => item.waitingFor ? resourceWords(item.waitingFor, t)
  : leftOpenStep(item) ? openStepWord(t) : t(item.state === 'starting' ? startingWord(item) : CALL_STATES[item.state as RowState].word);
const drawnState = (item: CallRow['item']): RowState => item.waitingFor ? 'starting' : item.state;
// Handed back with a step still open: the amber of waiting, not the finished check or the failure mark.
const stateIcon = (item: CallRow['item']) => leftOpenStep(item) ? <HourglassMedium size={14} color="var(--warning)" aria-hidden="true" />
  : CALL_STATES[drawnState(item)].icon;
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
    case 'kill_by_name': return t('未完成：尝试按程序名结束进程，可能误关其他程序');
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
type FailureFacts = { reason: string; exitCode?: number | null; refusal?: string; detail?: string | null; stoppedBy?: string };
export function failureWord(failure: FailureFacts) {
  // A clean exit without the role's handback (finish_role) is a failure, not an error exit with code 0.
  if (failure.reason === 'no-result') return t('没交回结果');
  if (failure.reason === 'lost') return t('已失去联系');
  // Main closed a run that was still going when Agentrix quit and came back.
  if (failure.reason === 'restart-interrupted') return t('应用重启时中断');
  if (failure.reason === 'unconfirmed') return t('未能启动');
  if (failure.reason === 'capacity') return t('模型满载');
  // A run someone stopped reads 已停止; one whose process went away on its own did not finish, as its window says (member-window stoppedEnd).
  if (failure.reason === 'killed') return stoppedEnd(failure) ? t('已停止') : t('未完成');
  if (failure.reason === 'scope') return t('改了允许范围外的文件');
  if (failure.reason === 'permission') return refusalWord(failure.refusal);
  return failure.exitCode == null ? t('出错退出') : t('出错退出（代码 {code}）', { code: failure.exitCode });
}

// The failure with what main says about it; for a run that did not hand back, that is the role's last words.
// Internal codes main may leave as a failure's detail, in words; another bare code (snake_case, a system error's name, an exit code, a lone English
// word) is dropped, never shown raw. A role's own last words may be one word, so for them a lone word stays.
const DETAIL_WORDS: Record<string, string> = {
  rpc_timeout: '模型没有及时回应', rate_limited: '请求被限流', unconfirmed: '没有确认启动', credits_required: '额度已用完',
  timeout: '等待超时', probe_timeout: '等待超时', ETIMEDOUT: '等待超时', ENOENT: '找不到要运行的程序或文件', EACCES: '没有访问权限', EPERM: '没有访问权限',
  ECONNREFUSED: '无法连接', ECONNRESET: '连接已断开', process_exited: '后台程序意外退出', process_failed: '后台程序意外退出',
  spend_limit: '已达用量上限', disconnected: '连接已断开', write_failed: '写入失败', invalid_response: '回应无效',
};
const BARE_CODE = /^(?:[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+|E[A-Z][A-Z0-9_]+|(?:exit(?:ed)?(?: with)?(?: code)? ?)?-?\d+)$/;
// The helper's own code before its sentence for the owner (electron/features/agents/start-failure.cjs).
const START_CODE = /^Codex app-server startup failed \([^)]*\)：?/;
const detailText = (detail: string, spoken: boolean) => Object.hasOwn(DETAIL_WORDS, detail) ? t(DETAIL_WORDS[detail])
  : BARE_CODE.test(detail) || !spoken && /^[a-z]+$/i.test(detail) ? null : detail;
// A role's last words come as its last lines of Markdown joined by " / " (integration/dispatch.cjs lastWords): here as one plain line, without the marks.
const plainWords = (words: string) => words.split(' / ').filter(line => !/^\s*(?:`{3,}\S*|[-*_|:\s]+)$/.test(line))
  .map(line => line.replace(/^\s*(?:#{1,6}(?:\s+|$)|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*\||\|\s*$/g, '')
    .replace(/(?<!\/)\*\*(?!\/)|~~|`+/g, '').replace(/(?<![\w*/])\*([^\s*][^*]*)\*(?![\w*/])/g, '$1').replace(/(?<!\w)__(.+?)__(?![\w.\\/])/g, '$1').trim())
  .filter(Boolean).join(' ').replace(/\s+/g, ' ');
export function failureText(failure: FailureFacts) {
  const spoken = failure.reason === 'no-result', word = failureWord(failure), said = failure.detail?.trim();
  const detail = said && detailText(spoken ? plainWords(said) : said.replace(START_CODE, ''), spoken);
  // Main's detail for a restart is the reason's own words: said once.
  if (!detail || t(detail) === word) return word;
  return spoken ? t('{word} · 最后说：{words}', { word, words: detail }) : `${word} · ${detail}`;
}

// What became of a stop. queued: its inbox holds the request until its helper reads it; ended: it was over before the stop came; refused: with the
// reason in words, when there is one (an internal code is none).
type StopEnd = { outcome: 'queued' | 'stopped' | 'ended' | 'unknown' | 'refused'; refusal?: string };
// The card-state store (subagent-splits.ts) keeps the whole of what it is given.
type StopState = { pending: boolean } & Partial<StopEnd>;
const stopOf = (terminalId: string, callId: string): StopState | undefined => stopState(terminalId, callId);
const unconfirmedStop = () => t('未能确认角色已经停止，请稍后重试。'), endedBefore = () => t('角色已结束。');

// The one request that stops a run, for every place that offers it.
async function stopRun(terminalId: string, callId: string): Promise<StopEnd> {
  const result = await window.agentrix.stopAgent(terminalId, callId).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  // Main's words for a run that is over reach the window translated and without a code.
  if (!result.ok) return result.error === endedBefore() ? { outcome: 'ended' } : { outcome: 'refused', refusal: result.error };
  const { status, reason } = result.value ?? {};
  if (status === 'rejected') return reason === 'worker_ended_before_read' ? { outcome: 'ended' } : { outcome: 'refused', refusal: reason && !BARE_CODE.test(reason) ? reason : undefined };
  return { outcome: status === 'queued' ? 'queued' : status === 'delivered' || status === 'consumed' ? 'stopped' : 'unknown' };
}

// For the stuck dialog, which closes once the stop is taken: why it was not, or null.
export async function stopProblem(terminalId: string, callId: string) {
  const { outcome, refusal } = await stopRun(terminalId, callId);
  return outcome === 'refused' ? refusal ?? unconfirmedStop() : outcome === 'ended' ? endedBefore() : null;
}

// 停止 on a run: one request at a time; where it stands is kept by the run, so every place that shows the run says the same.
export const isStopping = (terminalId: string, callId: string) => !!stopOf(terminalId, callId)?.pending;
export async function stopWorker(terminalId: string, callId: string) {
  if (isStopping(terminalId, callId)) return;
  setStopState(terminalId, callId, { pending: true });
  const ended: StopState = { pending: false, ...await stopRun(terminalId, callId) };
  setStopState(terminalId, callId, ended);
}

function stopWords({ pending, outcome, refusal }: StopState) {
  if (pending) return t('正在停止');
  switch (outcome) {
    case 'queued': return t('停止请求已排队，它收到后就会停下。');
    case 'stopped': return t('已停止');
    case 'ended': return endedBefore();
    case 'refused': return refusal ? t('没能停止它：{message}', { message: refusal }) : unconfirmedStop();
    default: return unconfirmedStop();
  }
}
// Where a run's stop stands, in words (null: none was asked for). A run that has ended says its own state; only that it was over before the stop is left to say.
export function stopNote(terminalId: string, callId: string, live = true) {
  const stop = stopOf(terminalId, callId);
  if (!stop || !live && stop.outcome !== 'ended') return null;
  const role = stop.outcome === 'refused' || stop.outcome === 'unknown' ? 'alert' : 'status';
  return <span key={role} role={role}>{stopWords(stop)}</span>;
}
export const stopLabel = (title: string) => `${t('停止')}${t('：')}${title}`;

const stopButton = (terminalId: string, callId: string, title?: string) => <button type="button" className="button secondary small" title={title}
  aria-label={title && stopLabel(title)} disabled={isStopping(terminalId, callId)} onClick={() => void stopWorker(terminalId, callId)}>{t('停止')}</button>;
// 停止 under a role held until the computer has room for it: it starts by itself, so nothing warns or asks. named: the run's title stands beside it (a
// member card of several runs).
export const heldStop = (terminalId: string, callId: string, title: string, named = false) => <div className="activity-call-notice is-held">
  {named && <span>{title}</span>}
  <span className="activity-call-notice-actions">{stopButton(terminalId, callId, title)}</span>
  {stopNote(terminalId, callId)}
</div>;

// The 15-second notice under a starting worker, with 停止 and 再等等. title names the run where the notice is not drawn in that run's own row
// (a member card speaks for one of its runs and can hold several).
export function lateNotice(terminalId: string, callId: string, now: number, title?: string) {
  return <div className="activity-call-notice" role="status">
    <WarningCircle size={14} aria-hidden="true" />
    <span>{title ? t('{title}：已等 15 秒仍未确认，可能没有启动。', { title }) : t('已等 15 秒仍未确认，可能没有启动。')}</span>
    <span className="activity-call-notice-actions">
      {stopButton(terminalId, callId)}
      <button type="button" className="button secondary small" disabled={isStopping(terminalId, callId)} onClick={() => waitMore(terminalId, callId, now)}>{t('再等等')}</button>
    </span>
    {stopNote(terminalId, callId)}
  </div>;
}

// Opening a called model's row: its member's window on that run, with what takes focus back when it closes (null: what has focus then).
type OpenRow = (row: CallRow, trigger: HTMLElement | null) => void;

// A model's row for one call (a plain function, so the card's element tree stays one level): its state in words (a starting one says so), the tags 继续 and 自启动, and, in the project's list, the terminal it belongs to.
// The row is one button: it opens its member's window, which says what it is doing step by step (or why it has no steps).
export function callItem({ row, now, label, onOpen }: { row: CallRow; now: number; label: boolean; onOpen: OpenRow }) {
  const { item, terminalId, number } = row;
  const state = drawnState(item);
  const failure = item.failure ? failureWord(item.failure) : null, word = failure ?? stateWord(item);
  // A dispatched worker that runs other settings than the lead declared says so in its tooltip.
  const declared = item.declared && t('分派时声明 {model} · {effort} · {mode}', { model: modelName(item.declared.model), effort: effortWord(item.declared.effort) ?? t('未报告'),
    mode: item.declared.fast == null ? t('未报告') : fastWord(item.declared.fast, t, t('普通')) });
  const outside = item.failure?.files?.length ? t('改了允许范围之外的文件：{files}', { files: item.failure.files.join(t('、')) }) : null;
  const cells = <>
    <span className="activity-row-icon">{failure ? <WarningCircle size={14} weight="fill" aria-hidden="true" /> : stateIcon(item)}</span>
    <span className="activity-call-text"><p>{item.title}</p><small className="activity-call-sub">{t(item.role)} · {word}
      {item.resumed && <span className="activity-call-pill" title={t('由总指挥再次安排，接着之前的对话继续做。')}>{t('继续')}</span>}
      {item.source === 'intercepted' && <span className="activity-call-pill" title={t('由脚本自行启动，不是由总指挥安排的。')}>{t('自启动')}</span>}</small></span>
    {label && <span className="activity-call-terminal">{row.title ?? t('终端 {number}', { number })}</span>}
  </>;
  const title = [item.title, failure, outside, declared, t('看它在做什么')].filter(Boolean).join('\n');
  return <li key={label ? `${terminalId}/${item.id}` : item.id} className={`activity-call-item is-${state}${failure ? ' is-failed' : ''}`} title={title}>
    <button type="button" className={`activity-call-open activity-call-body${label ? ' has-terminal' : ''}`} aria-haspopup="dialog"
      aria-label={t('{role} {title}，{state}', { role: t(item.role), title: item.title, state: word })} onClick={event => onOpen(row, event.currentTarget)}>{cells}</button>
    {item.waitingFor ? heldStop(terminalId, item.id, item.title) : noticeShown(terminalId, item, now) && lateNotice(terminalId, item.id, now)}
  </li>;
}

// The sub-agents the agent called, listed in the left bar's Agent tab and in the narrow window's header popover. With `terminals` the list is the whole project's: every terminal's
// calls, per model one head (its mark, name, settings, service and rate) and two lines for each call (what it does; its role and state in words, the terminal at the right when the project
// has several), then a collapsed 「最近完成 N 个」 (the last 10, none older than 30 minutes). Without `terminals` it is the one terminal's calls.
// A model's calls past the fourth fold into "+N". With nothing to list there is one quiet line saying what will appear. Hidden calls are left out and not counted in "+N".
export const AgentTabScope = createContext<string | null>(null);

type TeamInfo = Record<string, SeatsInfo | null>;
function TeamSeats({ projectId, terminals, children }: {
  projectId: string; terminals: readonly ProjectTerminal[]; children: (info: TeamInfo) => ReactNode;
}) {
  const [info, setInfo] = useState<TeamInfo>({});
  // A new session keeps the last teams until its own come.
  useEffect(() => setInfo({}), [projectId]);
  const sessions = JSON.stringify(terminals.map(terminal => [terminal.id, terminal.sessionId, terminal.nativeRuntimeSessionId]));
  useEffect(() => {
    const found: TeamInfo = {};
    const stops = terminals.map(({ id }) => followSeats(projectId, id, next => {
      if (id in found && found[id] === next) return;
      found[id] = next;
      // The teams show together, once every terminal's has come.
      if (terminals.every(terminal => terminal.id in found)) setInfo({ ...found });
    }));
    return () => stops.forEach(stop => stop());
  }, [projectId, sessions]);
  return children(info);
}

const VERDICTS = { mismatch: '实际模型与设置不一致', unknown: '核对未确认' } as const;
const TEAM_STATUS_ICONS = {
  failed: <Circle size={8} weight="fill" aria-hidden="true" />,
  stopped: <Stop size={14} weight="fill" aria-hidden="true" />,
};

// A role call's state: its class (the icon's colour), icon and word, the words the rest of the Agent tab uses.
function teamCallState(item: CallRow['item']) {
  const { failure } = item;
  const state = failure ? (stoppedEnd(failure) ? 'stopped' : 'failed') : drawnState(item);
  const word = failure ? failureWord(failure) : stateWord(item);
  const icon = state === 'failed' || state === 'stopped' ? TEAM_STATUS_ICONS[state] : stateIcon(item);
  return { state, word, icon };
}

function teamCallModel({ call }: CallRow, info?: SeatsInfo | null) {
  const catalogLabel = call.model && modelRow(info?.catalog ?? [], call.model)?.label;
  const name = callModelName({ ...call, model: call.model && (catalogLabel ? modelLabel(info?.catalog ?? [], call.model) : routingModelName(call.model)) });
  return { name, label: [name, effortWord(call.effort) ?? '—', call.fast == null ? '—' : fastWord(call.fast, t, t('普通'))].join(' · ') };
}

// A role call: the Orchestrator's task line (a click opens its worker session), then a quiet note line only for what the line cannot say — its specialty or other
// seat, the model in 最近完成, the terminal when the project has several, an actionable routing check — and the 15-second notice of a starting worker.
function teamTask({ row, roles, info, now, labels, heading, model, onOpen }: {
  row: CallRow; roles: readonly SeatRole[]; info?: SeatsInfo | null; now: number; labels: boolean; heading?: string; model: ReturnType<typeof teamCallModel>; onOpen: OpenRow;
}) {
  const { item, terminalId } = row, { state, word, icon } = teamCallState(item);
  const age = item.startedAt == null || item.waitingFor ? '—' : elapsedClock(Math.max(0, (item.endedAt ?? now) - item.startedAt));
  const verdict = routeVerdict(row, info);
  const routingNote = verdict === 'mismatch' || verdict === 'unknown' && (item.endedAt != null || item.state === 'done') ? t(VERDICTS[verdict]) : null;
  // A temporary replica sits in its base seat's group; its line names it with its number (开发 #2), or just #2 under the group's heading.
  const { role, inferred } = callSeatRole(roles, item), replica = replicaOfSeat(item.seat);
  const seat = formatReplicaName(item.seatName ?? routingRoleName(role.name, t), replica);
  const showName = !heading || (item.seatName && item.seatName !== heading);
  const specialty = item.specialty;
  const specialtyRole = specialty && (info?.currentRoles ?? info?.roles ?? roles).find(role => role.id === specialty);
  const specialtyLabel = specialty && (specialtyRole ? routingRoleName(specialtyRole.name, t) : specialty[0].toUpperCase() + specialty.slice(1));
  const facts = [showName ? seat : replica && `#${replica}`, specialtyLabel, !heading && item.offTeam && t('未在团队中'), inferred && t('推断'), !heading && model.label,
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
    {(item.waitingFor || noticeShown(terminalId, item, now)) && <li className="activity-task-notice">
      {item.waitingFor ? heldStop(terminalId, item.id, subject) : lateNotice(terminalId, item.id, now)}</li>}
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
  useEffect(() => followSeats(projectId, terminalId || null, (next, ok) => { if (ok) setInfo(next); }), [projectId, terminalId]);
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
  const open = useSplits(), project = !!terminals, sources: CallSource[] = terminals ? callSources(terminals) : [{ id: terminalId, number: 1, calls }];
  useUiVersion();
  const projectKey = sources[0]?.id ?? terminalId, finishedOpen = isFinishedOpen(projectKey);
  // Tick for elapsed worker times and wait timers; a stuck call or one waiting for the owner keeps no clock (src/shared/member-state.ts).
  const moving = sources.some(source => source.calls.some(call => call.items.some(item => !!item.seat && item.startedAt != null && timeRuns(item))));
  const live = moving || hasWaitTimer(Date.now()), clock = useClock(live), now = live ? clock : Date.now();
  const { groups, recent } = projectCalls(sources, open, now, project), label = sources.length > 1;
  // At rest nothing ticks: the card draws itself again when a finished call ages out of 最近完成.
  const aging = live ? null : recentChange(recent), [woken, wake] = useState(0);
  useEffect(() => wakeAt(aging, () => wake(count => count + 1)), [aging, woken]);
  const empty = !groups.length, nothing = empty && !recent.length;
  const render = (info?: TeamInfo) => {
    const selectedSeats = info?.[terminalId];
    const roles = selectedSeats?.currentRoles ?? selectedSeats?.roles ?? [];
    const selectedRoles = selectedSeats?.currentRoles === null ? [] : roles;
    const named = (row: CallRow) => row.item.seatName || row.item.offTeam;
    const team = !!info && (roles.length > 0 || groups.some(group => group.rows.some(named)) || recent.some(entry => named(entry.call)));
    const modelOf = (row: CallRow) => teamCallModel(row, info?.[row.terminalId]);
    // A row names its member by the team it was drawn with (the selected terminal's), as the member window does.
    const onOpen: OpenRow = (row, trigger) => openCall({ row, info: selectedSeats ?? null, trigger: opener?.current ?? trigger });
    const renderRow = (row: CallRow, heading?: string, model = modelOf(row)) => teamTask({ row, roles, info: info?.[row.terminalId], now, labels: label, heading, model, onOpen });
    return <section className="activity-card activity-calls" aria-label={t('调用的模型')}>
    {nothing && <p className="activity-empty">{t('还没有调用其他模型。总指挥分派任务后，会显示在这里。')}</p>}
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
    </ul>}
    {recent.length > 0 && <div className="activity-finished">
      <button type="button" className="activity-finished-head" aria-expanded={finishedOpen} onClick={() => toggleFinished(projectKey)}><CaretRight size={14} aria-hidden="true" />{t('最近完成 {count} 个', { count: recent.length })}</button>
      {finishedOpen && <ul className="activity-call-rows">
        {recent.map(entry => team ? renderRow(entry.call) : callItem({ row: entry.call, now, label, onOpen }))}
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
