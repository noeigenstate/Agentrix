// The room's live items drawn in the current conversation, between its turns by time (ConversationFeed's `inserts`): a role at work as one light line
// with its phase and clock under the role's name (the lead's own words say it sent the role), its question with the way to answer it, a run that ended as
// the role's own message (its name opens the member window on that run), its answer to the owner under the quote of what it answers, the owner's words
// to a role. The roles' talk among themselves is in their member windows (RoomTalk.tsx); only its words that call the owner (@主人) are said here, as the
// role's own message. A small card shows only the newest item in progress (room-live.css). Nothing here notifies, expands a project or writes to a terminal.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { Robot } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import type { RoomAgentSpeaker } from '../../shared/room-types';
import type { Phase } from '../../shared/types';
import { t } from '../../shared/i18n';
import { elapsedClock } from '../../shared/elapsed-clock';
import { modelName } from '../../shared/model-name.ts';
import { roleName } from '../../shared/role-steps.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { useNow } from '../../shared/useNow';
import { useTeam } from '../../shared/useSeatNames.ts';
import { AssistantReply, Message, type FeedInsert } from '../reading/ConversationFeed';
import { AgentMark, DeliveryNotes, FileCards, Markdown, ReplyQuote, replyFiles, RoomTo, roomSent, TimelineStep, UserMessage, watchRoomSent, withRoomSent } from '../reading/feed-parts';
import { withoutSent, type LiveBlock, type LiveItem, type RunItem, type RunState, type SayItem } from './room-live';
import { nameOf } from './RoomTalk';
import { historyShown, subscribeShown } from './room-shown';
import { useRoomLive } from './useRoomLive';
import './room-live.css';

type Dispatch = Extract<LiveBlock, { kind: 'dispatch' }>;
type Team = ReturnType<typeof useTeam>;
type Props = { projectId: string; terminalId: string; onError: (message: string) => void };

const IN_PROGRESS = new Set<RunState>(['running', 'waiting']);
// The words of the eight phases a run goes through (electron/features/run-steps/run-steps.mjs); the member window uses the same words.
const PHASES: Record<Phase, string> = { learn: '了解情况', research: '查资料', edit: '改文件', command: '运行命令', check: '跑检查', look: '看界面', ask: '等你确认', report: '写汇报' };
const verified = (speaker: RoomAgentSpeaker | null) => speaker?.modelVerified && speaker.model ? speaker.model : null;
// The lead by its seat's name in the team (总指挥 / Orchestrator), as the history's switch line names it.
const leadOf = (team: Team) => roleName(team.names, team.lead ?? undefined, t) ?? t('总指挥');
const markOf =(speaker: RoomAgentSpeaker | null, fallback: ReactNode) => speaker?.agent ? <AgentMark agent={speaker.agent} model={verified(speaker)} /> : fallback;
const Dot = () => <i className="room-dot" aria-hidden="true">·</i>;

// The member window (src/features/agents, which listens for this event) opens on one run of a role; its focus goes back to the button that opened it.
const MEMBER_WINDOW_EVENT = 'agentrix:member-window';
const openMember = (projectId: string, item: RunItem) => (event: MouseEvent<HTMLElement>) => window.dispatchEvent(new CustomEvent(MEMBER_WINDOW_EVENT,
  { detail: { projectId, seat: item.seat, runId: item.runId, trigger: event.currentTarget } }));

// The phase main last pushed for this one run (run-steps:changed), from the next push on; a push for another run changes nothing here.
function useRunPhase(runId: string) {
  const [phase, setPhase] = useState<Phase | null>(null);
  useEffect(() => window.agentrix.onRunSteps(change => { if (change.runId === runId) setPhase(change.current); }), [runId]);
  return phase;
}

// A role at work as one light line: "正在处理 任务标题 · 跑检查 0:42", or "等你确认 任务标题" while it waits on the owner. Only this line holds the
// clock (while running) and listens for its run's steps, so a second's tick or a new step redraws it and nothing else of the conversation. A click
// opens the member window on this run.
function RunLine({ item, dispatch, projectId }: { item: RunItem; dispatch: Dispatch; projectId: string }) {
  const running = dispatch.state === 'running', now = useNow(Date.now, running), phase = useRunPhase(item.runId);
  return <button type="button" className="room-run-line" title={t('查看进度')} onClick={openMember(projectId, item)}>
    <i className={`room-run-dot is-${dispatch.state}`} aria-hidden="true" />
    <span className="room-run-what"><span className="room-run-state">{t(running ? '正在处理' : '等你确认')}</span> {dispatch.title}
      {running && phase && <><Dot /><span className="room-run-phase">{t(PHASES[phase])}</span></>}
      {item.others > 0 && <><Dot />{t('另有 {count} 个进行中', { count: item.others })}</>}</span>
    {running && Number.isFinite(dispatch.startedAt) && <time className="room-run-clock">{elapsedClock(now - dispatch.startedAt)}</time>}
  </button>;
}

// What the role says when a run ended with nothing handed back (a stopped run is a change of task: StopNote).
const ENDED: Partial<Record<RunState, string>> = { done: '已完成。', failed: '执行失败。' };

// A run stopped midway is a change of task, said as the conversation's own note (as a routing notice is), never as the role's report: whose task stopped,
// by whom when main proved it, after how long, the files it left in the working tree when there are any, and the task that carries it on when main
// proved one. Nothing is guessed: with no proof the note names no one who stopped it and no task after it.
function StopNote({ stop, name, lead }: { stop: Extract<LiveBlock, { kind: 'run-stop' }>; name: string; lead: string }) {
  const who = stop.by === 'lead' ? lead : stop.by === 'owner' ? t('你') : null, task = { role: name, title: stop.title };
  const facts = [who ? t('{role}的任务「{title}」被{who}中途停止', { ...task, who }) : t('{role}的任务「{title}」中途停止', task)];
  if (stop.endedAt != null && Number.isFinite(stop.startedAt)) facts.push(t('已用时 {span}', { span: elapsedClock(stop.endedAt - stop.startedAt) }));
  if (stop.changedFiles > 0) facts.push(t('改动了 {files} 个文件，仍留在工作区', { files: stop.changedFiles }));
  if (stop.next) facts.push(t('改为：{title}', { title: stop.next.title }));
  return <p className="reading-status reading-routing-notice room-stop" role="note">{facts.join(' · ')}</p>;
}

// A role's question and report are its words in the conversation: each is quoted in its name the way a reply is (Message). The owner answers a
// role waiting on it in the member window, where the wait and the role's terminal are.
function Question({ item, name, projectId, onError }: { item: RunItem; name: string } & Omit<Props, 'terminalId'>) {
  const { block: { text, awaiting }, mentionsOwner } = item.question!;
  return <div className={`room-question is-${awaiting}`} role="note">
    <Message id={`${item.key}:question`} className="room-question-body" text={text} who={name} onError={onError}><Markdown text={text} ownerAsk={mentionsOwner} /></Message>
    {awaiting === 'owner' ? <button type="button" className="button small" onClick={openMember(projectId, item)}>{t('去确认')}</button>
      : <span className="room-question-wait">{t('等总指挥回答')}</span>}
  </div>;
}

// The checks a role handed back: the passed ones green and, only when there are any, the failed ones red.
function Checks({ passed, failed }: { passed: number; failed: number }) {
  return <span className="room-checks"><span className="room-checks-passed">{t('检查通过 {passed}', { passed })}</span>
    {failed > 0 && <>{t('、')}<span className="room-checks-failed">{t('失败 {failed}', { failed })}</span></>}</span>;
}

// The quiet line under a role's message: the counts it handed back and how long the run took.
function Facts({ item }: { item: RunItem }) {
  const back = item.handback?.block, dispatch = item.dispatch, facts: ReactNode[] = [];
  if (back) {
    facts.push(t('改动 {files} 个文件', { files: back.changedFiles }), <Checks {...back.checks} />);
    if (back.needsDecision > 0) facts.push(t('{count} 件事待总指挥决定', { count: back.needsDecision }));
  }
  if (dispatch?.endedAt != null && Number.isFinite(dispatch.startedAt)) facts.push(t('用时 {span}', { span: elapsedClock(dispatch.endedAt - dispatch.startedAt) }));
  return facts.length > 0 && <p className="room-handback-facts">{facts.map((fact, index) => <span key={index}>{index > 0 && <Dot />}{fact}</span>)}</p>;
}

// A handback goes to the lead: its words open with the lead's mark ("@总指挥"), drawn as the marks of a message to the room are. A summary whose own
// words already open with it (by the team's name or the built-in one, in either language) keeps one mark: its own is taken off the words.
const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function withoutLeadMark(summary: string, lead: string) {
  const names = [...new Set([lead, t('总指挥'), '总指挥', 'Orchestrator'])].sort((a, b) => b.length - a.length).map(escaped).join('|');
  return summary.replace(new RegExp(`^\\s*@(?:${names})(?=[\\s:：,，]|$)[\\s:：,，]*`, 'i'), '');
}

// A handback (Markdown) is shown whole (the summary is main's opening of the answer, 600 characters at most), the lead's mark hanging before it. The
// words are one box beside the mark: Markdown gives several blocks when a paragraph calls the owner, and they stack in it rather than share the mark's
// row. The pictures, pages and videos it names show as cards under the summary, so a role's picture is seen without opening a link.
function Handback({ item, name, lead, projectId, onError }: { item: RunItem; name: string; lead: string } & Omit<Props, 'terminalId'>) {
  const { summary } = item.handback!.block, named = useMemo(() => replyFiles(summary), [summary]);
  const words = useMemo(() => withoutLeadMark(summary, lead), [summary, lead]);
  return <div className="room-handback">
    {summary && <Message id={`${item.key}:handback`} className="room-handback-summary" text={words} who={name} onError={onError}>
      <div className="room-handback-to"><RoomTo names={[lead]} />
        <div className="room-handback-words"><Markdown text={words} ownerAsk={item.handback!.mentionsOwner} /></div></div></Message>}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet />}
  </div>;
}

// The head of a role's own message, drawn whole in the step's status slot so the role's name is a button: it opens the member window on this run, its
// report and its steps. Its time reads as a named step's does (the reading view's own stepTime is not shared with the room).
function RoleHead({ item, name, model, projectId }: { item: RunItem; name: string; model: string | null; projectId: string }) {
  const detail = model && modelName(model), at = item.at ? new Date(item.at) : null;
  return <>
    <button type="button" className="reading-step-label room-who" title={t('查看过程')} onClick={openMember(projectId, item)}>{name}</button>
    {detail && <span className="reading-step-model" title={detail}>{detail}</span>}
    {at && <time dateTime={at.toISOString()}>{at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
  </>;
}

// A run as one message under the role's name: its line while it works (its question under it), or its own message once the run ended, or the
// conversation's note of the change when it was stopped midway. The lead's
// sending is its own words in its conversation, so the room draws no second "@角色 任务" for it.
function RunEntry({ item, projectId, onError }: { item: RunItem } & Omit<Props, 'terminalId'>) {
  const team = useTeam(projectId), name = nameOf(team, item.seat, item.speaker), dispatch = item.dispatch, model = verified(item.speaker);
  if (item.stop) return <StopNote stop={item.stop} name={name} lead={leadOf(team)} />;
  const going = dispatch ? IN_PROGRESS.has(dispatch.state) : !item.handback, words = !item.handback && dispatch ? ENDED[dispatch.state] : undefined;
  const step = { at: item.at, kind: 'agent' as const, agent: item.speaker?.agent, mark: markOf(item.speaker, <Robot size={18} />) };
  return <>
    {going ? <TimelineStep {...step} who={name} detail={model && modelName(model)} state="running">
      {dispatch && <RunLine item={item} dispatch={dispatch} projectId={projectId} />}
      {item.question && <Question item={item} name={name} projectId={projectId} onError={onError} />}
    </TimelineStep>
      : <TimelineStep {...step} status={<RoleHead item={item} name={name} model={model} projectId={projectId} />} state={dispatch?.state === 'failed' ? 'failed' : null}>
        {item.handback ? <Handback item={item} name={name} lead={leadOf(team)} projectId={projectId} onError={onError} /> : words && <p className="room-run-said">{t(words)}</p>}
        <Facts item={item} />
      </TimelineStep>}
  </>;
}

// The owner's words to a role (its quote, then whom they went to as @marks before its words, pictures and main's receipt for each, as a sent bubble
// shows them), and a role's words in the room: its answer to the owner under the quote of what it answers.
function SayEntry({ item, projectId, onError }: { item: SayItem; projectId: string; onError: (message: string) => void }) {
  const team = useTeam(projectId), speaker = item.speaker;
  const owner = speaker.kind === 'owner';
  if (speaker.kind !== 'agent') return <TimelineStep at={item.at} kind="user" who={t(owner ? '你' : '来源未确认的输入')} mark={owner ? <UserAvatar /> : <Robot size={18} />}>
    <div className="reading-user room-said" data-reading-entry={item.key}>
      <UserMessage text={item.text} images={item.images} imagesOmitted={item.imagesOmitted} to={item.to.map(seat => nameOf(team, seat))} />
      {item.deliveries.length > 0 && <DeliveryNotes deliveries={item.deliveries.map(({ seat, ...said }) => ({ name: nameOf(team, seat), ...said }))} />}
    </div>
  </TimelineStep>;
  const name = nameOf(team, speaker.seatId, speaker), model = verified(speaker), agent: AgentProvider = speaker.agent ?? 'claude';
  const asks = item.replyTo ? [{ id: item.replyTo.entryId, text: item.replyTo.excerpt, at: item.replyTo.at ?? 0, sender: { kind: 'owner' as const }, inserted: false }] : [];
  return <TimelineStep at={item.at} kind="agent" agent={speaker.agent} who={name} detail={model && modelName(model)} mark={markOf(speaker, <Robot size={18} />)}>
    <div className="reading-turn">
      {asks.length > 0 && <ReplyQuote asks={asks} projectId={projectId} />}
      <div className="reading-turn-message"><div className="reading-turn-item-body">
        <AssistantReply entry={{ id: item.key, at: item.at ?? 0, role: 'assistant', text: item.text, ...(item.mentionsOwner ? { mentionsOwner: true } : {}) }} agent={agent} who={name} projectId={projectId} onError={onError} />
      </div></div>
    </div>
  </TimelineStep>;
}

export function RoomLiveItem({ item, projectId, onError }: { item: LiveItem } & Omit<Props, 'terminalId'>) {
  const current = item.kind === 'run' && item.current;
  return <div className={`room-live is-${item.kind}${current ? ' is-current' : ''}`} data-room-entry={item.key}>
    {item.kind === 'run' ? <RunEntry item={item} projectId={projectId} onError={onError} /> : <SayEntry item={item} projectId={projectId} onError={onError} />}
  </div>;
}

// A pane's live items as the conversation takes them between its turns, with the owner's messages this window sent to members as its own bubbles
// (withRoomSent); the error handler is read when used, so a view's new one redraws nothing. A run in progress is kept even when it began before the
// part of the conversation shown: it is never left to the earlier pages.
export function useRoomInserts(projectId: string, terminalId: string, onError: (message: string) => void): readonly FeedInsert[] {
  const items = useRoomLive(projectId, terminalId), report = useRef(onError);
  const sent = useSyncExternalStore(watchRoomSent, () => roomSent(terminalId), () => roomSent(terminalId));
  const above = useSyncExternalStore(subscribeShown, () => historyShown(projectId, terminalId), () => historyShown(projectId, terminalId));
  report.current = onError;
  return useMemo(() => withRoomSent(withoutSent(items, sent).map(item => ({ key: item.key, at: item.at, room: true,
    keep: item.kind === 'run' && !!item.dispatch && IN_PROGRESS.has(item.dispatch.state),
    // A run the lead sent goes under the lead's words that sent it, and waits while the lead still works unless it waits on the owner (placeInserts).
    ...(item.kind === 'run' && item.dispatch ? { runId: item.runId, dispatchedAt: item.dispatch.startedAt, urgent: item.question?.block.awaiting === 'owner' } : {}),
    node: <RoomLiveItem item={item} projectId={projectId} onError={message => report.current(message)} /> })), sent, above),
  [items, sent, above, projectId, terminalId]);
}

// The views load the room apart (as they load its history), so a new session never waits for it: this draws nothing and hands them the items.
export function RoomLiveSource({ projectId, terminalId, onError, onInserts }: Props & { onInserts: (inserts: readonly FeedInsert[]) => void }) {
  const inserts = useRoomInserts(projectId, terminalId, onError), handed = useRef(false);
  useEffect(() => {
    if (!inserts.length && !handed.current) return;
    handed.current = true;
    onInserts(inserts);
  }, [inserts, onInserts]);
  return null;
}
