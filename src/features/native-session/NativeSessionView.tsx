// A session that runs without a terminal: the Claude Agent SDK on the API key, or Codex's app-server. The events the main process publishes are the
// data; the view is the reading view's own: the conversation is native-entries.ts's ConversationEntry[] drawn by ConversationFeed, with the same
// scroll, working line, result card and message box. Only what a terminal session does not have is added at the end of the timeline: the requests
// waiting on the owner and the question about a run-mode change.
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent,
  type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { isRoutingCommand } from '../../shared/routing-command.ts';
import { ArrowDown, CircleNotch, Image as ImageIcon, Paperclip, PaperPlaneRight, Stop, Warning } from '@phosphor-icons/react';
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
  localFilePath, OwnerDecisionLine, pastedPicture,
  ownWords, PendingPromptEntries, QuoteChip, quoteExcerpt,
  ResultActions, ResultChecks, ResultLead, ResultStatus, sendToRoom, splitQuote, TimelineStep, turnOpen, useCommandPalette, useComposerHistory, useMentions,
  useStickToBottom, useVisibleTail, UserImages, withQuote, WorkingLine, type DeliveryNote, type MentionTarget, type PendingPrompt } from '../reading/feed-parts';
import { splitNotes } from '../../shared/message-notes.ts';
import type { LeadReceipts } from '../room/RoomLive';
import { conversationIn, copyTarget, deliveryTold, isPerson, noteWay, personOf, runOf, type RoomMember } from '../../shared/room-types.ts';
import { resourceWords } from '../../shared/project-state.ts';
import type { ConversationEntry, OwnerDecision, ResourceWait } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import { boxFocused } from './composer-state.ts';
import { nativeBridge, warmSession, type SwitchState } from './native-bridge.ts';
import { answerSend, asDraft, blankDraft, bringBack, draftOf, draftsOf, emptyBox, forMain, goOnTyping, hearLead, heldSends, hideCard, holdBox, isBlank, isRecorded, isUnsure, keepCards, LEAD,
  leadMessageOf, leaveConversation, leaveTyping, loseTouch, nameTargets, needsTeam, placeTyped, restoreDrafts, reviseDraft, sendOut, sendTurnsBy, setAside, standFor, takeHeld,
  takeOut, takeUnsent, typedOf, waitTurn, watchDrafts, wayOf, writeBox, type Draft, type Handoff,
  type ReturnedCard, type Sent, type TerminalDrafts } from './draft-handoff.ts';
import { heldFirstMessage, takeFirstMessage, watchFirstMessage } from '../../shared/first-message.ts';
import { hasContent, nativeEntries, nativePending, nextQueued, recipientsNow, requestImages, roomMessages, runningStep, sentMessages, shellRound, type NativePending, type Recipients,
  type SentMessage } from './native-entries.ts';
import { composerAction, withEarlier, type ListLine } from './native-composer.ts';
import { BoxWords, onlyWords } from './composer-text.ts';
import { isNotice, toldOnce } from './native-notices.ts';
import { canSend, isCutOff, isOver, isWorking, type NativeModel, type SpeedNotice } from './native-model.ts';
import { NativeCutOff } from './NativeCutOff';
import { isPicture, MAX_PICTURES, readPictures } from './native-pictures.ts';
import { dismissNative, loadEarlierNativeHistory, nativeShown, placeSession, resolveSwitch, useNativeEntry, type NativeEntry } from './native-store.ts';
import { BillingLink } from './native-billing-link.ts';
import { NativeRequestCard } from './NativeRequestCard';
import { TaskLine } from './TaskLine';
import { NativePanel } from './NativePanel';
import { NewConversationAsk } from './NewConversationAsk';
import { fastFallbackText, NativeToast } from './NativeToast';
import { useComposerActions } from './useComposerActions.ts';
import { MAX_FILES, takeFiles } from './attached-files';
import { apart, attachedWords, together } from './draft-clip.ts';
import { beginRead, countRead, offeredFile, offerFile, readsNow, readsOf, stopRead, videoRead, watchReads } from './draft-reads.ts';
import { FileChips } from './FileChips';
import { isVideo, readVideo } from './video-frames.ts';
import { VideoChip } from './VideoChip';
import { useNativeCommands } from './useNativeCommands.ts';
import { aboutUnsent, picturesLost, readsLost, unsentList, whomLost, whyUnsent, type UnsentRow, type UnsentWords } from './unsent-list.ts';
import { asksChoice, asksMode, ModeQuestion, SwitchLine, SwitchQuestion } from './SwitchNotice';
import { answerTold, consoleCheck, cutOffWords, endedWords, errorWords, keptReason, knownCause, moveTarget, noticeTold, noticeWords, oneMessagePerTurn, queuedNote, reasonWords, refusalReason, refusalWords,
  returnedWords, switchLine, toldBy, turnFacts, turnFailed, unexplained } from './native-words';
import './native-session.css';
// The room's earlier conversations load as a chunk of their own, so the history never stands between a new session and its message box.
// Both are skipped while their props stay the same: typing in the box or the session's own news redraws neither.
const RoomHistory = lazy(() => import('../room/RoomHistory').then(module => ({ default: memo(module.RoomHistory) })));
const RoomLiveSource = lazy(() => import('../room/RoomLive').then(module => ({ default: memo(module.RoomLiveSource) })));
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
function useRoutingNote(sessionId: string, { routingNotice: notice, speedNotice: speed }: NativeModel, covered: boolean) {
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
  const standing = [notice?.text, speed?.reason === 'fast_mismatch' && speed.text].filter(text => !!text) as string[];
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
  settled: boolean; result: ReturnType<typeof latestResult>; unanswered: ReturnType<typeof latestResult>; stopped: boolean; unknown: boolean;
  startLine: string | null; errorLine: string | null; denial: string | null; retrying: boolean; noticeLine: string; checkNotice: boolean; roomInserts: readonly FeedInsert[];
  // The members' receipts of the lead's messages that went to them as well (withMembers), and whether the card is hidden (its clocks wait).
  receipts: LeadReceipts; paused: boolean;
  // Its process waits for free memory or CPU: told on the working line, with its stop, and nothing the owner has to settle.
  waitingFor: ResourceWait | null;
  // Still replayed or restored (nothing enters with motion), and the requests that came while the session was shown (each rises in once).
  restoring: boolean; newRequests: ReadonlySet<string>;
  // The first block drawn, whether the room's history above waits, and whether the conversation has earlier blocks or pages of its own.
  start: number; earlier: boolean; morePages: boolean; ready: boolean; content: RefObject<HTMLDivElement | null>;
  // Whether the owner follows the end, and how the view stops following it, under one identity.
  reader: { atEnd: () => boolean; hold: () => void };
  onError: (message: string) => void; onOpenLink: (target: string) => void; setError: (message: string | null) => void;
  quoteMessage: (who: string, words: string) => void; continueWith: (prefill?: string) => void; retry: (request: string) => void;
  whyCard: (messageId: string) => string; resendPrompt: (prompt: PendingPrompt) => void; discardPrompt: (prompt: PendingPrompt) => void; sendNow: () => void; showEarlier: () => void;
};

// The conversation, with what the agent is doing, the result of the latest round and the requests waiting at its end.
function conversationOf(view: ConversationView) {
  const { terminalId, projectId, sessionId, kind, model, entries, pending, change, speaker, open, working, result, unanswered, startLine, errorLine, denial, noticeLine, waitingFor } = view;
  // What the agent is doing, written at the end of the conversation the way the reading view writes it.
  const step = runningStep(entries);
  // A role call names its role and task here as in the feed (a wait or stop names only the run, which earlier calls told).
  const roleLabel = step && roleOf(step) ? <RoleStepLabel tool={step} projectId={projectId} runs={roleRuns(entries.flatMap(entry => entry.tool ? [entry.tool] : []))} /> : null;
  // The working line is the round's own: a new round counts from its own start, and a long silence in it is told.
  // While something waits for the owner and no step runs, the line says so instead of thinking.
  const round = model.round, waits = model.requests.length > 0 || !!view.decision || view.roleAwaiting;
  const idleWord = waits || asksChoice(change) || asksMode(model.modeChange) ? t('等你确认') : t('正在思考');
  const status = view.waiting ? <div className="reading-status is-waiting" role="status">{t('等你确认')}</div>
    : working ? <TaskLine terminalId={terminalId} sessionId={sessionId}><WorkingLine key={round ? `${sessionId}:${round.id}:${round.startedAt}` : sessionId} agent={kind}
      startedAt={round?.startedAt} lastActivityAt={round?.lastActivityAt} sessionId={sessionId} waiting={waits || !!waitingFor} paused={view.paused}
      label={view.stopping ? t('正在停止') : waitingFor ? resourceWords(waitingFor, t)
        : model.compacting ? t('正在压缩上下文') : roleLabel ?? (step ? t('正在{step}', { step: actionText(step) }) : idleWord)} /></TaskLine>
    : view.decision ? <OwnerDecisionLine projectId={projectId} decision={view.decision} /> : null;
  const resultStatus = result && <ResultStatus result={result} taskTitle={undefined} />;
  // An answer has its round's checks behind its tags; a round that closed on none lists them here.
  // A round a "!" line drove has no message to send again, so it offers no retry (nor any other action under it).
  const actionsOf = (of: NonNullable<typeof result>) =>
    <ResultActions result={of} projectId={projectId} canSend={open} onContinue={view.continueWith} onRetry={() => view.retry(of.request)} onError={view.setError} />;
  const resultActions = result && !shellRound(entries) && <>{result.kind === 'code' && !result.answered && <ResultChecks result={result} />}{actionsOf(result)}</>;
  // A notice is a line of its own after the turn, so the working line under it is drawn after it too. So is the wait of a session that wakes with no message:
  // the round before it stays ended.
  const wakes = !!waitingFor && view.settled, last = entries.at(-1);
  const statusInTurn = !wakes && turnOpen(entries) && !last?.notice && pending.prompts.every(prompt => pending.queued.has(prompt.id));
  // The messages not in the conversation yet go after its last turn, among the room's items there by the time they were sent; the tail stays last.
  const inserts = [...view.roomInserts, ...pending.prompts.map(message => ({ key: `pending:${message.id}`, at: message.at, keep: true, pending: true, text: message.text,
    node: <PendingPromptEntries prompts={[message]} receipts={prompt => view.receipts.get(prompt.id)}
    queued={prompt => pending.queued.has(prompt.id)} undelivered={prompt => pending.lost.has(prompt.id)} missing={prompt => pending.missing.get(prompt.id)} resendBlocked={!open || !hasContent(message)} onResend={view.resendPrompt} onDiscard={view.discardPrompt}
    projectId={projectId} onError={view.onError}
    queuedNote={queuedNote(view.transport)}
    unconfirmedNote={pending.lost.has(message.id) ? t('未送达：{reason}', { reason: view.whyCard(message.id) }) : undefined}
    lead={speaker.lead} members={speaker.members} onSendNow={view.sendNow}
    sendNow={prompt => oneMessagePerTurn(view.transport) && working && !waitingFor && open && prompt.id === nextQueued(pending)} /> }))];
  const asked = model.requests.length > 0 || asksChoice(change) || asksMode(model.modeChange);
  const tail = switchLine(change) || errorLine || denial || startLine || noticeLine || view.checkNotice || unanswered || asked;
  const afterFeed = <>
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
      {model.requests.map(request => <div key={request.id} className="native-request-slot" inert={view.locked} data-enter={view.newRequests.has(request.id) ? 'card' : undefined}>
        <NativeRequestCard request={request} terminalId={terminalId} sessionId={sessionId} who={speaker.name} mark={speaker.mark} /></div>)}
      <SwitchQuestion terminalId={terminalId} sessionId={sessionId} state={change} />
      <ModeQuestion terminalId={terminalId} sessionId={sessionId} state={model.modeChange} />
    </div>}
  </>;
  const pages = model.history, opening = view.restoring && !entries.length && !pending.prompts.length;
  return <ConversationDecorations.Provider value={{ start: view.start, hasEarlier: view.earlier, restoring: view.restoring,
    status: statusInTurn ? status : null, running: working && !wakes, anchor: result?.anchor, ended: resultStatus,
    unfinished: view.stopped || view.unknown || result?.kind === 'failed',
    stopped: result?.kind === 'failed' && !result.failure, reader: view.reader, asks: result?.asks, beforeResult: result && <ResultLead result={result} />, afterResult: resultActions,
    quote: { disabled: view.writable ? null : t('输入框暂时不可用，等它可用后再引用'), pick: view.quoteMessage },
    frame: { ref: view.content, style: { visibility: entries.length && !view.ready ? 'hidden' : undefined }, before: <>
      {view.morePages && <button type="button" className="text-button reading-earlier" disabled={pages.loading} onClick={view.showEarlier}>{t('显示更早的对话')}</button>}
      {pages.error && <p role="status">{pages.error}</p>}
      {opening && <p className="reading-status is-opening" role="status"><CircleNotch size={14} className="loading-spinner" />{t('正在打开对话…')}</p>}</> } }}>
    <ConversationFeed entries={entries} grouped={view.grouped} agent={kind} projectId={projectId} live={!view.settled} model={view.firstModel} inserts={inserts} onError={view.onError}
      onOpenLink={view.onOpenLink} paused={view.paused}>{afterFeed}</ConversationFeed>
  </ConversationDecorations.Provider>;
}

// A draft's words as a message carries them, under its quote, and a message's words with its quote apart, its notes still under them: one of the owner's names who said it, and a "> " line that names nobody is words they wrote.
const quoted = ({ quote, text }: Pick<Draft, 'quote' | 'text'>) => withQuote(quote?.excerpt, text, quote?.who);
function unquoted(message: string) {
  const { quote, who, rest } = splitQuote(message);
  return quote !== null && who ? { text: rest, quote: { who, excerpt: quote } } : { text: message, quote: null };
}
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

// A sent message ↑ brought. to: whom its own marks name, null where the draft's stand for it (neither names a member, so both are the lead's).
// proof: whether main's team bears those marks out, until it answered.
type Walked = { text: string; to: Recipients | null; proof?: Promise<boolean> };
const TO_LEAD: Recipients = { targets: [], gone: undefined, nobody: undefined };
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
  onError: (message: string) => void; onOpenLink: (target: string) => void;
};

// The view of a known session (exported for its tests); NativeSessionView below finds the terminal's session and shows this.
export function NativeSession({ terminalId, projectId, entry, autoFocus, switchState = null, handoff, decision = null, waitingFor = null, roleAwaiting,
  paused = false, onError, onOpenLink }: SessionProps) {
  const { model } = entry, identity = model.identity!, kind = identity.provider, sessionId = identity.runtimeSessionId, change = resolveSwitch(switchState, entry);
  const manifest = adapterOf(kind)!.manifest, agent = manifest.label;
  const { drafts, type, typedBefore, unnamed } = useDrafts(terminalId, handoff);
  const { box, unsent, hidden, rooms, alone } = drafts, { images: carried, quote, clip, files } = box, write = (patch: Parameters<typeof writeBox>[1]) => writeBox(terminalId, patch);
  // A sent message ↑ brought is shown over the draft's own words and marks, which stay until it is edited or sent.
  const [brought, drawWalked] = useState<Walked | null>(null), walked = brought?.text ?? null, text = walked ?? box.text, walk = useRef<Walked | null>(null);
  const whom = brought?.to ?? box, { targets } = whom;
  // Any change of the shown words comes by here, also one that is undone again: a send still waiting for a member's mark was for the words before it.
  const setWalked = (value: Walked | null) => { if (newestSend.current) newestSend.current.dropped = true; walk.current = value; drawWalked(value); };
  // The words as they are at a key or a click: those typed, brought or sent since this was drawn are in them (useDrafts).
  const textNow = () => walk.current?.text ?? draftsOf(terminalId).box.text, [, redraw] = useState(0);
  // A command that is taken leaves the box without its words: typed ones go, those ↑ brought go from over the draft, which stays as it is. The next Enter
  // or send button within DOUBLE_PRESS_MS is that press's second one and does nothing to what is left. pressAt: when the newest press was, by its event;
  // commanded: when the one that ran the command was, and the draft it left once the command was taken.
  const pressAt = useRef(0), commanded = useRef<{ at: number; left: Draft | null }>({ at: 0, left: null });
  const takeCommand = () => { if (walk.current === null) edit(''); else settle(); commanded.current.left = draftsOf(terminalId).box; };
  const [sent, setSent] = useState<SentMessage[]>([]), [error, setError] = useState<string | null>(null);
  // A file is being dragged over the view (the box takes it as a picture, a video or a file).
  const [dropping, setDropping] = useState(false);
  // What the room's roles say, which the conversation takes between its turns by time (src/features/room).
  const [roomInserts, setRoomInserts] = useState<readonly FeedInsert[]>([]), [receipts, setReceipts] = useState(NO_RECEIPTS);
  const input = useRef<HTMLTextAreaElement>(null), scroller = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => { if (caret.current !== null) { input.current?.setSelectionRange(caret.current, caret.current); caret.current = null; } });
  // Both providers use the same native controls; a new conversation shuts this binding's box until its replacement arrives.
  const actions = useComposerActions({ projectId, terminalId, sessionId, agent: kind, clear: takeCommand,
    restore: (words, here, reason) => {
      if (here && isBlank(draftsOf(terminalId).box)) edit(words); else setAside(terminalId, [{ ...blankDraft(), text: words, why: { [LEAD]: reason } }]);
    }, talked: () => drawn.current.entries.length > 0, onError: setError });
  // The session's error, but for an automatic denial, which has a line of its own (useDenial).
  const trouble = DENIALS.has(model.error?.code ?? null) ? null : model.error;
  const routingNote = useRoutingNote(sessionId, model, paused || !!actions.panel || !!actions.told);
  const { failure: startFailure, retried } = useStartFailure({ turn: model.turn, session: model.session, error: trouble });
  const locked = handoff.locked, open = canSend(model) && !locked && !actions.renewing && !actions.reopening, writable = (locked || canSend(model)) && !actions.renewing, over = isOver(model);
  // While the session moves to another CLI a message goes to main, which holds it for the CLI and access the line at the box names (move.to).
  const move = locked && !actions.renewing ? moveTarget(change) : null, sendable = open || !!move?.to, moveId = `native-move-${terminalId}`;
  const working = !over && (isWorking(model) || model.compacting || !!waitingFor), waiting = model.session?.state === 'waiting';
  // Background work can wait for the owner after the turn has ended: it is stopped as a turn is.
  const stoppable = working || waiting;
  // The round the owner stopped, until it ends: the stop is told the moment it is asked, and can be pressed again as long as the round goes on.
  // A stop main has not answered in STOP_MS is told no more. newestStop: the only one whose answer counts; none once the work ended, so a round without a
  // number hands none on to the next.
  const roundKey = model.round?.id ?? sessionId, [stopAsk, setStopAsk] = useState<StopAsk | null>(null), stopping = stoppable && stopAsk?.round === roundKey;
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
  const shownHints = open || actions.reopening && writable && !locked ? hints()
    : endedShort(locked ? switchLine(change) ?? t('正在切换运行方式，稍后继续') : actions.renewing ? t('正在开始新的对话') : closedHint);
  // An open box too narrow for every hint shows none, never a word cut in two; why a shut one is shut is always there, as much of it as fits.
  const hint = useFittingHint(input, shownHints) || (open ? '' : shownHints[0]), hintId = `native-hint-${terminalId}`, fullHint = fullHintProps(shownHints, hint, hintId);

  // The box's helpers, the reading view's own: ↑↓ through what was sent (the replayed history included), the "/" list of the commands the session runs without
  // a terminal, and "@" for a file. Nothing opens while the box is shut. Every change of the box's words that is not the owner's walk through the
  // history goes through edit, which leaves that walk and opens the list again. What was sent is read only at the owner's ↑ or ↓, from what is drawn then.
  const drawn = useRef({ entries, prompts: pending.prompts });
  drawn.current = { entries, prompts: pending.prompts };
  // A walk through them changes the box's words as typing does: what was asked to open over the box before it is void.
  const sentBefore = () => sentMessages(drawn.current.entries, drawn.current.prompts, { lead: speaker.lead, members: speaker.members, room: roomMessages(roomInserts), receipts });
  const offered = useRef<ReturnType<typeof sentBefore>>([]);
  // The marks of a message brought back are shown by the team as last told, and the team is read again: a send waits for that, and goes only where they stand.
  const bring = (place: number | null) => {
    if (place === null) { setWalked(null); return; }
    const { text: value, to } = offered.current[place], { box: under } = draftsOf(terminalId);
    if (!to.length) { setWalked({ text: value, to: under.nobody || under.targets.some(target => !target.lead) ? TO_LEAD : null }); return; }
    const mine: Walked = { text: value, to: recipientsNow(to, mentions.lastTeam()) };
    mine.proof = mentions.readTeam().then(team => {
      if (walk.current !== mine) return false;
      const now = team ? recipientsNow(to, team) : mine.to!;
      drawWalked(walk.current = { text: value, to: now });
      return !!team && marksOf(now) === marksOf(mine.to!);
    });
    setWalked(mine);
  };
  const recall = useComposerHistory({ messages: () => (offered.current = sentBefore()).map(message => message.text), draft: text,
    setDraft: (_, place) => bring(place), input, onRecall: () => actions.forget() });
  // Model routing owns /model, /effort and /fast in a native session, so its list never offers them.
  const listed = useNativeCommands(terminalId, sessionId, open && text.startsWith('/'), model.session?.state);
  const commands: readonly ListLine[] = useMemo(() => {
    const offered = listed.filter(command => !isRoutingCommand(command.name));
    return nativeBridge()?.openHistory ? withEarlier(offered) : offered;
  }, [listed, currentLanguage()]);
  const palette = useCommandPalette({ id: terminalId, commands, draft: text, blocked: !open, recalled: recall.recalled, showEmpty: false, menu: actions.menu,
    note: open && composerAction(text, kind)?.kind === 'shell' ? { name: '!', description: t('运行命令，输出会进入对话'), source: 'builtin' } : null,
    complete: command => { if (actions.menu) { actions.choose(command.name); return; } edit(`${command.name} `); input.current?.focus(); }, send: () => void send(), close: actions.close });
  const settle = () => { setWalked(null); palette.dismiss(false); recall.forget(); actions.forget(); };
  // What the owner changes of a message brought back with marks of its own is the draft from then on, marks included.
  const own = () => { const { current } = walk; if (current?.to) { write({ text: current.text, ...current.to }); settle(); } };
  const mark = (marks: MentionTarget[]) => { own(); write({ targets: marks }); };
  const edit = (value: string) => { own(); write({ text: value }); settle(); }, typed = (value: string) => { own(); type(value); settle(); };
  // The draft as it was before the marks main has not answered for yet.
  const unmarked = useRef<Draft | null>(null);
  const mentions = useMentions({ projectId, terminalId, draft: text, input, disabled: !writable || isCommandDraft(text), edit, onError: setError, targets,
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
  const showEarlier = useSteady(() => void tail.showEarlier());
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
  // A box shut for a moment on a card already open takes the focus back at once: nothing else is laid out then.
  const opened = useRef(false);
  useEffect(() => {
    const opens = autoFocus && !opened.current;
    opened.current = autoFocus;
    if (!autoFocus || !writable) return;
    if (opens) return focusLaidOut(input);
    input.current?.focus();
  }, [autoFocus, sessionId, writable]);
  // Main may have released this session's process: it is woken as the owner turns to the card, once for a visit to the box and at once for what is done
  // outside it (a picture dropped, a dictation, the card opened). Never by a drawing, the pointer or a scroll.
  const inBox = useRef(false), wakeUp = () => { if (!inBox.current) { retried(); warmSession(terminalId); } };
  const enter = () => { wakeUp(); inBox.current = true; boxFocused(terminalId, true); }, leave = () => { inBox.current = false; boxFocused(terminalId, false); };
  useEffect(() => { if (autoFocus) wakeUp(); }, [autoFocus]);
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
    if (!sending.move) setSent(list => [...list, { id, text: value, images: pictures.length ? pictures : undefined, at: Date.now() }]);
    const result = await bridge.send(terminalId, sessionId, id, value, pictures.length ? pictures : undefined, ...(sending.move ? [sending.move] as const : [])).catch(failure);
    const problem = refusalWords(result, agent);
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
    const { quote: of, targets: marks } = draft, value = draft.text.trim(), lead = marks.some(target => target.lead), roles = marks.filter(target => !target.lead);
    const words = quoted({ quote: of, text: value });
    const marked = quoted({ quote: of, text: leadMarked(lead ? [...marks.filter(target => target.lead), ...roles].map(target => target.name) : [], value) });
    const ways = [...lead || !roles.length ? [LEAD] : [], ...roles.map(wayOf)];
    offerFile(draft.id, null);
    const { images: pictures, text: noted } = together(draft, words), sending = sendOut(terminalId, sessionId, draft, ways, undefined, to);
    follow(to);
    const going = [ways.includes(LEAD) && post(sending, together(draft, marked).text, pictures), roles.length > 0 && talk(sending, noted, pictures, roles, lead)];
    if (!(await Promise.all(going)).some(Boolean)) goBack();
  };
  // Everything is read from the box as it is at the press, not as it was drawn: a second Enter before the next drawing finds it empty.
  const send = async () => {
    const shown = textNow(), value = shown.trim(), { box: inBox } = draftsOf(terminalId);
    if (!(value || inBox.images.length || inBox.clip || inBox.files.length) || !sendable) return;
    const at = pressAt.current, { at: ranAt, left } = commanded.current;
    if (left === inBox && at - ranAt <= DOUBLE_PRESS_MS) { commanded.current.left = null; return; }
    const action = composerAction(value, kind);
    // What the box runs by itself is for the session it stands in, so it waits for the new one.
    if (action && !open) { setError(t('正在切换运行方式，稍后继续')); return; }
    if (action) { commanded.current = { at, left: null }; void actions.run(action, value); return; }
    // The line over the box says it (whom).
    if ((walk.current?.to ?? inBox).nobody) return;
    const to = open ? undefined : move?.to ?? undefined, goBack = placeToKeep(to);
    const press: { dropped?: true } = newestSend.current = {}, asked = inBox;
    const proof = walk.current?.to ? walk.current.proof : asked.targets.length ? mentions.proving(asked.id, asked.targets) : null;
    if (proof) {
      const running = readsOf(asked.id), pasted = pastes.current;
      follow(to);
      const borne = await proof, now = draftsOf(terminalId).box;
      if (newestSend.current !== press) return;
      // A picture the box was already reading goes with it; one attached or taken off since is a change like any other.
      const changed = press.dropped || now.id !== asked.id || now.text !== asked.text || textNow() !== shown || now.quote !== asked.quote || seatsOf(now) !== seatsOf(asked)
        || pastes.current !== pasted || !!asked.clip && now.clip !== asked.clip || asked.images.some(picture => !now.images.includes(picture))
        || asked.files.some(file => !now.files.includes(file));
      if (!borne || !openNow.current || running.some(read => read.failed) || changed) { goBack(); return; }
    }
    // The words ↑ brought are the owner's choice of what to send: they make another message of a draft that was sent before, as typing them does.
    if (walk.current !== null) write({ text: walk.current.text, ...walk.current.to });
    const { box: draft } = draftsOf(terminalId), waits = waitTurn(terminalId);
    if (!waits) emptyBox(terminalId);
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
  // A picture pasted, dropped or picked joins the ones that go with the next message; one the runtime would not take as a picture, or past the fourth, goes as a file.
  // Everything attached is read by the window (draft-reads.ts), so it goes on whatever becomes of this view. pastes: how often the owner attached something.
  const pastes = useRef(0);
  // A message takes one video, whose read goes on by itself (draft-reads.ts): the pictures do not wait for it, and stay when it fails. It can go as a plain file then.
  const alsoUnread = (id: string, words: string) => reviseDraft(terminalId, id, ({ unread }) => ({ unread: unread ? `${unread}\n${words}` : words }));
  const attachVideo = (id: string, [file, ...others]: File[]) => {
    const { name } = file;
    if (draftOf(terminalId, id)?.clip || videoRead(id)) { alsoUnread(id, t('一条消息只能附一个视频，请先移除已附的视频。')); return; }
    beginRead(id, { kind: 'video', name, lost: t('视频“{name}”没有读完，请重新附加。', { name }) },
      async (signal, onProgress) => readVideo(file, { signal, onProgress, path: await localFilePath(projectId, file) }),
      (read, reason) => {
        reviseDraft(terminalId, id, () => read ? { clip: read } : {});
        if (reason && draftOf(terminalId, id)) { alsoUnread(id, t('没有附加：{which}。{reason}', { which: name, reason })); offerFile(id, file); }
      });
    // The copy a reload leaves has it from now on.
    reviseDraft(terminalId, id, () => ({}));
    if (others.length) alsoUnread(id, t('一条消息只能附一个视频，这次只附加了“{name}”。', { name }));
  };
  // Pictures, or files and folders, which go to where the agent can open them. Those of a kind attached before go first, so each batch counts what is there by then; what
  // could be added stays when the rest could not. Files wait for those of the pane's other messages too: over SSH they share one link, where two at once can run out of
  // time. take: adds what it can to the draft, and says what is wrong with the rest.
  const readInto = (id: string, kind: 'pictures' | 'files', given: File[], take: (signal: AbortSignal, onProgress: (share: number) => void) => Promise<string | null>) => {
    const count = given.length, name = count === 1 ? given[0].name : kind === 'files' ? t('{count} 个文件', { count }) : t('{count} 张图片', { count });
    const { box: inBox, unsent: aside } = draftsOf(terminalId), ahead = kind === 'files' ? [inBox, ...aside].map(draft => draft.id) : [id];
    const before = ahead.flatMap(readsOf).filter(read => read.kind === kind).map(({ done }) => done);
    beginRead(id, { kind, count, name, lost: t('“{name}”没有添加完，请重新附加。', { name }) }, async (signal, onProgress) => {
      await Promise.all(before);
      if (signal.aborted) return;
      const problem = await take(signal, onProgress);
      if (problem) throw new Error(problem);
    }, (_, reason) => { reviseDraft(terminalId, id, () => ({})); if (reason) alsoUnread(id, reason); });
    reviseDraft(terminalId, id, () => ({}));
  };
  const attachFiles = (id: string, given: File[]) => readInto(id, 'files', given, async (signal, onProgress) => {
    const { files: taken, error: problem } = await takeFiles(terminalId, given, MAX_FILES - (draftOf(terminalId, id)?.files.length ?? 0), { signal, onProgress });
    if (!signal.aborted) reviseDraft(terminalId, id, ({ files: had }) => ({ files: [...had, ...taken.filter(({ path }) => !had.some(file => file.path === path))] }));
    return problem;
  });
  const attachPictures = (id: string, given: File[], each: boolean) => readInto(id, 'pictures', given, async () => {
    const { pictures, error: problem } = await readPictures(given, MAX_PICTURES - (draftOf(terminalId, id)?.images.length ?? 0), each);
    reviseDraft(terminalId, id, ({ images }) => ({ images: [...images, ...pictures.filter(picture => !images.includes(picture))].slice(0, MAX_PICTURES) }));
    return problem;
  });
  // The owner's answer to the offer of a video that could not be read; what was said of it goes with it.
  const answerOffer = (attached: boolean) => {
    const file = offeredFile(box.id);
    offerFile(box.id, null); write({ unread: undefined });
    if (file && attached) { pastes.current++; attachFiles(box.id, [file]); }
    input.current?.focus();
  };
  // each: several came at once, and each one left out is told.
  const attach = (given: File[], each = false) => {
    wakeUp();
    const id = holdBox(terminalId), coming = countRead(readsOf(id).filter(({ kind }) => kind === 'pictures')), room = MAX_PICTURES - (draftOf(terminalId, id)?.images.length ?? 0) - coming;
    const videos = given.filter(isVideo), pictured = given.filter(file => !videos.includes(file) && isPicture(file)).slice(0, Math.max(0, room));
    const plain = given.filter(file => !videos.includes(file) && !pictured.includes(file));
    setError(null); pastes.current++; offerFile(id, null);
    reviseDraft(terminalId, id, () => ({ unread: undefined, notRead: undefined }));
    if (videos.length) attachVideo(id, videos);
    if (plain.length) attachFiles(id, plain);
    if (pictured.length) attachPictures(id, pictured, each);
  };
  // Copied files may come with their names as words, and are attached. Copied words may come with a picture of them, and the words are what is pasted.
  const pasteFiles = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { clipboardData } = event, first = pastedPicture(clipboardData);
    const given = [...clipboardData.items ?? []].flatMap(item => (item === first || item.kind === 'file') && item.getAsFile() || []);
    if (!given.length || !first && given.every(({ type }) => type.startsWith('image/'))) return;
    event.preventDefault(); attach(given, true);
  };
  const picker = useRef<HTMLInputElement>(null), picked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...event.target.files ?? []];
    // The same file can be picked again.
    event.target.value = '';
    if (files.length && writable) attach(files, true);
    input.current?.focus();
  };
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  const dragOver = (event: DragEvent) => { if (carriesFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = writable ? 'copy' : 'none'; setDropping(writable); } };
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault(); setDropping(false);
    if (writable) attach([...event.dataTransfer.files]);
  };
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
    const bridge = nativeBridge(), result = await (options ? bridge?.interrupt(terminalId, sessionId, options) : bridge?.interrupt(terminalId, sessionId))?.catch(failure);
    const newest = newestStop.current === ask;
    if (newest) setStopAsk(current => current && result?.ok ? { ...current, answered: true } : null);
    // The stop takes back the request before main answers, which ends the wait: that background work was not stopped is told all the same.
    if ((newest || background) && result && !result.ok) setError(errorWords(result.error));
  };
  const stop = () => interrupt();
  const keyed = useSteady((event: KeyboardEvent<HTMLTextAreaElement>) => {
    pressAt.current = event.timeStamp;
    if (event.nativeEvent.isComposing) return;
    if (mentions.keys(event) || palette.keys(event)) return;
    if (!palette.open) {
      if (event.key === 'Escape') { if (stoppable && open) { event.preventDefault(); void stop(); } return; }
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
    <textarea ref={input} rows={1} value={text} disabled={!writable} aria-label={t('给 {name} 发消息', { name: agent })} {...aria} placeholder={hint}
      {...fullHint} onChange={changed} onFocus={focused} onBlur={blurred} onKeyDown={pressed} onSelect={selected} onPaste={pasted} />
  </BoxWords>, [terminalId, walked, text, writable, agent, hint, currentLanguage(), JSON.stringify([aria, fullHint])]); // eslint-disable-line react-hooks/exhaustive-deps -- by value
  // An unsent draft returns to the box whole, by the owner's click; what the box holds then takes its place among the unsent ones.
  const take = (id: string) => { takeUnsent(terminalId, id); settle(); };

  // The working line and a request card speak as the conversation's turns do: the lead's role and the model's mark. The same speaker while what
  // names it stays, so the conversation is not made again for it.
  // The turns a reopened conversation brought name no model: they keep the one it opened on, whatever is chosen before the first new turn.
  const named = useMemo(() => entries.find(entry => entry.model)?.model ?? null, [entries]), openedOn = useRef<string | null>(null);
  if (!named && entries.length) openedOn.current ??= model.model;
  const firstModel = openedOn.current ?? named ?? model.model;
  const voice = useMemo(() => model.model ?? latestModel(entries), [model.model, entries]), lead = useLeadSpeaker(projectId, kind, voice);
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
  const opening = model.opener === null ? undefined : model.receipts[model.opener], returned = turnStatus !== 'completed' && opening === 'rejected';
  const latest = useMemo(() => unknown || !settled || returned ? null
    : latestResult(entries.filter(entry => !isNotice(entry)), { idle: true, interrupted: stopped, stopped, failure: failed ? why ?? turnFailed(agent) : undefined, facts }),
  [entries, settled, returned, stopped, failed, unknown, why, facts]);
  // A round that failed before any reply has its retry under the line that says why, but not while its message may have arrived all the same.
  const result = latest?.unanswered ? null : latest, unanswered = latest?.unanswered && opening !== 'unknown' ? latest : null;
  // The handlers the conversation calls keep one identity and run the newest closure, so a key typed in the box gives the conversation nothing new.
  // Only the owner's click on a message's 引用 gets to quoteMessage.
  const quoteMessage = useSteady((who: string, words: string) => { const excerpt = quoteExcerpt(ownWords(words)); if (excerpt) { write({ quote: { who, excerpt } }); input.current?.focus(); } });
  const continueWith = useSteady((prefill?: string) => { if (prefill && !textNow()) edit(prefill); input.current?.focus(); });
  const retry = useSteady((request: string) => {
    const asks = latest?.asks ?? [];
    if (asks.some(ask => ask.imagesOmitted)) return;
    // Messages with a video or files go again one by one, as each names its own; one that lacks some pictures waits for the owner.
    if (asks.some(ask => { const { video, files: named } = splitNotes(ask.text); return !!video || named.length > 0; })) for (const { text: words, images = [] } of asks) {
      const again: Draft = { ...blankDraft(), ...apart({ text: words, images: [...images] }) };
      if (again.missing) setAside(terminalId, [again]); else void tellLead(again);
    } else void tellLead({ ...blankDraft(), text: request, images: requestImages(entries) });
  }), resendPrompt = useSteady(resend);
  const whyCard = useSteady((id: string) => returnedWords(keptReason(model.reasons[id]), agent) ?? unexplained(agent));
  // A member quotes the room's record of the owner's message. Where the lead got that message as well its bubble goes by the runtime's id, so the quote is told
  // that one before it looks for it (ReplyQuote.tsx).
  const quoteClicked = (event: MouseEvent<HTMLElement>) => {
    const ask = (event.target as Element).closest<HTMLElement>('[data-ask]'), id = ask?.dataset.ask && leadMessageOf(terminalId, ask.dataset.ask);
    const bubble = id && entries.find(entry => entry.role === 'user' && model.items[entry.id]?.content.clientMessageId === id);
    if (bubble) ask!.dataset.ask = bubble.id;
  };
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
    open, writable, locked, working, stopping, waiting, settled, result, unanswered, stopped, unknown, startLine, errorLine, denial, retrying, noticeLine, checkNotice, roomInserts, receipts,
    paused, waitingFor, restoring, newRequests, start: tail.earlier, earlier, morePages: tail.hasEarlier, ready, content, reader,
    onError, onOpenLink, setError, quoteMessage, continueWith, retry, whyCard, resendPrompt, discardPrompt, sendNow, showEarlier };
  // Made again only when one of its values changes: every value is listed in the view, in the same order on every render. Once more as the card is hidden, so
  // its working line's clock waits, and then not until it shows.
  const conversation = useHeld(paused, () => conversationOf(view), [...Object.values(view), currentLanguage()]);

  // What is being read for the drafts, begun or ended: its progress is the chips' own to draw.
  useSyncExternalStore(watchReads, readsNow, readsNow);
  const filming = videoRead(box.id), adding = readsOf(box.id).filter(({ kind }) => kind === 'files');
  // That somebody may have got it already is said in the list and in the box alike.
  const unsure = (draft: Draft) => isUnsure(terminalId, draft) && t('送达状态未知，重发可能重复');
  // One that waits to go by itself says what for.
  const waitsFor = ({ id, waits }: Draft) => {
    const film = videoRead(id), file = readsOf(id).some(({ kind }) => kind === 'files');
    if (!waits) return film ? t('正在读取视频…') : file && t('正在添加文件…');
    return film ? t('正在读取视频，读完后自动发送。') : file ? t('正在添加文件，完成后自动发送。') : readsOf(id).length ? t('正在读取图片，读完后自动发送。') : t('等前一条消息发出后自动发送。');
  };
  const boxNotes = [unsure(box), picturesLost(box, t), readsLost(box, t)].filter(Boolean);
  // A reason is never left out: words told in full above the list are pointed to.
  const unsentWords: UnsentWords = { t, lead: speaker.name, alerts: true, wayOf, unsure, labelOf: target => memberLabel(target, t),
    missed: (name, seat, unknown, reason) => missedWords([{ name, seat, status: unknown ? 'unknown' : 'failed', reason }]),
    reasonOf: (kept, { name, lead, unknown }) => {
      const words = returnedWords(kept, lead ? agent : name);
      return unknown ? words : toldAtEnd(words) || !words && lead && startLine ? t('原因见上方提示。') : words ?? unexplained(lead ? agent : '');
    } };
  const about = (item: Draft) => [aboutUnsent(item, unsentWords), attachedWords(item, t)].filter(Boolean).join(' · ');
  const rows = unsent.map((item): UnsentRow => ({ id: item.id, words: item.text || item.quote && markedWords(item.quote.excerpt, speaker.lead, speaker.members), about: about(item),
    waiting: waitsFor(item), unread: item.unread, why: whyUnsent(item, unsentWords), take: writable ? () => take(item.id) : undefined }));
  const takeMoved = async (sending: Sent) => {
    const result = await nativeBridge()?.interrupt(terminalId, sessionId, { takeBack: sending.messageId }).catch(failure);
    if (result?.ok && (result.value as { takenBack?: boolean } | null)?.takenBack) { takeHeld(sending); settle(); input.current?.focus(); }
    else if (result && !refusedOnDraft(sending, LEAD)) setError(result.ok ? t('这条消息已经在发出，没能取回。') : errorWords(result.error));
  };
  rows.push(...heldSends(terminalId).map((sending): UnsentRow => {
    const { draft, messageId, move: to } = sending, lead = draft.targets.filter(target => target.lead);
    return { id: messageId, words: draft.text || draft.quote && markedWords(draft.quote.excerpt, speaker.lead, speaker.members), about: about({ ...draft, targets: lead }),
      waiting: t('等切换到 {agent} 后自动发送。', { agent: adapterOf(to!.agent)?.manifest.label ?? to!.agent }), why: '', take: () => void takeMoved(sending) };
  }));
  const endLine = endWords ?? t('这个会话已经结束'), renew = <button type="button" className="button secondary small" disabled={actions.renewing || actions.reopening}
    onClick={() => { leaveConversation(terminalId, sessionId)(true); dismissNative(terminalId); }}>{t('开始新的对话')}</button>;
  return <div className={`reading-view${dropping ? ' is-dropping' : ''}${mentions.open ? ' is-listing' : ''}`} data-agent={kind} data-native-session={sessionId} onDragOver={dragOver} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }} onDrop={drop}>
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
    {box.unread && <p className="form-error native-error" role="alert">{box.unread}</p>}
    {(whom.nobody || whom.gone) && <p className="form-error native-error" role="alert">{whomLost({ ...box, ...brought?.to }, t)}</p>}
    {resumable ? <NativeCutOff terminalId={terminalId} agent={kind} name={agent} reason={cutOff ? model.session?.reason ?? null : endLine} conversation={model.conversation}>
      {!cutOff && renew}</NativeCutOff> : over && <div className="native-ended"><span>{endLine}</span>{renew}</div>}
    {carried.length > 0 && <div className="reading-attachments" role="status"><ImageIcon size={14} />{t('已附加 {count} 张图片，随下一条消息发送', { count: carried.length })}
      <UserImages images={carried} onRemove={index => write({ images: carried.filter((_, at) => at !== index) })} /></div>}
    <VideoChip clip={clip} reading={filming} offer={offeredFile(box.id)?.name} onStop={() => { if (filming) stopRead(box.id, filming); input.current?.focus(); }}
      onRemove={() => { write({ clip: null }); input.current?.focus(); }} onAttach={() => answerOffer(true)} onDismiss={() => answerOffer(false)} />
    <FileChips files={files} adding={adding} onStop={read => { stopRead(box.id, read); input.current?.focus(); }}
      onRemove={file => { write({ files: files.filter(each => each !== file) }); input.current?.focus(); }} />
    {unsentList(rows, t, Warning)}
    {boxNotes.length > 0 && <div className="reading-attachments" role="status">{boxNotes.map(note => <span key={note as string}>{note}</span>)}</div>}
    {quote && <QuoteChip quote={quote} lead={speaker.lead} members={speaker.members} onRemove={() => { write({ quote: null }); input.current?.focus(); }} />}
    {!!actions.membersAsk && <NewConversationAsk count={actions.membersAsk}
      onAnswer={stop => { actions.answerMembers(stop); if (!stop) input.current?.focus(); }} />}
    {commandList(palette)}
    <VoiceUndoBar id={terminalId} />
    {move && <div id={moveId} className="reading-attachments" role="status">{move.line}</div>}
    <div className={`reading-composer${writable ? '' : ' is-locked'}`}>
      <MentionPalette mentions={mentions} />
      {targets.length > 0 && <MentionTargets targets={targets} onRemove={seat => { mark(targets.filter(member => member.seat !== seat)); input.current?.focus(); }} />}
      {words}
      <input ref={picker} type="file" hidden multiple onChange={picked} />
      <button type="button" className="icon-button" disabled={!writable} title={t('附加图片、视频或文件')} aria-label={t('附加图片、视频或文件')}
        onClick={() => picker.current?.click()}><Paperclip size={16} /></button>
      <VoiceButton terminalId={terminalId} sessionId={null} name={agent} size={16} disabled={!writable} onError={setError} />
      {listener}
      {fullHint['aria-describedby'] && <span id={hintId} style={HIDDEN_NOTE}>{shownHints[0]}</span>}
      {stoppable && <button type="button" className="icon-button" disabled={!open} title={stopping ? t('正在停止') : t('中断（Esc）')} aria-label={t('中断（Esc）')}
        aria-busy={stopping} onClick={() => void stop()}>{stopping ? <CircleNotch size={16} className="loading-spinner" /> : <Stop size={16} weight="fill" />}</button>}
      <button type="button" className="icon-button reading-send" title={t('发送')} aria-label={t('发送')} aria-describedby={move ? moveId : undefined} 
        disabled={!sendable || !(text.trim() || carried.length || clip || files.length)}
        onClick={event => { pressAt.current = event.timeStamp; void send(); }}><PaperPlaneRight size={16} weight="fill" /></button>
    </div>
  </div>;
}

export function NativeSessionView({ terminalId, projectId, autoFocus = false, switchState = null, handoff, decision = null, waitingFor = null, roleAwaiting,
  paused = false, onError, onOpenLink }: Omit<SessionProps, 'entry'>) {
  const entry = useNativeEntry(terminalId, true);
  return nativeShown(entry) ? <NativeSession key={entry.model.identity!.runtimeSessionId} terminalId={terminalId} projectId={projectId} entry={entry} autoFocus={autoFocus}
    switchState={switchState} handoff={handoff} decision={decision} waitingFor={waitingFor} roleAwaiting={roleAwaiting} paused={paused}
    onError={onError} onOpenLink={onOpenLink} /> : null;
}
