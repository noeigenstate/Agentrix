// The room's live items drawn in the current conversation, between its turns by time (ConversationFeed's `inserts`): the lead's dispatch as a group chat
// message "@角色 任务标题", the role's answer in its own name with its state (a click opens its split), its question with the way to answer it (its split,
// where a role waiting on the owner is answered), its handback whole with the counts, its answer to the owner under the quote of what it answers, the owner's words to a role, and the roles' talk
// folded to one line. A small card shows only the newest item in progress (room-live.css). Nothing here notifies, expands a project or writes to a terminal.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { At, CaretDown, CaretUp, ChatsCircle, Robot } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import type { RoomAgentSpeaker } from '../../shared/room-types';
import { t } from '../../shared/i18n';
import { elapsedClock } from '../../shared/elapsed-clock';
import { modelName } from '../../shared/model-name.ts';
import { roleName } from '../../shared/role-steps.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { useNow } from '../../shared/useNow';
import { useTeam } from '../../shared/useSeatNames.ts';
import { openSplit } from '../agents/subagent-splits';
import { AssistantReply, Message, type FeedInsert } from '../reading/ConversationFeed';
import { AgentMark, FileCards, Markdown, ReplyQuote, replyFiles, RoomTo, roomSent, TimelineStep, UserMessage, watchRoomSent, withRoomSent } from '../reading/feed-parts';
import { withoutSent, type LiveBlock, type LiveItem, type RunItem, type RunState, type SayItem, type TalkItem } from './room-live';
import { historyShown, subscribeShown } from './room-shown';
import { useRoomLive } from './useRoomLive';
import './room-live.css';

type Dispatch = Extract<LiveBlock, { kind: 'dispatch' }>;
type Team = ReturnType<typeof useTeam>;
type Props = { projectId: string; terminalId: string; onError: (message: string) => void };

const STATES: Record<RunState, string> = { running: '运行中', waiting: '等回答', done: '已交回', failed: '失败', stopped: '已停止' };
const IN_PROGRESS = new Set<RunState>(['running', 'waiting']);
// A role's own split is where its whole work and its waiting question are: the Agent tab opens the same one.
const openRun = (terminalId: string, runId: string) => openSplit(terminalId, `dispatch:${runId}`);
const verified = (speaker: RoomAgentSpeaker | null) => speaker?.modelVerified && speaker.model ? speaker.model : null;
const nameOf = (team: Team, seat: string | null | undefined, speaker?: RoomAgentSpeaker | null) =>
  roleName(team.names, seat ?? speaker?.seatId ?? undefined, t) ?? speaker?.seatName ?? seat ?? t('角色');
const markOf = (speaker: RoomAgentSpeaker | null, fallback: ReactNode) => speaker?.agent ? <AgentMark agent={speaker.agent} model={verified(speaker)} /> : fallback;
const Dot = () => <i className="room-dot" aria-hidden="true">·</i>;

// The role's state, in its own name: "运行中 0:42 · 可写"; a run in progress counts from its start, one that ended says how long it took. A click opens its split.
export function RunStatus({ block, now, others, terminalId }: { block: Dispatch; now: number; others: number; terminalId: string }) {
  const going = IN_PROGRESS.has(block.state), until = going ? now : block.endedAt;
  const clock = until != null && Number.isFinite(block.startedAt) ? elapsedClock(until - block.startedAt) : '';
  const state = [t(STATES[block.state]), clock].filter(Boolean).join(' ');
  return <button type="button" className="room-dispatch" title={`${block.title}\n${t('打开分屏')}`} onClick={() => openRun(terminalId, block.runId)}>
    <span className={`room-dispatch-state is-${block.state}`}>{state}</span>
    <span className="room-tag">{t(block.readOnly ? '只读' : '可写')}</span>
    {others > 0 && <small className="room-dispatch-more">{t('另有 {count} 个进行中', { count: others })}</small>}
  </button>;
}
// A run in progress ticks every second; only it holds a clock.
function TickingStatus(props: Omit<Parameters<typeof RunStatus>[0], 'now'>) {
  return <RunStatus {...props} now={useNow(Date.now)} />;
}
function RunClock({ item, terminalId }: { item: RunItem; terminalId: string }) {
  if (!item.dispatch) return null;
  const props = { block: item.dispatch, others: item.others, terminalId };
  return IN_PROGRESS.has(item.dispatch.state) ? <TickingStatus {...props} /> : <RunStatus {...props} now={item.dispatch.endedAt ?? 0} />;
}
// What the role says under its state when it has no question or handback to show: it took the task, or how the run ended.
const ENDED: Partial<Record<RunState, string>> = { running: '收到，开始处理。', done: '已完成。', failed: '执行失败。', stopped: '已停止。' };

// A role's question, report and talk are its words in the conversation: each is quoted in its name the way a reply is (Message).
function Question({ item, name, terminalId, onError }: { item: RunItem; name: string } & Omit<Props, 'projectId'>) {
  const { block: { text, awaiting }, mentionsOwner } = item.question!;
  return <div className={`room-question is-${awaiting}`} role="note">
    <Message id={`${item.key}:question`} className="room-question-body" text={text} who={name} onError={onError}><Markdown text={text} ownerAsk={mentionsOwner} /></Message>
    {awaiting === 'owner' ? <button type="button" className="button small" onClick={() => openRun(terminalId, item.runId)}>{t('去回答')}</button>
      : <span className="room-question-wait">{t('等总指挥回答')}</span>}
  </div>;
}

// A handback (Markdown) is shown whole (the summary is main's opening of the answer, 600 characters at most); its whole work is in its split,
// opened from the role's state above it. The pictures, pages and videos it names show as cards under the summary, so a role's picture is seen
// without opening a link.
function Handback({ item, name, projectId, onError }: { item: RunItem; name: string } & Omit<Props, 'terminalId'>) {
  const { summary, changedFiles, checks, needsDecision } = item.handback!.block, named = useMemo(() => replyFiles(summary), [summary]);
  return <div className="room-handback">
    {summary && <Message id={`${item.key}:handback`} className="room-handback-summary" text={summary} who={name} onError={onError}>
      <Markdown text={summary} ownerAsk={item.handback!.mentionsOwner} /></Message>}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet />}
    <p className="room-handback-facts">{t('改动 {files} 个文件', { files: changedFiles })}<Dot />
      <span className={checks.failed ? 'has-failed' : undefined}>{t('检查通过 {passed} 失败 {failed}', checks)}</span>
      {needsDecision > 0 && <><Dot />{t('{count} 件事待总指挥决定', { count: needsDecision })}</>}</p>
  </div>;
}

// The lead's message that sends the role: "@后端 任务标题", in the lead's name, as a group chat reads.
function Order({ item, name, team }: { item: RunItem; name: string; team: Team }) {
  const lead = item.lead, model = verified(lead), dispatch = item.dispatch!;
  return <TimelineStep at={dispatch.startedAt} kind="agent" agent={lead?.agent} who={lead ? nameOf(team, lead.seatId, lead) : t('总指挥')}
    detail={model && modelName(model)} mark={markOf(lead, <At size={16} />)}>
    <p className="room-order"><RoomTo names={[name]} /> {dispatch.title}</p>
  </TimelineStep>;
}

// A run as two messages: the lead sends the role, then the role answers in its own name with its state, then its question or handback in place.
function RunEntry({ item, projectId, terminalId, onError }: { item: RunItem } & Props) {
  const team = useTeam(projectId), name = nameOf(team, item.seat, item.speaker), state = item.dispatch?.state;
  const node = state && IN_PROGRESS.has(state) ? 'running' : state === 'failed' ? 'failed' : null, model = verified(item.speaker);
  // Taking the task shares one line with its state, the words first; how a run ended with nothing handed back goes under it.
  const words = !item.question && !item.handback && state ? ENDED[state] : undefined, taking = !!words && state === 'running';
  const said = words && <p className="room-run-said">{t(words)}</p>, clock = <RunClock item={item} terminalId={terminalId} />;
  return <>
    {item.dispatch && <Order item={item} name={name} team={team} />}
    <TimelineStep at={item.at} kind="agent" agent={item.speaker?.agent} who={name} detail={model && modelName(model)} state={node} mark={markOf(item.speaker, <Robot size={18} />)}>
      {taking ? <div className="room-run-line">{said}{clock}</div> : clock}
      {item.question ? <Question item={item} name={name} terminalId={terminalId} onError={onError} />
        : item.handback ? <Handback item={item} name={name} projectId={projectId} onError={onError} /> : !taking && said}
    </TimelineStep>
  </>;
}

// The roles' talk: "前端 问 后端 · 2 条", its questions and answers on 展开; talk that calls the owner (@主人) comes open, so its question is seen.
function TalkEntry({ item, projectId, onError }: { item: TalkItem } & Omit<Props, 'terminalId'>) {
  const team = useTeam(projectId), [open, setOpen] = useState(item.talks.some(talk => talk.mentionsOwner));
  const from = nameOf(team, item.from.seatId, item.from), to = nameOf(team, item.to.seatId, item.to);
  const words = t('{from} 问 {to} · {count} 条', { from, to, count: item.talks.length });
  return <TimelineStep at={item.at} kind="agent" mark={<ChatsCircle size={16} />} showTime={false}>
    <button type="button" className="room-talk-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span>{words}</span>{open ? <CaretUp size={12} aria-hidden="true" /> : <CaretDown size={12} aria-hidden="true" />}</button>
    {open && <ul className="room-talk-list">{item.talks.map(talk => <li key={talk.askId}>
      <div className="room-talk-line"><b>{t('问')}</b><Message id={`talk:${talk.askId}:question`} className="room-talk-said" text={talk.question} who={from} onError={onError}>
        <Markdown text={talk.question} ownerAsk={talk.mentionsOwner} /></Message></div>
      <div className="room-talk-line"><b>{t('答')}</b>{talk.answer === null ? <p className="is-quiet">{t('还没有回答')}</p>
        : <Message id={`talk:${talk.askId}:answer`} className="room-talk-said" text={talk.answer} who={to} onError={onError}><Markdown text={talk.answer} ownerAsk={talk.mentionsOwner} /></Message>}</div>
    </li>)}</ul>}
  </TimelineStep>;
}

// The owner's words to a role (its quote, then whom they went to as @marks before its words, and pictures, as a sent bubble shows them), and a role's words in the
// room: its answer to the owner under the quote of what it answers.
function SayEntry({ item, projectId, onError }: { item: SayItem; projectId: string; onError: (message: string) => void }) {
  const team = useTeam(projectId), speaker = item.speaker;
  const owner = speaker.kind === 'owner';
  if (speaker.kind !== 'agent') return <TimelineStep at={item.at} kind="user" who={t(owner ? '你' : '来源未确认的输入')} mark={owner ? <UserAvatar /> : <Robot size={18} />}>
    <div className="reading-user room-said" data-reading-entry={item.key}>
      <UserMessage text={item.text} images={item.images} imagesOmitted={item.imagesOmitted} to={item.to.map(seat => nameOf(team, seat))} />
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

export function RoomLiveItem({ item, projectId, terminalId, onError }: { item: LiveItem } & Props) {
  const current = item.kind === 'run' && item.current;
  return <div className={`room-live is-${item.kind}${current ? ' is-current' : ''}`} data-room-entry={item.key}>
    {item.kind === 'run' ? <RunEntry item={item} projectId={projectId} terminalId={terminalId} onError={onError} />
      : item.kind === 'talk' ? <TalkEntry item={item} projectId={projectId} onError={onError} /> : <SayEntry item={item} projectId={projectId} onError={onError} />}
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
  return useMemo(() => withRoomSent(withoutSent(items, sent).map(item => ({ key: item.key, at: item.at,
    keep: item.kind === 'run' && !!item.dispatch && IN_PROGRESS.has(item.dispatch.state),
    node: <RoomLiveItem item={item} projectId={projectId} terminalId={terminalId} onError={message => report.current(message)} /> })), sent, above),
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
