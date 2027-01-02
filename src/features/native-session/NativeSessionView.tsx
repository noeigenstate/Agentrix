// A session that runs without a terminal: the Claude Agent SDK on the API key, or Codex's app-server. The events the main process publishes are the
// data; the view is the reading view's own: the conversation is native-entries.ts's ConversationEntry[] drawn by ConversationFeed, with the same
// scroll, working line, result card and message box. Only what a terminal session does not have is added at the end of the timeline: the requests
// waiting on the owner and the question about a run-mode change.
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type ComponentType, type KeyboardEvent, type MouseEvent,
  type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { isRoutingCommand } from '../../shared/routing-command.ts';
import { ArrowDown, CircleNotch, PaperPlaneRight, Stop, Warning } from '@phosphor-icons/react';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { currentLanguage, t } from '../../shared/i18n';
import { fullHintProps, HIDDEN_NOTE, useFittingHint } from '../../shared/useFittingHint';
import { nextOf, wakeAt } from '../../shared/useNow.ts';
import { actionText } from '../agents/action-text';
import { roleOf, roleRuns } from '../../shared/role-steps.ts';
import { dictateInto, useVoice, voiceBoxChanged } from '../voice/voice-input';
import { VoiceButton } from '../voice/VoiceButton';
import { VoiceUndoBar } from '../voice/VoiceUndoBar';
import { ConversationDecorations, ConversationFeed, RoleStepLabel, latestModel, useLeadSpeaker, type FeedInsert } from '../reading/ConversationFeed';
import { blocks, commandList, composerAria, isCommandDraft, latestResult, leadMarked, markedWords, memberLabel, MentionPalette, missedWords, MentionTargets,
  asksLast, OwnerDecisionLine,
  ownWords, PendingPromptEntries, QuoteChip, quoteExcerpt,
  ResultActions, ResultChecks, ResultLead, ResultStatus, sendToRoom, splitQuote, TimelineStep, turnOpen, useCommandPalette, useComposerHistory, useMentions,
  useStickToBottom, useVisibleTail, withQuote, WorkingLine, type DeliveryNote, type MentionTarget, type PendingPrompt } from '../reading/feed-parts';
import { splitNotes } from '../../shared/message-notes.ts';
import type { LeadReceipts } from '../room/RoomLive';
import { conversationIn, CONVERSATION_LEFT, copyTarget, deliveryTold, isPerson, noteWay, personOf, QuotedMessages, quoteLine, runOf, type RoomMember } from '../../shared/room-types.ts';
import { soughtMessage } from '../../shared/message-jump.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { savedWords } from '../../shared/source-sentence.ts';
import { leftToColumn } from '../../shared/column-focus.ts';
import type { ConversationEntry, OwnerDecision, ResourceWait } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import { boxFocused } from './composer-state.ts';
import { nativeBridge, warmSession, type SwitchState } from './native-bridge.ts';
import { answerSend, asDraft, blankDraft, bringBack, draftOf, draftsOf, emptyBox, firstDraft, forMain, goOnTyping, hearLead, heldSends, hideCard, holdBox, isBlank, isRecorded, isUnsure, keepCards, mayHaveArrived, LEAD,
  leaveConversation, leaveTyping, loseTouch, nameTargets, needsTeam, openFirst, placeTyped, restoreDrafts, returnFirst, reviseDraft, sendOut, sendTurnsBy, setAside, standFor, takeHeld,
  takeOut, takeUnsent, typedOf, underWay, waitTurn, watchDrafts, wayOf, writeBox, type Draft, type Handoff,
  type ReturnedCard, type Sent, type TerminalDrafts } from './draft-handoff.ts';
import { heldFirstMessage, takeFirstMessage, watchFirstMessage } from '../../shared/first-message.ts';
import { hasContent, nativeEntries, nativePending, nextQueued, recipientsNow, roomMessages, runningStep, sentMessages, shellRound, wentOn, type NativePending, type Recipients,
  type SentMessage } from './native-entries.ts';
import { composerAction, isWholeCommand, shownCommands, type ListLine } from './native-composer.ts';
import { BoxWords, onlyWords } from './composer-text.ts';
import { isNotice, toldOnce } from './native-notices.ts';
import { canSend, isCutOff, isOver, isWorking, type NativeModel, type SpeedNotice } from './native-model.ts';
import { NativeCutOff } from './NativeCutOff';
import { goesOn } from '../reading/result-round.ts';
import { awaitedLead, dismissNative, endLeadMove, failureResent, loadEarlierNativeHistory, nativeShown, placeSession, resolveSwitch, useNativeEntry,
  type LeadMove, type NativeEntry, type TakenModel } from './native-store.ts';
import { BillingLink } from './native-billing-link.ts';
import { NativeRequestCard, settleClicks } from './NativeRequestCard';
import { TaskLine } from './TaskLine';
import { NativePanel } from './NativePanel';
import { NewConversationAsk } from './NewConversationAsk';
import { fastFallbackText, NativeToast } from './NativeToast';
import { useComposerActions } from './useComposerActions.ts';
import { apart, attachedWords, together } from './draft-clip.ts';
import { offerFile, readsOf } from './draft-reads.ts';
import { useAttaching } from './FileChips';
import { useNativeCommands } from './useNativeCommands.ts';
import { aboutUnsent, picturesLost, readsLost, unsentList, waitsFor, whomLost, whyUnsent, type UnsentRow, type UnsentWords } from './unsent-list.ts';
import { asksChoice, asksMode, ModeQuestion, SwitchLine, SwitchQuestion } from './SwitchNotice';
import type { Position } from '../../shared/position-panes.ts';
import { DecisionWord, requestWait, WAIT_WORDS } from '../../shared/wait-words.ts';
import { joinButton, relayBar, relayed, researcherHints, stopAsked, watchStops } from '../../shared/position-bar.ts';
import { answerTold, consoleCheck, cutOffWords, endedWords, errorWords, keptReason, knownCause, moveTarget, noticeTold, noticeWords, oneMessagePerTurn, queuedNote, reasonWords, refusalReason, refusalWords,
  keptFor, leftBehindWords, meantLead, returnedWords, switchLine, toldBy, turnFacts, turnFailed, unexplained } from './native-words';
import './native-session.css';
// The room's earlier conversations load as a chunk of their own, so the history never stands between a new session and its message box.
// Both are skipped while their props stay the same: typing in the box or the session's own news redraws neither.
// The code comes ahead, in the window's first idle moment. React's lazy suspends on its first render also with the code in, and holds back what it then shows for
// some 300 ms, in which the room the start screen showed was gone: so what is loaded is mounted itself. A view keeps the one it mounted with.
function ahead<P extends object>(read: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | null = null;
  const load = () => read().then(component => { ready = memo(component) as unknown as ComponentType<P>; return { default: ready }; });
  const Lazy = lazy(load) as unknown as ComponentType<P>;
  return { load, now: () => ready ?? Lazy };
}
const roomHistory = ahead(() => import('../room/RoomHistory').then(module => module.RoomHistory));
const roomLiveSource = ahead(() => import('../room/RoomLive').then(module => module.RoomLiveSource));
if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { for (const { load } of [roomHistory, roomLiveSource]) load().catch(() => {}); });
// So does the list of earlier conversations: it is seldom opened.
const EarlierConversations = lazy(() => import('./EarlierConversations').then(module => ({ default: module.EarlierConversations })));

const hints = () => [t('给它发消息 · Enter 发送，Shift+Enter 换行'), t('给它发消息 · Enter 发送'), t('给它发消息'), t('发消息')];
// A line and the same line cut ever shorter at an ellipsis, down to its first character, for a box that may not leave it out (useFittingHint).
const endedShort = (line: string) => [line, ...[...line].slice(1).map((_, cut, { length }) => `${[...line].slice(0, length - cut).join('').replace(/[\s，,、]+$/, '')}…`)];
const failure = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });
// A stop the owner asked for, by the round it was for, and how long it waits for main's answer before it can be asked again.
type StopAsk = { round: string; answered?: true };
const STOP_MS = 10_000;
// A press this soon after the one that ran a command is the second one of a double press.
const DOUBLE_PRESS_MS = 500;
// The slower tier each session last told, by sequence, and the differences its owner closed: kept past a view's remount, so each is told once.
const toldSpeed = new Map<string, number>(), closedNotes = new Map<string, readonly string[]>();

// The note of a session that runs other than the owner chose (native-model.ts keeps the difference while it holds). A slower tier is a note of two seconds;
// a difference that names what runs stays until the owner closes it or a report agrees, the model and thinking level ahead of the speed.
// covered: the card is hidden or something lies in the short note's place, so the note waits until it can be seen.
// left: an earlier conversation this one began without, told first.
function useRoutingNote(sessionId: string, { routingNotice: notice, speedNotice: speed }: NativeModel, covered: boolean, left: string | null) {
  const [slower, setSlower] = useState<{ sessionId: string; notice: SpeedNotice } | null>(null), [, redraw] = useState(0);
  useEffect(() => {
    if (covered || speed?.reason !== 'fast_unsupported' || toldSpeed.get(sessionId) === speed.sequence) return;
    toldSpeed.set(sessionId, speed.sequence); setSlower({ sessionId, notice: speed });
  }, [sessionId, speed, covered]);
  useEffect(() => {
    if (!slower) return;
    const timer = setTimeout(() => setSlower(null), 2000);
    return () => clearTimeout(timer);
  }, [slower]);
  const standing = [left, notice?.text, speed?.reason === 'fast_mismatch' && speed.text].filter(text => !!text) as string[];
  const closed = (closedNotes.get(sessionId) ?? []).filter(text => standing.includes(text)), text = standing.find(each => !closed.includes(each));
  // One that no longer holds is forgotten, so it is news when it comes again.
  useEffect(() => { if (closed.length) closedNotes.set(sessionId, closed); else closedNotes.delete(sessionId); }, [sessionId, standing.join('\n')]);
  // A note belongs to the session that told it: another session in this view shows none of it.
  return { short: slower?.sessionId === sessionId && slower.notice === speed ? fastFallbackText(slower.notice.fast) : null,
    standing: text ? { text: t(text), dismiss: () => { closedNotes.set(sessionId, [...closed, text]); redraw(count => count + 1); } } : null };
}

// Why a session whose process was released did not start again: an error that comes while the session rests, so it is no round's. It stands until a round
// begins or a start is tried again (retried): one that works says nothing, and one that fails says why anew.
type Heard = { turn: NativeModel['turn'] | null; rested: boolean; error: NativeModel['error']; failure: NativeModel['error'] };
function useStartFailure({ turn, session, error }: Pick<NativeModel, 'turn' | 'session' | 'error'>) {
  const committed = useRef<Heard>({ turn: null, rested: false, error: null, failure: null }), [, redraw] = useState(0);
  const last = committed.current, rested = session?.state === 'idle' && !turn.running;
  // The events read again make new objects of what was heard: only the failure already told is still one.
  const same = last.turn === turn && last.rested && rested, kept = error && last.failure?.code === error.code && last.failure.message === error.message ? error : null;
  const failure = !rested ? null : !same ? kept : error === last.error ? last.failure : error;
  useLayoutEffect(() => { committed.current = { turn, rested, error, failure }; });
  const retried = () => { if (committed.current.failure) { committed.current.failure = null; redraw(count => count + 1); } };
  return { failure, retried };
}

// What was denied without the owner: by Agentrix while the lead moved, or by the CLI itself. It is no error of the round and no start that failed.
const DENIALS: ReadonlySet<string | null> = new Set(['switch_request_denied', 'permission_denied']);
// The latest denial, told until the owner's next message (asked: the last one's id), also through a turn that begins by itself, which clears the session's error.
function useDenial(error: NativeModel['error'], asked: string | null) {
  const committed = useRef<{ heard: string | null; asked: string | null; text: string | null }>({ heard: null, asked, text: null }), last = committed.current;
  const heard = error && DENIALS.has(error.code) ? reasonWords(error.message) : null;
  const text = heard && heard !== last.heard ? heard : last.asked === asked ? last.text : null;
  useLayoutEffect(() => { committed.current = { heard, asked, text }; });
  return text;
}

// A function of one identity for the view's life that runs the newest `run`: what it is handed to never sees a new function.
function useSteady<A extends unknown[], R>(run: (...args: A) => R) {
  const latest = useRef(run);
  latest.current = run;
  return useCallback((...args: A) => latest.current(...args), []);
}

// What the conversation is drawn from, made again when its values change; while its card is hidden behind an expanded project (paused) it stays as it was
// made once hidden, and the moment the card shows again it is made anew.
function useHeld<T>(paused: boolean, make: () => T, values: readonly unknown[]): T {
  const held = useRef<{ paused: boolean; value: T } | null>(null);
  return useMemo(() => paused && held.current?.paused ? held.current.value : (held.current = { paused, value: make() }).value,
    [paused, ...values]); // eslint-disable-line react-hooks/exhaustive-deps -- the values are the caller's
}

// What the drafts hear of the messages not in the conversation: main's word on the lead's message of a send of this window, and the refused messages
// of other windows, which the conversation shows as cards.
const leadWord = (model: NativeModel, pending: NativePending) => (id: string) => toldBy(model.receipts[id]) ?? (pending.lost.has(id) ? 'refused' : null);
const leadWhy = (model: NativeModel) => (id: string) => keptReason(model.reasons[id]);
const cardOf = ({ missing }: NativePending, { id, text, images }: PendingPrompt): ReturnedCard => ({ clientMessageId: id, text, images, ...(missing.has(id) && { missing: missing.get(id) }) });
const cardsOf = (terminalId: string, pending: NativePending) => pending.prompts.filter(({ id }) => pending.lost.has(id) && !isRecorded(terminalId, id)).map(prompt => cardOf(pending, prompt));

// The lead's messages that went to members as well, each with the members' receipts on its bubble, by the id this window sent it under.
// A message whose receipts are the same is the same object again, so a streamed piece of the answer draws no such bubble anew.
const NO_RECEIPTS: LeadReceipts = new Map(), withReceipt = new WeakMap<ConversationEntry, ConversationEntry & { deliveries: unknown }>();
function withMembers(model: NativeModel, entries: ConversationEntry[], receipts: LeadReceipts): ConversationEntry[] {
  if (!receipts.size) return entries;
  return entries.map(entry => {
    const id = entry.role === 'user' ? model.items[entry.id]?.content.clientMessageId : undefined, deliveries = typeof id === 'string' ? receipts.get(id) : undefined;
    if (!deliveries) return entry;
    const held = withReceipt.get(entry);
    if (held?.deliveries === deliveries) return held;
    const made = { ...entry, ...deliveries.withLead?.shown?.(entry.text ?? ''), deliveries };
    withReceipt.set(entry, made);
    return made;
  });
}

// The lead's bubbles by the id this app gave each message and by their own, which is their program's (Codex names a message itself). One its program gives back
// without our id has its own alone.
function bubbleIds(model: NativeModel, entries: readonly ConversationEntry[]) {
  return new Map(entries.filter(({ role }) => role === 'user').flatMap(({ id }) => {
    const sent = model.items[id]?.content.clientMessageId;
    return [[id, id], ...(typeof sent === 'string' ? [[sent, id]] : [])] as Array<[string, string]>;
  }));
}
// The room names a message by its id alone or after its segment.
const messageOf = (entryId: string) => entryId.slice(entryId.lastIndexOf(':') + 1);

// The owner's last message, by the id it was sent under, the same before and after the runtime echoes it.
function lastAsked(model: NativeModel, entries: readonly ConversationEntry[], { prompts }: NativePending) {
  if (prompts.length) return prompts[prompts.length - 1].id;
  let at = entries.length - 1;
  while (at >= 0 && entries[at].role !== 'user') at--;
  const id = at < 0 ? null : entries[at].id, sent = id && model.items[id]?.content.clientMessageId;
  return typeof sent === 'string' && sent ? sent : id;
}

// The agent's replies to the owner's last message, read back from the end of the conversation to it.
function repliesToLast(entries: readonly ConversationEntry[]) {
  const replies: (string | undefined)[] = [];
  for (let at = entries.length - 1; at >= 0 && entries[at].role !== 'user'; at--) if (entries[at].role === 'assistant') replies.unshift(entries[at].text);
  return replies;
}

// The requests that came while the session was shown, from the last commit's: those it was restored or opened with are only learned, and so are all
// while its card is hidden (quiet), so a card shown again plays no request's entrance a second time.
type Requests = { known: ReadonlySet<string>; fresh: ReadonlySet<string> };
function useNewRequests(ids: readonly string[], quiet: boolean) {
  const committed = useRef<Requests | null>(null), key = ids.join('\n');
  const next = useMemo((): Requests => {
    const last = committed.current;
    if (quiet || !last) return { known: new Set(ids), fresh: new Set() };
    return { known: new Set([...last.known, ...ids]), fresh: new Set([...last.fresh, ...ids.filter(id => !last.known.has(id))]) };
  }, [key, quiet]); // eslint-disable-line react-hooks/exhaustive-deps -- the ids by value
  useLayoutEffect(() => { committed.current = next; }, [next]);
  return next.fresh;
}

// The earlier rounds that failed before any reply, each at the message it left unanswered, so a newer round takes neither the reason nor the retry with it.
// The newest turn's own failure is told at the conversation's end, and one main went on from by itself (继续) is the round's that went on.
type Result = NonNullable<ReturnType<typeof latestResult>>;
type FailedRound = { turnId: string; at: number | null; result: Result; resent: boolean };
function failedRounds({ failures = [], items, turn }: TakenModel, entries: readonly ConversationEntry[], agent: string): FailedRound[] {
  return (turn.status === 'failed' ? failures.slice(0, -1) : failures).flatMap(({ turnId, said, resent = false }) => {
    const end = entries.reduce((last, { id }, index) => items[id]?.turnId === turnId ? index : last, -1), next = entries.slice(end + 1).find(({ role }) => role === 'user');
    if (end < 0 || next?.internal && goesOn(next.text)) return [];
    const round = entries.slice(0, end + 1).filter(entry => !isNotice(entry));
    const result = latestResult(round, { idle: true, interrupted: false, failure: endedWords(said, agent) ?? turnFailed(agent) });
    return result?.unanswered ? [{ turnId, at: entries[end].at, result, resent }] : [];
  });
}

// Everything the conversation and the lines at its end are drawn from; the handlers are steady (useSteady).
type ConversationView = {
  terminalId: string; projectId: string; sessionId: string; kind: AgentProvider; transport: string; model: NativeModel; entries: ConversationEntry[];
  // The model of the turns before the first that names its own (a reopened conversation's history names none).
  firstModel: string | null;
  // The entries grouped once, for the window over them and the feed alike.
  grouped: ReturnType<typeof blocks>; pending: NativePending; change: SwitchState | null; decision: OwnerDecision | null; roleAwaiting: boolean; speaker: ReturnType<typeof useLeadSpeaker>;
  // open: a message can go; writable: the draft can be changed, also while a switch takes no message; locked: a switch is under way, so the old session's
  // requests wait unanswered (main settles them as it stops that session).
  open: boolean; writable: boolean; locked: boolean; working: boolean; stopping: boolean; waiting: boolean;
  settled: boolean; result: Result | null; unanswered: Result | null; failedBefore: readonly FailedRound[]; stopped: boolean; unknown: boolean;
  startLine: string | null; errorLine: string | null; denial: string | null; retrying: boolean; noticeLine: string; checkNotice: boolean; roomInserts: readonly FeedInsert[];
  // The members' receipts of the lead's messages that went to them as well (withMembers), and whether the card is hidden (its clocks wait).
  receipts: LeadReceipts; paused: boolean;
  // Whether a quote's message is there to go back to (QuotedMessages).
  leadsTo: (entryId: string) => boolean;
  // Its process waits for free memory or CPU: told on the working line, with its stop, and nothing the owner has to settle.
  waitingFor: ResourceWait | null;
  // Still replayed or restored (nothing enters with motion), and the requests that came while the session was shown (each rises in once).
  restoring: boolean; newRequests: ReadonlySet<string>;
  // The first block drawn, whether the room's history above waits, and whether the conversation has earlier blocks or pages of its own.
  // toManager: the manager's conversation, which the owner cannot write to.
  start: number; toManager: boolean; toResearcher: boolean; earlier: boolean; morePages: boolean; ready: boolean; content: RefObject<HTMLDivElement | null>;
  // Whether the owner follows the end, and how the view stops following it, under one identity.
  reader: { atEnd: () => boolean; hold: () => void };
  onError: (message: string) => void; onOpenLink: (target: string) => void; setError: (message: string | null) => void;
  quoteMessage: (who: string, words: string) => void; continueWith: (prefill?: string) => void; retry: (of: Result, turnId?: string) => void;
  whyCard: (messageId: string) => string; resendPrompt: (prompt: PendingPrompt) => void; discardPrompt: (prompt: PendingPrompt) => void; sendNow: () => void; showEarlier: () => void;
};

// The word of what waits for the owner: a request, then a message that asks; a switch to choose and a member wait to be allowed.
function waitWord({ model: { requests }, waiting, decision }: ConversationView) {
  return !requests.length && !waiting && decision ? <DecisionWord decision={decision} t={t} /> : t(WAIT_WORDS[requestWait(requests) ?? 'permission']);
}

// The conversation, with what the agent is doing, the result of the latest round and the requests waiting at its end.
function conversationOf(view: ConversationView) {
  const { terminalId, projectId, sessionId, kind, model, entries, pending, change, speaker, open, working, result, unanswered, startLine, errorLine, denial, noticeLine, waitingFor } = view;
  // What the agent is doing, written at the end of the conversation the way the reading view writes it.
  const step = runningStep(entries);
  // A role call names its role and task here as in the feed (a wait or stop names only the run, which earlier calls told).
  // The Researcher's conversation names no member: a call of one is its thinking.
  const toRole = !!step && !!roleOf(step), roleLabel = toRole && !view.toResearcher ? <RoleStepLabel tool={step} projectId={projectId} runs={roleRuns(entries.flatMap(entry => entry.tool ? [entry.tool] : []))} /> : null;
  // The working line is the round's own: a new round counts from its own start, and a long silence in it is told.
  // While something waits for the owner and no step runs, the line says so instead of thinking.
  const round = model.round, waits = model.requests.length > 0 || !!view.decision || view.roleAwaiting;
  const idleWord = waits || asksChoice(change) || asksMode(model.modeChange) ? waitWord(view) : t('正在思考');
  const status = view.waiting ? <div className="reading-status is-waiting" role="status">{waitWord(view)}</div>
    : working ? <TaskLine terminalId={terminalId} sessionId={sessionId}><WorkingLine key={round ? `${sessionId}:${round.id}:${round.startedAt}` : sessionId} agent={kind}
      startedAt={round?.startedAt} lastActivityAt={round?.lastActivityAt} sessionId={sessionId} waiting={waits || !!waitingFor} paused={view.paused} keys={!view.toManager}
      label={view.stopping ? t('正在停止') : waitingFor ? resourceWords(waitingFor, t)
        : model.compacting ? t('正在压缩上下文') : roleLabel ?? (step && !toRole ? t('正在{step}', { step: actionText(step) }) : idleWord)} /></TaskLine>
    // The way to the question, where that is further up.
    : view.decision && !asksLast(view.decision, view.grouped, view.roomInserts) ? <OwnerDecisionLine projectId={projectId} decision={view.decision} /> : null;
  const resultStatus = result && <ResultStatus result={result} taskTitle={undefined} />;
  // An answer has its round's checks behind its tags; a round that closed on none lists them here.
  // A round a "!" line drove has no message to send again, so it offers no retry (nor any other action under it).
  const actionsOf = (of: Result, turnId?: string) =>
    <ResultActions result={of} projectId={projectId} canSend={open} writes={!view.toManager} onContinue={view.continueWith} onRetry={() => view.retry(of, turnId)} onError={view.setError} />;
  // A Researcher whose CLI cannot run fails at its first message: one that has never answered offers the way back to one lead there.
  const join = view.toResearcher && unanswered && !entries.some(({ role, notice }) => role === 'assistant' && !notice) && joinButton(t, projectId, view.onError);
  const resultActions = result && !shellRound(entries) && <>{result.kind === 'code' && !result.answered && <ResultChecks result={result} />}{actionsOf(result)}</>;
  // A notice is a line of its own after the turn, so the working line under it is drawn after it too. So is the wait of a session that wakes with no message:
  // the round before it stays ended.
  const wakes = !!waitingFor && view.settled, last = entries.at(-1);
  // While the message that opened the round is not in the conversation yet, no turn there is the round's: the line stands under that message from the start.
  const statusInTurn = !wakes && turnOpen(entries) && !last?.notice && pending.prompts.every(({ id }) => pending.queued.has(id) && id !== model.opener);
  // The messages not in the conversation yet go after its last turn, among the room's items there by the time they were sent; the tail stays last.
  const failures = view.failedBefore.map(({ turnId, at, result: of, resent }) => ({ key: `failed:${turnId}`, at,
    node: <div className="native-tail"><p className="form-error">{of.failure}</p>{!resent && actionsOf(of, turnId)}</div> }));
  const inserts = [...view.roomInserts, ...failures, ...pending.prompts.map(message => ({ key: `pending:${message.id}`, at: message.at, keep: true, pending: true, text: message.text,
    node: <PendingPromptEntries prompts={[message]} receipts={prompt => view.receipts.get(prompt.id)}
    queued={prompt => pending.queued.has(prompt.id)} undelivered={prompt => pending.lost.has(prompt.id)} missing={prompt => pending.missing.get(prompt.id)} resendBlocked={!open || !hasContent(message)} onResend={view.resendPrompt} onDiscard={view.discardPrompt}
    projectId={projectId} onError={view.onError}
    queuedNote={queuedNote(view.transport)}
    unconfirmedNote={pending.lost.has(message.id) ? t('未送达：{reason}', { reason: view.whyCard(message.id) }) : undefined}
    lead={speaker.lead} members={speaker.members} onSendNow={view.sendNow}
    sendNow={prompt => oneMessagePerTurn(view.transport) && working && !waitingFor && open && prompt.id === nextQueued(pending)} /> }))];
  const asked = model.requests.length > 0 || asksChoice(change) || asksMode(model.modeChange);
  const tail = switchLine(change) || errorLine || denial || startLine || noticeLine || view.checkNotice || unanswered || asked;
  // Where the room already shows something the line stands under it, in the space at the end (room-live.css): over it, it pushed the room down and let it go again.
  const under = view.roomInserts.length > 0, openingLine = view.restoring && !entries.length && !pending.prompts.length
    && <p className="reading-status is-opening" role="status"><CircleNotch size={14} className="loading-spinner" />{t('正在打开对话…')}</p>;
  const afterFeed = <>
    {under && openingLine}
    {status && !statusInTurn && <TimelineStep at={pending.prompts.at(-1)?.at ?? last?.at} kind="agent" who={speaker.name} detail={speaker.detail}
      state={working ? 'running' : null} agent={kind} mark={speaker.mark}>{status}</TimelineStep>}
    {tail && <div className="native-tail">
      <SwitchLine state={change} />
      {errorLine && (view.stopped || view.unknown ? <p className="reading-status" role="status">{errorLine}</p>
        : <p className="form-error" role="alert">{errorLine}{view.retrying ? ` · ${t('正在重试')}` : ''}</p>)}
      {denial && <p className="reading-status" role="status">{denial}</p>}
      {startLine && <p className="form-error" role="alert">{startLine}</p>}
      {noticeLine && <p className="reading-status native-limit" role="status"><Warning size={16} weight="fill" aria-hidden="true" />{noticeLine}</p>}
      {view.checkNotice && <BillingLink projectId={projectId} />}
      {unanswered && actionsOf(unanswered)}
      {join}
      {model.requests.map(request => <div key={request.id} className="native-request-slot" inert={view.locked} data-enter={view.newRequests.has(request.id) ? 'card' : undefined}>
        <NativeRequestCard request={request} terminalId={terminalId} sessionId={sessionId} who={speaker.name} mark={speaker.mark} /></div>)}
      <SwitchQuestion terminalId={terminalId} sessionId={sessionId} state={change} />
      <ModeQuestion terminalId={terminalId} sessionId={sessionId} state={model.modeChange} />
    </div>}
  </>;
  const pages = model.history;
  return <ConversationDecorations.Provider value={{ start: view.start, hasEarlier: view.earlier, restoring: view.restoring,
    status: statusInTurn ? status : null, running: working && !wakes, anchor: result?.anchor, ended: resultStatus,
    unfinished: view.stopped || view.unknown || result?.kind === 'failed',
    stopped: result?.kind === 'failed' && !result.failure, reader: view.reader, asks: result?.asks, beforeResult: result && <ResultLead result={result} />, afterResult: resultActions,
    quote: { disabled: view.writable ? null : view.toManager ? relayed(t) : t('输入框暂时不可用，等它可用后再引用'), pick: view.quoteMessage },
    frame: { ref: view.content, style: { visibility: entries.length && !view.ready ? 'hidden' : undefined }, before: <>
      {view.morePages && <button type="button" className="text-button reading-earlier" disabled={pages.loading} onClick={view.showEarlier}>{t('显示更早的对话')}</button>}
      {pages.error && <p role="status">{pages.error}</p>}
      {!under && openingLine}</> } }}>
    <QuotedMessages.Provider value={view.leadsTo}><ConversationFeed entries={entries} grouped={view.grouped} agent={kind} projectId={projectId} terminalId={terminalId}
      live={!view.settled} model={view.firstModel} inserts={inserts} onError={view.onError}
      onOpenLink={view.onOpenLink} paused={view.paused}>{afterFeed}</ConversationFeed></QuotedMessages.Provider>
  </ConversationDecorations.Provider>;
}

// A draft's words as a message carries them, under its quote, and a message's words with its quote apart, its notes still under them: one of the owner's names who said it, and a "> " line that names nobody is words they wrote.
const quoted = ({ quote, text }: Pick<Draft, 'quote' | 'text'>) => withQuote(quote?.excerpt, text, quote?.who);
function unquoted(message: string) {
  const { quote, who, rest } = splitQuote(message);
  return quote !== null && who ? { text: rest, quote: { who, excerpt: quote } } : { text: message, quote: null };
}
// What the lead gets of a draft: its words under its quote, with the marks the box showed where the lead is marked, and its pictures, video and files.
function leadMessage(draft: Draft) {
  const { quote, targets } = draft, lead = targets.filter(target => target.lead), marks = lead.length ? [...lead, ...targets.filter(target => !target.lead)] : [];
  return together(draft, quoted({ quote, text: leadMarked(marks.map(({ name }) => name), draft.text.trim()) }));
}
// What the page before sent and main has said nothing of (underWay), as the view had it. Main's word takes it away as it does any other: in the conversation once it is there,
// and hidden once it is a draft again. One whose receipt is here already is in the conversation, or soon a draft, and is not drawn.
const sentBeforeReload = (terminalId: string, { receipts }: NativeModel) => underWay(terminalId).flatMap(({ messageId: id, at, draft }): SentMessage | [] => {
  if (toldBy(receipts[id])) return [];
  const { text, images } = leadMessage(draft), { missing } = draft;
  return { id, text, at, images: images.length ? images : undefined, ...(missing && { missing }) };
});
const TALK_WAIT_MS = 10_000;
// The owner's messages of a conversation, each as its draft had it.
const ownerSaid = (entries: readonly ConversationEntry[]) =>
  entries.flatMap(({ role, internal, at, text }) => role === 'user' && !internal && text ? [{ at, text: splitNotes(unquoted(text).text).text.trim() }] : []);

// The owner's drafts of the terminal (draft-handoff.ts) as they are now; main's copy of them is read here, before anything is drawn. unnamed: the team has to
// be read for whom one of them goes to. What is drawn is always the newest, but a key that only changes ordinary words (type) asks for no drawing here: the box shows
// it by itself (composer-text.ts).
function useDrafts(terminalId: string, handoff: Handoff) {
  const told = useRef<TerminalDrafts | null>(null), typing = useRef(false);
  const read = () => {
    const now = draftsOf(terminalId), before = told.current;
    return before && typing.current && onlyWords(before, now) ? before : told.current = now;
  };
  useSyncExternalStore(watchDrafts, read, read);
  const readBefore = () => typedOf(terminalId), typedBefore = useSyncExternalStore(watchDrafts, readBefore, readBefore);
  const drafts = draftsOf(terminalId), unnamed = needsTeam(drafts);
  const type = (text: string) => { typing.current = true; try { writeBox(terminalId, { text }); } finally { typing.current = false; } };
  useLayoutEffect(() => {
    const copy = handoff.incoming && handoff.take();
    if (copy) restoreDrafts(terminalId, copy);
  }, [handoff.incoming]);
  return { drafts, type, typedBefore, unnamed };
}

// What the owner sends while this conversation opens only to move to the lead they chose since (native-store.ts LeadMove). It waits whole among the unsent drafts as
// a pane's first message does, and goes in order from that lead's own view once that one takes messages, its access shown (openFirst). Where the move fails or none
// begins it is the owner's again with the reason, and this lead gets none of it. ended: why this session is over, left out while it is not.
// Those drafts by terminal, with when each was sent. A lead that begins without this conversation has another one in the room (CONVERSATION_LEFT), where no draft goes by
// itself any more: these were sent for that lead, so they wait for it again.
const leadDrafts = new Map<string, Map<string, number>>();
function keepLeadDrafts(event: Event) {
  const { terminalId } = (event as CustomEvent<{ terminalId: string }>).detail, sent = leadDrafts.get(terminalId);
  // Once the drafts have heard it too.
  if (sent) queueMicrotask(() => {
    const left = draftsOf(terminalId).unsent.filter(({ id, stands }) => stands === 'left' && sent.has(id));
    left.forEach(({ id }) => takeOut(terminalId, id));
    setAside(terminalId, left.map(({ stands: _, ...draft }) => ({ ...draft, waits: readsOf(draft.id), first: { at: sent.get(draft.id)!, goes: true } })));
  });
}
function useLeadWords(terminalId: string, kind: AgentProvider, move: LeadMove | undefined, change: SwitchState | null, ended?: string | null) {
  const readSent = () => heldFirstMessage(terminalId), sent = useSyncExternalStore(watchFirstMessage, readSent, readSent);
  const lead = move ? awaitedLead(move, change) : null, to = lead !== kind ? lead : null, away = !!move && move.to !== kind && lead !== kind;
  const hold = (draft: Draft, at = Date.now()) => {
    window.addEventListener(CONVERSATION_LEFT, keepLeadDrafts);
    leadDrafts.set(terminalId, new Map(leadDrafts.get(terminalId)).set(draft.id, at));
    setAside(terminalId, [{ ...draft, waits: readsOf(draft.id), kept: true, first: { at, goes: true } }]);
  };
  useLayoutEffect(() => {
    // A command is no message: it stays where it is and runs in the new lead's view.
    if (!to || !sent || composerAction(sent.text.trim(), to)) return;
    hold({ ...blankDraft(), id: sent.id, text: sent.text }, sent.at); takeFirstMessage(terminalId);
  }, [to, sent]);
  useLayoutEffect(() => {
    if (!move || to || !away && ended === undefined) return;
    const state = change ?? move.change, failed = state?.phase === 'stable' && state.outcome !== 'switched' ? state.reason : ended;
    const lead = state?.phase === 'stable' && state.outcome !== 'switched' && state.toAgent || move.to;
    giveBackFirst(terminalId, keptFor(lead, keptReason(failed) || 'lead_not_moved')); endLeadMove(terminalId);
  }, [move, to, away, ended]);
  return { to, hold };
}
function giveBackFirst(terminalId: string, reason: string) {
  leadDrafts.delete(terminalId);
  const words = takeFirstMessage(terminalId), waited = draftsOf(terminalId).unsent.filter(({ first }) => first);
  waited.forEach(({ id }) => takeOut(terminalId, id));
  setAside(terminalId, [...words ? [{ ...blankDraft(), id: words.id, text: words.text }] : [], ...waited]
    .map(({ waits: _, first: __, stands: ___, ...draft }) => ({ ...draft, kept: true, why: { ...draft.why, [LEAD]: reason } })));
}

const agentLabel = (agent: AgentProvider) => adapterOf(agent)?.manifest.label ?? agent;
// The lead's way is empty, so a draft marked for the lead alone still differs from one with no mark.
const seatsOf = ({ targets }: Draft) => JSON.stringify(targets.map(wayOf));
// A draft a mark was put on and taken back from is the message it was before again, with the send it came back from and why, as long as nothing else of it
// changed and main's word on that send still leaves it to the same ones.
function restoreSend(terminalId: string, before: Draft) {
  const now = draftOf(terminalId, before.id), { from, why } = before;
  if (!now || now.from || !from || now.text !== before.text || now.quote !== before.quote || now.images !== before.images
    || now.clip !== before.clip || now.files !== before.files || seatsOf(now) !== seatsOf(before)) return;
  if (!from.ways.every(way => ['refused', 'unknown'].includes(from.send.ways.get(way) ?? ''))) return;
  const whole = { targets: now.targets, from, why };
  reviseDraft(terminalId, before.id, () => whole);
  if (from.send.resendOf) standFor(terminalId, from.send.resendOf, from.ways.filter(way => way !== LEAD));
}

// Says when a dictation into this terminal's box begins, on its own, so the voice's news never draws the session view; one elsewhere draws nothing here.
function DictationStart({ terminalId, onStart }: { terminalId: string; onStart: () => void }) {
  const recording = useVoice(voice => voice.recording === terminalId);
  useLayoutEffect(() => { if (recording) onStart(); }, [recording]);
  return null;
}

// Gives the box of a card just opened the focus as soon as the browser has laid the project out, still before it is drawn: asked for in the commit itself, the
// focus had all of it styled and laid out once more. A key that comes first takes the box at once, so it lands there; a focus given elsewhere meanwhile stays.
export function focusLaidOut(input: RefObject<HTMLTextAreaElement | null>) {
  const box = input.current;
  if (!box || document.activeElement === box) return;
  const first = { capture: true }, stop = () => { observer.disconnect(); window.removeEventListener('keydown', focus, first); window.removeEventListener('focusin', stop, first); };
  const focus = () => { stop(); input.current?.focus(); }, observer = new ResizeObserver(focus);
  observer.observe(box); window.addEventListener('keydown', focus, first); window.addEventListener('focusin', stop, first);
  return stop;
}

// A box shut for a moment on a card already open takes the focus back at once: nothing else is laid out then. That, or a new session's box in an open
// card (null), is not the owner going to the conversation: it leaves the focus with the keys they use in the left column.
export function useBoxFocus(input: RefObject<HTMLTextAreaElement | null>, autoFocus: boolean, writable: boolean, sessionId: string) {
  const opened = useRef<boolean | null>(null);
  useEffect(() => {
    const before = opened.current;
    opened.current = autoFocus;
    if (!autoFocus || !writable || leftToColumn(before)) return;
    if (!before) return focusLaidOut(input);
    input.current?.focus();
  }, [autoFocus, sessionId, writable]);
}

// A sent message ↑ brought, whole, as a draft that is nowhere among the terminal's yet. proof: whether main's team bears its marks out, until it answered.
type Walked = { draft: Draft; proof?: Promise<boolean> };
type AsksFiles = Pick<Window['agentrix']['nativeSession'], 'goneFiles'>;
const TO_LEAD: Recipients = { targets: [] };
const marksOf = ({ targets, gone }: Recipients) => JSON.stringify([targets.map(wayOf), gone]);

type SessionProps = {
  terminalId: string; projectId: string; entry: NativeEntry; autoFocus: boolean; switchState?: SwitchState | null; handoff: Handoff;
  // The agent's message that waits on the owner's decision (@主人), from main's state of the terminal.
  decision?: OwnerDecision | null;
  // Main holds the session's process until the computer has room for it (ProjectTerminal's `waitingFor`).
  waitingFor?: ResourceWait | null;
  // One of the terminal's roles waits for the owner's confirmation (AgentCall's `awaiting`).
  roleAwaiting: boolean;
  // The project card is off screen while another project is expanded: skip reading-view refreshes and live clocks until visible again.
  paused?: boolean;
  // Which of a project's two positions talks here; none with one lead. The owner writes to the Researcher alone, who has no @ either.
  position?: Position | null;
  onError: (message: string) => void; onOpenLink: (target: string) => void;
};

// The view of a known session (exported for its tests); NativeSessionView below finds the terminal's session and shows this.
export function NativeSession({ terminalId, projectId, entry, autoFocus, switchState = null, handoff, decision = null, waitingFor = null, roleAwaiting,
  paused = false, position = null, onError, onOpenLink }: SessionProps) {
  const toManager = position === 'manager';
  const { model } = entry, over = isOver(model), identity = model.identity!, kind = identity.provider, sessionId = identity.runtimeSessionId, change = resolveSwitch(switchState, entry);
  const manifest = adapterOf(kind)!.manifest, agent = manifest.label;
  const { drafts, type, typedBefore, unnamed } = useDrafts(terminalId, handoff);
  const { box, unsent, hidden, rooms, alone } = drafts, write = (patch: Parameters<typeof writeBox>[1]) => writeBox(terminalId, patch);
  // A sent message ↑ brought is shown in place of the draft, which stays whole under it: sent, it takes only its own parts; changed, it is the draft (own).
  const [brought, drawWalked] = useState<Walked | null>(null), shown = brought?.draft ?? box, walk = useRef<Walked | null>(null);
  const walked = brought?.draft.text ?? null, { text, images: carried, quote, clip, files, targets } = shown;
  // The files of a message ↑ brought that are gone, by its draft's id: named as long as that draft is shown.
  const [leftOut, setLeftOut] = useState<{ id: string; names: string } | null>(null);
  // Any change of the shown words comes by here, also one that is undone again: a send still waiting for a member's mark was for the words before it.
  const setWalked = (value: Walked | null) => { if (newestSend.current) newestSend.current.dropped = true; walk.current = value; drawWalked(value); };
  // The words as they are at a key or a click: those typed, brought or sent since this was drawn are in them (useDrafts).
  const textNow = () => walk.current?.draft.text ?? draftsOf(terminalId).box.text, [, redraw] = useState(0);
  // A command that is taken leaves the box without its words: typed ones go, those ↑ brought go from over the draft, which stays as it is. The next Enter
  // or send button within DOUBLE_PRESS_MS of it, and each one as soon after that, is of the same row and does nothing to what is left. pressAt: when the newest press was, by its event;
  // commanded: when the one that ran the command was, and the draft it left once the command was taken. One that sent a message ↑ brought counts as well, from when
  // it went: the draft is in the box again, and nobody asked for that to go.
  const pressAt = useRef(0), commanded = useRef<{ at: number; left: Draft | null }>({ at: 0, left: null });
  const takeCommand = () => { if (walk.current === null) edit(''); else settle(); commanded.current.left = draftsOf(terminalId).box; };
  const [sent, setSent] = useState(() => sentBeforeReload(terminalId, model)), [error, setError] = useState<string | null>(null);
  // What the room's roles say, which the conversation takes between its turns by time (src/features/room).
  const [{ RoomHistory, RoomLiveSource }] = useState(() => ({ RoomHistory: roomHistory.now(), RoomLiveSource: roomLiveSource.now() }));
  const [roomInserts, setRoomInserts] = useState<readonly FeedInsert[]>([]), [receipts, setReceipts] = useState(NO_RECEIPTS);
  const input = useRef<HTMLTextAreaElement>(null), scroller = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => { if (caret.current !== null) { input.current?.setSelectionRange(caret.current, caret.current); caret.current = null; } });
  // Both providers use the same native controls; a new conversation shuts this binding's box until its replacement arrives.
  const actions = useComposerActions({ projectId, terminalId, sessionId, agent: kind, clear: takeCommand,
    restore: (words, here, reason) => {
      if (here && !walk.current && isBlank(draftsOf(terminalId).box)) edit(words); else setAside(terminalId, [{ ...blankDraft(), text: words, why: { [LEAD]: reason } }]);
    }, talked: () => drawn.current.entries.length > 0, onError: setError });
  // The session's error, but for an automatic denial, which has a line of its own (useDenial).
  const trouble = DENIALS.has(model.error?.code ?? null) ? null : model.error;
  const routingNote = useRoutingNote(sessionId, model, paused || !!actions.panel || !!actions.told, entry.leftBehind ? leftBehindWords(entry.leftBehind) : null);
  const { failure: startFailure, retried } = useStartFailure({ turn: model.turn, session: model.session, error: trouble });
  // The owner chose another lead since this conversation: it opens here only to move there, so what is sent waits for that lead (useLeadWords), never for this one.
  const leadWords = useLeadWords(terminalId, kind, entry.leadMove, change, over ? model.session?.reason ?? null : undefined);
  const locked = handoff.locked, running = canSend(model) && !locked && !actions.renewing && !actions.reopening, accepts = running && !toManager, open = accepts && !leadWords.to;
  useLayoutEffect(() => { if (open && entry.leadMove) endLeadMove(terminalId); }, [open, entry.leadMove]);
  const writable = (locked || canSend(model)) && !actions.renewing && !toManager;
  // While the session moves to another CLI a message goes to main, which holds it for the CLI and access the line at the box names (move.to).
  const move = locked && !actions.renewing && !toManager ? moveTarget(change) : null, sendable = accepts || !!move?.to, moveId = `native-move-${terminalId}`;
  const inTurn = isWorking(model) || model.compacting, working = !over && (inTurn || !!waitingFor), waiting = model.session?.state === 'waiting';
  // The lead the owner's words wait for while this conversation only opens for its move, or its silent program is being ended: the stop calls that lead's start off.
  const awaited = entry.leadMove?.about && !locked && !toManager && (over || !inTurn) ? leadWords.to : null;
  // That stop, with main's answer to it. As the session ends the pane is the owner's box again at once (terminal/LeadStart): what waited is back with why, the typing goes
  // on, and nothing starts there by itself. One that left the session open, or moving, is over.
  const [calledOff, callOff] = useState<{ lead: AgentProvider; answer: Promise<unknown> } | null>(null);
  const giveBack = (lead: AgentProvider) => giveBackFirst(terminalId, keptFor(lead, 'interrupted'));
  useLayoutEffect(() => {
    if (!calledOff) return;
    if (!over || locked) { if (open || locked) callOff(null); return; }
    giveBack(calledOff.lead); endLeadMove(terminalId);
    if (input.current?.closest('.reading-view')?.contains(document.activeElement)) input.current.focus();
    leaveEnded(calledOff.answer);
  }, [calledOff, over, open, locked]);
  // The ended view goes, and the pane is a box without a conversation. stopped: main's answer to the stop that ended it, which also holds the pane's own start.
  const leaveEnded = (stopped?: Promise<unknown>) => {
    window.dispatchEvent(new CustomEvent('agentrix:start-called-off', { detail: { terminalId, stopped } }));
    leaveConversation(terminalId, sessionId)(true); dismissNative(terminalId);
  };
  // Background work can wait for the owner after the turn has ended: it is stopped as a turn is.
  const stoppable = working || waiting || !!awaited, canStop = accepts || !!awaited;
  // The round the owner stopped, until it ends: the stop is told the moment it is asked, and can be pressed again as long as the round goes on.
  // A stop main has not answered in STOP_MS is told no more. newestStop: the only one whose answer counts; none once the work ended, so a round without a
  // number hands none on to the next.
  const roundKey = model.round?.id ?? sessionId, [stopAsk, setStopAsk] = useState<StopAsk | null>(null);
  // The manager's stop is the one of its whole work (position-bar.ts).
  const managerAsked = () => toManager && stopAsked(projectId), managerStops = useSyncExternalStore(watchStops, managerAsked, managerAsked);
  const stopping = stoppable && (managerStops || stopAsk?.round === roundKey);
  const newestStop = useRef<StopAsk | null>(null);
  useEffect(() => {
    if (!stopAsk || stopAsk.answered) return;
    const timer = setTimeout(() => setStopAsk(current => current?.answered ? current : null), STOP_MS);
    return () => clearTimeout(timer);
  }, [stopAsk]);
  useLayoutEffect(() => { if (!working) { newestStop.current = null; setStopAsk(null); } }, [working, waiting]);
  // A session that failed while its conversation is known goes back into it as one that was cut off does (NativeCutOff).
  const cutOff = isCutOff(model), broken = model.session?.state === 'failed', resumable = cutOff || broken && !!model.conversation;
  // A hidden card keeps the conversation it drew: what comes meanwhile is still heard (the drafts, receipts and notices below), and drawn once it shows.
  const entries = useHeld(paused, () => withMembers(model, nativeEntries(model, sent).filter(toldOnce(model)), receipts), [model, sent, receipts, currentLanguage()]);
  // So are the messages not in it yet, which the lead's word on the sends and main's copy of the drafts are made from: not again for each streamed piece
  // while hidden, but at once when the card shows or the drafts are handed on: a switch begins (main then takes them, refused ones among them), the session
  // is cut off (what the lead never answered is then in doubt), or the view goes (below).
  const held = paused && !locked && !cutOff, pending = useHeld(held, () => nativePending(model, sent, hidden), [model, sent, hidden]);
  const denial = useDenial(model.error, lastAsked(model, entries, pending));
  const closedHint = resumable ? t('连接已断开，重新连接后可以继续发消息') : t('会话已结束，不能再发消息');
  // A switch under way says at the box what it does (stopping the session, then where it goes).
  const shownHints = accepts || actions.reopening && writable && !locked ? position ? researcherHints(t) : hints()
    : endedShort(locked ? switchLine(change) ?? t('正在切换运行方式，稍后继续') : actions.renewing ? t('正在开始新的对话') : closedHint);
  // An open box too narrow for every hint shows none, never a word cut in two; why a shut one is shut is always there, as much of it as fits.
  const hint = useFittingHint(input, shownHints) || (accepts ? '' : shownHints[0]), hintId = `native-hint-${terminalId}`, fullHint = fullHintProps(shownHints, hint, hintId);

  // The box's helpers, the reading view's own: ↑↓ through what was sent (the replayed history included), the "/" list of the commands the session runs without
  // a terminal, and "@" for a file. Nothing opens while the box is shut. Every change of the box's words that is not the owner's walk through the
  // history goes through edit, which leaves that walk and opens the list again. What was sent is read only at the owner's ↑ or ↓, from what is drawn then.
  const drawn = useRef({ entries, pending });
  drawn.current = { entries, pending };
  // A walk through them changes the box's words as typing does: what was asked to open over the box before it is void.
  const sentBefore = () => sentMessages(drawn.current.entries, drawn.current.pending.prompts, { lead: speaker.lead, members: speaker.members, room: roomMessages(roomInserts), receipts,
    missing: drawn.current.pending.missing });
  const offered = useRef<ReturnType<typeof sentBefore>>([]);
  // Its parts come back as those of a refused message do (asDraft). Its marks are shown by the team as last told, and the team is read again: a send waits for
  // that, and goes only where they stand.
  const bring = (place: number | null) => {
    if (place === null) { setWalked(null); return; }
    const { text: value, to, whole: { images = [], missing, ...sentAs } } = offered.current[place], { quote: of, text: noted } = unquoted(sentAs.text);
    const draft: Draft = { ...asDraft({ clientMessageId: crypto.randomUUID(), text: noted, images: [...images], missing }), text: value, quote: of,
      ...(to.length ? recipientsNow(to, mentions.lastTeam()) : TO_LEAD) };
    const proof = to.length ? mentions.readTeam().then(team => {
      const current = walk.current;
      if (current?.draft.id !== draft.id) return false;
      const now = team ? recipientsNow(to, team) : draft;
      drawWalked(walk.current = { draft: { ...current.draft, targets: now.targets, gone: now.gone, nobody: now.nobody } });
      return !!team && marksOf(now) === marksOf(draft);
    }) : undefined;
    setWalked({ draft, proof });
    void leaveGone(draft);
  };
  // Its files that are gone are left out and named, once main has looked: of that message alone, still shown or changed meanwhile and now the draft.
  // A send that waits was for all of it, so it does not go.
  const leaveGone = async ({ id, files: attached }: Draft) => {
    const asked = attached.filter(({ folder }) => !folder).map(({ path }) => path), bridge = nativeBridge() as AsksFiles | null;
    const answer = asked.length ? await bridge?.goneFiles?.(terminalId, asked).catch(failure) : null;
    const gone = answer?.ok ? answer.value : [], left = (kept: Draft) => ({ files: kept.files.filter(({ path }) => !gone.includes(path)) });
    const current = walk.current, { box: inBox } = draftsOf(terminalId);
    if (!gone.length || current?.draft.id !== id && inBox.id !== id) return;
    if (current?.draft.id === id) setWalked({ ...current, draft: { ...current.draft, ...left(current.draft) } }); else write(left(inBox));
    setLeftOut({ id, names: attached.filter(({ path }) => gone.includes(path)).map(({ name }) => name).join(t('、')) });
  };
  const recall = useComposerHistory({ messages: () => (offered.current = sentBefore()).map(message => message.text), draft: text,
    setDraft: (_, place) => bring(place), input, onRecall: () => actions.forget() });
  // Model routing owns /model, /effort and /fast in a native session, so its list never offers them.
  const listed = useNativeCommands(terminalId, sessionId, open && text.startsWith('/'), model.session?.state);
  const commands: readonly ListLine[] = useMemo(() => shownCommands(listed.filter(command => !isRoutingCommand(command.name)), !!nativeBridge()?.openHistory),
    [listed, currentLanguage()]);
  const palette = useCommandPalette({ id: terminalId, commands, draft: text, blocked: !open, recalled: recall.recalled, showEmpty: false,
    whole: isCommandDraft(text) && isWholeCommand(text, kind, listed), menu: actions.menu,
    note: open && composerAction(text, kind)?.kind === 'shell' ? { name: '!', description: t('运行命令，输出会进入对话'), source: 'builtin' } : null,
    complete: command => { if (actions.menu) { actions.choose(command.name); return; } edit(`${command.name} `); input.current?.focus(); }, send: () => void send(), close: actions.close });
  const settle = () => { setWalked(null); palette.dismiss(false); recall.forget(); actions.forget(); };
  // A message brought back is the draft from the owner's first change of it on, and the draft under it waits whole among the unsent ones.
  const own = () => {
    const { current } = walk;
    if (!current) return;
    if (isBlank(current.draft)) { setAside(terminalId, [{ ...draftsOf(terminalId).box, kept: true }]); emptyBox(terminalId); }
    else { setAside(terminalId, [current.draft]); takeUnsent(terminalId, current.draft.id); }
    settle();
  };
  const revise: typeof write = patch => { own(); write(patch); }, mark = (marks: MentionTarget[]) => revise({ targets: marks });
  const edit = (value: string) => { revise({ text: value }); settle(); }, typed = (value: string) => { own(); type(value); settle(); };
  // The draft as it was before the marks main has not answered for yet.
  const unmarked = useRef<Draft | null>(null);
  const mentions = useMentions({ projectId, terminalId, draft: text, input, disabled: !writable || !!position || isCommandDraft(text), recalled: recall.recalled, edit, onError: setError, targets,
    onTargets: mark, reveal: () => toBottom(),
    holdTargets: () => {
      own();
      const draft = holdBox(terminalId), now = draftsOf(terminalId).box;
      const before = unmarked.current?.id === draft && mentions.proving(draft, now.targets) ? unmarked.current : unmarked.current = now;
      return { draft, mark: change => reviseDraft(terminalId, draft, ({ targets: marks }) => ({ targets: [...change(marks)] })), held: () => !!draftOf(terminalId, draft),
        restore: () => restoreSend(terminalId, before) };
    } });

  // New steps keep the end in view while the owner is at the end; scrolling up pauses that until they come back. A new request waits at the end of the
  // conversation, so it pulls the view down to it.
  const { stuck, unseen, toBottom, ready, holdPosition, following } = useStickToBottom(scroller, content, entries, sessionId);
  useLayoutEffect(() => scroller.current ? placeSession(terminalId, scroller.current) : undefined, [terminalId]);
  // After the scroll that follows the end, so that a reply growing above a request which stays in its place on screen does not count as a move of it.
  useLayoutEffect(() => scroller.current ? settleClicks(scroller.current) : undefined, [sessionId]);
  // The question above the message box stands outside that scroll box.
  const asking = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => asking.current ? settleClicks(asking.current) : undefined, [!!actions.membersAsk]);
  const atEnd = useSteady(() => stuck), hold = useSteady(() => holdPosition()), reader = useMemo(() => ({ atEnd, hold }), [atEnd, hold]);
  // The conversation opens on its last two screens. Reaching the top while scrolled up draws a page more of what the window holds, then main's earlier
  // pages (an older main has none: the window shows what it holds), and only then the room's history above. The feed draws the same groups, so a
  // change of a long conversation is grouped once.
  const grouped = useMemo(() => blocks(entries, true), [entries]), pages = model.history;
  const tail = useVisibleTail(grouped, sessionId, scroller, stuck, holdPosition, { hasEarlier: pages.hasEarlier && !!nativeBridge()?.historyPage,
    loading: pages.loading, loadEarlier: () => loadEarlierNativeHistory(terminalId) });
  // The room's history above waits until the session is shown (its snapshot in, no longer starting: a resume replays for a while) and the conversation
  // has no earlier pages of its own; the room's items older than what is shown wait with those pages.
  const restoring = model.lastSequence === null || model.session?.state === 'starting', earlier = restoring || tail.hasEarlier;
  // Pressed by a quote on the way to its message (ReplyQuote.tsx), it goes on to that one.
  const showEarlier = useSteady(() => {
    const ask = soughtMessage();
    if (ask) ask.answer = tail.reach(soughtAt(ask.id), ask.ended); else void tail.showEarlier();
  });
  // The words typed before the app started come into the box once the conversation is read, and not at all when it has them as sent.
  // A session is ready a moment before the conversation it goes on with is there: that is waited for, but never without end.
  useLayoutEffect(() => {
    if (!typedBefore || restoring) return;
    const messages = ownerSaid(nativeEntries(model, sent)), place = () => placeTyped(terminalId, messages);
    if (messages.length || over || !typedBefore.talked) { place(); return; }
    const timer = setTimeout(place, TALK_WAIT_MS);
    return () => clearTimeout(timer);
  }, [typedBefore, restoring, model]);
  const newRequests = useNewRequests(useMemo(() => model.requests.map(request => request.id), [model.requests]), restoring || paused);
  // Main's page that failed is asked again only by the button: the top still in view would otherwise ask, fail and ask without end.
  const pageFailed = tail.earlier === 0 && !!pages.error;
  useEffect(() => {
    const node = scroller.current, sentinel = node?.querySelector('.conversation-feed > .reading-earlier');
    if (!node || !sentinel || !tail.hasEarlier || pages.loading || pageFailed || stuck || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([seen]) => { if (seen.isIntersecting) showEarlier(); }, { root: node, rootMargin: '200px 0px 0px' });
    observer.observe(sentinel); return () => observer.disconnect();
  }, [sessionId, tail.hasEarlier, tail.earlier, pages.loading, pageFailed, stuck]);
  const asked = model.requests.length + (asksChoice(change) ? 1 : 0) + (asksMode(model.modeChange) ? 1 : 0), askedBefore = useRef(0);
  useLayoutEffect(() => { if (asked > askedBefore.current) toBottom(); askedBefore.current = asked; }, [asked]);
  // Typing goes on where it was in the box this one takes the place of: another session's, or the one of the pane before any (LeadStart).
  useLayoutEffect(() => { goOnTyping(terminalId, input.current); return () => leaveTyping(terminalId, input.current); }, []);
  useBoxFocus(input, autoFocus, writable, sessionId);
  // Main may have released this session's process: it is woken as the owner turns to the card, once for a visit to the box and at once for what is done
  // outside it (a picture dropped, a dictation, the card opened). Never by a drawing, the pointer or a scroll.
  const inBox = useRef(false), wakeUp = () => { if (!inBox.current) { retried(); warmSession(terminalId); } };
  const enter = () => { if (writable) wakeUp(); inBox.current = true; boxFocused(terminalId, true); }, leave = () => { inBox.current = false; boxFocused(terminalId, false); };
  useEffect(() => { if (autoFocus && !toManager) wakeUp(); }, [autoFocus]);
  // A box taken off the page loses the focus without a word of it.
  useLayoutEffect(() => () => boxFocused(terminalId, false), [terminalId]);

  // Main's copy of the drafts: the words, the pictures, and the messages never delivered, the unsent ones and those shown here as cards. One it has queued
  // or read is its own and never offered again, and one still being sent is not offered yet. Compared by identity, not by content: a key typed beside an
  // attached picture never writes the picture out again. A message sent from this window is told by its record (draft-handoff.ts), never by its card.
  const refused = useMemo(() => cardsOf(terminalId, pending), [pending]);
  // Before anything is drawn, so a message main refuses, or may not have got to the lead, is its send's draft and never a card beside it.
  useLayoutEffect(() => {
    hearLead(terminalId, leadWord(model, pending), leadWhy(model));
    if (cutOff) loseTouch(terminalId, send => send.session === sessionId);
  }, [pending, model.receipts, cutOff]);
  // Before the room below asks main for its entries (an effect), so a new conversation's first read is already counted as its own.
  useLayoutEffect(() => keepCards(terminalId, sessionId, refused, leadWhy(model)), [terminalId, sessionId, refused]);
  // A view that goes (another session takes the terminal, or none is drawn) while its card is hidden hands on what main said meanwhile: the messages not in
  // the conversation are made once more from the newest model, before the next session's view takes the cards. Nothing is sent and nothing is drawn.
  const last = useRef({ held, model, sent, hidden });
  last.current = { held, model, sent, hidden };
  useLayoutEffect(() => () => {
    const { held: stale, model: final, sent: mine, hidden: gone } = last.current;
    if (!stale) return;
    const now = nativePending(final, mine, gone);
    hearLead(terminalId, leadWord(final, now), leadWhy(final));
    keepCards(terminalId, sessionId, cardsOf(terminalId, now), leadWhy(final));
  }, [terminalId, sessionId]);
  const offer = () => { handoff.offer(forMain(terminalId, draftsOf(terminalId), refused)); };
  useEffect(offer, [box, unsent, refused]);

  // Whether an unsent draft of the send names this way among who refused it: its reason is said there (whyUnsent), so never over the box as well.
  const refusedOnDraft = (sending: Sent, way: string) => draftsOf(terminalId).unsent.some(({ from, why }) => from?.send === sending && !!why && Object.hasOwn(why, way));
  // The lead's message of a send goes to the main process as it is, and its record takes what the answer says of it; one main refuses is shown no more as sent.
  const post = async (sending: Sent, value: string, pictures: string[]) => {
    const bridge = nativeBridge(), id = sending.messageId;
    if (!bridge) { answerSend(sending, LEAD, 'refused'); return false; }
    setError(null);
    // One held for a move waits among the unsent ones, not in the conversation it leaves.
    if (!sending.move) setSent(list => [...list, { id, text: value, images: pictures.length ? pictures : undefined, at: sending.at }]);
    const result = await bridge.send(terminalId, sessionId, id, value, pictures.length ? pictures : undefined, ...(sending.move ? [sending.move] as const : [])).catch(failure);
    const problem = refusalWords(result, sending.move ? agentLabel(sending.move.agent) : agent);
    if (problem !== null) setSent(list => list.filter(message => message.id !== id));
    const told = answerTold(result);
    answerSend(sending, LEAD, told, problem === null ? undefined : refusalReason(result));
    if (problem !== null && !refusedOnDraft(sending, LEAD) && refusalReason(result) !== 'taken_back') setError(problem);
    return told !== 'refused';
  };
  // A message for the lead alone that does not come from the box, sent as it is and recorded as any other.
  const tellLead = (draft: Draft) => { const { text: value, images } = together(draft); return post(sendOut(terminalId, sessionId, draft), value, images); };
  // The owner's first message, written in the pane before this session ran (src/shared/first-message.ts), goes once the session takes messages, read as
  // the box reads its words: a command does what it does from the box, and a message refused waits among the unsent drafts. One that comes under a session
  // already open goes at once.
  const readWaiter = () => heldFirstMessage(terminalId), waiter = useSyncExternalStore(watchFirstMessage, readWaiter, readWaiter);
  useEffect(() => {
    const first = open && waiter ? takeFirstMessage(terminalId) : null;
    if (!first) return;
    const words = first.text.trim(), action = composerAction(words, kind);
    if (action) void actions.run(action, words, false); else void tellLead({ ...blankDraft(), text: first.text });
  }, [open, waiter]); // eslint-disable-line react-hooks/exhaustive-deps -- each is taken once, when it is there and the box is open
  // The members main's room names in its answer, each by itself; one whose word comes later, or came first, is told by the room (draft-handoff.ts). A role that never got a message
  // the lead got too is named here, since no bubble of its own does, unless its unsent draft names it.
  const talk = async (sending: Sent, words: string, pictures: string[], roles: readonly MentionTarget[], withLead = false) => {
    const { error: problem, deliveries, missed } = await sendToRoom({ projectId, terminalId, messageId: sending.roomId, text: words, images: pictures, targets: roles, withLead,
      lead: withLead ? sending.messageId : undefined, resendOf: sending.resendOf });
    const ways = roles.map(wayOf);
    for (const way of ways) {
      // Its own word by name first: two copies of one member may go by one seat.
      const said = deliveries.find(note => noteWay(note) === way) ?? deliveries.find(note => isPerson(way, noteWay(note)));
      answerSend(sending, way, said ? deliveryTold(said) : null, said?.reason ?? problem ?? undefined);
    }
    const unsaid = missed.filter(note => !ways.some(way => isPerson(way, noteWay(note)) && refusedOnDraft(sending, way)));
    if (problem ? ways.some(way => !refusedOnDraft(sending, way)) : unsaid.length) setError(problem ? errorWords(problem) : missedWords(unsaid));
    return deliveries.some(({ status }) => status !== 'failed');
  };
  // The room's 重新发送, there only for members the window has not in hand (rooms): a send of its own to them, recorded as any other, and they are in hand from
  // then on, so the button goes and a second click finds nobody left. owed says who they are once the team is read: the message goes to nobody who got it or
  // was sent it again meanwhile, and not at all once the conversation it was clicked in is another. For whom nobody knows it waits as an unsent draft, for
  // the owner to say whom it goes to.
  const resendRoom = useSteady(async (messageId: string, message: { text: string; images: readonly string[] }, failed: readonly DeliveryNote[],
    owed: (team: readonly RoomMember[]) => readonly DeliveryNote[] = () => failed) => {
    const conversation = conversationIn(terminalId), team = await mentions.readTeam();
    if (!team || conversationIn(terminalId) !== conversation) return;
    const left = owed(team), words = unquoted(message.text);
    // A copy the owner chose is sent it again by its run, as main's record of the message names it.
    const runFor = ({ seat, copy }: DeliveryNote) => seat ? copy?.runId ?? runOf(terminalId, messageId, seat) : undefined;
    const copies = left.flatMap(note => { const runId = runFor(note); return runId ? [copyTarget(team, { runId })] : []; });
    const to = [...team.filter(({ seat }) => left.some(note => note.seat === seat && !runFor(note))), ...copies.filter(({ copy }) => team.some(({ seat }) => seat === copy.of))];
    const gone = left.filter(note => note.seat && !to.some(target => isPerson(wayOf(target), noteWay(note))));
    bringBack({ terminalId, messageId, ...words, missing: message.images.length,
      refused: left.flatMap(({ seat, runId = '', reason }) => seat ? [] : [{ person: personOf({ runId }), member: null, reason }]) });
    const ways = standFor(terminalId, messageId, to.map(wayOf)), roles = to.filter(target => ways.includes(wayOf(target)));
    if (gone.length || roles.length) setError(gone.length ? missedWords(gone) : null);
    if (!roles.length) return;
    const draft = { ...blankDraft(), ...apart({ text: words.text, images: [...message.images] }), quote: words.quote, targets: roles };
    await talk(sendOut(terminalId, sessionId, draft, ways, messageId), message.text, [...message.images], roles);
  });
  const resendable = useMemo(() => ({ recorded: rooms, alone, send: resendRoom }), [rooms, alone, resendRoom]);
  // The box empties at once. The lead gets the message when nobody or @总指挥 is marked (then with "@总指挥 " and the roles' marks before the words, as
  // the box showed them: the lead's message is the send's one message), and the marked roles get it through main's room at once, even while the lead
  // works; each way goes on its own. The draft waits whole among the unsent ones for whoever refused it (sendOut), and the box is left to what the owner writes meanwhile.
  // Pictures, a video or files alone are a message too.
  // A mark main has not answered for yet is waited for first, the draft still in the box: not borne out, or once the draft is changed or the box shut, nothing
  // goes. The newest press alone counts. Words ↑ brought stay over the draft until then, so the draft is there again whenever nothing goes.
  // goesTo: where a message goes now (undefined: to this session), null while it can go nowhere.
  const openNow = useRef(sendable), goesTo = open ? undefined : move?.to ?? null, newestSend = useRef<{ dropped?: true } | null>(null);
  useLayoutEffect(() => { openNow.current = sendable; return () => { openNow.current = false; }; }, [sendable]);
  // What was sent and the reply to it are shown at once, even when the owner had scrolled up to read; refused by everybody, the view goes back to where they were
  // reading (called with what this gives), unless they have moved it since (as the view is, not as it was last drawn: a refusal can come before that).
  // One for the CLI the session moves to is shown over the box, so the view stays where it is.
  const follow = (to: Sent['move']) => { if (!to) toBottom(); };
  const placeToKeep = (to: Sent['move']) => {
    const readingAt = stuck || to ? undefined : scroller.current?.scrollTop;
    return () => { if (readingAt === undefined || !following()) return; hold(); scroller.current?.scrollTo({ top: readingAt, behavior: 'instant' }); };
  };
  // Sends a draft that is in no box and no list any more, to all it is for.
  const goOut = async (draft: Draft, to: Sent['move'], goBack: () => void) => {
    const { quote: of, targets: marks } = draft, lead = marks.some(target => target.lead), roles = marks.filter(target => !target.lead);
    const words = quoted({ quote: of, text: draft.text.trim() });
    const ways = [...lead || !roles.length ? [LEAD] : [], ...roles.map(wayOf)];
    offerFile(draft.id, null);
    const { images: pictures, text: noted } = together(draft, words), sending = sendOut(terminalId, sessionId, draft, ways, undefined, to);
    follow(to);
    const going = [ways.includes(LEAD) && post(sending, leadMessage(draft).text, pictures), roles.length > 0 && talk(sending, noted, pictures, roles, lead)];
    if (!(await Promise.all(going)).some(Boolean)) goBack();
  };
  // What goes now waits in the window for the lead this conversation moves to: until main names that lead's access (move), and behind what waits here already.
  const waitsHere = useSteady(() => !!leadWords.to && (!move?.to || !!firstDraft(terminalId) || !!heldFirstMessage(terminalId)));
  // Everything is read from the box as it is at the press, not as it was drawn: a second Enter before the next drawing finds it empty.
  const send = async () => {
    const recalled = walk.current, { box: inBox } = draftsOf(terminalId), asked = recalled?.draft ?? inBox, value = asked.text.trim();
    if (!(value || asked.images.length || asked.clip || asked.files.length) || !sendable) return;
    const at = pressAt.current, began = performance.now(), { at: ranAt, left } = commanded.current;
    if (!recalled && left === inBox && at - ranAt <= DOUBLE_PRESS_MS) { commanded.current.at = at; return; }
    const action = composerAction(value, kind);
    // What the box runs by itself is for the session it stands in, so it waits for the new one.
    if (action && !open) { setError(t('正在切换运行方式，稍后继续')); return; }
    if (action) { commanded.current = { at, left: null }; void actions.run(action, value); return; }
    // The line over the box says it (whom).
    if (asked.nobody) return;
    const to = open ? undefined : move?.to ?? undefined, goBack = placeToKeep(to), waited = waitsHere();
    const press: { dropped?: true } = newestSend.current = {};
    const proof = recalled ? recalled.proof : asked.targets.length ? mentions.proving(asked.id, asked.targets) : null;
    if (proof) {
      const running = readsOf(asked.id), pasted = pastes.current;
      follow(to);
      const borne = await proof, now = draftsOf(terminalId).box;
      if (newestSend.current !== press) return;
      // A picture the box was already reading goes with it; one attached or taken off since is a change like any other.
      // Any change of a message ↑ brought drops the send (setWalked); the draft under it is no part of it.
      const changed = press.dropped || !recalled && (now.id !== asked.id || now.text !== asked.text || now.quote !== asked.quote || seatsOf(now) !== seatsOf(asked)
        || pastes.current !== pasted || !!asked.clip && now.clip !== asked.clip || asked.images.some(picture => !now.images.includes(picture))
        || asked.files.some(file => !now.files.includes(file)));
      if (!borne || !openNow.current || running.some(read => read.failed) || changed || waited !== waitsHere()) { goBack(); return; }
    }
    // One ↑ brought goes by itself, behind those that wait (waitTurn), and the draft under it is in the box again.
    const { box: typedNow, unsent: listed } = draftsOf(terminalId), draft = walk.current?.draft ?? typedNow;
    const waits = waited || (walk.current ? listed.some(each => !!each.waits) : waitTurn(terminalId));
    if (waited) leadWords.hold(draft);
    if (walk.current) {
      if (waits && !waited) setAside(terminalId, [{ ...draft, waits: [], kept: true }]);
      commanded.current = { at: at + performance.now() - began, left: typedNow };
    } else if (waited || !waits) emptyBox(terminalId);
    settle(); setError(null);
    if (!waits) await goOut(draft, to, goBack);
  };
  // A message whose turn has come (draft-handoff.ts): the session can have moved on since, so it goes where one goes now, and waits for the owner where none can.
  const takeTurn = useSteady((id: string) => {
    const draft = goesTo !== null && takeOut(terminalId, id);
    if (draft) { void goOut(draft, goesTo, placeToKeep(goesTo)); return; }
    reviseDraft(terminalId, id, ({ images, clip: film, files: named }) => ({ unread: images.length || film || named.length
      ? t('附件已经读完，但现在不能发送。请取回后再发。') : t('现在不能发送，请取回后再发。') }));
  });
  useLayoutEffect(() => sendTurnsBy(terminalId, takeTurn), [terminalId, takeTurn]);
  // The first message, with anything attached, waits among the unsent drafts for this session to take messages (openFirst). A command runs, and what was attached is in the box again.
  const firstWaits = !!firstDraft(terminalId);
  useEffect(() => {
    const first = open && firstDraft(terminalId);
    if (!first) return;
    const words = first.text.trim(), action = composerAction(words, kind);
    if (!action) { openFirst(terminalId); return; }
    reviseDraft(terminalId, first.id, () => ({ text: '' })); returnFirst(terminalId);
    void actions.run(action, words, false);
  }, [open, firstWaits]); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it is there and the box is open
  const voiceInput = useRef({ writable, edit, walked });
  voiceInput.current = { writable, edit, walked };
  // The draft in the box when a dictation began: the words are its own, also when another one, or a sent message ↑ brought, is shown by the time they are recognized.
  const dictated = useRef<string | null>(null);
  useLayoutEffect(() => {
    let current = true;
    const shows = (draft: string) => current && voiceInput.current.walked === null && draftsOf(terminalId).box.id === draft;
    // A correction that follows swaps the words in place (write); the caret goes after them. One that arrives by itself (focus false) leaves
    // the focus where the owner put it; read is the box's text as it is now, ahead of the state, so words typed a moment ago are never overwritten.
    // Both follow the draft the words went to: one that is not in the box any more is read and changed where it is.
    const write = (value: string, at: number, focus = true, draft?: string) => {
      if (draft && !shows(draft)) { reviseDraft(terminalId, draft, () => ({ text: value })); return; }
      if (!current || !voiceInput.current.writable) return;
      caret.current = at; voiceInput.current.edit(value);
      if (focus) input.current?.focus();
    };
    const unregister = dictateInto(terminalId, words => {
      const node = input.current, begun = dictated.current;
      if (!current || !voiceInput.current.writable || !node) return;
      dictated.current = null;
      const draft = begun ?? holdBox(terminalId), aside = shows(draft) ? null : draftOf(terminalId, draft);
      if (aside !== null) {
        if (!aside) return;
        const value = aside.text + words;
        write(value, value.length, false, draft);
        return { at: aside.text.length, value, draft };
      }
      const here = document.activeElement === node, at = here ? node.selectionStart : node.value.length, end = here ? node.selectionEnd : node.value.length;
      const value = node.value.slice(0, at) + words + node.value.slice(end);
      write(value, at + words.length);
      return { at, value, draft };
    }, { available: () => current && voiceInput.current.writable, sessionId, write, shows,
      read: draft => draft && !shows(draft) ? draftOf(terminalId, draft)?.text ?? null : input.current?.value ?? '' });
    return () => { current = false; unregister(); };
  }, [terminalId, sessionId]);
  // Any change of the box that dictation did not make (typing, sending, taking a message back) ends the offer to restore the raw words.
  useEffect(() => voiceBoxChanged(terminalId, text), [terminalId, text]);
  // Everything attached is read by the window (draft-reads.ts), so it goes on whatever becomes of this view.
  const { pastes, paste: pasteFiles, dropping, area, chips, button: attachButton } = useAttaching({ terminalId, projectId, box: shown, writable, input, onError: setError,
    hold: id => { own(); return holdBox(id); }, onAttach: () => { wakeUp(); setError(null); } });
  // A refused message of a conversation this window did not send it in is a card; it is sent again only by the owner's click, and then the card goes.
  const discard = (prompt: PendingPrompt) => hideCard(terminalId, prompt.id);
  const resend = (prompt: PendingPrompt) => {
    if (!open || !hasContent(prompt)) return;
    discard(prompt);
    void tellLead(asDraft(cardOf(pending, prompt)));
  };
  // The owner's stop (Esc or the button) ends the reply and clears the queue; a queued card's 立刻发 ends only the reply, so the queue goes on with it.
  const interrupt = async (options?: { keepQueue: true }) => {
    const ask: StopAsk = newestStop.current = { round: roundKey }, background = !working;
    setStopAsk(ask);
    // At once: main lets the session go before it answers, and this view with it.
    if (awaited) giveBack(awaited);
    const bridge = nativeBridge(), answer = (options ? bridge?.interrupt(terminalId, sessionId, options) : bridge?.interrupt(terminalId, sessionId))?.catch(failure);
    if (awaited) callOff({ lead: awaited, answer: Promise.resolve(answer) });
    const result = await answer;
    // With what was sent since, where the session goes on. A program slow to exit is a refusal too, though the stop has ended its session and this view goes.
    const ended = !!awaited && isOver(last.current.model);
    if (awaited && !ended) { if (result?.ok) giveBack(awaited); else callOff(null); }
    const newest = newestStop.current === ask;
    if (newest) setStopAsk(current => current && result?.ok ? { ...current, answered: true } : null);
    // The stop takes back the request before main answers, which ends the wait: that background work was not stopped is told all the same.
    if ((newest || background) && result && !result.ok) (ended ? onError : setError)(errorWords(result.error));
  };
  const stop = () => interrupt();
  const keyed = useSteady((event: KeyboardEvent<HTMLTextAreaElement>) => {
    pressAt.current = event.timeStamp;
    if (event.nativeEvent.isComposing) return;
    if (!writable) { if (event.key === 'Escape' && canStop && stoppable) { event.preventDefault(); void stop(); } return; }
    if (mentions.keys(event) || palette.keys(event)) return;
    if (!palette.open) {
      if (event.key === 'Escape') { if (stoppable && canStop) { event.preventDefault(); void stop(); } return; }
      if (recall.keys(event)) return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault(); if (!event.repeat) void send();
  });
  // The walk through what was sent begins from the words drawn here, so the ones typed since are drawn first, at an ↑ that begins it (useComposerHistory) alone.
  const beginsWalk = ({ key, nativeEvent, shiftKey, ctrlKey, altKey, metaKey, currentTarget: node }: KeyboardEvent<HTMLTextAreaElement>) => key === 'ArrowUp'
    && !nativeEvent.isComposing && !(shiftKey || ctrlKey || altKey || metaKey) && node.selectionStart === 0 && node.selectionEnd === 0 && sentBefore().length > 0;
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    enter();
    if (text !== textNow() && beginsWalk(event)) flushSync(() => redraw(count => count + 1));
    keyed(event);
  };
  // The message box and the dictation's listener are drawn again only when something they show changes, never for a piece of a reply: their handlers keep one identity.
  const heard = useSteady((value: string) => { offer(); voiceBoxChanged(terminalId, value); }), changed = useSteady((event: ChangeEvent<HTMLTextAreaElement>) => typed(event.target.value));
  const pressed = useSteady(onKeyDown), focused = useSteady(() => { enter(); mentions.focused(); }), blurred = useSteady(leave);
  const pasted = useSteady((event: ClipboardEvent<HTMLTextAreaElement>) => { enter(); pasteFiles(event); });
  const selected = useSteady(() => { if (textNow().includes('@')) mentions.trackCaret(); }), dictating = useSteady(() => { wakeUp(); dictated.current = holdBox(terminalId); });
  const aria = composerAria(palette, mentions), listener = useMemo(() => <DictationStart terminalId={terminalId} onStart={dictating} />, [terminalId, dictating]);
  const words = useMemo(() => <BoxWords terminalId={terminalId} walked={walked} input={input} onTyped={heard}>
    <textarea ref={input} rows={1} value={text} disabled={!writable && !awaited} readOnly={!writable} aria-label={t('给 {name} 发消息', { name: agent })} {...aria} placeholder={hint}
      {...fullHint} onChange={changed} onFocus={focused} onBlur={blurred} onKeyDown={pressed} onSelect={selected} onPaste={pasted} />
  </BoxWords>, [terminalId, walked, text, writable, !!awaited, agent, hint, currentLanguage(), JSON.stringify([aria, fullHint])]); // eslint-disable-line react-hooks/exhaustive-deps -- by value
  // An unsent draft returns to the box whole, by the owner's click; what the box holds then takes its place among the unsent ones.
  const take = (id: string) => { takeUnsent(terminalId, id); settle(); };

  // The working line and a request card speak as the conversation's turns do: the lead's role and the model's mark. The same speaker while what
  // names it stays, so the conversation is not made again for it.
  // The turns a reopened conversation brought name no model: they keep the one it opened on, whatever is chosen before the first new turn.
  const named = useMemo(() => entries.find(entry => entry.model)?.model ?? null, [entries]), openedOn = useRef<string | null>(null);
  if (!named && entries.length) openedOn.current ??= model.model;
  const firstModel = openedOn.current ?? named ?? model.model;
  const voice = useMemo(() => model.model ?? latestModel(entries), [model.model, entries]), lead = useLeadSpeaker(projectId, kind, voice, terminalId);
  const speaker = useMemo(() => lead, [lead.name, lead.detail, lead.lead, lead.members, kind, voice]); // eslint-disable-line react-hooks/exhaustive-deps -- the mark is kind and voice
  // The lead has its role's name in team mode only: the team, which main lists then alone, is read again once the mode is on.
  useEffect(() => { if (unnamed) void mentions.readTeam().then(team => { if (team) nameTargets(terminalId, team); }); }, [unnamed, speaker.lead]);
  // The latest round, once it has ended, gets its status above the result and its actions under it; a turn that failed says how.
  const settled = !over && model.session?.state === 'idle' && !model.turn.running && !pending.prompts.length && !model.requests.length && !asksChoice(change) && !asksMode(model.modeChange);
  // How the turn ended is the provider's own: its status draws the row (a turn that did not complete is never drawn as done) and the sentence main wrote for
  // it is shown as it is (translated like any interface text). An error event for a limit the provider's notice already tells is not told twice.
  // A turn whose end the provider did not tell (unknown) is neither done nor failed: no check and no result card, a quiet line with its sentence.
  const turnStatus = model.turn.status, failed = turnStatus === 'failed', stopped = turnStatus === 'interrupted', unknown = turnStatus === 'unknown', end = model.turn.end;
  const ended = turnStatus && turnStatus !== 'completed' ? endedWords([end?.message, model.turn.error], agent) ?? (unknown ? t('本轮已结束，完成状态未知。') : null) : null;
  const noticed = model.limits?.notice?.code !== undefined && model.limits.notice.code === trouble?.code;
  // A session error in words; a bare code (rpc_timeout) that nobody put in words is not shown.
  const why = ended ?? (noticed || startFailure ? null : reasonWords(trouble?.message) ?? (failed ? turnFailed(agent) : null));
  // Codex history replay has no turn end or trustworthy interval between its items.
  const facts = useMemo(() => {
    const given = !support(manifest, 'terminal').ok && !end ? { durationMs: null } : turnFacts(end, kind, turnStatus === 'completed');
    return failed && why && !given?.message ? { ...given, message: why } : given;
  }, [manifest, end, kind, turnStatus, failed, why]);
  // The lines of a compaction or a dropped result are no reply and no step of the round: its result is the one it would have without them. Only a settled
  // round has one, so the conversation is read for it then and not for each streamed piece.
  // A turn whose own message came back left the conversation at the round before it, which has nothing to do with how this one ended.
  // Main's 继续 is no message of the owner's: the one it went on with is still there, so what became of the 继续 takes nothing back.
  const told = model.opener === null ? undefined : model.receipts[model.opener], opening = (told === 'rejected' || told === 'unknown') && wentOn(model) ? undefined : told;
  const returned = turnStatus !== 'completed' && opening === 'rejected';
  const latest = useMemo(() => unknown || !settled || returned ? null
    : latestResult(entries.filter(entry => !isNotice(entry)), { idle: true, interrupted: stopped, stopped, failure: failed ? why ?? turnFailed(agent) : undefined, facts }),
  [entries, settled, returned, stopped, failed, unknown, why, facts]);
  // A round that failed before any reply has its retry under the line that says why, but not while its message may have arrived all the same.
  const result = latest?.unanswered ? null : latest, unanswered = latest?.unanswered && opening !== 'unknown' ? latest : null;
  // The handlers the conversation calls keep one identity and run the newest closure, so a key typed in the box gives the conversation nothing new.
  // Only the owner's click on a message's 引用 gets to quoteMessage.
  const quoteMessage = useSteady((who: string, words: string) => { const excerpt = quoteExcerpt(ownWords(words)); if (excerpt) { revise({ quote: { who, excerpt } }); input.current?.focus(); } });
  const continueWith = useSteady((prefill?: string) => { if (prefill && !textNow()) edit(prefill); input.current?.focus(); });
  // turnId: the earlier round sent again; left out, it is the newest. Its words stay where it stands, and its retry goes with what is sent.
  const failedBefore = useMemo(() => failedRounds(model, entries, agent),
    [model.failures, model.items, turnStatus, entries, agent]); // eslint-disable-line react-hooks/exhaustive-deps -- what it reads of the model
  const retry = useSteady(({ request, asks }: Result, turnId: string | undefined = failed ? model.failures?.at(-1)?.turnId : undefined) => {
    if (asks.some(ask => ask.imagesOmitted)) return;
    if (turnId) failureResent(terminalId, turnId);
    // Messages with a video or files go again one by one, as each names its own; one that lacks some pictures waits for the owner.
    if (asks.some(ask => { const { video, files: named } = splitNotes(ask.text); return !!video || named.length > 0; })) for (const { text: words, images = [] } of asks) {
      const again: Draft = { ...blankDraft(), ...apart({ text: words, images: [...images] }) };
      if (again.missing) setAside(terminalId, [again]); else void tellLead(again);
    } else void tellLead({ ...blankDraft(), text: request, images: asks.flatMap(({ images = [] }) => images) });
  }), resendPrompt = useSteady(resend);
  const whyCard = useSteady((id: string) => returnedWords(keptReason(model.reasons[id]), agent) ?? unexplained(agent));
  // A member quotes the room's record of the owner's message. Where the lead got that message as well, under the same id (sendOut), its bubble goes by the runtime's
  // id, so the quote clicked is told that one before it looks for it, and again with each earlier page it brings in (ReplyQuote.tsx).
  const bubbles = useMemo(() => bubbleIds(model, entries), [entries]), sought = useRef<HTMLElement | null>(null);
  const bubbleOf = (entryId: string) => bubbles.get(entryId) ?? bubbles.get(messageOf(entryId));
  const nameBubble = () => { const ask = sought.current, id = ask?.dataset.ask && bubbleOf(ask.dataset.ask); if (id) ask!.dataset.ask = id; };
  // The quote's own press of 显示更早的对话 is a click in here too, and leaves the quote sought.
  const quoteClicked = ({ target }: MouseEvent<HTMLElement>) => { if (!soughtMessage()) { sought.current = quoteLine(target as Element); nameBubble(); } };
  useLayoutEffect(nameBubble, [bubbles]);
  // Where the message a quote names is among the blocks loaded, or -1: the lead's bubble, or for the room's own the last block before it, after which it is drawn.
  const soughtAt = (entryId: string) => {
    const id = bubbleOf(entryId) ?? entryId, index = grouped.findIndex(block => block.kind === 'message' && block.entry.id === id);
    const at = index < 0 ? roomInserts.find(({ key }) => key === entryId || key === messageOf(entryId))?.at : undefined;
    if (at == null) return index;
    const after = grouped.findIndex(block => (block.kind === 'message' ? block.entry : block.entries[0]).at > at);
    return after === 0 ? pages.hasEarlier ? -1 : 0 : (after < 0 ? grouped.length : after) - 1;
  };
  // A quote leads somewhere while its message is drawn, by the lead's conversation or the room, or an earlier page is left. Told anew only when that changes.
  const inRoom = roomInserts.map(({ key }) => key);
  const leadsTo = useHeld(paused, () => (entryId: string) => earlier || !!bubbleOf(entryId) || inRoom.includes(entryId) || inRoom.includes(messageOf(entryId)),
    [earlier, [...bubbles.keys(), ...inRoom].join()]);
  const discardPrompt = useSteady(discard), sendNow = useSteady(() => void interrupt({ keepQueue: true }));
  // An error the result card does not carry (the round is still going, or left nothing to show) is a line of its own.
  // A turn that was stopped is told in a quiet line; one that failed, or an error while it runs, is an alert. The provider's notice that a limit was reached
  // comes with when it recovers, only if the provider says when.
  // The words that end a session are told above the box, with the way on: its reason, or the error of a failed one whose reason is a bare code. Nothing else
  // that tells them (the line in the conversation, a refused send, its unsent draft) says them again.
  const endReason = cutOff ? cutOffWords(model.session?.reason, agent) : reasonWords(model.session?.reason);
  const endWords = over ? endReason ?? (broken && !result ? why : null) : null, toldAtEnd = (words?: string | null) => !!endWords && reasonWords(words) === endWords;
  const errorLine = !result && why && why !== endWords ? why : null, retrying = !failed && trouble?.willRetry === true;
  // Why a start failed is a line of its own under any end of the last round, unless an unsent message (or the line over the box) already says it.
  // Its full sentence stays beside a more general reason; main's bare 没有启动成功。 says less than its code.
  const startSaid = reasonWords(startFailure?.message), startCause = startFailure && knownCause(startFailure.code ?? '');
  const startWords = !startFailure || noticed ? null : startSaid === t('没有启动成功。') ? startCause ?? startSaid : startSaid ?? startCause;
  const startLine = [error, ...unsent.flatMap(draft => Object.values(draft.why ?? {}).map(reason => returnedWords(reason, agent)))].some(told => !!told && told === startWords) ? null : startWords;
  // The notice ends when the provider said it recovers: the view draws itself again then, without another event (a hidden card when it shows again).
  const clock = Date.now(), notice = noticeWords(model.limits?.notice, clock);
  const recovers = nextOf(clock, [model.limits?.notice?.resetsAtMs]), [woken, wake] = useState(0);
  useEffect(() => paused ? undefined : wakeAt(recovers, () => wake(count => count + 1)), [recovers, woken, paused]);
  // The notice's sentence is said once: when the turn's own line, the result card or the agent's reply to the last message already says it, the notice adds only when
  // it recovers and the console button.
  const noticeText = notice && !noticeTold(model.limits?.notice, [why, ...repliesToLast(entries)]) ? notice.text : null;
  const noticeLine = notice ? [noticeText, notice.resets].filter(Boolean).join(' · ') : '';
  const checkNotice = !!notice && consoleCheck(model.limits?.notice);
  const view: ConversationView = { terminalId, projectId, sessionId, kind, transport: identity.transport, model, firstModel, entries, grouped, pending, change, decision, roleAwaiting, speaker,
    open, writable, locked, working, stopping, waiting, settled, result, unanswered, failedBefore, stopped, unknown, startLine, errorLine, denial, retrying, noticeLine, checkNotice,
    roomInserts, receipts, paused, waitingFor, restoring, newRequests, start: tail.earlier, toManager, toResearcher: position === 'researcher', earlier, morePages: tail.hasEarlier, ready, content, reader,
    onError, onOpenLink, setError, quoteMessage, continueWith, retry, whyCard, resendPrompt, discardPrompt, sendNow, showEarlier, leadsTo };
  // Made again only when one of its values changes: every value is listed in the view, in the same order on every render. Once more as the card is hidden, so
  // its working line's clock waits, and then not until it shows.
  const conversation = useHeld(paused, () => conversationOf(view), [...Object.values(view), currentLanguage()]);

  // That somebody may have got it already is said in the list and in the box alike.
  const maybe = t('送达状态未知，重发可能重复'), unsure = (draft: Draft) => isUnsure(terminalId, draft) && maybe;
  const boxNotes = [mayHaveArrived(shown) && maybe, picturesLost(shown, t), readsLost(shown, t),
    leftOut?.id === shown.id && t('找不到 {names}，没有带回。', { names: leftOut.names })].filter(Boolean);
  // A reason is never left out: words told in full above the list are pointed to.
  // A message that came back names the lead it was for, whoever leads by now.
  const wordsFor = (item: Draft, meant = meantLead(item), tool = meant ?? agent): UnsentWords => ({ t, lead: meant ?? speaker.name,
    alerts: true, wayOf, unsure, labelOf: target => memberLabel(target, t),
    missed: (name, seat, unknown, reason) => missedWords([{ name, seat, status: unknown ? 'unknown' : 'failed', reason }]),
    reasonOf: (kept, { name, lead, unknown }) => {
      const words = returnedWords(kept, lead ? tool : name);
      return unknown ? words : toldAtEnd(words) || !words && lead && startLine ? t('原因见上方提示。') : words ?? unexplained(lead ? tool : '');
    } });
  const about = (item: Draft) => [aboutUnsent(item, wordsFor(item)), attachedWords(item, t)].filter(Boolean).join(' · ');
  const rows = unsent.map((item): UnsentRow => ({ id: item.id, words: item.text || item.quote && markedWords(item.quote.excerpt, speaker.lead, speaker.members), about: about(item),
    waiting: waitsFor(item, t, leadWords.to ? t('等切换到 {agent} 后自动发送。', { agent: agentLabel(leadWords.to) }) : t('正在启动 {name}…', { name: agent })),
      unread: item.unread && savedWords(item.unread, t), why: whyUnsent(item, wordsFor(item)), take: writable ? () => take(item.id) : undefined }));
  const takeMoved = async (sending: Sent) => {
    const result = await nativeBridge()?.interrupt(terminalId, sessionId, { takeBack: sending.messageId }).catch(failure);
    if (result?.ok && (result.value as { takenBack?: boolean } | null)?.takenBack) { takeHeld(sending); settle(); input.current?.focus(); }
    else if (result && !refusedOnDraft(sending, LEAD)) setError(result.ok ? t('这条消息已经在发出，没能取回。') : errorWords(result.error));
  };
  rows.push(...heldSends(terminalId).map((sending): UnsentRow => {
    const { draft, messageId, move: to } = sending, lead = draft.targets.filter(target => target.lead);
    return { id: messageId, words: draft.text || draft.quote && markedWords(draft.quote.excerpt, speaker.lead, speaker.members), about: about({ ...draft, targets: lead }),
      waiting: t('等切换到 {agent} 后自动发送。', { agent: agentLabel(to!.agent) }), why: '', take: () => void takeMoved(sending) };
  }));
  const endLine = endWords ?? t('这个会话已经结束'), renew = <button type="button" className="button secondary small" disabled={actions.renewing || actions.reopening}
    onClick={() => leaveEnded()}>{t('开始新的对话')}</button>;
  // A Researcher that does not run leaves the owner nobody to write to.
  const join = position === 'researcher' && joinButton(t, projectId, onError);
  return <div className={`reading-view${dropping ? ' is-dropping' : ''}${mentions.open ? ' is-listing' : ''}`} data-agent={kind} data-native-session={sessionId} {...area}>
    <div className="reading-scroll-area">
      <div className="reading-scroll" ref={scroller} tabIndex={0} onClickCapture={quoteClicked}>
        <Suspense fallback={null}><RoomHistory projectId={projectId} terminalId={terminalId} session={sessionId} scroller={scroller} held={earlier} autoLoad={!stuck}
          paused={paused} onError={onError} onOpenLink={onOpenLink} /></Suspense>
        {conversation}
        <Suspense fallback={null}><RoomLiveSource projectId={projectId} terminalId={terminalId} paused={paused} onError={onError} onInserts={setRoomInserts}
          onReceipts={setReceipts} resend={resendable} /></Suspense>
      </div>
      {!stuck && <div className="reading-latest">
        {unseen > 0 && <span className="reading-unseen" role="status">{t('{count} 条新消息', { count: unseen })}</span>}
        <button type="button" className="icon-button reading-jump" title={t('跳到最新消息')} aria-label={t('跳到最新消息')}
          onClick={toBottom}><ArrowDown size={16} /></button>
      </div>}
      <div className="reading-ring" aria-hidden="true" />
      {actions.earlier ? <Suspense fallback={null}><EarlierConversations agent={kind} terminalId={terminalId} sessionId={sessionId}
        onOpen={id => { void actions.openEarlier(id); input.current?.focus(); }} onClose={refocus => { actions.closeEarlier(); if (refocus) input.current?.focus(); }} /></Suspense>
        : actions.panel ? <NativePanel state={actions.panel} onClose={refocus => { actions.closePanel(); if (refocus) input.current?.focus(); }} onRefresh={actions.refresh} />
        : actions.told ? <NativeToast text={actions.told} /> : routingNote.short && <NativeToast text={routingNote.short} />}
    </div>
    {routingNote.standing && <NativeToast standing text={routingNote.standing.text} onDismiss={routingNote.standing.dismiss} />}
    {actions.reopening && <div className="reading-attachments" role="status"><CircleNotch size={14} className="loading-spinner" />{t('正在打开对话…')}</div>}
    {error && !toldAtEnd(error) && <p className="form-error native-error" role="alert">{error}</p>}
    {shown.unread && <p className="form-error native-error" role="alert">{savedWords(shown.unread, t)}</p>}
    {(shown.nobody || shown.gone) && <p className="form-error native-error" role="alert">{whomLost(shown, t)}</p>}
    {resumable ? <NativeCutOff terminalId={terminalId} agent={kind} name={agent} reason={cutOff ? model.session?.reason ?? null : endLine} conversation={model.conversation}>
      {!cutOff || join ? <>{!cutOff && renew}{join}</> : false}</NativeCutOff> : over && <div className="native-ended"><span>{endLine}</span>{renew}{join}</div>}
    {chips}
    {unsentList(rows, t, Warning)}
    {boxNotes.length > 0 && <div className="reading-attachments" role="status">{boxNotes.map(note => <span key={note as string}>{note}</span>)}</div>}
    {quote && <QuoteChip quote={quote} lead={speaker.lead} members={speaker.members} onRemove={() => { revise({ quote: null }); input.current?.focus(); }} />}
    {!!actions.membersAsk && <div ref={asking}><NewConversationAsk count={actions.membersAsk}
      onAnswer={stop => { actions.answerMembers(stop); if (!stop) input.current?.focus(); }} /></div>}
    {commandList(palette)}
    <VoiceUndoBar id={terminalId} />
    {move && <div id={moveId} className="reading-attachments" role="status">{move.line}</div>}
    {toManager ? relayBar(t, stoppable, errorWords)
      : <div className={`reading-composer${writable ? '' : ' is-locked'}`}>
      <MentionPalette mentions={mentions} />
      {targets.length > 0 && <MentionTargets targets={targets} onRemove={seat => { mark(targets.filter(member => member.seat !== seat)); input.current?.focus(); }} />}
      {words}
      {attachButton}
      <VoiceButton terminalId={terminalId} sessionId={null} name={agent} size={16} disabled={!writable} onError={setError} />
      {listener}
      {fullHint['aria-describedby'] && <span id={hintId} style={HIDDEN_NOTE}>{shownHints[0]}</span>}
      {stoppable && <button type="button" className="icon-button" disabled={!canStop} title={stopping ? t('正在停止') : t('中断（Esc）')} aria-label={t('中断（Esc）')}
        aria-busy={stopping} onClick={() => void stop()}>{stopping ? <CircleNotch size={16} className="loading-spinner" /> : <Stop size={16} weight="fill" />}</button>}
      <button type="button" className="icon-button reading-send" title={t('发送')} aria-label={t('发送')} aria-describedby={move ? moveId : undefined} 
        disabled={!sendable || !(text.trim() || carried.length || clip || files.length)}
        onClick={event => { pressAt.current = event.timeStamp; void send(); }}><PaperPlaneRight size={16} weight="fill" /></button>
    </div>}
  </div>;
}

export function NativeSessionView({ terminalId, projectId, autoFocus = false, switchState = null, handoff, decision = null, waitingFor = null, roleAwaiting,
  paused = false, position = null, onError, onOpenLink }: Omit<SessionProps, 'entry'>) {
  const entry = useNativeEntry(terminalId, true);
  return nativeShown(entry) ? <NativeSession key={entry.model.identity!.runtimeSessionId} terminalId={terminalId} projectId={projectId} entry={entry} autoFocus={autoFocus}
    switchState={switchState} handoff={handoff} decision={decision} waitingFor={waitingFor} roleAwaiting={roleAwaiting} paused={paused} position={position}
    onError={onError} onOpenLink={onOpenLink} /> : null;
}
