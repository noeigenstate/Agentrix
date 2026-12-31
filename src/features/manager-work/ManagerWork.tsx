// The first tab of a project whose lead is two positions: the manager on top, whose click shows its conversation in the middle, with Stop while any of its work runs; under it the tasks handed
// to it, under way, waiting and finished, each with its counted parts and its last report. A part opens its member's window, a stuck one the stuck dialog.
// Nothing here writes to a conversation or raises a notice.
import { memo, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { CaretDown, CaretRight, ChatCircleText, Check, Clock, Question, Stop, Warning, WarningCircle, X } from '@phosphor-icons/react';
import { showPosition } from '../terminal/active-terminal';
import { positionShown, watchPicks } from '../terminal/position-shown.ts';
import { useNativeEntry } from '../native-session/native-store.ts';
import { errorWords } from '../native-session/native-words.ts';
import { brandIconOf } from '../agents/AgentBrandIcon';
import { useLeadSwitch, useMainTurn } from '../agents/MainModel';
import { openMemberWindow, runIdOf } from '../agents/member-window.ts';
import { useStuckDialog } from '../agents/StuckDialog';
import { callSources, closeSplit, getSplits, projectCalls, splitsOf } from '../agents/subagent-splits.ts';
import { directoryMembers, leadPresence, teamRoles, useDirectorySeats } from '../agents/team-directory.ts';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { t } from '../../shared/i18n';
import { memberMark, offlineWords } from '../../shared/member-state.ts';
import { useManagerStop } from '../../shared/position-bar.ts';
import { positionPanes, POSITION_NAMES } from '../../shared/position-panes.ts';
import { managerState, POSITION_WORDS, type PositionState } from '../../shared/position-state.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { roleName, type SeatNames } from '../../shared/role-steps.ts';
import { knownTime, relativeTime, relativeTimeChange } from '../../shared/time.ts';
import type { Project, ProjectTerminal, SeatsInfo, WorkTask } from '../../shared/types';
import { useNow, wakeAt } from '../../shared/useNow.ts';
import { useSeatNames } from '../../shared/useSeatNames.ts';
import { groupsOf, keyOf, markOf, PART_WORDS, partsBack, stoppedAt, taskAtWork, titleOf, withHeld, WORK_WORDS, type HeldMark, type ShownPart, type ShownTask, type WorkMark } from './work-list.ts';
import '../agents/team-directory.css';
import './manager-work.css';

// Only the time itself is drawn again as it goes on, never its row.
function Elapsed({ since }: { since: number }) {
  return <time>{elapsedClock(useNow(Date.now) - since)}</time>;
}
function Ago({ at }: { at: number }) {
  const now = Date.now(), wait = relativeTimeChange(at, now), [woken, wake] = useState(0);
  useEffect(() => wakeAt(wait === null ? null : now + wait, () => wake(count => count + 1)), [at, woken]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each change of its words
  return <time>{relativeTime(at, now)}</time>;
}

// Each state has a shape of its own.
const MARKS: Record<WorkMark, ReactNode> = { working: <i />, waiting: <i />, question: <WarningCircle size={14} weight="fill" />, objection: <ChatCircleText size={14} />, done: <Check size={14} />,
  failed: <X size={14} />, stopped: <Stop size={12} weight="fill" />, awaiting: <Question size={14} weight="fill" />, stuck: <Warning size={14} weight="fill" /> };
const Mark = ({ state }: { state: WorkMark }) => <span className={`work-mark is-${state}`} aria-hidden="true">{MARKS[state]}</span>;

// What a click on a part does, always by what is known now: a row that is not drawn again keeps the ref.
type OpenPart = RefObject<(part: ShownPart, button: HTMLElement) => void>;
function PartRow({ part, openPart, names }: { part: ShownPart; openPart: OpenPart; names: SeatNames }) {
  const { seat, title, state, startedAt, endedAt } = part, name = roleName(names, seat, t) ?? seat, start = knownTime(startedAt);
  return <li><button type="button" className="work-part" aria-haspopup="dialog" title={`${name} · ${title}`}
    onClick={event => openPart.current(part, event.currentTarget)}>
    <Mark state={state} /><b>{name}</b><span className="work-part-state">{t(PART_WORDS[state])}</span>
    {start === null || state === 'waiting' || state === 'awaiting' || state === 'stuck' ? <span />
      : state === 'working' ? <Elapsed since={start} /> : <time>{endedAt !== null && elapsedClock(endedAt - start)}</time>}
    <span className="work-part-title">{title}</span></button></li>;
}

// stopped: when a task marked so was stopped, null where nobody knows.
type RowProps = { task: ShownTask; mark: WorkMark; stopped: number | null; openPart: OpenPart; names: SeatNames; language: string };
function DrawnTask({ task, mark, stopped, openPart, names }: RowProps) {
  const [open, setOpen] = useState(false), id = useId(), { no, last, parts } = task, word = t(WORK_WORDS[mark]);
  const at = mark === 'stopped' ? stopped : knownTime(task.since) ?? knownTime(task.at);
  const inner = <><Mark state={mark} /><span className="work-title">{titleOf(task, t)}</span>
    {at === null || mark === 'stuck' ? <span /> : mark === 'working' ? <Elapsed since={at} /> : <Ago at={at} />}
    <span className="work-meta">{mark === 'question' ? <span className="soft-tag">{word}</span> : <span>{word}</span>}
      {no !== null && <span>{t('任务 {no}', { no })}</span>}
      {parts.length > 0 && <span>{t('{done} / {all} 部分已交回', { done: partsBack(task), all: parts.length })}</span>}</span>
    {last && <span className="work-caret"><CaretDown size={12} /></span>}</>;
  return <li className={`work-task is-${mark}`}>
    {last ? <button type="button" className="work-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{inner}</button> : <div className="work-head">{inner}</div>}
    {last && <div id={id} className="work-report" hidden={!open}>{open && <><small>{t('最近汇报')} · <Ago at={last.at} /></small><p>{last.text}</p></>}</div>}
    {parts.length > 0 && mark !== 'done' && mark !== 'failed' && <ul className="work-parts" aria-label={t('各部分')}>
      {/* By place: a part keeps its button, and with it the focus, when another run goes on with it. */}
      {parts.map((part, index) => <PartRow key={index} part={part} openPart={openPart} names={names} />)}</ul>}
  </li>;
}
// Main sends the whole project anew with every step of a working member: a task that says the same is not drawn for it.
const TaskRow = memo(DrawnTask, (before, after) => before.mark === after.mark && before.stopped === after.stopped
  && before.openPart === after.openPart && before.names === after.names && before.language === after.language
  && JSON.stringify(before.task) === JSON.stringify(after.task));

const CARD: Partial<Record<PositionState, string>> = { decide: 'awaiting', stuck: 'stuck', memory: 'resources', working: 'working', error: 'failed', stopped: 'resources' };
// The manager's one line. An error main gives only as a code (sdk_startup_failed) is told in words by the conversation.
function stateLine(state: PositionState, terminal: ProjectTerminal | undefined, asked: string | undefined) {
  if (state === 'decide') return asked || terminal?.awaitingDecision?.excerpt || t(POSITION_WORDS.decide);
  if (state === 'memory' && terminal?.waitingFor) return resourceWords(terminal.waitingFor, t);
  return t(state === 'error' && terminal?.error && !/^[a-z]+(?:_[a-z0-9]+)+$/.test(terminal.error) ? terminal.error : POSITION_WORDS[state]);
}

// Its Stop is the one of the bar in its conversation. since: when the round of its own session began, while that works.
function useStop(project: Project, terminal: ProjectTerminal | undefined) {
  const model = useNativeEntry(terminal?.id ?? '')?.model, session = model?.identity?.runtimeSessionId, at = model?.session?.state;
  const going = !!model && !!session && session === terminal?.nativeRuntimeSessionId
    && (model.turn.running || model.compacting || at === 'running' || at === 'stopping' || at === 'waiting');
  return { ...useManagerStop(project, going, errorWords), since: going ? model.round?.startedAt : null };
}

type CardProps = { project: Project; terminal: ProjectTerminal | undefined; info: SeatsInfo | null; state: PositionState; onOpen: () => void };
function ManagerCard({ project, terminal, info, state, onOpen }: CardProps) {
  const turn = useMainTurn(terminal), switching = useLeadSwitch(terminal, info), stop = useStop(project, terminal), presence = leadPresence(info);
  const showsIt = () => positionShown(project) === 'manager', shown = useSyncExternalStore(watchPicks, showsIt, showsIt), name = t(POSITION_NAMES.manager);
  const offline = state === 'idle' && presence?.state === 'offline';
  // A round a letter began has no message of its own to tell when it did.
  const since = state === 'working' ? knownTime(turn?.working?.at ?? turn?.background?.at ?? stop.since) : null;
  const no = state === 'working' ? taskAtWork(project.work)?.no : null;
  const line = offline ? offlineWords(presence, t) : stateLine(state, terminal, turn?.cli.message ?? undefined), Brand = brandIconOf(terminal?.agent ?? info?.leadAgent ?? 'claude');
  const stopWord = stop.asked ? t('正在停止') : t('停止工程经理');
  return <>
    <div className={`team-member work-manager is-${offline ? 'offline' : CARD[state] ?? 'idle'}${shown ? ' is-shown' : ''}`}>
      <button type="button" className="team-member-main" title={t('看它的对话（只能看）')} aria-current={shown || undefined} onClick={onOpen}>
        <span className="team-member-avatar" aria-hidden="true"><Brand size={16} />
          {offline ? <Clock className="team-member-clock" size={12} weight="bold" /> : <i className="team-member-dot" />}</span>
        <span className="team-member-line"><b className="team-member-name">{name}</b></span>
        <span className="team-member-preview">{line}{since !== null && <> · <Elapsed since={since} /></>}{no != null && <> · {t('任务 {no}', { no })}</>}</span>
      </button>
      {stop.works && <button type="button" className="icon-button" title={stopWord} aria-label={stopWord} aria-busy={stop.asked}
        onClick={() => void stop.press()}><Stop size={16} weight="fill" /></button>}
    </div>
    {switching && <p className="team-member-notice" role="status">{switching}</p>}
    {stop.refused && <p className="team-member-notice work-refused" role="alert">{stop.refused}</p>}
  </>;
}

// Main's word on the runs that are stuck or wait for the owner's confirmation, and what a click on a part opens.
function useParts(project: Project, info: SeatsInfo | null) {
  const projectId = project.id, active = projectCalls(callSources(project.terminals), getSplits(), Date.now()).groups.flatMap(group => group.rows);
  const members = directoryMembers({ roles: teamRoles(info), active, finished: [], t, unread: () => false }), stuck = useStuckDialog(projectId, members);
  const held = new Map<string, HeldMark>();
  for (const row of active) {
    const runId = runIdOf(row), mark = memberMark({ awaiting: !!row.item.awaiting, stuck: !!row.item.stuck });
    if (runId && (mark === 'awaiting' || mark === 'stuck')) held.set(runId, mark);
  }
  const openPart: OpenPart = useRef(() => {});
  openPart.current = ({ runId, seat }, button) => {
    const member = held.get(runId) === 'stuck' && members.find(item => item.active.some(row => runIdOf(row) === runId));
    if (member) stuck.open(member, button, runId); else openMemberWindow({ projectId, seat, runId, trigger: button });
  };
  return { held, openPart, dialog: stuck.dialog };
}

// previewOpen's way back is onShowRoom's: a file over the conversation closes first, asking about unsaved edits.
export function ManagerWorkPanel({ project, language, onShowRoom }: { project: Project; language: string; onShowRoom: () => Promise<boolean> }) {
  const [picked, setPicked] = useState<boolean | null>(null), names = useSeatNames(project.id), state = managerState(project) ?? 'idle';
  const manager = project.terminals.find(({ id }) => id === positionPanes(project)?.manager), info = useDirectorySeats(project.id, manager?.id);
  const { held, openPart, dialog } = useParts(project, info);
  const { under, waiting, ended } = groupsOf(project.work), unfolded = picked ?? !(under.length || waiting.length), failed = ended.filter(task => task.state === 'failed').length;
  const open = async () => {
    if (!await onShowRoom()) return;
    for (const { id } of project.terminals) for (const split of splitsOf(getSplits(), id)) closeSplit(split.terminalId, split.callId);
    showPosition(project.id, 'manager');
  };
  const current = taskAtWork(project.work)?.no, shown = (given: WorkTask) => {
    const task = withHeld(given, held), mark = markOf(task, state, current);
    return { task, mark, stopped: mark === 'stopped' ? stoppedAt(task, state, manager) : null };
  };
  const halted = under.every(task => shown(task).mark === 'stopped');
  const rows = (tasks: WorkTask[]) => <ul className="work-list">{tasks.map(given => {
    const row = shown(given);
    return <TaskRow key={keyOf(row.task)} {...row} openPart={openPart} names={names} language={language} />;
  })}</ul>;
  return <div className="team-directory"><section className="team-directory-members" aria-label={t('任务')}>
    <ManagerCard project={project} terminal={manager} info={info} state={state} onOpen={() => void open()} />
    {!under.length && !waiting.length && !ended.length && <p className="work-empty">{t('还没有任务。把想改的告诉研究员，它交给工程经理的任务和进度会显示在这里。')}</p>}
    {under.length > 0 && <><h3>{t(halted ? '已停止' : '进行中')} ({under.length})</h3>{rows(under)}</>}
    {waiting.length > 0 && <><h3>{t('等待开始')} ({waiting.length})</h3>{rows(waiting)}</>}
    {ended.length > 0 && <><button type="button" className="work-fold" aria-expanded={unfolded} onClick={() => setPicked(!unfolded)}><CaretRight size={12} />{t('已结束')} ({ended.length})
      {failed > 0 && <span>{t('{count} 个没有完成', { count: failed })}</span>}</button>{unfolded && rows(ended)}</>}
  </section>{dialog}</div>;
}
