// A member's window, opened from its row in the directory or from the conversation: only the tasks it is doing now (a list only when there are
// several, the one waiting for the owner first and chosen), each with its stages, counts and steps as they happen; an idle member shows one
// sentence and its model. The roles' talk the shown run took part in (asking or answering) is drawn among its steps by time as chat messages; it is
// private, so it lights no unread mark. A finished run opened from the conversation, or the last task a card opened, stands alone, its report on top;
// a task handed back makes way for the next one, and one whose record is gone reads as nothing to do. A run that ends while the window is
// open keeps its steps, its report or reason now on top, until the window closes. In a wide window the steps stand at the left and the report, or the
// latest words while there is none, at the right, each scrolling by itself. There is no message box: @ puts the member in the room's
// composer. Esc, the close button or a click outside closes it, and focus returns to what opened it.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { ArrowDown, At, CaretRight, Check, Clock, HourglassMedium, Stop, X } from '@phosphor-icons/react';
import type { FastMode, Project, ProjectTerminal, RunStep, RunView, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { fastWord } from '../../shared/fast-mode.ts';
import { knownTime } from '../../shared/time.ts';
import { positionPanes, type Position } from '../../shared/position-panes.ts';
import { MARK_WORDS, memberMark, offlineWords, stuckWords, timeRuns, type MemberMark } from '../../shared/member-state.ts';
import { callModelName } from '../../shared/call-model-name';
import { modelName } from '../../shared/model-name';
import { agentIdForLabel } from '../../shared/agent-label.ts';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { baseSeatId, formatReplicaName, replicaOfSeat, roleName } from '../../shared/role-steps.ts';
import { useTeam } from '../../shared/useSeatNames.ts';
import { brandIconOf } from './AgentBrandIcon';
import { effortWord, failureText, isStopping, stopLabel, stopNote, stopWorker } from './AgentCalls';
import { agentOfModel, ranModel, resolveSeatId } from './routing-seats.ts';
import { callSources, projectCalls, useClock, useUiVersion, type CallRow } from './subagent-splits.ts';
import { directoryMembers, markSeen, seatModel, staysShown, teamRoles, useDirectorySeats, type Member } from './team-directory.ts';
import {
  type MemberWindowRequest, type Missing, type TaskState, LOG_START, atLogEnd, canStop, clockOf, countWords, heldFor, isLiveRow, isLiveState,
  isRemote, latestWords, leftOpenStep, logAfterSteps, logScrolled, missingText, routeOf, runIdOf, settledView, STATE_WORDS,
  stageMarks, stateText, stepMark, stoppedEnd, stepSections, stepText, taskKey, taskState, windowLayout, withTalk,
} from './member-window.ts';
import { useRunView } from './useRunView.ts';
import { FileCards, Markdown, openLinkInPopup, openReplyLink, replyFiles, useReadingPaths, withoutDelivery } from '../reading/feed-parts';
import { ReportWords, RoomTalkMessage, useRunTalk, wordsOf, type TalkMessage } from '../room/RoomTalk';
import './member-window.css';

// Under the popup a file card opens (.file-popup-overlay, 60): at the style sheet's 300 the file would open behind this window.
const UNDER_POPUP = { zIndex: 59 };
const DOT: Record<TaskState, string> = { starting: 'is-starting', running: 'is-running', waiting: 'is-waiting', done: 'is-done', failed: 'is-failed', stopped: 'is-failed' };
// A finished run with a step still open wears the waiting colour.
const dotOf = (state: TaskState, open: boolean) => open && state === 'done' ? DOT.waiting : DOT[state];
const openStepIn = (row: CallRow | null, view: RunView | null) => leftOpenStep(row?.item) || leftOpenStep(view);
// The head's one mark on the avatar, the member list's colours (src/shared/member-state.ts); offline draws a clock instead.
const HEAD_DOT: Record<Exclude<MemberMark, 'offline'>, string> = { awaiting: 'is-waiting', stuck: 'is-stuck', working: 'is-running', online: 'is-done' };
// Tab's stops in the window; a table or a code block of the report is one while it scrolls sideways (Chromium's focusable scrollers).
const FOCUSABLE = 'button:not(:disabled, [tabindex="-1"]), a[href], [tabindex="0"], .reading-markdown :is(table, pre)';
const tabStop = (node: HTMLElement) => !/^(?:TABLE|PRE)$/.test(node.tagName) || node.scrollWidth > node.clientWidth;

// The app's window is wide enough for the steps and the report side by side.
const WIDE = '(min-width: 1200px)';
function followWidth(changed: () => void) {
  const media = window.matchMedia?.(WIDE);
  media?.addEventListener('change', changed);
  return () => media?.removeEventListener('change', changed);
}
const isWide = () => !!window.matchMedia?.(WIDE).matches;

// The member's live calls and those that ended while the window was open (each as it ended).
function useMemberTasks(project: Project, info: SeatsInfo | null, seat: string) {
  const { groups, recent } = projectCalls(callSources(project.terminals), [], Date.now());
  const rows = groups.flatMap(group => group.rows), finished = recent.map(entry => entry.call);
  const member = directoryMembers({ roles: teamRoles(info), active: rows, finished, t, unread: () => false }).find(item => item.seat === seat) ?? null;
  const live = member?.active ?? [], seen = useRef(new Map<string, CallRow>());
  const current = new Map([...rows, ...finished].map(row => [taskKey(row), row]));
  // A kept task is read again from main's lists; one that left them still live is drawn as ended now, and one that ended stays as it ended.
  const kept = [...seen.current].filter(([key]) => !live.some(row => taskKey(row) === key))
    .map(([key, held]) => {
      const row = current.get(key) ?? held;
      return !isLiveRow(row) ? row : !isLiveRow(held) ? held : { ...row, item: { ...row.item, state: 'done' as const, endedAt: Date.now() } };
    });
  useEffect(() => { for (const row of [...live, ...kept]) seen.current.set(taskKey(row), row); });
  return { member, live, kept, listed: current };
}

// The parts of the window that count up, each drawn again by the clock on its own: a second passing redraws no step, report or talk.
function Ticking({ live, children }: { live: boolean; children: (now: number) => ReactNode }) {
  const clock = useClock(live);
  return children(live ? clock : Date.now());
}

export function MemberWindow({ project, lead, request, onClose, onMention }: {
  project: Project; lead: ProjectTerminal | undefined; request: MemberWindowRequest; onClose: (refocus: boolean) => void; onMention?: (seat: string) => void;
}) {
  // A temporary replica (developer#2, developer/frontend#2) is shown in its base seat's window, its run picked by run id and named with its number.
  // A directory seat outside the team (temporary:…, model:…) is the member's own id.
  const info = useDirectorySeats(project.id, lead?.id);
  const seat = request.seat.includes(':') ? request.seat : resolveSeatId(request.seat, teamRoles(info).map(role => role.id));
  const { member, live, kept, listed } = useMemberTasks(project, info, seat);
  const [chosen, choose] = useState<string | null>(null);
  useUiVersion();
  const wide = useSyncExternalStore(followWidth, isWide, () => false);
  // A run opened from the conversation that is no longer in progress is still read from main's list while main holds it: how it ended.
  const stays = !!request.last && staysShown(request.last), last = stays || !live.length && !kept.length ? request.last : null;
  const layout = windowLayout({ live, kept, runId: request.runId, last, chosen });
  const origin = !layout.pinned ? null : last ? lastWords(!!info && !live.length) : t('从对话里打开的这一次任务');
  const row = layout.selected ?? (layout.pinned ? [...listed.values()].find(item => runIdOf(item) === layout.runId) ?? null : null);
  const runId = layout.pinned ? layout.runId : row && runIdOf(row);
  const stamp = row ? JSON.stringify([row.item.state, row.item.endedAt, !!row.item.failure]) : '';
  const read = useRunView(project.id, runId, stamp), record = read.view && !isRemote(read.view) ? read.view : null;
  // The card's word was a report: with neither it nor a step kept, there is nothing of that task to show. A stopped one still says what happened.
  const gone = !!last && !stays && !last.item.failure && read.loaded && !isRemote(read.view) && !record?.report && !record?.steps.length;
  const talk = useRunTalk(project.id, project.terminals.map(terminal => terminal.id), runId);
  // The clock ticks only for time that runs: the shown run starting or running, not stuck, and a listed task neither stuck, waiting for the owner nor held.
  const state = taskState(row, record), view = settledView(record, state), running = (state === 'starting' || state === 'running') && (!row || timeRuns(row.item));
  const moving = running || layout.tasks.some(task => timeRuns(task.item));
  const box = useRef<HTMLDivElement>(null);
  // Its head, not its cross, which would show a ring to a pointer; Tab goes on to the head's controls.
  useEffect(() => { box.current?.querySelector<HTMLElement>('.member-window-head')?.focus(); }, []);
  // A task that ends takes its 停止 with it: a focus left nowhere goes to the head, so Esc and Tab still answer.
  const stoppable = row && canStop(row) ? taskKey(row) : null;
  useEffect(() => { if (document.activeElement === document.body) box.current?.querySelector<HTMLElement>('.member-window-head')?.focus(); }, [stoppable]);
  useEffect(() => { if (member) markSeen(project.id, member); }, [project.id, member]);
  const name = formatReplicaName(member?.name ?? baseSeatId(view?.seat ?? request.seat), replicaOfSeat(row?.item.seat ?? view?.seat ?? request.seat));
  const nameId = `member-window-${project.id}`;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(true); return; }
    if (event.key !== 'Tab') return;
    const items = [...box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []].filter(tabStop), at = items.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey && at <= 0) { event.preventDefault(); items.at(-1)?.focus(); } else if (!event.shiftKey && at === items.length - 1) { event.preventDefault(); items[0]?.focus(); }
  };
  const shown = !gone && (row || layout.pinned), ended = request.last?.item.failure, failed = member?.status === 'failed' || !live.length && !!ended && !stoppedEnd(ended);
  const status = headStatus(member, live, { waiting: state === 'waiting', failed }, leadOfRun(project, request.lead));
  return <div className="member-window-overlay" style={UNDER_POPUP} onMouseDown={event => { if (event.target === event.currentTarget) onClose(true); }}>
    <div ref={box} className={`member-window${layout.list ? '' : ' is-single'}${wide && shown ? ' is-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={nameId} onKeyDown={keys}>
      <WindowHead id={nameId} name={name} seat={seat} member={member} row={gone ? null : row ?? layout.tasks[0] ?? null} info={info} status={status} moving={moving}
        stop={row && stoppable && <StopTask key={stoppable} row={row} />} onMention={onMention && member && !member.temporary ? () => onMention(seat) : undefined} onClose={() => onClose(true)} />
      {layout.list && <TaskList name={name} tasks={layout.tasks} selected={row} moving={moving} onPick={key => choose(key)} />}
      <section className="member-window-main">
        {shown ? <RunBody key={runId ?? (row ? taskKey(row) : 'none')} row={row} runId={runId} read={read} view={view} state={state} moving={moving}
          origin={origin} name={name} talk={talk} projectId={project.id} wide={wide} headWords={status.words(Date.now())} />
          : <Idle model={seatModel(info, seat)} />}
      </section>
    </div>
  </div>;
}

// The line under a last task's title; resting: the member has no task in progress, which it then says.
const lastWords = (resting: boolean) => [t('这个成员最近一次的任务'), ...resting ? [t('已结束'), t('现在没有在做的任务')] : []].join(' · ');

function avatarOf(seat: string, row: CallRow | null, info: SeatsInfo | null) {
  const seatModelId = (info?.current ?? info?.effective)?.[seat]?.model;
  const family = row ? agentIdForLabel(row.call.agent) : seatModelId ? agentOfModel(seatModelId) : undefined;
  const Mark = family ? brandIconOf(family) : roleIconOf(seat);
  return <Mark size={20} />;
}

function leadOfRun(project: Project, position: Position = 'manager') {
  const panes = positionPanes(project);
  return panes && { position, running: !!project.terminals.find(({ id }) => id === panes[position])?.cliActive };
}

// The head's one mark and its words. waiting: the shown run waits for the owner's confirmation, so the head is amber even before the member list knows it.
// failed: main lists a failed run of it, or the window was opened on one and it has begun no other.
// lead: the position the member works for, null with one lead. Main's word on a member is asked for the manager's pane, so where the Researcher sent the
// run that word on the lead is read from the Researcher's own pane.
function headStatus(member: Member | null, live: readonly CallRow[], { waiting, failed }: { waiting: boolean; failed: boolean }, lead: { position: Position; running: boolean } | null) {
  const stuck = member?.stuck ?? null, told = member?.presence ?? null;
  const presence = told?.reason === 'no_lead' && lead?.position === 'researcher' && lead.running ? null : told;
  const mark = memberMark({ awaiting: waiting || member?.status === 'awaiting', stuck: !!stuck || failed, working: live.length > 0, presence });
  // Held until the computer has room for all of it: not at work yet, so the dot is that of a run that has not begun.
  const held = mark === 'working' && live.every(heldFor), dot = held ? 'is-starting' : mark === 'offline' ? null : HEAD_DOT[mark];
  // A copy someone stopped never speaks for the head while another still runs (member-window stoppedEnd).
  const first = live.find(item => !item.item.failure || !stoppedEnd(item.item.failure)) ?? live[0];
  const words = (now: number) => mark === 'awaiting' ? t(MARK_WORDS.awaiting) : mark === 'stuck' ? stuck ? stuckWords(stuck.stuck, now, t) : t(STATE_WORDS.failed)
    : mark === 'offline' && presence ? offlineWords(presence, t, lead?.position)
    : live.length > 1 && !held ? t('{count} 个进行中', { count: live.length }) : first ? stateText(first, rowState(first), t) : t('待命');
  return { mark, dot, words };
}

// What a run says it runs, and how that differs from what was chosen for it (null: no known difference). Until it confirms its start main shows what was
// asked for, which is said as unconfirmed; a thinking level that was chosen and never reported is said so.
export function runSettings({ call, item }: CallRow, info: SeatsInfo | null) {
  const unconfirmed = item.state === 'starting' || item.notice === 'unconfirmed' || item.failure?.reason === 'unconfirmed';
  const chosen = [item.expected, item.declared].filter(settings => !!settings), level = unconfirmed ? null : call.effort;
  const unreported = !level && chosen.some(({ effort }) => effort && effort !== 'default') ? t('思考强度未报告') : null;
  const words = [call.agent, callModelName({ model: call.model, modelUnconfirmed: call.modelUnconfirmed || unconfirmed }), effortWord(level) ?? unreported].filter(Boolean).join(' · ');
  const actual = call.model;
  if (unconfirmed || call.modelUnconfirmed || item.offTeam || !actual || actual === 'unreported') return { words, gap: null };
  const levelOff = (effort: string | null) => !!effort && effort !== 'default' && !!level && effort !== level;
  const speedOff = (fast: FastMode | null | undefined) => fast != null && call.fast != null && fast !== call.fast;
  const asked = chosen.find(({ model, effort, fast }) => !ranModel(info?.catalog ?? [], model, actual) || levelOff(effort) || speedOff(fast));
  if (!asked) return { words, gap: null };
  const label = (model: string, effort: string | null, fast: FastMode | null | undefined) =>
    [modelName(model), levelOff(asked.effort) && effortWord(effort), speedOff(asked.fast) && fastWord(fast, t, t('普通'))].filter(Boolean).join(' · ');
  return { words, gap: t('设置的是 {requested}，实际运行的是 {current}。',
    { requested: label(asked.model, asked.effort, asked.fast), current: label(actual, level, call.fast) }) };
}

// 停止 for the shown task: a press asks in its place, with 取消 focused and under the pointer, so a second press by mistake stops nothing. Esc takes back
// the question alone. It stays focusable while the stop is out, as a disabled button would drop the focus.
function StopTask({ row: { terminalId, item } }: { row: CallRow }) {
  const [asking, ask] = useState(false), box = useRef<HTMLSpanElement>(null), asked = useRef(false);
  const pending = isStopping(terminalId, item.id), label = stopLabel(item.title), question = t('停止这个任务？');
  useEffect(() => { if (asking || asked.current) box.current?.querySelector<HTMLElement>('[data-stop-focus]')?.focus(); asked.current = asking; }, [asking]);
  const keys = (event: KeyboardEvent) => { if (asking && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); ask(false); } };
  return <span ref={box} className="member-window-stop" onKeyDown={keys}>{asking
    ? <span role="group" aria-label={question}><span>{question}</span>
      <button type="button" className="button small" aria-label={label} onClick={() => { ask(false); void stopWorker(terminalId, item.id); }}>{t('停止')}</button>
      <button type="button" className="button small" data-stop-focus onClick={() => ask(false)}>{t('取消')}</button></span>
    : <button type="button" className="button small" data-stop-focus aria-label={label} title={pending ? t('正在停止') : undefined} aria-disabled={pending || undefined}
      onClick={() => { if (!pending) ask(true); }}><Stop size={14} weight="fill" />{t('停止')}</button>}</span>;
}

function WindowHead({ id, name, seat, member, row, info, status: { mark, dot, words }, moving, stop, onMention, onClose }: {
  id: string; name: string; seat: string; member: Member | null; row: CallRow | null; info: SeatsInfo | null; status: ReturnType<typeof headStatus>; moving: boolean;
  stop: ReactNode; onMention?: () => void; onClose: () => void;
}) {
  const { words: model, gap } = row ? runSettings(row, info) : { words: seatModel(info, seat), gap: null };
  const atLabel = t('在群聊里 @ {name}', { name: member?.name ?? name });
  return <header className="member-window-head" tabIndex={-1}>
    <span className={`member-window-avatar is-${mark}`} aria-hidden="true">{avatarOf(seat, row, info)}
      {mark === 'offline' ? <Clock className="member-window-clock" size={12} weight="bold" /> : <i className={`member-window-dot ${dot}`} />}</span>
    <span className="member-window-who"><b id={id}>{name}</b>{model && <small>{model}</small>}{gap && <small title={gap}>{gap}</small>}</span>
    <span className={`member-window-status is-${mark}`} title={member?.temporary ? t('临时') : undefined}>
      {mark === 'awaiting' ? <span className="member-window-badge soft-tag">{words(0)}</span> : <Ticking live={moving}>{words}</Ticking>}</span>
    <span className="member-window-actions">
      {stop}
      {onMention && <button type="button" className="icon-button" aria-label={atLabel} title={t('在群聊里 @ 它')} onClick={onMention}><At size={16} /></button>}
      <button type="button" className="icon-button" data-close aria-label={t('关闭 {name} 的窗口', { name })} title={t('关闭（Esc）')} onClick={onClose}><X size={16} /></button>
    </span>
  </header>;
}

const rowState = (row: CallRow) => taskState(row, null);
const durationOf = (startedAt: number | null, endedAt: number | null, now: number) => {
  const start = knownTime(startedAt);
  return start === null ? null : elapsedClock(Math.max(0, (knownTime(endedAt) ?? now) - start));
};

function Elapsed({ startedAt, endedAt, moving }: { startedAt: number | null; endedAt: number | null; moving: boolean }) {
  return knownTime(startedAt) !== null && <Ticking live={moving}>{now => <time>{durationOf(startedAt, endedAt, now)}</time>}</Ticking>;
}

function TaskList({ name, tasks, selected, moving, onPick }: {
  name: string; tasks: readonly CallRow[]; selected: CallRow | null; moving: boolean; onPick: (key: string) => void;
}) {
  // One Tab stop, the chosen task; the arrows, Home and End choose another and take the focus along.
  const keys = (event: KeyboardEvent<HTMLUListElement>) => {
    const at = tasks.findIndex(row => row === selected), last = tasks.length - 1, next = at === last ? 0 : at + 1, previous = at > 0 ? at - 1 : last;
    const target = ({ ArrowRight: next, ArrowDown: next, ArrowLeft: previous, ArrowUp: previous, Home: 0, End: last } as Record<string, number>)[event.key];
    if (target === undefined) return;
    event.preventDefault();
    onPick(taskKey(tasks[target]));
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus();
  };
  return <nav className="member-window-tasks" aria-label={t('{name} 正在做的任务', { name })}>
    <h3>{t('正在做 ({count})', { count: tasks.filter(isLiveRow).length })}</h3>
    <ul role="tablist" aria-orientation="vertical" onKeyDown={keys}>{tasks.map(row => {
      const state = rowState(row), dot = dotOf(state, leftOpenStep(row.item)), replica = replicaOfSeat(row.item.seat);
      const title = replica ? `#${replica} · ${row.item.title}` : row.item.title;
      return <li key={taskKey(row)} role="presentation">
        <button type="button" role="tab" aria-selected={row === selected} tabIndex={row === selected ? 0 : -1} className="member-window-task" title={title} onClick={() => onPick(taskKey(row))}>
        <i className={`member-window-dot ${dot}`} aria-hidden="true" /><span className="member-window-task-title">{title}</span>
        <Elapsed startedAt={heldFor(row) ? null : row.item.startedAt} endedAt={row.item.endedAt} moving={moving} />
        <span className={`member-window-task-sub ${dot}`}>{stateText(row, state, t)}</span>
      </button></li>;
    })}</ul>
  </nav>;
}

function Idle({ model }: { model: string | null }) {
  return <div className="member-window-idle"><b>{t('现在没有在做的任务')}</b>{model && <span>{t('模型 {model}', { model })}</span>}</div>;
}

// The run: title, state and time, its stages, 经过 and counts on top; the report (once it ended), then the steps by stretch, below.
function RunBody({ row, runId, read, view, state, moving, origin, name, talk, projectId, wide, headWords }: {
  row: CallRow | null; runId: string | null; read: ReturnType<typeof useRunView>; view: RunView | null; state: TaskState; moving: boolean; origin: string | null; name: string;
  talk: readonly TalkMessage[]; projectId: string; wide: boolean; headWords: string;
}) {
  // Neither main's list nor a record knows the run: it is named by where it was opened, and no state is claimed for it.
  const known = !!row || !!view, named = row?.item.title || view?.title, live = isLiveState(state);
  const title = named || (read.loaded && origin ? origin : '');
  // A held run has not begun: no time runs for it.
  const startedAt = heldFor(row) ? null : row?.item.startedAt ?? view?.startedAt ?? null, endedAt = live ? null : view?.endedAt ?? row?.item.endedAt ?? null;
  const missing: Missing | null = !runId ? 'helper' : isRemote(read.view) ? 'remote' : view?.missing ?? null;
  const steps = view?.steps ?? [], progress = view?.progress;
  // An ended run, or one whose start nobody recorded, has not just started.
  const counts = (now: number) => progress ? countWords(progress.counts, live ? now - (knownTime(startedAt) ?? 0) : Infinity, t) : [];
  // The head already says the state when it says the same word: the title's tag keeps its colour and the time only.
  const open = openStepIn(row, view), said = stateText(row, state, t, open), word = said === headWords ? null : said;
  const stop = row && stopNote(row.terminalId, row.item.id, isLiveRow(row));
  return <>
    <div className="member-window-top">
      <div className="member-window-title"><h2 title={title}>{title}</h2>
        {known && (word || knownTime(startedAt) !== null) && <span className={`member-window-tag ${dotOf(state, open)}`}>
          {word}<Elapsed startedAt={startedAt} endedAt={endedAt} moving={moving} /></span>}</div>
      {origin && !!named && <p className="member-window-sub">{origin}</p>}
      {stop && <p className="member-window-stop-note">{stop}</p>}
      {progress && steps.length > 0 && <Stages progress={progress} />}
      <Ticking live={moving}>{now => counts(now).length > 0 && <p className="member-window-counts">
        {counts(now).map(word => <span key={word.key} className={word.bad ? 'is-bad' : undefined}>{word.text}</span>)}</p>}</Ticking>
    </div>
    <Log row={row} read={read} view={view} state={state} missing={missing} name={name} time={durationOf(startedAt, endedAt, Date.now())} talk={talk} projectId={projectId} wide={wide} />
  </>;
}

function Stages({ progress }: { progress: NonNullable<RunView['progress']> }) {
  const marks = stageMarks(progress, t), route = routeOf(progress, t);
  return <>
    <ol className="member-window-stages" style={{ '--stages': marks.length } as CSSProperties} aria-label={t('经过的阶段')}>
      {marks.map(mark => <li key={mark.phase} className={`is-${mark.state}`} aria-current={mark.state === 'now' ? 'step' : undefined}>
        <i aria-hidden="true" /><span>{mark.word}</span><small>{mark.note}</small></li>)}
    </ol>
    {route && <p className="member-window-route">{t('经过')} {route.cut && '… › '}{route.parts.map((part, index) =>
      <span key={index}>{index > 0 && ' › '}{part.current ? <b>{part.word}</b> : part.word}</span>)}</p>}
  </>;
}

// The controls a reply's Markdown carries work in the report as in the conversation: a code block's 源码 and 复制, and a link: a web address opens
// outside, a file in the open project's file tree or else in the popup over this window.
function reportClick(event: MouseEvent, projectId: string, onError: (message: string | null) => void) {
  const at = (selector: string) => (event.target as Element).closest<HTMLElement>(selector), toggle = at('[data-code-source]'), button = at('[data-copy-code]');
  const told = (result: { ok: true } | { ok: false; error: string }) => { onError(result.ok ? null : result.error); return result.ok; };
  if (toggle) { toggle.textContent = t(toggle.closest('.reading-code')!.classList.toggle('is-source') ? '预览' : '源码'); return; }
  if (button) {
    void window.agentrix.copy(button.closest('.reading-code')?.querySelector(':scope > pre')?.textContent ?? '').then(result => {
      if (!told(result)) return;
      button.textContent = t('已复制');
      setTimeout(() => { button.textContent = t('复制'); }, 1400);
    });
    return;
  }
  const link = at('a[href]');
  if (!link) return;
  event.preventDefault(); onError(null);
  const href = link.getAttribute('data-reading-path') || link.getAttribute('href') || '';
  if (href) void openReplyLink(projectId, href, new Map(), target => void openLinkInPopup(projectId, target, onError), onError);
}

// The report without the lead's mark it opens with ("@总指挥 …"), as the room's card shows it: by the team's name or the built-in one, in either language.
const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function withoutLeadMark(report: string, lead: string) {
  const names = [...new Set([lead, t('总指挥'), '总指挥', 'Orchestrator'])].sort((a, b) => b.length - a.length).map(escaped).join('|');
  return report.replace(new RegExp(`^\\s*@(?:${names})(?=[\\s:：,，]|$)[\\s:：,，]*`, 'i'), '');
}

// The report laid out as the room lays it out (room/ReportWords.tsx) in a feed of its own (reading.css): its opening, the tags of its checks, the rest, a
// paragraph that calls the owner set apart, without the 【交付】 block that closes it; and the pictures and pages the whole report names, that block's too.
function FinalReport({ report, checks, agent, projectId, onError }: {
  report: string; checks?: { passed: number; failed: number }; agent: RunView['agent']; projectId: string; onError: (message: string | null) => void;
}) {
  const team = useTeam(projectId), pathLinks = useReadingPaths(projectId, onError), files = replyFiles(report), { names } = wordsOf(team);
  const said = withoutLeadMark(report, roleName(team.names, team.lead ?? undefined, t) ?? t('总指挥')), words = withoutDelivery(names?.(said, false) ?? said);
  return <div className="member-window-report-text conversation-feed" data-agent={agent} {...pathLinks} onClick={event => reportClick(event, projectId, onError)}>
    {words && <div className="room-report-body"><ReportWords text={words} names={names} ownerAsk checks={checks} /></div>}
    {files.length > 0 && <FileCards projectId={projectId} files={files} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}</div>;
}

type Said = { title: string; words: string | null; reason?: string | null; checks?: { passed: number; failed: number }; time?: string | null };
// What the finished run left: its reason (when it did not finish), its report, and the time it took. Null while it runs or with neither.
function endOf(row: CallRow | null, view: RunView | null, state: TaskState, time: string | null): Said | null {
  const failure = openStepIn(row, view) ? null : row?.item.failure ?? view?.failure, reason = failure ? failureText(failure) : null;
  if (isLiveState(state) || !reason && !view?.report) return null;
  return { title: t(state !== 'done' ? '最终汇报 · 没做完' : '最终汇报'), reason, words: view?.report ?? null, checks: view?.result?.checks, time };
}

function Report({ said: { title, words, reason, checks, time }, agent, projectId }: { said: Said; agent: RunView['agent']; projectId: string }) {
  const [trouble, setTrouble] = useState<string | null>(null);
  return <section className="member-window-report">
    <h3>{title}</h3>
    {reason && <p className="member-window-reason">{reason}</p>}
    {words && <FinalReport report={words} checks={checks} agent={agent} projectId={projectId} onError={setTrouble} />}
    {trouble && <p className="member-window-error" role="alert">{trouble}</p>}
    {time && <p className="member-window-facts">{t('用时 {time}', { time })}</p>}
  </section>;
}

const MARKS: Record<ReturnType<typeof stepMark>, ReactNode> = {
  run: <i className="member-window-dot is-running" />, ok: <Check size={12} />, bad: <X size={12} />, cut: <Stop size={12} weight="fill" />, ask: <HourglassMedium size={12} />,
  say: null, done: <i className="member-window-dot is-plain" />,
};

// The steps under their stretch titles with the roles' talk of this run among them by time, and the "N 个新步骤" button while scrolled up.
// wide: what was said (the report, else the latest words) stands in a scroller of its own beside them; otherwise the report opens the steps' own.
function Log({ row, read, view, state, missing, name, time, talk, projectId, wide }: {
  row: CallRow | null; read: ReturnType<typeof useRunView>; view: RunView | null; state: TaskState; missing: Missing | null; name: string; time: string | null;
  talk: readonly TalkMessage[]; projectId: string; wide: boolean;
}) {
  const steps = view?.steps ?? [], log = useRef<HTMLDivElement>(null), seen = useRef<number | null>(null);
  const [follow, setFollow] = useState(LOG_START), [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const live = isLiveState(state), wasLive = useRef(live), ran = useRef(live), side = useRef<HTMLDivElement>(null);
  const end = endOf(row, view, state, time), words = wide && !end ? latestWords(steps) : null, split = wide && !!(end ?? words);
  const said = end ?? (words && { title: t('最近说的话'), words: words.said }), saidKey = end ? 'end' : words?.id;
  useLayoutEffect(() => {
    const node = log.current, before = seen.current;
    if (!node || !read.loaded) return;
    seen.current = steps.length;
    // First sight: a running task at its latest step, a finished one at its report.
    if (before === null) { node.scrollTop = live ? node.scrollHeight : 0; return; }
    // Once it ended the report on top stays in view: its last steps arrive without pulling the log down or counting as new. Beside the steps it is in
    // view anyway, so a run seen at work is followed to its last step.
    if (!live && !(split && ran.current)) return;
    if (follow.following && steps.length > before) node.scrollTop = node.scrollHeight;
    setFollow(current => logAfterSteps(current, steps.length - before));
  }, [steps.length, read.loaded, live, split, follow.following]);
  // A run that ends while it is shown: unless they stand beside the steps, its report or reason, now at the top, comes into view; the steps stay below it.
  useLayoutEffect(() => {
    if (wasLive.current && !live && !split && log.current) { log.current.scrollTop = 0; setFollow(LOG_START); }
    wasLive.current = live; ran.current ||= live;
  }, [live, split]);
  // The steps' column changes its width and what stands above them: a reader at the end stays there.
  useLayoutEffect(() => { if (log.current && follow.following && ran.current && (live || split)) log.current.scrollTop = log.current.scrollHeight; }, [split]);
  // New words, or the report, are read from their start.
  useLayoutEffect(() => { if (side.current) side.current.scrollTop = 0; }, [saidKey]);
  const toEnd = () => { const node = log.current; if (node) node.scrollTop = node.scrollHeight; setFollow(LOG_START); };
  const toggle = (id: string) => setOpen(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next; });
  const note = missing ? missingText(missing, t) : !read.loaded ? null : !view ? { title: t('读不到这次任务的过程'), detail: t('它的记录现在打不开，过一会儿再看。') }
    : !steps.length && state === 'starting' ? missingText('not-started', t) : null;
  const sections = withTalk(view && steps.length ? stepSections(steps, view.progress, t) : [], talk);
  const report = said && <Report said={said} agent={view?.agent ?? ''} projectId={projectId} />;
  return <div className={`member-window-body${split ? ' is-split' : ''}`}>
    <div ref={log} className="member-window-log" tabIndex={0} role="log" aria-label={t('{title} 的处理过程', { title: row?.item.title ?? view?.title ?? name })}
      onScroll={event => { const end = atLogEnd(event.currentTarget); setFollow(current => logScrolled(current, end)); }}>
      {!split && report}
      {note && <p className="member-window-quiet"><b>{note.title}</b>{note.detail}</p>}
      {sections.length > 0 && (split || !live && view?.report) && <h3 className="member-window-stage">{t('处理过程')}</h3>}
      {sections.map(section => <section key={section.key}>
        {section.title && <h3 className="member-window-stage">{section.title}</h3>}
        <ul className="member-window-steps">{section.lines.map(line => line.kind === 'step'
          ? <StepRow key={line.step.id} step={line.step} open={open.has(line.step.id)} onToggle={() => toggle(line.step.id)} />
          : <li key={`talk:${line.talk.key}`} className="member-window-talk"><RoomTalkMessage message={line.talk} projectId={projectId} /></li>)}</ul>
      </section>)}
    </div>
    {split && <div ref={side} className="member-window-log member-window-beside" tabIndex={0} role="region" aria-label={said?.title}>{report}</div>}
    {follow.unread > 0 && <button type="button" className="button small member-window-jump" onClick={toEnd}><ArrowDown size={16} />{t('{count} 个新步骤', { count: follow.unread })}</button>}
  </div>;
}

function StepRow({ step, open, onToggle }: { step: RunStep; open: boolean; onToggle: () => void }) {
  const mark = stepMark(step), text = stepText(step, t), more = step.items.length > 0 || !!step.detail;
  const face = <><span className={`member-window-mark is-${mark}`} aria-hidden="true">{MARKS[mark]}</span><span className="member-window-step-text">{text}</span>
    <time>{clockOf(step.at)}</time><span className="member-window-caret" aria-hidden="true">{more && <CaretRight size={12} />}</span></>;
  const className = `member-window-step is-${mark}`;
  return <li>
    {more ? <button type="button" className={className} aria-expanded={open} onClick={onToggle}>{face}</button> : <div className={className}>{face}</div>}
    {more && open && <div className="member-window-detail">{step.detail && <code>{step.detail}</code>}{step.items.length > 0 && <p>{step.items.join(' · ')}</p>}</div>}
  </li>;
}
