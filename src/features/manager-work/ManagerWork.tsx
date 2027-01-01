// The first tab of a project whose lead is two positions: the manager on top, whose click shows its conversation in the middle, with Stop while any of its work runs; under it the tasks handed
// to it, what needs the owner first, each with its counted parts and its last report. A task leads to its letter or its question in the
// Researcher's conversation, its arrow unfolds it; a part opens its member's window, a stuck one the stuck dialog.
// Nothing here writes to a conversation or raises a notice.
import { memo, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { CaretDown, CaretRight, ChatCircleText, Check, Clock, Pause, Question, Stop, Warning, WarningCircle, X } from '@phosphor-icons/react';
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
import { jumpToMessage, lightMessage, onTaskAsked, revealMessage } from '../../shared/message-jump.ts';
import { memberMark, offlineWords } from '../../shared/member-state.ts';
import { useManagerStop } from '../../shared/position-bar.ts';
import { positionPanes, POSITION_NAMES } from '../../shared/position-panes.ts';
import { managerState, POSITION_WORDS, type PositionState } from '../../shared/position-state.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { roleName, type SeatNames } from '../../shared/role-steps.ts';
import { knownTime, relativeTime, relativeTimeChange } from '../../shared/time.ts';
import type { Project, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { useNow, wakeAt } from '../../shared/useNow.ts';
import { useSeatNames } from '../../shared/useSeatNames.ts';
import { groupsOf, keyOf, PART_WORDS, partsBack, placesOf, rowsOf, taskAtWork, titleOf, WORK_WORDS, type HeldMark, type PartMark, type ShownPart, type ShownTask, type WorkMark,
  type WorkRow } from './work-list.ts';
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
const MARKS: Record<WorkMark | PartMark, ReactNode> = { working: <i />, waiting: <i />, asks: <WarningCircle size={14} weight="fill" />, settling: <ChatCircleText size={14} />,
  done: <Check size={14} />, failed: <X size={14} />, paused: <Pause size={12} weight="fill" />, stopped: <Stop size={12} weight="fill" />,
  awaiting: <Question size={14} weight="fill" />, stuck: <Warning size={14} weight="fill" /> };
const Mark = ({ state }: { state: WorkMark | PartMark }) => <span className={`work-mark is-${state}`} aria-hidden="true">{MARKS[state]}</span>;

// What a click on a part does, always by what is known now: a row that is not drawn again keeps the ref.
type OpenPart = RefObject<(part: ShownPart, button: HTMLElement) => void>;
type ShowTask = RefObject<(task: ShownTask) => void>;
function PartRow({ part, openPart, names }: { part: ShownPart; openPart: OpenPart; names: SeatNames }) {
  const { seat, title, state, startedAt, endedAt } = part, name = roleName(names, seat, t) ?? seat, start = knownTime(startedAt);
  return <li><button type="button" className="work-part" aria-haspopup="dialog" title={`${name} · ${title}`}
    onClick={event => openPart.current(part, event.currentTarget)}>
    <Mark state={state} /><b>{name}</b><span className="work-part-state">{t(PART_WORDS[state])}</span>
    {start === null || state === 'waiting' || state === 'awaiting' || state === 'stuck' ? <span />
      : state === 'working' ? <Elapsed since={start} /> : <time>{endedAt !== null && elapsedClock(endedAt - start)}</time>}
    <span className="work-part-title">{title}</span></button></li>;
}

type RowProps = WorkRow & { showTask: ShowTask; openPart: OpenPart; names: SeatNames; language: string };
function DrawnTask({ task, mark, stopped, showTask, openPart, names }: RowProps) {
  const [open, setOpen] = useState(false), [long, setLong] = useState(false), words = useRef<HTMLSpanElement>(null), id = useId();
  const { no, last, parts } = task, word = t(WORK_WORDS[mark]), name = titleOf(task, t);
  const at = mark === 'paused' ? stopped : knownTime(task.since) ?? knownTime(task.at);
  // Whether its two lines cut the title, read as the browser has laid it out; unfolded it is whole.
  useEffect(() => {
    const title = words.current;
    if (!title || open) return;
    const sized = new ResizeObserver(() => setLong(title.scrollHeight > title.clientHeight + 1));
    sized.observe(title);
    return () => sized.disconnect();
  }, [open, name]);
  const title = <span ref={words} className="work-title">{name}</span>, unfolds = !!last || long;
  return <li className={`work-task is-${mark}${open ? ' is-open' : ''}`} data-task={no ?? undefined}>
    <div className="work-head"><Mark state={mark} />
      {task.asks || task.letter ? <button type="button" className="work-go" title={t('在对话中查看')} onClick={() => showTask.current(task)}>{title}</button> : title}
      {at === null || mark === 'stuck' || mark === 'awaiting' ? <span /> : mark === 'working' ? <Elapsed since={at} /> : <Ago at={at} />}
      <span className="work-meta">{mark === 'asks' ? <span className="soft-tag">{word}</span> : <span>{word}</span>}
        {no !== null && <span>{t('任务 {no}', { no })}</span>}
        {parts.length > 0 && <span>{t('{done} / {all} 部分已交回', { done: partsBack(task), all: parts.length })}</span>}</span>
      {unfolds && <button type="button" className="work-caret" title={t(open ? '收起' : '展开')} aria-label={`${t('展开')} ${name}`} aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(!open)}><CaretDown size={12} /></button>}</div>
    {unfolds && <div id={id} className="work-report" hidden={!open || !last}>{open && last && <><small>{t('最近汇报')} · <Ago at={last.at} /></small><p>{last.text}</p></>}</div>}
    {parts.length > 0 && mark !== 'done' && mark !== 'failed' && <ul className="work-parts" aria-label={t('各部分')}>
      {/* By place: a part keeps its button, and with it the focus, when another run goes on with it. */}
      {parts.map((part, index) => <PartRow key={index} part={part} openPart={openPart} names={names} />)}</ul>}
  </li>;
}
// Main sends the whole project anew with every step of a working member: a task that says the same is not drawn for it.
const TaskRow = memo(DrawnTask, (before, after) => before.mark === after.mark && before.stopped === after.stopped && before.showTask === after.showTask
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

// Shows the conversation of a position, whatever covers it. false: the owner keeps the file that does.
async function showTalk(project: Project, position: 'researcher' | 'manager', onShowRoom: () => Promise<boolean>) {
  if (!await onShowRoom()) return false;
  for (const { id } of project.terminals) for (const split of splitsOf(getSplits(), id)) closeSplit(split.terminalId, split.callId);
  showPosition(project.id, position);
  return true;
}

// The ways between a task and the Researcher's conversation: a click on the task leads to its question or letter, a letter's line back to the task (sought; the
// sidebar offers that way and shows this tab first, ProjectExplorer.tsx), which is unfolded with the finished ones, brought into view and lit.
function useWays(project: Project, onShowRoom: () => Promise<boolean>, unfolded: boolean, unfold: () => void) {
  const box = useRef<HTMLElement>(null), [sought, setSought] = useState<{ no: number } | null>(null);
  const showTask: ShowTask = useRef(() => {});
  showTask.current = async task => {
    if (!await showTalk(project, 'researcher', onShowRoom)) return;
    const state = task.asks ? await window.agentrix.getState().catch(() => null) : null;
    const question = state?.ok ? state.value.ownerQuestions.find(({ id }) => id === task.asks) : null;
    await revealMessage(positionPanes(project)!.researcher, placesOf(task, question));
  };
  useEffect(() => onTaskAsked(project.id, no => setSought({ no })), [project.id]);
  useEffect(() => {
    if (!sought) return;
    const row = box.current?.querySelector<HTMLElement>(`[data-task="${sought.no}"]`);
    if (!row && !unfolded) { unfold(); return; }
    setSought(null);
    if (row) { jumpToMessage(row); lightMessage(row); }
  }, [sought, unfolded]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each task sought, and again once the finished ones are there
  return { box, showTask };
}

// previewOpen's way back is onShowRoom's: a file over the conversation closes first, asking about unsaved edits.
export function ManagerWorkPanel({ project, language, onShowRoom }: { project: Project; language: string; onShowRoom: () => Promise<boolean> }) {
  const [picked, setPicked] = useState<boolean | null>(null), names = useSeatNames(project.id), state = managerState(project) ?? 'idle';
  const manager = project.terminals.find(({ id }) => id === positionPanes(project)?.manager), info = useDirectorySeats(project.id, manager?.id);
  const { held, openPart, dialog } = useParts(project, info);
  const { needs, under, waiting, ended } = groupsOf(rowsOf(project.work, held, state, manager)), failed = ended.filter(({ mark }) => mark === 'failed').length;
  const unfolded = picked ?? !(needs.length || under.length || waiting.length), { box, showTask } = useWays(project, onShowRoom, unfolded, () => setPicked(true));
  const list = (rows: readonly WorkRow[]) => <ul className="work-list">{rows.map(row =>
    <TaskRow key={keyOf(row.task)} {...row} showTask={showTask} openPart={openPart} names={names} language={language} />)}</ul>;
  const group = (name: string, rows: readonly WorkRow[]) => rows.length > 0 && <><h3>{t(name)} ({rows.length})</h3>{list(rows)}</>;
  return <div className="team-directory"><section ref={box} className="team-directory-members" aria-label={t('任务')}>
    <ManagerCard project={project} terminal={manager} info={info} state={state} onOpen={() => void showTalk(project, 'manager', onShowRoom)} />
    {!project.work?.tasks.length && <p className="work-empty">{t('还没有任务。把想改的告诉研究员，它交给工程经理的任务和进度会显示在这里。')}</p>}
    {group('需要你', needs)}
    {group(under.every(({ mark }) => mark === 'paused') ? '已暂停' : '进行中', under)}
    {group('等待开始', waiting)}
    {ended.length > 0 && <><button type="button" className="work-fold" aria-expanded={unfolded} onClick={() => setPicked(!unfolded)}><CaretRight size={12} />{t('已结束')} ({ended.length})
      {failed > 0 && <span>{t('{count} 个没有完成', { count: failed })}</span>}</button>{unfolded && list(ended)}</>}
  </section>{dialog}</div>;
}
