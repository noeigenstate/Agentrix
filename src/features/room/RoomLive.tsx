// The room's live items drawn in the current conversation, between its turns by time (ConversationFeed's `inserts`): a role at work as one light line
// with its phase and clock under the role's name (the lead's own words say it sent the role), its question with the way to answer it, a run that ended as
// the role's own message (its name opens the member window on that run), its answer to the owner under the quote of what it answers, the owner's words
// to a role with main's receipt for each (waiting for an offline member with 撤回, queued behind another role's file changes, never arrived, with
// 重新发送 only where this window has no draft of it for that member and did not send it again; where the message itself is drawn elsewhere, RefusedLine says it).
// The roles' talk among themselves is in their member windows (RoomTalk.tsx);
// only its words that call the owner (@主人) are said here, as the role's own message, and one quiet line when a role woke an idle colleague to ask it.
// A small card shows only the newest item in progress, a role's answers to the owner, and the owner's messages to members with a failed run one started (room-live.css). Nothing here notifies, expands a project or writes to a terminal.
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { Bell, CaretRight, ChatsCircle, Robot, WarningCircle } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import { copyTarget, deliveryTold, isPerson, isStart, isStranger, noteWay, personOf, ROOM_RETURNED, runOf, unlisted, wayTo,
  type RoomAgentSpeaker, type RoomHistoryApi, type RoomMember, type RoomReturned } from '../../shared/room-types.ts';
import type { Phase, RunView } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { elapsedClock } from '../../shared/elapsed-clock';
import { MARK_WORDS } from '../../shared/member-state.ts';
import { modelName } from '../../shared/model-name.ts';
import { ownerAskParts } from '../../shared/owner-mention.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { roleName } from '../../shared/role-steps.ts';
import { routingRoleName } from '../../shared/routing-command.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { useNow } from '../../shared/useNow';
import { useTeam } from '../../shared/useSeatNames.ts';
import { WAIT_WORDS } from '../../shared/wait-words.ts';
import { failureText } from '../agents/AgentCalls';
import { leftOpenStep, openStepWord } from '../agents/member-window.ts';
import { AssistantReply, Message, type FeedInsert } from '../reading/ConversationFeed';
import { AgentMark, attachedName, canWithdraw, DeliveryNotes, deliveryNote, InsertEnter, Markdown, ownWords, quoteExcerpt, ReplyQuote, roomSent,
  splitQuote, TimelineStep, useInsertEnter, UserMessage, watchRoomSent, withdrawFromRoom, withQuote, withRoomSent, type DeliveryNote, type MessageEntry,
  type SentActions } from '../reading/feed-parts';
import { excerptShown, splitNotes } from '../../shared/message-notes.ts';
import { videoLength } from '../../shared/message-video.ts';
import { leadShown, withoutMark } from '../reading/member-names.ts';
import { begunRuns, discussing, failureIn, inProgress, isLone, ownerItems,
  paneKey, pressing, roomKey, withDoing, withoutSent, type LiveBlock, type LiveItem, type RunFailure, type RunItem, type RunState, type SayItem, type SeatDelivery,
  type DiscussionItem, type TeamItem, type WakeItem } from './room-live';
import { isResearcher, SEAT_OF } from '../../shared/position-panes.ts';
import { nameOf, wordsOf } from './RoomTalk';
import { LastWords, leavesOpen, RoomReport } from './RoomReport';
import { historyShown, subscribeShown } from './room-shown';
import { TeamChange } from './TeamChange';
import { useRunDoing, useRunsDoing, useRunWait, useRunWaits } from './run-waits';
import { RoundtableHost, type RoundtableParts } from '../roundtable/RoundtableHost';
import { followTables, onScreen, openTable } from '../roundtable/roundtable-store.ts';
import { owedNow, roomConversation, sameValue, subscribeLanguage, usePaneEntries, usePaneLive, usePausableStore } from './useRoomLive';
import './room-live.css';
import './room-discuss.css';

type Dispatch = Extract<LiveBlock, { kind: 'dispatch' }>;
type Team = ReturnType<typeof useTeam>;
type Props = { projectId: string; terminalId: string; onError: (message: string) => void };
// What the view that keeps the window's send records gives: the members of each of the room's messages (by id) it has in hand already (draft-handoff.ts, rooms),
// the messages the lead got as well and refused (alone), and the owner's 重新发送 of a message for the others; owed: who they are once the team is read.
export type Resend = { recorded: ReadonlyMap<string, readonly string[]>; alone?: ReadonlySet<string>;
  send: (messageId: string, message: { text: string; images: readonly string[] }, failed: readonly DeliveryNote[],
    owed?: (team: readonly RoomMember[]) => readonly DeliveryNote[]) => void };

const IN_PROGRESS = new Set<RunState>(['running', 'waiting']);
// The words of the eight phases a run goes through (electron/features/run-steps/run-steps.mjs); the member window uses the same words.
const PHASES: Record<Phase, string> = { learn: '了解情况', research: '查资料', edit: '改文件', command: '运行命令', check: '跑检查', look: '看界面', ask: WAIT_WORDS.permission, report: '写汇报' };
const verified = (speaker: RoomAgentSpeaker | null) => speaker?.modelVerified && speaker.model ? speaker.model : null;
// The lead by its seat's name in the team (总指挥 / Orchestrator), as the history's switch line names it.
const leadOf = (team: Team) => roleName(team.names, team.lead ?? undefined, t) ?? t('总指挥');
// The position that answers and decides here, null with one lead, whose sentences name it.
const deciderOf = (team: Team) => team.split ? leadOf(team) : null;
const markOf =(speaker: RoomAgentSpeaker | null, fallback: ReactNode) => speaker?.agent ? <AgentMark agent={speaker.agent} model={verified(speaker)} /> : fallback;
const Dot = () => <i className="room-dot" aria-hidden="true">·</i>;

// The member window (src/features/agents, which listens for this event) opens on one run of a role; its focus goes back to the button that opened it.
// A run the Researcher sent says so: the window's head then speaks of the Researcher, else of the manager.
const MEMBER_WINDOW_EVENT = 'agentrix:member-window';
const openMember = (projectId: string, { seat, runId, lead }: Pick<RunItem, 'seat' | 'runId'> & Partial<Pick<RunItem, 'lead'>>) => (event: MouseEvent<HTMLElement>) =>
  window.dispatchEvent(new CustomEvent(MEMBER_WINDOW_EVENT, { detail: { projectId, seat, runId, ...(lead?.seatId === SEAT_OF.researcher && { lead: 'researcher' }), trigger: event.currentTarget } }));

// Per-source pause channel so RoomLiveSource can pause mounted RunLines inside ConversationFeed without forcing a feed re-render.
type PauseSignal = { paused: boolean; listeners: Set<() => void> };
function usePauseSignal(paused: boolean) {
  const signal = useRef<PauseSignal | null>(null);
  signal.current ??= { paused, listeners: new Set() };
  useEffect(() => {
    const box = signal.current!;
    if (box.paused === paused) return;
    box.paused = paused;
    box.listeners.forEach(listener => listener());
  }, [paused]);
  return signal.current;
}
function usePaused(paused?: boolean, signal?: PauseSignal) {
  const [held, setHeld] = useState(() => paused ?? signal?.paused ?? false);
  useEffect(() => {
    if (paused !== undefined || !signal) return;
    setHeld(signal.paused);
    const update = () => setHeld(signal.paused);
    signal.listeners.add(update);
    return () => { signal.listeners.delete(update); };
  }, [paused, signal]);
  return paused !== undefined ? paused : held;
}

// The phase main last pushed for this one run (run-steps:changed), from the next push on; a push for another run changes nothing here.
function useRunPhase(runId: string, live: boolean) {
  const [phase, setPhase] = useState<Phase | null>(null);
  useEffect(() => live ? window.agentrix.onRunSteps(change => { if (change.runId === runId) setPhase(change.current); }) : undefined, [runId, live]);
  return phase;
}

// What a run that has not ended does now, null for one that has: by main's workspace, which alone hears that it waits for the owner or is stuck, else by the
// room's record. held: it waits until the computer has room for it, and wait for what. Main finds no other trouble with a run it holds.
function useDoing({ runId, dispatch }: RunItem, asleep: boolean) {
  const going = !!dispatch && IN_PROGRESS.has(dispatch.state), told = useRunDoing(runId, going && !asleep), wait = useRunWait(runId, going && !asleep);
  const does = going ? told ?? dispatch.state : null;
  return { does: does === 'running' && wait ? 'held' as const : does, wait };
}
type Doing = ReturnType<typeof useDoing>;
function doingWords({ does, wait }: Doing) {
  return does === 'held' ? resourceWords(wait!, t) : t(does === 'waiting' ? WAIT_WORDS.permission : does === 'stuck' ? MARK_WORDS.stuck : '正在处理');
}
// The mark of a stuck run is that of a failed one, as on the member's card.
const dotOf = (look: string) => `room-run-dot is-${look === 'stuck' ? 'failed' : look}`;

// A role at work as one light line: "正在处理 任务标题 · 跑检查 0:42", and with no clock "待批准 任务标题" while it waits on the owner, "卡住了 任务标题", or
// "等待系统资源（内存剩余 8%） 任务标题" while it is held until the computer has room for it. Only this line holds the
// clock (while running and visible) and listens for its run's steps, so a second's tick or a new step redraws it and nothing else of the conversation. A click
// opens the member window on this run.
function RunLine({ item, dispatch, projectId, paused, pauseSignal }: {
  item: RunItem; dispatch: Dispatch; projectId: string; paused?: boolean; pauseSignal?: PauseSignal;
}) {
  const held = usePaused(paused, pauseSignal), doing = useDoing(item, held), atWork = doing.does === 'running', live = atWork && !held;
  const now = useNow(Date.now, live), phase = useRunPhase(item.runId, live);
  return <button type="button" className="room-run-line" title={t('查看进度')} onClick={openMember(projectId, item)}>
    <i className={dotOf(doing.does ?? dispatch.state)} aria-hidden="true" />
    <span className="room-run-what"><span className="room-run-state">{doingWords(doing)}</span> {dispatch.title}
      {atWork && phase && <><Dot /><span className="room-run-phase">{t(PHASES[phase])}</span></>}
      {item.others > 0 && <><Dot />{t('另有 {count} 个进行中', { count: item.others })}</>}</span>
    {atWork && Number.isFinite(dispatch.startedAt) && <time className="room-run-clock">{elapsedClock(now - dispatch.startedAt)}</time>}
  </button>;
}

// What the role says when a run ended with nothing handed back (a stopped run is a change of task: StopNote).
const ENDED: Partial<Record<RunState, string>> = { done: '已完成。', failed: '执行失败。' };

// A run stopped midway is a change of task, said as the conversation's own note (as a routing notice is), never as the role's report: whose task stopped,
// by whom when main proved it, after how long, the files it left in the working tree when there are any, and the task that carries it on when main
// proved one. Nothing is guessed: with no proof the note names no one who stopped it and no task after it. Its 查看 opens the member window on the
// stopped run (its steps and how it ended), as a finished run's name does.
function StopNote({ stop, name, lead, onOpen }: { stop: Extract<LiveBlock, { kind: 'run-stop' }>; name: string; lead: string; onOpen: (event: MouseEvent<HTMLElement>) => void }) {
  const who = stop.by === 'lead' ? lead : stop.by === 'owner' ? t('你') : null, task = { role: name, title: stop.title };
  const facts = [who ? t('{role}的任务「{title}」被{who}中途停止', { ...task, who })
    : stop.by === 'connection' ? t('{role}的任务「{title}」因 SSH 连接断开而在远端停止', task) : t('{role}的任务「{title}」中途停止', task)];
  if (stop.endedAt != null && Number.isFinite(stop.startedAt)) facts.push(t('已用时 {span}', { span: elapsedClock(stop.endedAt - stop.startedAt) }));
  if (stop.changedFiles > 0) facts.push(t('改动了 {files} 个文件，仍留在工作区', { files: stop.changedFiles }));
  if (stop.next) facts.push(t('改为：{title}', { title: stop.next.title }));
  return <p className="reading-status reading-routing-notice room-stop" role="note">{facts.join(' · ')}
    {' '}<button type="button" className="room-wake-open" onClick={onOpen}>{t('查看')}</button></p>;
}

// A role's question and report are its words in the conversation: each is quoted in its name the way a reply is (Message). The owner answers a
// role waiting on it in the member window, where the wait and the role's terminal are.
function Question({ item, name, team, projectId, onError }: { item: RunItem; name: string; team: Team } & Omit<Props, 'terminalId'>) {
  const { block: { text: said, awaiting }, mentionsOwner } = item.question!, { names } = wordsOf(team), decider = deciderOf(team), text = names?.(said, false) ?? said;
  return <div className={`room-question is-${awaiting}`} role="note">
    <Message id={`${item.key}:question`} className="room-question-body" text={text} who={name} onError={onError}><Markdown text={text} ownerAsk={mentionsOwner} names={names} cards={false} /></Message>
    {/* Only room history saved by older versions holds an owner question; new ones wait on the lead. */}
    {awaiting === 'owner' ? <button type="button" className="button small" onClick={openMember(projectId, item)}>{t('去确认')}</button>
      : <span className="room-question-wait">{decider ? t('等{lead}回答', { lead: decider }) : t('等总指挥回答')}</span>}
  </div>;
}

// How long a run that ended took, when main recorded both ends.
const tookOf = ({ dispatch }: RunItem) => dispatch?.endedAt != null && Number.isFinite(dispatch.startedAt)
  ? t('用时 {span}', { span: elapsedClock(dispatch.endedAt - dispatch.startedAt) }) : null;

// The quiet line under a run that ended with nothing handed back: how long it took. A report's name tells it on hover.
function Facts({ item }: { item: RunItem }) {
  const took = tookOf(item);
  return took && <p className="room-handback-facts"><span>{took}</span></p>;
}

// What a report's name tells on hover, after what a click on it does: how long the run took and the files it changed (only when it changed any).
function whoTitle(item: RunItem) {
  const files = item.handback?.block.changedFiles ?? 0;
  return [t('查看过程'), item.handback && tookOf(item), files > 0 && t('{files} 个文件改动', { files })].filter(Boolean).join(' · ');
}

// A handback goes to the lead, or to the owner when the lead passed their task through: its words open with that mark ("@总指挥", "@你"), drawn as the marks
// of a message to the room are. A summary whose own words already open with it (by the team's name or the built-in one, in either language) keeps one
// mark: its own is taken off the words. One to the owner that opens by calling them (@主人) needs no other.
function reportTo(item: RunItem, team: Team) {
  const { block: { summary }, mentionsOwner } = item.handback!, lead = leadOf(team), to = item.dispatch?.toOwner ? t('你') : lead, { members, names } = wordsOf(team);
  const own = withoutMark(summary, [to, lead, '总指挥', 'Orchestrator'], members), words = names?.(own, false) ?? own;
  return { words, names, decider: deciderOf(team), to: item.dispatch?.toOwner && mentionsOwner && ownerAskParts(words)[0].token ? null : to };
}

// The head of a role's own message, drawn whole in the step's status slot so the role's name is a button: it opens the member window on this run, its
// report and its steps. Its time reads as a named step's does (the reading view's own stepTime is not shared with the room).
function RoleHead({ item, name, model, projectId }: { item: RunItem; name: string; model: string | null; projectId: string }) {
  const detail = model && modelName(model), at = item.at ? new Date(item.at) : null;
  return <>
    <button type="button" className="reading-step-label room-who" title={whoTitle(item)} onClick={openMember(projectId, item)}>{name}</button>
    {detail && <span className="reading-step-model" title={detail}>{detail}</span>}
    {at && <time dateTime={at.toISOString()}>{at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
  </>;
}

// How a run that ended badly did: the room's own record says only that it failed (nothing at all of a run the owner started, which has no dispatch), so
// why is read from the workspace, which has main's detail, else from the run's saved record, which outlives it and tells the role's words from main's.
// Listened for only until the reason is known. What was read of a run is kept for the window, so a view drawn anew says it from its first drawing. unread: a run
// with no dispatch whose end nothing has told yet, neither a report nor a failure so far. open: it handed back with a step to approve, which the room's record does not
// say in an older one; read for a run drawn as one line (line) that leaves nothing open by that record, as the line is all that is seen of its end.
type RunEnd = { failure: RunFailure | null; saved: { why: RunView['failure']; open: boolean; spoke: boolean } | null; read: boolean };
const UNREAD: RunEnd = { failure: null, saved: null, read: false };
const ends = new Map<string, RunEnd>();
function useRunEnd(projectId: string, { runId, dispatch, handback }: RunItem, line = false) {
  const [end, setEnd] = useState(() => ends.get(runId) ?? UNREAD), failing = dispatch?.state === 'failed';
  const asked = dispatch ? failing || line && dispatch.state === 'done' && handback?.block.needsDecision === 0 && !handback.block.needsApproval : !!handback;
  useEffect(() => {
    const api = window.agentrix as Partial<Window['agentrix']> | undefined;
    if (!asked || !api) return;
    let live = true, off: (() => void) | undefined;
    const stop = () => { live = false; off?.(); };
    const learn = (more: Partial<RunEnd>) => {
      const known = { ...ends.get(runId) ?? UNREAD, ...more };
      if (known.failure || known.saved) ends.set(runId, known);
      setEnd(known);
    };
    const take = (workspace: Parameters<typeof failureIn>[0]) => { const found = live ? failureIn(workspace, runId) : null; if (found) { learn({ failure: found }); off?.(); } };
    off = api.onState?.(take);
    void api.getState?.().then(result => { if (result.ok) take(result.value); }, () => {});
    void api.runView?.(projectId, runId).then(view => {
      if (!live) return;
      const saved = view && 'state' in view ? view : null;
      learn({ read: true, ...(saved && { saved: { why: saved.failure, open: leftOpenStep(saved), spoke: !!saved.report?.trim() } }) });
      if (saved && saved.state !== 'failed') off?.();
    }, () => { if (live) learn({ read: true }); });
    return stop;
  }, [projectId, runId, asked]);
  const { failure, saved, read } = end, why = failure ?? saved?.why ?? null;
  const unread = asked && !dispatch && !read && !failure && !!(globalThis.window?.agentrix as Partial<Window['agentrix']> | undefined)?.runView;
  // Handed back with a step still open is no failure, whatever an older record of the room says.
  return { failed: asked && !saved?.open && (failing || !dispatch && !!why), open: !!saved?.open, why, spoke: saved?.spoke ?? null, unread };
}

// A run that failed, and why in words where main says it.
const RoomFailed = ({ reason }: { reason: string | null }) => <p className="room-failed" role="note"><WarningCircle size={14} weight="fill" aria-hidden="true" />
  <span>{[t('失败'), reason].filter(Boolean).join(' · ')}</span></p>;

// Ends of a role that finished what it was doing: what it said is its report all the same.
const REPORTED = new Set(['scope', 'permission']);
// A failed run: why, then what the role said last. A run with no words of the role's has main's own sentence in their place: it stands for the reason
// where main knows no other, or where it tells the owner what to do (a role that never started), and is never drawn as the role's.
function FailedRun({ item, name, end: { why, spoke }, team, projectId, onError }: { item: RunItem; name: string; end: ReturnType<typeof useRunEnd>; team: Team }
  & Omit<Props, 'terminalId'>) {
  const report = reportTo(item, team), main = spoke === false ? report.words.trim() : '';
  const reason = main && (!why || why.reason === 'unconfirmed') ? main
    : why && failureText(why.reason === 'no-result' && spoke ? { ...why, detail: null } : why);
  const failed = <RoomFailed reason={reason} />, shared = { item, name, projectId, onError, failed };
  return spoke !== false && (leavesOpen(item) || why && REPORTED.has(why.reason))
    ? <RoomReport {...shared} {...report} onOpen={openMember(projectId, item)} />
    : <LastWords {...shared} words={spoke === false ? '' : report.words} names={report.names} own={spoke === true} />;
}

type RunProps = { item: RunItem; paused?: boolean; pauseSignal?: PauseSignal } & Props;
// A run in its box: one line in the Researcher's conversation where nothing of it is the owner's to read.
function RunBox(props: RunProps) {
  const { item, projectId, terminalId } = props;
  return isResearcher(projectId, terminalId) && isLone(item) ? <LiveBox item={item}><LoneMember {...props} /></LiveBox> : <RunMessage {...props} />;
}

// A run as a message: one a message of the owner's started stays on a small card once it failed.
function RunMessage(props: RunProps) {
  const { item } = props, end = useRunEnd(props.projectId, item);
  // The report of a run the lead passed through answers the owner, as the lead's own reply would.
  return <LiveBox item={item} mine={item.mine && end.failed} answer={!!item.handback && item.dispatch?.toOwner === true}><RunEntry {...props} end={end} /></LiveBox>;
}

// A run as one message under the role's name: its line while it works (its question under it), or its own message once the run ended, or the
// conversation's note of the change when it was stopped midway. The lead's
// sending is its own words in its conversation, so the room draws no second "@角色 任务" for it.
function RunEntry({ item, end, projectId, terminalId, onError, paused, pauseSignal }: { end: ReturnType<typeof useRunEnd> } & RunProps) {
  const team = useTeam(projectId, terminalId), name = nameOf(team, item.seat, item.speaker), dispatch = item.dispatch, model = verified(item.speaker);
  if (item.stop) return <StopNote stop={item.stop} name={name} lead={leadOf(team)} onOpen={openMember(projectId, item)} />;
  const going = dispatch ? IN_PROGRESS.has(dispatch.state) : !item.handback, words = !item.handback && dispatch ? ENDED[dispatch.state] : undefined;
  const step = { at: item.at, kind: 'agent' as const, agent: item.speaker?.agent, mark: markOf(item.speaker, <Robot size={18} />) };
  const head = <RoleHead item={item} name={name} model={model} projectId={projectId} />;
  return <>
    {going ? <TimelineStep {...step} who={name} detail={model && modelName(model)} state="running">
      {dispatch && <RunLine item={item} dispatch={dispatch} projectId={projectId} paused={paused} pauseSignal={pauseSignal} />}
      {item.question && <Question item={item} name={name} team={team} projectId={projectId} onError={onError} />}
    </TimelineStep>
      : <TimelineStep {...step} status={head} state={end.failed ? 'failed' : null} look={item.handback ? 'report' : undefined}>
        {item.handback && end.unread ? null : item.handback && end.failed ? <FailedRun item={item} name={name} end={end} team={team} projectId={projectId} onError={onError} />
          : item.handback ? <RoomReport item={item} name={name} {...reportTo(item, team)} projectId={projectId} onOpen={openMember(projectId, item)} onError={onError} />
          : <>{end.failed && end.why ? <RoomFailed reason={failureText(end.why)} /> : words && <p className="room-run-said">{t(words)}</p>}<Facts item={item} /></>}
      </TimelineStep>}
  </>;
}

// How far one researcher is, in words. One at work or waiting says it as a role's line does; a failed one says why where main tells it; one that handed back
// a question says who decides, as its report's label does, and one with a step to approve says so as the member list does.
function researcherState({ question, dispatch, handback }: RunItem, end: ReturnType<typeof useRunEnd>, doing: Doing, team: Team) {
  if (doing.does) return doing.does === 'waiting' && question?.block.awaiting === 'lead' ? t('等{lead}回答', { lead: leadOf(team) }) : doingWords(doing);
  if (end.failed) return [t('失败'), end.why && failureText(end.why)].filter(Boolean).join(' · ');
  if (handback && handback.block.needsDecision > 0) return t('待{lead}决定', { lead: leadOf(team) });
  return end.open || handback?.block.needsApproval ? openStepWord(t) : t(dispatch?.state === 'stopped' ? '已停止' : '已完成');
}

// A researcher as its line and its seat at the roundtable both say it. look: the kind of its state; clock: how long it has been at work, null when it is not.
function useResearcher(projectId: string, item: RunItem, team: Team, held: boolean) {
  const doing = useDoing(item, held), end = useRunEnd(projectId, item, true), atWork = doing.does === 'running';
  const now = useNow(Date.now, atWork && !held), name = nameOf(team, item.seat, item.speaker), model = verified(item.speaker);
  return { name, model: model && modelName(model), state: researcherState(item, end, doing, team), end, look: doing.does ?? (end.failed ? 'failed' : item.dispatch?.state ?? 'done'),
    clock: atWork ? elapsedClock(now - item.dispatch!.startedAt) : null };
}
// What a researcher handed back, whole, or why it failed.
function ResearcherAnswer({ item, name, end, team, projectId, onError }: { item: RunItem; name: string; end: ReturnType<typeof useRunEnd>; team: Team } & Omit<Props, 'terminalId'>) {
  return end.failed ? <FailedRun item={item} name={name} end={end} team={team} projectId={projectId} onError={onError} />
    : <RoomReport item={item} name={name} {...reportTo(item, team)} to={null} projectId={projectId} onOpen={openMember(projectId, item)} onError={onError} />;
}

// The first words of an answer: its first paragraph that is no heading.
const firstWords = (words: string) => words.split(/\n\s*\n/).find(part => part.trim() && !/^\s*#/.test(part)) ?? words;
// What the roundtable draws its researchers with (src/features/roundtable), so that it says of each what the discussion's own lines say.
const ROUNDTABLE: RoundtableParts = {
  useSeat: ({ projectId, terminalId }, item) => {
    const { end, ...seat } = useResearcher(projectId, item, useTeam(projectId, terminalId), false), block = item.handback?.block;
    return { ...seat, mark: markOf(item.speaker, <Robot size={18} />), open: end.open || !!block && (block.needsDecision > 0 || !!block.needsApproval) };
  },
  useTalk: ({ projectId, terminalId }) => {
    const team = useTeam(projectId, terminalId);
    return { lead: leadOf(team), nameOf: item => nameOf(team, item.seat, item.speaker),
      opening: item => { const { words, names } = reportTo(item, team); return <Markdown text={firstWords(words)} names={names} cards={false} />; } };
  },
  Answer: ({ item, projectId, terminalId, onError }) => {
    const team = useTeam(projectId, terminalId), end = useRunEnd(projectId, item, true);
    return <ResearcherAnswer item={item} name={nameOf(team, item.seat, item.speaker)} end={end} team={team} projectId={projectId} onError={onError} />;
  },
  openMember,
};

// One researcher of a discussion: its name, model and state in one line. Its answer unfolds under it; with none yet, and for a lone member, the line opens
// its member window.
function Researcher({ item, team, lone, projectId, onError, paused, pauseSignal }: { item: RunItem; team: Team; lone?: boolean } & Omit<RunProps, 'terminalId'>) {
  const { name, model, state, end, look, clock } = useResearcher(projectId, item, team, usePaused(paused, pauseSignal)), [open, setOpen] = useState(false), id = useId();
  const line = <><i className={dotOf(look)} aria-hidden="true" /><b>{name}</b>
    {model && <span className="room-discuss-model">{model}</span>}<span className="room-discuss-state">{state}</span>
    {clock !== null && <time className="room-run-clock">{clock}</time>}</>;
  if (lone || !item.handback) return <li>
    <button type="button" className="room-run-line" title={t(inProgress(item) ? '查看进度' : '查看过程')} onClick={openMember(projectId, item)}>{line}</button></li>;
  return <li><button type="button" className="room-run-line" aria-expanded={open} aria-controls={open ? id : undefined} title={t(open ? '收起回答' : '展开回答')} onClick={() => setOpen(!open)}>
    {line}<CaretRight className="room-discuss-caret" size={12} aria-hidden="true" /></button>
    {open && <div className="room-discuss-answer" id={id}><ResearcherAnswer item={item} name={name} end={end} team={team} projectId={projectId} onError={onError} /></div>}</li>;
}

// A member the Researcher started alone: the line of a discussion's researcher, by itself.
function LoneMember({ item, projectId, terminalId, onError, ...pause }: RunProps) {
  const team = useTeam(projectId, terminalId);
  return <div className="room-wake-row room-discuss is-lone"><span className="room-wake-mark" aria-hidden="true"><Robot size={14} /></span>
    <div className="room-discuss-body"><ul><Researcher item={item} team={team} lone projectId={projectId} onError={onError} {...pause} /></ul></div>
  </div>;
}

// Several researchers on one question: one quiet group with a line for each, and in the project on screen the button that opens its roundtable (again).
function Discussion({ item, projectId, terminalId, onError, ...pause }: { item: DiscussionItem; paused?: boolean; pauseSignal?: PauseSignal } & Props) {
  const team = useTeam(projectId, terminalId), title = t('{count} 个研究员讨论：{question}', { count: item.of, question: item.question }), left = discussing(item) ? item.of - item.runs.length : 0;
  const read = () => onScreen(projectId), shown = useSyncExternalStore(followTables, read, read);
  return <div className="room-wake-row room-discuss" role="group" aria-label={title}><span className="room-wake-mark" aria-hidden="true"><ChatsCircle size={14} /></span>
    <div className="room-discuss-body"><p title={title}>{title}</p>
      {shown && <button type="button" className="room-wake-open" onClick={() => openTable(projectId, terminalId, item)}>{t('打开圆桌')}</button>}
      <ul>{item.runs.map(run => <Researcher key={run.runId} item={run} team={team} projectId={projectId} onError={onError} {...pause} />)}</ul>
      {left > 0 && <p className="room-discuss-left">{t('另有 {count} 个还没有开始', { count: left })}</p>}</div>
  </div>;
}

// A role woke an idle colleague to ask it something: one quiet line of who asked whom, its small bell in the avatars' column, its 查看 opening the
// asked role's run, where the talk is.
function WakeNote({ item, projectId }: { item: WakeItem; projectId: string }) {
  const team = useTeam(projectId), names = { from: nameOf(team, item.from.seatId, item.from), to: nameOf(team, item.to.seatId, item.to) };
  return <div className="room-wake-row"><span className="room-wake-mark" aria-hidden="true"><Bell size={14} /></span>
    <p className="room-wake" role="note">{t('{from}叫醒了{to}来回答问题', names)}
      {item.to.runId && <> <button type="button" className="room-wake-open" onClick={openMember(projectId, { seat: item.to.seatId, runId: item.to.runId })}>{t('查看')}</button></>}</p>
  </div>;
}

// A change of the team, the role by the name main gave it then: a shipped one in the window's language, one of the project as it is written.
function TeamEntry({ item: { change }, projectId, terminalId }: { item: TeamItem } & Omit<Props, 'onError'>) {
  const team = useTeam(projectId, terminalId), shipped = team.names.get(change.seat)?.custom === false;
  return <TeamChange change={change} name={shipped ? routingRoleName(change.name, t) : change.name} lead={leadOf(team)} projectId={projectId} terminalId={terminalId} />;
}

// Main's receipts by seat as the bubbles say them, each role by the team's name.
const notesOf = (team: Team, deliveries: readonly SeatDelivery[]) => deliveries.map(({ copy, ...said }): DeliveryNote =>
  ({ ...deliveryNote(said, said.seat, seat => nameOf(team, seat)), ...(copy && { copy }) }));
// Whom a receipt is of, by the name the drafts keep too (room-types.ts).
const whoOf = ({ seat, runId = '' }: SeatDelivery) => personOf(seat === null ? { runId } : { seat });

// The owner's 撤回 of a message main keeps for an offline member (main's id and the member's seat). Main's sentence goes to the error line when it refuses, but
// in no other conversation than the message's.
function useWithdraw(projectId: string, terminalId: string, onError: (message: string) => void) {
  const report = useRef(onError);
  report.current = onError;
  return useMemo(() => (messageId: string, delivery: DeliveryNote) => {
    const conversation = roomConversation(terminalId);
    const runId = delivery.copy?.runId ?? delivery.runId;
    if (delivery.seat || runId) void withdrawFromRoom({ projectId, terminalId, messageId, seat: delivery.seat, runId })
      .then(error => { if (error && roomConversation(terminalId) === conversation) report.current(error); });
  }, [projectId, terminalId]);
}

// Who refused the owner's message, was not sent it again and is on no draft of this window: 重新发送 is for them alone.
const refusedBy = ({ key, speaker, deliveries }: SayItem, resend: Resend | undefined) => resend && speaker.kind === 'owner' ? deliveries.filter(delivery =>
  deliveryTold(delivery) === 'refused' && !resend.recorded.get(roomKey(key))?.some(person => isPerson(person, noteWay(delivery)))) : [];

// Receipts with what the workspace says of the runs they started: one held for memory or CPU says so, and main's reason for that goes once the run is at work.
// One over while it was held never says that it started or will: nobody can tell until main says what became of the message.
const NONE_BEGUN: ReadonlySet<string> = new Set();
const mayWait = (deliveries: readonly DeliveryNote[], begun = NONE_BEGUN) => deliveries.some(({ status, startedAs }) => isStart(status) && !!startedAs && !begun.has(startedAs));
function withWaits(deliveries: readonly DeliveryNote[], waits: ReturnType<typeof useRunWaits>, begun = NONE_BEGUN): readonly DeliveryNote[] {
  const now = deliveries.map((note): DeliveryNote => {
    const { startedAs, reason, ...rest } = note, wait = startedAs ? begun.has(startedAs) ? null : waits[startedAs] : undefined;
    if (wait === 'over') return isStart(note.status) ? { ...rest, startedAs, status: 'unknown' } : note;
    return wait ? { ...note, waitingFor: wait } : wait === null && reason && isStart(note.status) ? { ...rest, startedAs } : note;
  });
  return now.some((note, index) => note !== deliveries[index]) ? now : deliveries;
}

type At = Pick<Props, 'projectId' | 'terminalId'>;
// A message with pictures goes back to the owner's unsent drafts (ROOM_RETURNED), its quote apart from its words again. The room keeps previews of them at
// most, so only those of a message this window sent go along, and the draft says what it lacks, its video by name. A team that cannot be read loses no words: its members go by their seats, and a run nobody knows by itself.
async function giveBack({ key, text, imageCount }: SayItem, { projectId, terminalId }: At) {
  const conversation = roomConversation(terminalId), room = window.agentrix.room as Partial<RoomHistoryApi> | undefined;
  const answer = await room?.members?.(projectId, terminalId).catch(() => null), team = answer?.ok ? answer.value : [];
  if (roomConversation(terminalId) !== conversation) return;
  const refused = owedNow(projectId, terminalId, roomKey(key), team).map(said => { const person = whoOf(said), runId = said.copy?.runId ?? runOf(terminalId, roomKey(key), person);
    if (runId && !isStranger(person)) return { person: wayTo({ runId }), member: copyTarget(team, { runId }), reason: said.reason };
    return { person, member: isStranger(person) ? null : team.find(member => member.seat === person) ?? unlisted(person), reason: said.reason }; });
  const { quote, who, rest } = splitQuote(text), { video } = splitNotes(text), images = roomSent(terminalId).find(({ messageId }) => messageId === roomKey(key))?.images ?? [];
  const missing = Math.max(0, imageCount - images.length);
  // A quote of the owner's names who said it; one that names nobody is a line they wrote by hand.
  const detail: RoomReturned = { terminalId, messageId: roomKey(key), ...quote !== null && who ? { text: rest, quote: { who, excerpt: quote } } : { text, quote: null }, images, missing,
    ...(video && missing && { unread: t('视频“{name}”（{length}）的画面没有保留，请重新附加。', { name: video.name, length: videoLength(video.seconds) }) }), refused };
  if (refused.length) window.dispatchEvent(new CustomEvent(ROOM_RETURNED, { detail }));
}
// The owner's click on it: words alone go out at once (to whom nobody can tell, they wait as a draft too: the view's resend). Who gets it is read anew once the
// team is, since a member may have got it, or been sent it again, meanwhile.
const sendAgain = (item: SayItem, failed: readonly DeliveryNote[], resend: Resend, at: At, team: Team) => item.imageCount ? void giveBack(item, at)
  : resend.send(roomKey(item.key), item, failed, members => notesOf(team, owedNow(at.projectId, at.terminalId, roomKey(item.key), members)));

// Who refused a message that is drawn elsewhere (useSaidElsewhere), with 重新发送: the message is only quoted, so it is not drawn a second time.
function RefusedLine({ item, projectId, terminalId, resend }: { item: SayItem; resend: Resend } & Omit<Props, 'onError'>) {
  const team = useTeam(projectId), enter = useInsertEnter(), refused = notesOf(team, refusedBy(item, resend));
  const words = quoteExcerpt(ownWords(item.text)) || attachedName(splitNotes(item.text), item.imageCount, t);
  return <div className="room-live is-say is-mine" data-room-entry={item.key} data-enter={enter}><InsertEnter.Provider value={undefined}>
    <TimelineStep at={item.at} kind="user" who={t('你')} mark={<UserAvatar />}><div className="reading-user room-said">
      <UserMessage text={withQuote(words, '')} to={refused.map(({ name }) => name)} />
      <DeliveryNotes deliveries={refused} onResend={() => sendAgain(item, refused, resend, { projectId, terminalId }, team)} />
    </div></TimelineStep>
  </InsertEnter.Provider></div>;
}

// The owner's words to a role (its quote, then whom they went to as @marks before its words, pictures and main's receipt for each, as a sent bubble
// shows them), and a role's words in the room: its answer to the owner under the quote of what it answers.
function SayEntry({ item, projectId, terminalId, onError, resend }: { item: SayItem; resend?: Resend } & Props) {
  const team = useTeam(projectId), speaker = item.speaker, withdraw = useWithdraw(projectId, terminalId, onError);
  const owner = speaker.kind === 'owner', said = notesOf(team, item.deliveries), notes = withWaits(said, useRunWaits(mayWait(said))), again = notesOf(team, refusedBy(item, resend));
  if (speaker.kind !== 'agent') return <TimelineStep at={item.at} kind="user" who={t(owner ? '你' : '来源未核实的消息')} mark={owner ? <UserAvatar /> : <Robot size={18} />}>
    <div className="reading-user room-said" data-reading-entry={item.key}>
      <UserMessage text={item.text} images={item.images} imagesOmitted={item.imagesOmitted} to={item.to.map(seat => nameOf(team, seat))} projectId={projectId} onError={onError} />
      {item.deliveries.length > 0 && <DeliveryNotes deliveries={notes}
        onWithdraw={owner && canWithdraw() ? delivery => withdraw(roomKey(item.key), delivery) : undefined}
        onResend={again.length ? () => sendAgain(item, again, resend!, { projectId, terminalId }, team) : undefined} />}
    </div>
  </TimelineStep>;
  const name = nameOf(team, speaker.seatId, speaker), model = verified(speaker), agent: AgentProvider = speaker.agent ?? 'claude';
  const asks = item.replyTo ? [{ id: item.replyTo.entryId, text: excerptShown(item.replyTo.excerpt, t),
    at: item.replyTo.at ?? 0, sender: { kind: 'owner' as const }, inserted: false }] : [];
  return <TimelineStep at={item.at} kind="agent" agent={speaker.agent} who={name} detail={model && modelName(model)} mark={markOf(speaker, <Robot size={18} />)}>
    <div className="reading-turn">
      {asks.length > 0 && <ReplyQuote asks={asks} projectId={projectId} />}
      <div className="reading-turn-message"><div className="reading-turn-item-body">
        <AssistantReply entry={{ id: item.key, at: item.at ?? 0, role: 'assistant', text: item.text, ...(item.mentionsOwner ? { mentionsOwner: true } : {}) }} agent={agent} who={name} projectId={projectId} runId={speaker.runId ?? undefined} plain={wordsOf(team).names}
          onError={onError} />
      </div></div>
    </div>
  </TimelineStep>;
}

const asking = (item: LiveItem): item is TeamItem => item.kind === 'team' && item.change.state === 'asking';

type LiveItemProps = { item: LiveItem; resend?: Resend; paused?: boolean } & Props;

// The item arrives with the motion the feed gave it (InsertEnter), once, on its own box: the steps inside it take none.
// answer and mine: what shows on a small card beside the newest item in progress (room-live.css).
function LiveBox({ item, answer, mine, children }: { item: LiveItem; answer?: boolean; mine?: boolean; children: ReactNode }) {
  const enter = useInsertEnter(), current = (item.kind === 'run' || item.kind === 'discussion') && item.current;
  // A change of the team that waits for the owner is where the word of its wait goes (decisionAnchors, src/shared/owner-mention.ts).
  const asks = asking(item) ? item.change.changeId : undefined;
  return <div className={`room-live is-${item.kind}${current ? ' is-current' : ''}${answer ? ' is-answer' : ''}${mine ? ' is-mine' : ''}${asks ? ' is-asking' : ''}`}
    data-room-entry={item.key} data-reading-entry={asks} data-enter={enter}>
    <InsertEnter.Provider value={undefined}>{children}</InsertEnter.Provider>
  </div>;
}

// Memoised: a push about one run draws that run again, never the other reports of a long room (useStableItems keeps their items the same objects).
// language: the one it is drawn in, given only so that a new one draws every item again.
const LiveItemBody = memo(function LiveItemBody({ item, projectId, terminalId, onError, resend, paused, pauseSignal, still }: LiveItemProps
  & { pauseSignal?: PauseSignal; language: string; still?: boolean }) {
  const body = itemBody({ item, projectId, terminalId, onError, resend, paused, pauseSignal });
  return still ? <InsertEnter.Provider value={undefined}>{body}</InsertEnter.Provider> : body;
});
function itemBody({ item, projectId, terminalId, onError, resend, paused, pauseSignal }: LiveItemProps & { pauseSignal?: PauseSignal }) {
  if (item.kind === 'run') return <RunBox item={item} projectId={projectId} terminalId={terminalId} onError={onError} paused={paused} pauseSignal={pauseSignal} />;
  if (item.kind === 'discussion') return <LiveBox item={item}>
    <Discussion item={item} projectId={projectId} terminalId={terminalId} onError={onError} paused={paused} pauseSignal={pauseSignal} /></LiveBox>;
  if (item.kind === 'wake') return <LiveBox item={item}><WakeNote item={item} projectId={projectId} /></LiveBox>;
  if (item.kind === 'team') return <LiveBox item={item}><TeamEntry item={item} projectId={projectId} terminalId={terminalId} /></LiveBox>;
  // A role's answer to the owner's message, or the owner's own message to members.
  return <LiveBox item={item} answer={item.speaker.kind === 'agent' && !!item.replyTo} mine={item.speaker.kind === 'owner'}>
    <SayEntry item={item} projectId={projectId} terminalId={terminalId} onError={onError} resend={resend} /></LiveBox>;
}

export function RoomLiveItem(props: LiveItemProps) {
  return <LiveItemBody {...props} language={currentLanguage()} />;
}

const EMPTY_SENT: ReturnType<typeof roomSent> = [];
const EMPTY_SHOWN: ReadonlySet<string> = new Set();

function useStable<T>(key: string, value: T): T {
  const held = useRef<{ key: string; value: T }>({ key, value });
  if (held.current.key !== key || !sameValue(held.current.value, value)) held.current = { key, value };
  return held.current.value;
}

// The items of a pane, each kept as the object it was while it says the same: main's push rebuilds the whole list for one entry.
function useStableItems(scope: string, items: LiveItem[]): LiveItem[] {
  const held = useRef<{ scope: string; byKey: ReadonlyMap<string, LiveItem> }>({ scope, byKey: new Map() });
  return useStable(scope, useMemo(() => {
    const before = held.current.scope === scope ? held.current.byKey : null;
    const kept = items.map(item => { const old = before?.get(item.key); return old && sameValue(old, item) ? old : item; });
    held.current = { scope, byKey: new Map(kept.map(item => [item.key, item])) };
    return kept;
  }, [scope, items]));
}

function useRoomSent(projectId: string, terminalId: string, paused: boolean) {
  const key = paneKey(projectId, terminalId), pane = usePaneEntries(projectId, terminalId, paused);
  const sent = useStable(key, usePausableStore(watchRoomSent, () => roomSent(terminalId), EMPTY_SENT, paused, key)), begun = useMemo(() => begunRuns(pane.values()), [pane]);
  const waits = useRunWaits(!paused && sent.some(({ deliveries }) => mayWait(deliveries, begun)));
  return useStable(key, useMemo(() => {
    const now = sent.map(message => { const deliveries = withWaits(message.deliveries, waits, begun); return deliveries === message.deliveries ? message : { ...message, deliveries }; });
    return now.some((message, index) => message !== sent[index]) ? now : sent;
  }, [sent, waits, begun]));
}

// A pane's live items as the conversation takes them between its turns, with the owner's messages this window sent to members as its own bubbles
// (withRoomSent), each with the receipts its store holds (room-mentions.ts) and the owner's 撤回, and a line for who refused one drawn elsewhere;
// the error handler is read when used, so a view's new one redraws nothing.
// A run in progress is kept even when it began before the part of the conversation shown: it is never left to the earlier pages.
// So is the line of a message of an earlier segment: those pages are never asked for it.
function useBuiltInserts(projectId: string, terminalId: string, onError: (message: string) => void, sent: ReturnType<typeof roomSent>,
  resend?: Resend, paused = false): { inserts: readonly FeedInsert[]; items: readonly LiveItem[] } {
  const key = paneKey(projectId, terminalId);
  const above = usePausableStore(subscribeShown, () => historyShown(projectId, terminalId), EMPTY_SHOWN, paused, key);
  const pauseSignal = usePauseSignal(paused), language = useSyncExternalStore(subscribeLanguage, currentLanguage, currentLanguage);
  const activeResend = useRef<{ key: string; value: Resend | undefined }>({ key, value: resend });
  if (!paused || activeResend.current.key !== key) activeResend.current = { key, value: resend };
  const shownResend = activeResend.current.value, alone = shownResend?.alone;
  const { items: rawItems, elsewhere } = usePaneLive(projectId, terminalId, sent, above, paused, alone);
  const doing = useRunsDoing(!paused && rawItems.some(item => item.kind === 'run' ? inProgress(item) : item.kind === 'discussion' && discussing(item)));
  const items = useStableItems(key, useMemo(() => { const now = withDoing(rawItems, doing); return isResearcher(projectId, terminalId) ? ownerItems(now) : now; },
    [projectId, terminalId, rawItems, doing]));
  const refused = useStable(key, useMemo(() => shownResend
    ? elsewhere.filter(item => refusedBy(item, shownResend).length > 0) : [], [elsewhere, shownResend]));
  const report = useRef(onError), withdraw = useWithdraw(projectId, terminalId, onError);
  report.current = onError;
  // What the pane held as this view began was on the screen before it (the start screen): it is no news, and enters with no motion.
  const first = useRef<ReadonlySet<string> | null>(null), before = first.current ??= new Set(items.map(item => item.key));
  const tell = useMemo(() => (message: string) => report.current(message), []);
  // The messages the members' answers quote, by the id this window gave them.
  const quoted = useMemo(() => new Map(items.flatMap(item => item.kind === 'say' && item.replyTo ? [[roomKey(item.replyTo.entryId), item.replyTo.entryId] as const] : [])), [items]);
  const actions = useMemo((): SentActions => ({ withdraw: (message, delivery) => { if (canWithdraw()) withdraw(message.messageId, delivery); } }), [withdraw]);
  const inserts = useMemo(() => [...withRoomSent(withoutSent(items, sent).map(item => ({ key: item.key, at: item.at, room: true,
    keep: item.kind === 'run' ? !!item.dispatch && IN_PROGRESS.has(item.dispatch.state) : item.kind === 'discussion' && discussing(item),
    // A change of the team that waits for the owner stays at the end, as a request of the agent does; answered, it goes to its time.
    pending: asking(item),
    // A run the lead sent goes under the lead's words that sent it, and waits while the lead still works unless it waits on the owner or is stuck (placeInserts).
    ...(item.kind === 'run' && item.dispatch ? { runId: item.runId, dispatchedAt: item.dispatch.startedAt, urgent: pressing(item) > 0 } : {}),
    ...(item.kind === 'discussion' ? { runId: item.runs[0].runId, dispatchedAt: item.runs[0].dispatch!.startedAt, urgent: item.runs.some(run => pressing(run) > 0) } : {}),
    node: <LiveItemBody item={item} projectId={projectId} terminalId={terminalId} onError={tell} resend={shownResend} pauseSignal={pauseSignal}
      language={language} still={before.has(item.key)} /> })),
  sent, above, actions, alone, quoted, { projectId, onError: tell }),
  ...refused.map(item => ({ key: `refused:${item.key}`, at: item.at, room: true, keep: item.earlier,
    node: <RefusedLine item={item} projectId={projectId} terminalId={terminalId} resend={shownResend!} /> }))],
  [items, quoted, refused, sent, above, actions, shownResend, projectId, terminalId, pauseSignal, tell, language]);
  return { inserts, items };
}

export function useRoomInserts(projectId: string, terminalId: string, onError: (message: string) => void, resend?: Resend, paused = false): readonly FeedInsert[] {
  return useBuiltInserts(projectId, terminalId, onError, useRoomSent(projectId, terminalId, paused), resend, paused).inserts;
}

// The receipts of the members of the lead's messages that went to them as well, by the lead's message (RoomSent.lead), with the owner's 撤回: the lead's
// bubble draws them, waiting for it or in the conversation.
export type LeadReceipts = ReadonlyMap<string, NonNullable<MessageEntry['deliveries']>>;
function useLeadReceipts(projectId: string, terminalId: string, onError: (message: string) => void, sent: ReturnType<typeof roomSent>): LeadReceipts {
  const withdraw = useWithdraw(projectId, terminalId, onError);
  const leadRows = useStable(paneKey(projectId, terminalId), useMemo(() => sent.flatMap(({ lead, messageId, deliveries, copies, said, to, seats }) =>
    lead && (deliveries.length || copies) ? [{ lead, messageId, deliveries, hasWithdraw: canWithdraw(), marks: copies && { copies, said, to, seats } }] : []), [sent]));
  return useMemo(() => new Map(leadRows.map(({ lead, messageId, deliveries, hasWithdraw, marks }) => [lead, Object.assign([...deliveries],
    { withLead: { onWithdraw: hasWithdraw ? (delivery: DeliveryNote) => withdraw(messageId, delivery) : undefined,
      ...(marks && { shown: (text: string) => leadShown(text, marks, t) }) } })] as const)), [leadRows, withdraw]);
}

// What a view takes from the room as it changes, given once for each change; what it returns gives it at once (BeforePaint).
// Nothing until there is something, so a view the room has nothing for is not drawn again for it.
function useHanded<T>(value: T, some: boolean, hand: ((value: T) => void) | undefined, paused: boolean) {
  const handed = useRef<{ sent: boolean; last?: T; hand?: (value: T) => void }>({ sent: false });
  const give = () => {
    if (paused || !hand || !some && !handed.current.sent) return;
    if (handed.current.sent && Object.is(handed.current.last, value) && Object.is(handed.current.hand, hand)) return;
    handed.current = { sent: true, last: value, hand };
    hand(value);
  };
  useEffect(give, [value, some, hand, paused]);
  return give;
}
// Runs in the commit it is drawn in: handed over after the paint instead, the room would be gone from the conversation that just opened for a frame or more.
function BeforePaint({ run, children }: { run: () => void; children?: ReactNode }) {
  useLayoutEffect(run);
  return children;
}

// The views load the room apart (as they load its history), so a new session never waits for it: this draws nothing but the open roundtable and hands them the items to show and
// the receipts the lead's bubbles draw. What main says of the owner's messages is nothing else to show: the send records and the bubbles hear it as it comes
// (useRoomLive.ts).
export function RoomLiveSource({ projectId, terminalId, onError, onInserts, onReceipts, resend, paused = false }: Props & { resend?: Resend; paused?: boolean;
  onInserts: (inserts: readonly FeedInsert[]) => void; onReceipts?: (receipts: LeadReceipts) => void }) {
  const sent = useRoomSent(projectId, terminalId, paused);
  const { inserts, items } = useBuiltInserts(projectId, terminalId, onError, sent, resend, paused);
  const receipts = useLeadReceipts(projectId, terminalId, onError, sent);
  const giveInserts = useHanded(inserts, inserts.length > 0, onInserts, paused), giveReceipts = useHanded(receipts, receipts.size > 0, onReceipts, paused);
  return <BeforePaint run={() => { giveInserts(); giveReceipts(); }}>
    <RoundtableHost projectId={projectId} terminalId={terminalId} items={items} parts={ROUNDTABLE} onError={onError} /></BeforePaint>;
}
