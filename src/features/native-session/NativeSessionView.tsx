// A session that runs without a terminal: the Claude Agent SDK on the API key, or Codex's app-server. The events the main process publishes are the
// data; the view is the reading view's own: the conversation is native-entries.ts's ConversationEntry[] drawn by ConversationFeed, with the same
// scroll, working line, result card and message box. Only what a terminal session does not have is added at the end of the timeline: the requests
// waiting on the owner and the question about a run-mode change.
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type RefObject } from 'react';
import { isRoutingCommand } from '../../shared/routing-command.ts';
import { ArrowDown, CircleNotch, Image as ImageIcon, PaperPlaneRight, Stop } from '@phosphor-icons/react';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { t } from '../../shared/i18n';
import { fullHintProps, HIDDEN_NOTE, useFittingHint } from '../../shared/useFittingHint';
import { nextOf, wakeAt } from '../../shared/useNow.ts';
import { actionText } from '../agents/action-text';
import { roleOf, roleRuns } from '../../shared/role-steps.ts';
import { dictateInto, voiceBoxChanged } from '../voice/voice-input';
import { VoiceButton } from '../voice/VoiceButton';
import { VoiceUndoBar } from '../voice/VoiceUndoBar';
import { ConversationDecorations, ConversationFeed, RoleStepLabel, latestModel, useLeadSpeaker, type FeedInsert } from '../reading/ConversationFeed';
import { blocks, commandList, composerAria, isCommandDraft, latestResult, leadMarked, MentionPalette, missedWords, MentionTargets, OwnerDecisionLine, pastedPicture,
  PendingPromptEntries, QuoteChip, quoteExcerpt,
  ResultActions, ResultChecks, ResultLead, ResultStatus, sendToRoom, TimelineStep, turnOpen, useCommandPalette, useComposerHistory, useMentions,
  useStickToBottom, useVisibleTail, UserImages, withQuote, WorkingLine, type MentionTarget, type MessageQuote, type PendingPrompt } from '../reading/feed-parts';
import type { RoomMember } from '../../shared/room-types.ts';
import type { ConversationEntry, OwnerDecision } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import { nativeBridge, type NativePendingInput, type SwitchState } from './native-bridge.ts';
import type { Handoff } from './draft-handoff.ts';
import { takeFirstMessage } from '../../shared/first-message.ts';
import { nativeEntries, nativePending, nextQueued, runningStep, sentTexts, shellRound, type NativePending, type SentMessage } from './native-entries.ts';
import { composerAction, type ListLine } from './native-composer.ts';
import { isNotice } from './native-notices.ts';
import { canSend, isCutOff, isOver, isWorking, type NativeModel, type RoutingNotice } from './native-model.ts';
import { NativeCutOff } from './NativeCutOff';
import { MAX_PICTURES, readPictures } from './native-pictures.ts';
import { dismissNative, loadEarlierNativeHistory, nativeShown, resolveSwitch, useNativeEntry, type NativeEntry } from './native-store.ts';
import { BillingLink } from './native-billing-link.ts';
import { NativeRequestCard } from './NativeRequestCard';
import { NativePanel } from './NativePanel';
import { fastFallbackText, NativeToast } from './NativeToast';
import { useComposerActions } from './useComposerActions.ts';
import { useNativeCommands } from './useNativeCommands.ts';
import { asksChoice, asksMode, ModeQuestion, SwitchLine, SwitchQuestion } from './SwitchNotice';
import { consoleCheck, noticeTold, noticeWords, oneMessagePerTurn, queuedNote, reasonWords, sentence, switchLine, turnFacts, turnFailed } from './native-words';
import './native-session.css';
// The room's earlier conversations load as a chunk of their own, so the history never stands between a new session and its message box.
// Both are skipped while their props stay the same: typing in the box or the session's own news redraws neither.
const RoomHistory = lazy(() => import('../room/RoomHistory').then(module => ({ default: memo(module.RoomHistory) })));
const RoomLiveSource = lazy(() => import('../room/RoomLive').then(module => ({ default: memo(module.RoomLiveSource) })));

const hints = () => [t('给它发消息 · Enter 发送，Shift+Enter 换行'), t('给它发消息 · Enter 发送'), t('给它发消息'), t('发消息')];
const failure = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });
const NO_PICTURES: string[] = [];
// The routing notice each session last told, by sequence: kept past a view's remount, so one notice pops once.
const toldRouting = new Map<string, number>();

// The note of a routing notice (the model keeps a replayed one only while it is news: native-model.ts), told once per sequence. Fast running the normal tier is two seconds; a resumed
// conversation's model or thinking level gone is main's sentence, which names models and stays until the owner closes it or another notice comes.
function useRoutingNote(sessionId: string, notice: RoutingNotice | null): { text: string; dismiss?: () => void } | null {
  const [shown, setShown] = useState<{ sessionId: string; notice: RoutingNotice } | null>(null);
  useEffect(() => {
    if (!notice || toldRouting.get(sessionId) === notice.sequence) return;
    toldRouting.set(sessionId, notice.sequence); setShown({ sessionId, notice });
  }, [sessionId, notice]);
  useEffect(() => {
    if (shown?.notice.reason !== 'fast_unsupported') return;
    const timer = setTimeout(() => setShown(null), 2000);
    return () => clearTimeout(timer);
  }, [shown]);
  // A note belongs to the session that told it: another session in this view shows none of it.
  if (shown?.sessionId !== sessionId) return null;
  const told = shown.notice;
  return told.reason === 'model_fallback' ? { text: told.text, dismiss: () => setShown(null) } : { text: fastFallbackText(told.fast) };
}

// A function of one identity for the view's life that runs the newest `run`: what it is handed to never sees a new function.
function useSteady<A extends unknown[], R>(run: (...args: A) => R) {
  const latest = useRef(run);
  latest.current = run;
  return useCallback((...args: A) => latest.current(...args), []);
}

// The requests that came while the session was shown, from the last commit's: those it was restored or opened with are only learned.
type Requests = { known: ReadonlySet<string>; fresh: ReadonlySet<string> };
function useNewRequests(ids: readonly string[], restoring: boolean) {
  const committed = useRef<Requests | null>(null), key = ids.join('\n');
  const next = useMemo((): Requests => {
    const last = committed.current;
    if (restoring || !last) return { known: new Set(ids), fresh: new Set() };
    return { known: new Set([...last.known, ...ids]), fresh: new Set([...last.fresh, ...ids.filter(id => !last.known.has(id))]) };
  }, [key, restoring]); // eslint-disable-line react-hooks/exhaustive-deps -- the ids by value
  useLayoutEffect(() => { committed.current = next; }, [next]);
  return next.fresh;
}

// Everything the conversation and the lines at its end are drawn from; the handlers are steady (useSteady).
type ConversationView = {
  terminalId: string; projectId: string; sessionId: string; kind: AgentProvider; transport: string; model: NativeModel; entries: ConversationEntry[];
  pending: NativePending; change: SwitchState | null; decision: OwnerDecision | null; speaker: ReturnType<typeof useLeadSpeaker>;
  open: boolean; working: boolean; waiting: boolean; settled: boolean; result: ReturnType<typeof latestResult>; stopped: boolean; unknown: boolean;
  errorLine: string | null; retrying: boolean; noticeLine: string; checkNotice: boolean; roomInserts: readonly FeedInsert[];
  // Still replayed or restored (nothing enters with motion), and the requests that came while the session was shown (each rises in once).
  restoring: boolean; newRequests: ReadonlySet<string>;
  // The first block drawn, whether the room's history above waits, and whether the conversation has earlier blocks or pages of its own.
  start: number; earlier: boolean; morePages: boolean; ready: boolean; content: RefObject<HTMLDivElement | null>;
  onError: (message: string) => void; onOpenLink: (target: string) => void; setError: (message: string | null) => void;
  quoteMessage: (who: string, words: string) => void; continueWith: (prefill?: string) => void; retry: (request: string) => void;
  resendPrompt: (prompt: PendingPrompt) => void; discardPrompt: (prompt: PendingPrompt) => void; sendNow: () => void; showEarlier: () => void;
};

// The conversation, with what the agent is doing, the result of the latest round and the requests waiting at its end.
function conversationOf(view: ConversationView) {
  const { terminalId, projectId, sessionId, kind, model, entries, pending, change, speaker, open, working, result, errorLine, noticeLine } = view;
  // What the agent is doing, written at the end of the conversation the way the reading view writes it.
  const step = runningStep(entries);
  // A role call names its role and task here as in the feed (a wait or stop names only the run, which earlier calls told).
  const roleLabel = step && roleOf(step) ? <RoleStepLabel tool={step} projectId={projectId} runs={roleRuns(entries.flatMap(entry => entry.tool ? [entry.tool] : []))} /> : null;
  // The working line is the round's own: a new round counts from its own start, and a long silence in it is told.
  const round = model.round;
  const status = view.waiting ? <div className="reading-status is-waiting" role="status">{t('等你确认')}</div>
    : working ? <WorkingLine key={round ? `${sessionId}:${round.id}:${round.startedAt}` : sessionId} agent={kind} startedAt={round?.startedAt} lastActivityAt={round?.lastActivityAt}
      label={model.compacting ? t('正在压缩上下文') : roleLabel ?? (step ? t('正在{step}', { step: actionText(step) }) : t('正在思考'))} />
    : view.decision ? <OwnerDecisionLine projectId={projectId} decision={view.decision} /> : null;
  const resultStatus = result && <ResultStatus result={result} taskTitle={undefined} />;
  // A round a "!" line drove has no message to send again, so it offers no retry (nor any other action under it).
  const resultActions = result && !shellRound(entries) && <>
    {result.kind === 'code' && <ResultChecks result={result} />}
    <ResultActions result={result} projectId={projectId} canSend={open} onContinue={view.continueWith} onRetry={() => view.retry(result.request)} onError={view.setError} />
  </>;
  const last = entries.at(-1), statusInTurn = turnOpen(entries) && pending.prompts.every(prompt => pending.queued.has(prompt.id));
  // The messages not in the conversation yet go after its last turn, among the room's items there by the time they were sent; the tail stays last.
  const inserts = [...view.roomInserts, ...pending.prompts.map(message => ({ key: `pending:${message.id}`, at: message.at, keep: true, pending: true, text: message.text,
    node: <PendingPromptEntries prompts={[message]}
    queued={prompt => pending.queued.has(prompt.id)} undelivered={prompt => pending.lost.has(prompt.id)} onResend={view.resendPrompt} onDiscard={view.discardPrompt}
    queuedNote={queuedNote(view.transport)} lead={speaker.lead} members={speaker.members} onSendNow={view.sendNow}
    sendNow={prompt => oneMessagePerTurn(view.transport) && working && open && prompt.id === nextQueued(pending)} /> }))];
  const afterFeed = <>
    {status && !statusInTurn && <TimelineStep at={pending.prompts.at(-1)?.at ?? last?.at} kind="agent" who={speaker.name} detail={speaker.detail}
      state={working ? 'running' : null} agent={kind} mark={speaker.mark}>{status}</TimelineStep>}
    {(switchLine(change) || errorLine || noticeLine || view.checkNotice || model.requests.length > 0 || asksChoice(change) || asksMode(model.modeChange)) && <div className="native-tail">
      <SwitchLine state={change} />
      {errorLine && (view.stopped || view.unknown ? <p className="reading-status" role="status">{errorLine}</p>
        : <p className="form-error" role="alert">{errorLine}{view.retrying ? ` · ${t('正在重试')}` : ''}</p>)}
      {noticeLine && <p className="reading-status" role="status">{noticeLine}</p>}
      {view.checkNotice && <BillingLink projectId={projectId} />}
      {model.requests.map(request => <div key={request.id} className="native-request-slot" data-enter={view.newRequests.has(request.id) ? 'card' : undefined}>
        <NativeRequestCard request={request} terminalId={terminalId} sessionId={sessionId} who={speaker.name} mark={speaker.mark} /></div>)}
      <SwitchQuestion terminalId={terminalId} sessionId={sessionId} state={change} />
      <ModeQuestion terminalId={terminalId} sessionId={sessionId} state={model.modeChange} />
    </div>}
  </>;
  const pages = model.history, opening = view.restoring && !entries.length && !pending.prompts.length;
  return <ConversationDecorations.Provider value={{ start: view.start, hasEarlier: view.earlier, restoring: view.restoring,
    status: statusInTurn ? status : null, running: working, anchor: result?.anchor, ended: resultStatus,
    asks: result?.asks, beforeResult: result && <ResultLead result={result} />, afterResult: resultActions,
    quote: { disabled: open ? null : t('输入框暂时不可用，等它可用后再引用'), pick: view.quoteMessage },
    frame: { ref: view.content, style: { visibility: entries.length && !view.ready ? 'hidden' : undefined }, before: <>
      {view.morePages && <button type="button" className="text-button reading-earlier" disabled={pages.loading} onClick={view.showEarlier}>{t('显示更早的对话')}</button>}
      {pages.error && <p role="status">{pages.error}</p>}
      {opening && <p className="reading-status is-opening" role="status"><CircleNotch size={14} className="loading-spinner" />{t('正在打开对话…')}</p>}</> } }}>
    <ConversationFeed entries={entries} agent={kind} projectId={projectId} live={!view.settled} inserts={inserts} onError={view.onError} onOpenLink={view.onOpenLink}>{afterFeed}</ConversationFeed>
  </ConversationDecorations.Provider>;
}

type SessionProps = {
  terminalId: string; projectId: string; entry: NativeEntry; autoFocus: boolean; switchState?: SwitchState | null; handoff: Handoff;
  // The agent's message that waits on the owner's decision (@主人), from main's state of the terminal.
  decision?: OwnerDecision | null;
  onError: (message: string) => void; onOpenLink: (target: string) => void;
};

// The view of a known session (exported for its tests); NativeSessionView below finds the terminal's session and shows this.
export function NativeSession({ terminalId, projectId, entry, autoFocus, switchState = null, handoff, decision = null, onError, onOpenLink }: SessionProps) {
  const { model } = entry, identity = model.identity!, kind = identity.provider, sessionId = identity.runtimeSessionId, change = resolveSwitch(switchState, entry);
  const manifest = adapterOf(kind)!.manifest, agent = manifest.label;
  const [text, setText] = useState(''), [sent, setSent] = useState<SentMessage[]>([]), [discarded, setDiscarded] = useState<ReadonlySet<string>>(new Set()), [error, setError] = useState<string | null>(null);
  // What a switch carries in: pictures that go with the next message, and messages the previous session never delivered. Neither is ever sent by itself.
  const [carried, setCarried] = useState<string[]>([]), [unsent, setUnsent] = useState<NativePendingInput[]>([]);
  // One quoted message waits for the next message; the newest wins.
  const [quote, setQuote] = useState<MessageQuote | null>(null);
  // A file is being dragged over the view (the box takes it as a picture).
  const [dropping, setDropping] = useState(false);
  // What the room's roles say, which the conversation takes between its turns by time (src/features/room).
  const [roomInserts, setRoomInserts] = useState<readonly FeedInsert[]>([]);
  const box = useRef<HTMLTextAreaElement>(null), scroller = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => { if (caret.current !== null) { box.current?.setSelectionRange(caret.current, caret.current); caret.current = null; } });
  // Both providers use the same native controls; a new conversation shuts this binding's box until its replacement arrives.
  const actions = useComposerActions({ projectId, terminalId, sessionId, agent: kind, clear: () => edit(''), restore: words => setText(current => current || words), onError: setError });
  const routingNote = useRoutingNote(sessionId, model.routingNotice);
  const locked = handoff.locked, open = canSend(model) && !locked && !actions.renewing, over = isOver(model);
  const working = !over && (isWorking(model) || model.compacting), waiting = model.session?.state === 'waiting';
  const entries = useMemo(() => nativeEntries(model, sent), [model, sent]);
  const pending = useMemo(() => nativePending(model, sent, discarded), [model, sent, discarded]);
  const cutOff = isCutOff(model), closedHint = cutOff ? t('连接已断开，重新连接后可以继续发消息') : t('会话已结束，不能再发消息');
  const shownHints = open ? hints() : [locked ? t('正在切换运行方式，稍后继续') : actions.renewing ? t('正在开始新的对话') : closedHint];
  const hint = useFittingHint(box, shownHints) || shownHints.at(-1)!, hintId = `native-hint-${terminalId}`, fullHint = fullHintProps(shownHints, hint, hintId);

  // The box's helpers, the reading view's own: ↑↓ through what was sent (the replayed history included), the "/" list of the commands the session runs without
  // a terminal, and "@" for a file. Nothing opens while the box is shut. Every change of the box's words that is not the owner's walk through the
  // history goes through edit, which leaves that walk and opens the list again.
  const sentRef = useRef<string[]>([]);
  sentRef.current = useMemo(() => sentTexts(entries, pending.prompts), [entries, pending]);
  const recall = useComposerHistory({ messages: () => sentRef.current, draft: text, setDraft: setText, input: box });
  // Model routing owns /model, /effort and /fast in a native session, so its list never offers them.
  const listed = useNativeCommands(terminalId, sessionId, open && text.startsWith('/'), model.session?.state);
  const commands: readonly ListLine[] = useMemo(() => listed.filter(command => !isRoutingCommand(command.name)), [listed]);
  const palette = useCommandPalette({ id: terminalId, commands, draft: text, blocked: !open, recalled: recall.recalled, showEmpty: false, menu: actions.menu,
    note: open && composerAction(text, kind)?.kind === 'shell' ? { name: '!', description: t('运行命令，输出会进入对话'), source: 'builtin' } : null,
    complete: command => { if (actions.menu) { actions.choose(command.name); return; } edit(`${command.name} `); box.current?.focus(); }, send: () => void send(), close: actions.close });
  const edit = (value: string) => { setText(value); palette.dismiss(false); recall.forget(); actions.forget(); };
  // The members the next message goes to (none: the lead), and the messages sent to members from this terminal's box.
  const [targets, setTargets] = useState<MentionTarget[]>([]);
  const mentions = useMentions({ projectId, terminalId, draft: text, input: box, disabled: !open || isCommandDraft(text), edit, onError: setError, targets, onTargets: setTargets,
    reveal: () => toBottom() });

  // New steps keep the end in view while the owner is at the end; scrolling up pauses that until they come back. A new request waits at the end of the
  // conversation, so it pulls the view down to it.
  const { stuck, unseen, toBottom, ready, holdPosition } = useStickToBottom(scroller, content, entries, sessionId);
  // The conversation opens on its last two screens. Reaching the top while scrolled up draws a page more of what the window holds, then main's earlier
  // pages (an older main has none: the window shows what it holds), and only then the room's history above.
  const grouped = useMemo(() => blocks(entries, true), [entries]), pages = model.history;
  const tail = useVisibleTail(grouped, sessionId, scroller, stuck, holdPosition, { hasEarlier: pages.hasEarlier && !!nativeBridge()?.historyPage,
    loading: pages.loading, loadEarlier: () => loadEarlierNativeHistory(terminalId) });
  // The room's history above waits until the session is shown (its snapshot in, no longer starting: a resume replays for a while) and the conversation
  // has no earlier pages of its own; the room's items older than what is shown wait with those pages.
  const restoring = model.lastSequence === null || model.session?.state === 'starting', earlier = restoring || tail.hasEarlier;
  const showEarlier = useSteady(() => void tail.showEarlier());
  const newRequests = useNewRequests(useMemo(() => model.requests.map(request => request.id), [model.requests]), restoring);
  useEffect(() => {
    const node = scroller.current, sentinel = node?.querySelector('.conversation-feed > .reading-earlier');
    if (!node || !sentinel || !tail.hasEarlier || pages.loading || stuck || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([seen]) => { if (seen.isIntersecting) showEarlier(); }, { root: node, rootMargin: '200px 0px 0px' });
    observer.observe(sentinel); return () => observer.disconnect();
  }, [sessionId, tail.hasEarlier, tail.earlier, pages.loading, stuck]);
  const asked = model.requests.length + (asksChoice(change) ? 1 : 0) + (asksMode(model.modeChange) ? 1 : 0), askedBefore = useRef(0);
  useLayoutEffect(() => { if (asked > askedBefore.current) toBottom(); askedBefore.current = asked; }, [asked]);
  useEffect(() => { if (autoFocus && open) box.current?.focus(); }, [autoFocus, sessionId, open]);

  // The draft goes to main when a switch prepares: the words, the pictures, and the messages never delivered: those carried in and those main refused.
  // One it has queued or read is its own and never offered again.
  // Compared by identity, not by content: a key typed beside an attached picture never writes the picture out again.
  const refused = useMemo(() => pending.prompts.filter(prompt => pending.lost.has(prompt.id)).map(prompt => ({ clientMessageId: prompt.id, text: prompt.text, images: prompt.images })), [pending]);
  useEffect(() => { handoff.offer({ text, images: carried, undelivered: [...unsent, ...refused] }); }, [text, carried, unsent, refused]);
  // A draft that came with the session goes into the box, or beside what was already typed there. One that came back to the box it left (a switch
  // that failed) is there already: it is shown once.
  useEffect(() => {
    const draft = handoff.incoming && handoff.take();
    if (!draft) return;
    const typed = text.trim(), words = draft.text.trim() ? { clientMessageId: crypto.randomUUID(), text: draft.text } : null;
    if (words && !typed) edit(draft.text);
    setCarried(list => [...list, ...draft.images.filter(image => !list.includes(image))]);
    setUnsent(list => [...list, ...(words && typed && typed !== draft.text.trim() ? [words] : []),
      ...draft.undelivered.filter(message => !pending.lost.has(message.clientMessageId) && !list.some(held => held.clientMessageId === message.clientMessageId))]);
  }, [handoff.incoming]);

  // The message goes to the main process as it is; one it refuses is shown no more as sent.
  const post = async (value: string, pictures: string[]) => {
    const bridge = nativeBridge(), id = crypto.randomUUID();
    if (!bridge) return false;
    setError(null); setSent(list => [...list, { id, text: value, images: pictures.length ? pictures : undefined, at: Date.now() }]);
    const result = await bridge.send(terminalId, sessionId, id, value, pictures.length ? pictures : undefined).catch(failure);
    if (!result.ok) { setSent(list => list.filter(message => message.id !== id)); setError(result.error); }
    return result.ok;
  };
  // The owner's first message, written in the pane before this session ran (src/shared/first-message.ts), goes once the session takes messages;
  // one refused comes back to the box.
  useEffect(() => {
    const first = open ? takeFirstMessage(terminalId) : null;
    if (first) void post(first.text, NO_PICTURES).then(sent => { if (!sent) setText(current => current || first.text); });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- taken once, when the box opens
  // The box empties at once. The lead gets the message when nobody or @总指挥 is marked (then with "@总指挥 " and the roles' marks before the words, as
  // the box showed them: the lead's message is the send's one message), and the marked roles get it through main's room at once, even while the lead
  // works; each way goes on its own. When neither took it, the words, pictures, quote and marks come back, unless something new was put there
  // meanwhile. Pictures alone are a message too.
  const send = async () => {
    const value = text.trim(), pictures = carried, quoted = quote;
    if (!(value || pictures.length) || !open) return;
    const action = composerAction(value, kind);
    if (action) { void actions.run(action, value); return; }
    const to = targets, { lead, roles } = mentions.addressed, words = withQuote(quoted?.excerpt, value, quoted?.who);
    const marked = withQuote(quoted?.excerpt, leadMarked(lead ? [...to.filter(target => target.lead), ...roles].map(target => target.name) : [], value), quoted?.who);
    edit(''); setCarried([]); setQuote(null); setTargets([]); setError(null);
    const [led, talked] = await Promise.all([lead || !roles.length ? post(marked, pictures) : false, roles.length ? talk(words, pictures, roles, lead) : false]);
    // What was sent and the reply to it are shown, even when the owner had scrolled up to read.
    if (led || talked) { toBottom(); return; }
    setText(current => current || value); setCarried(current => current.length ? current : pictures); setQuote(current => current ?? quoted);
    setTargets(current => current.length ? current : to);
  };
  const talk = async (words: string, pictures: string[], roles: readonly RoomMember[], withLead: boolean) => {
    const sent = await sendToRoom({ projectId, terminalId, text: words, images: pictures, targets: roles, withLead });
    const said = sent.error ?? (sent.missed.length ? missedWords(sent.missed) : null);
    if (said) setError(said);
    return sent.delivered || sent.waiting;
  };
  const voiceInput = useRef({ open, edit });
  voiceInput.current = { open, edit };
  useLayoutEffect(() => {
    let current = true;
    // A correction that follows swaps the words in place (write); the caret goes after them. One that arrives by itself (focus false) leaves
    // the focus where the owner put it; read is the box's text as it is now, ahead of the state, so words typed a moment ago are never overwritten.
    const write = (value: string, at: number, focus = true) => {
      if (!current || !voiceInput.current.open) return;
      caret.current = at; voiceInput.current.edit(value);
      if (focus) box.current?.focus();
    };
    const unregister = dictateInto(terminalId, words => {
      const node = box.current;
      if (!current || !voiceInput.current.open || !node) return;
      const here = document.activeElement === node, at = here ? node.selectionStart : node.value.length, end = here ? node.selectionEnd : node.value.length;
      const value = node.value.slice(0, at) + words + node.value.slice(end);
      write(value, at + words.length);
      return { at, value };
    }, { available: () => current && voiceInput.current.open, sessionId, write, read: () => box.current?.value ?? '' });
    return () => { current = false; unregister(); };
  }, [terminalId, sessionId]);
  // Any change of the box that dictation did not make (typing, sending, taking a message back) ends the offer to restore the raw words.
  useEffect(() => voiceBoxChanged(terminalId, text), [terminalId, text]);
  // A picture pasted or dropped joins the ones that go with the next message; one the runtime would refuse is refused here, with the reason.
  const attach = async (files: File[]) => {
    const { pictures, error: problem } = await readPictures(files, MAX_PICTURES - carried.length);
    setCarried(list => [...list, ...pictures.filter(picture => !list.includes(picture))].slice(0, MAX_PICTURES));
    setError(problem);
  };
  const pasteImage = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const file = pastedPicture(event.clipboardData)?.getAsFile();
    if (!file) return;
    event.preventDefault(); void attach([file]);
  };
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  const dragOver = (event: DragEvent) => { if (carriesFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = open ? 'copy' : 'none'; setDropping(open); } };
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault(); setDropping(false);
    if (open) void attach([...event.dataTransfer.files]);
  };
  // A message that was never delivered is sent again only by the owner's click; its card goes, and comes back if this one is refused too.
  const discard = (prompt: PendingPrompt) => setDiscarded(list => new Set(list).add(prompt.id));
  const resend = async (prompt: PendingPrompt) => {
    if (!open) return;
    discard(prompt);
    if (!await post(prompt.text, prompt.images ?? NO_PICTURES)) setDiscarded(list => { const rest = new Set(list); rest.delete(prompt.id); return rest; });
  };
  // The owner's stop (Esc or the button) ends the reply and clears the queue; a queued card's 立刻发 ends only the reply, so the queue goes on with it.
  const interrupt = async (options?: { keepQueue: true }) => {
    const bridge = nativeBridge(), result = await (options ? bridge?.interrupt(terminalId, sessionId, options) : bridge?.interrupt(terminalId, sessionId))?.catch(failure);
    if (result && !result.ok) setError(result.error);
  };
  const stop = () => interrupt();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (mentions.keys(event) || palette.keys(event)) return;
    if (!palette.open) {
      if (event.key === 'Escape') { if (working && open) { event.preventDefault(); void stop(); } return; }
      if (recall.keys(event)) return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault(); void send();
  };
  // An unsent message returns to the box by the owner's click, when the box is empty; nothing takes it from here.
  const take = (item: NativePendingInput) => { edit(item.text); setCarried(list => [...list, ...item.images ?? []]); setUnsent(list => list.filter(held => held !== item)); };

  // The working line and a request card speak as the conversation's turns do: the lead's role and the model's mark. The same speaker while what
  // names it stays, so the conversation is not made again for it.
  const voice = useMemo(() => model.model ?? latestModel(entries), [model.model, entries]), named = useLeadSpeaker(projectId, kind, voice);
  const speaker = useMemo(() => named, [named.name, named.detail, named.lead, named.members, kind, voice]); // eslint-disable-line react-hooks/exhaustive-deps -- the mark is kind and voice
  // The latest round, once it has ended, gets its status above the result and its actions under it; a turn that failed says how.
  const settled = !over && model.session?.state === 'idle' && !model.turn.running && !pending.prompts.length && !model.requests.length && !asksChoice(change) && !asksMode(model.modeChange);
  // How the turn ended is the provider's own: its status draws the row (a turn that did not complete is never drawn as done) and the sentence main wrote for
  // it is shown as it is (translated like any interface text). An error event for a limit the provider's notice already tells is not told twice.
  // A turn whose end the provider did not tell (unknown) is neither done nor failed: no check and no result card, a quiet line with its sentence.
  const turnStatus = model.turn.status, failed = turnStatus === 'failed', stopped = turnStatus === 'interrupted', unknown = turnStatus === 'unknown', end = model.turn.end;
  const ended = turnStatus && turnStatus !== 'completed' ? sentence(end?.message ?? model.turn.error) ?? (unknown ? t('本轮已结束，完成状态未知。') : null) : null;
  const noticed = model.limits?.notice?.code !== undefined && model.limits.notice.code === model.error?.code;
  // A session error in words; a bare code (rpc_timeout) that nobody put in words is not shown.
  const why = ended ?? (noticed ? null : reasonWords(model.error?.message));
  // Codex history replay has no turn end or trustworthy interval between its items.
  const facts = useMemo(() => !support(manifest, 'terminal').ok && !end ? { durationMs: null }
    : turnFacts(end, kind, turnStatus === 'completed'), [manifest, end, kind, turnStatus]);
  // The lines of a compaction or a dropped result are no reply and no step of the round: its result is the one it would have without them.
  const result = useMemo(() => unknown ? null : latestResult(entries.filter(entry => !isNotice(entry)), { idle: settled, interrupted: stopped, stopped, failure: failed ? why ?? turnFailed() : undefined, facts }),
    [entries, settled, stopped, failed, unknown, why, facts]);
  // The handlers the conversation calls keep one identity and run the newest closure, so a key typed in the box gives the conversation nothing new.
  // Only the owner's click on a message's 引用 gets to quoteMessage.
  const quoteMessage = useSteady((who: string, words: string) => { const excerpt = quoteExcerpt(words); if (excerpt) { setQuote({ who, excerpt }); box.current?.focus(); } });
  const continueWith = useSteady((prefill?: string) => { if (prefill && !text.trim()) edit(prefill); box.current?.focus(); });
  const retry = useSteady((request: string) => void post(request, NO_PICTURES)), resendPrompt = useSteady((prompt: PendingPrompt) => void resend(prompt));
  const discardPrompt = useSteady(discard), sendNow = useSteady(() => void interrupt({ keepQueue: true }));
  // An error the result card does not carry (the round is still going, or left nothing to show) is a line of its own.
  // A turn that was stopped is told in a quiet line; one that failed, or an error while it runs, is an alert. The provider's notice that a limit was reached
  // comes with when it recovers, only if the provider says when.
  // The words that end a session are told above the box, with the way to a new conversation; the line in the conversation does not say them again.
  const errorLine = !result && why && why !== (over ? reasonWords(model.session?.reason) : null) ? why : null, retrying = !failed && model.error?.willRetry === true;
  // The notice ends when the provider said it recovers: the view draws itself again then, without another event.
  const clock = Date.now(), notice = noticeWords(model.limits?.notice, clock);
  const recovers = nextOf(clock, [model.limits?.notice?.resetsAtMs]), [woken, wake] = useState(0);
  useEffect(() => wakeAt(recovers, () => wake(count => count + 1)), [recovers, woken]);
  // The notice's sentence is said once: when the turn's own line, the result card or the agent's reply to the last message already says it, the notice adds only when
  // it recovers and the console button.
  const replies = useMemo(() => entries.slice(entries.map(entry => entry.role).lastIndexOf('user') + 1).flatMap(entry => entry.role === 'assistant' ? [entry.text] : []), [entries]);
  const noticeText = notice && !noticeTold(model.limits?.notice, [why, ...replies]) ? notice.text : null, noticeLine = notice ? [noticeText, notice.resets].filter(Boolean).join(' · ') : '';
  const checkNotice = !!notice && consoleCheck(model.limits?.notice);
  const view: ConversationView = { terminalId, projectId, sessionId, kind, transport: identity.transport, model, entries, pending, change, decision, speaker, open, working, waiting,
    settled, result, stopped, unknown, errorLine, retrying, noticeLine, checkNotice, roomInserts, restoring, newRequests, start: tail.earlier, earlier, morePages: tail.hasEarlier, ready, content,
    onError, onOpenLink, setError, quoteMessage, continueWith, retry, resendPrompt, discardPrompt, sendNow, showEarlier };
  // Made again only when one of its values changes: every value is listed in the view, in the same order on every render.
  const conversation = useMemo(() => conversationOf(view), Object.values(view)); // eslint-disable-line react-hooks/exhaustive-deps -- the view's values are the deps

  return <div className={`reading-view${dropping ? ' is-dropping' : ''}`} data-agent={kind} data-native-session={sessionId} onDragOver={dragOver} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }} onDrop={drop}>
    <div className="reading-scroll-area">
      <div className="reading-scroll" ref={scroller} tabIndex={0}>
        <Suspense fallback={null}><RoomHistory projectId={projectId} terminalId={terminalId} session={sessionId} scroller={scroller} held={earlier} autoLoad={!stuck}
          onError={onError} onOpenLink={onOpenLink} /></Suspense>
        {conversation}
        <Suspense fallback={null}><RoomLiveSource projectId={projectId} terminalId={terminalId} onError={onError} onInserts={setRoomInserts} /></Suspense>
      </div>
      {!stuck && <div className="reading-latest">
        {unseen > 0 && <span className="reading-unseen" role="status">{t('{count} 条新消息', { count: unseen })}</span>}
        <button type="button" className="icon-button reading-jump" title={t('跳到最新消息')} aria-label={t('跳到最新消息')} onClick={() => toBottom('smooth')}><ArrowDown size={18} /></button>
      </div>}
      {actions.panel ? <NativePanel state={actions.panel} onClose={refocus => { actions.closePanel(); if (refocus) box.current?.focus(); }} onRefresh={actions.refresh} />
        : actions.told ? <NativeToast text={actions.told} /> : routingNote && <NativeToast text={routingNote.text} onDismiss={routingNote.dismiss} />}
    </div>
    {error && <p className="form-error native-error" role="alert">{error}</p>}
    {cutOff ? <NativeCutOff terminalId={terminalId} agent={kind} name={agent} reason={model.session?.reason ?? null} conversation={model.conversation} />
      : over && <div className="native-ended"><span>{reasonWords(model.session?.reason) ?? t('这个会话已经结束')}</span>
      <button type="button" className="button secondary small" disabled={actions.renewing} onClick={() => dismissNative(terminalId)}>{t('开始新的对话')}</button>
    </div>}
    {carried.length > 0 && <div className="reading-attachments" role="status"><ImageIcon size={14} />{t('已附加 {count} 张图片，随下一条消息发送', { count: carried.length })}<UserImages images={carried} onRemove={index => setCarried(list => list.filter((_, at) => at !== index))} /></div>}
    {unsent.length > 0 && <div className="reading-outbox" role="status"><span>{t('未发送的消息')}</span><ul>{unsent.map(item => <li key={item.clientMessageId}><span className="reading-notice-text" title={item.text}>{item.text}</span>
      <div className="reading-notice-actions"><button type="button" className="button small" disabled={!!text.trim() || locked} onClick={() => take(item)}>{t('取回')}</button></div></li>)}</ul></div>}
    {quote && <QuoteChip quote={quote} onRemove={() => { setQuote(null); box.current?.focus(); }} />}
    {commandList(palette)}
    <VoiceUndoBar id={terminalId} />
    <div className="reading-composer">
      <MentionPalette mentions={mentions} />
      {targets.length > 0 && <MentionTargets targets={targets} onRemove={seat => { setTargets(list => list.filter(member => member.seat !== seat)); box.current?.focus(); }} />}
      <textarea ref={box} rows={1} value={text} disabled={!open} aria-label={t('给 {name} 发消息', { name: agent })} {...composerAria(palette, mentions)} placeholder={hint} {...fullHint}
        onChange={event => edit(event.target.value)} onKeyDown={onKeyDown} onSelect={mentions.trackCaret} onPaste={pasteImage} />
      <VoiceButton terminalId={terminalId} sessionId={null} name={agent} size={15} disabled={!open} onError={setError} />
      {fullHint['aria-describedby'] && <span id={hintId} style={HIDDEN_NOTE}>{shownHints[0]}</span>}
      {working && <button type="button" className="icon-button" disabled={!open} title={t('中断（Esc）')} aria-label={t('中断（Esc）')} onClick={() => void stop()}><Stop size={15} weight="fill" /></button>}
      <button type="button" className="icon-button reading-send" title={t('发送')} aria-label={t('发送')} disabled={!open || !(text.trim() || carried.length)} onClick={() => void send()}><PaperPlaneRight size={15} weight="fill" /></button>
    </div>
  </div>;
}

export function NativeSessionView({ terminalId, projectId, autoFocus = false, switchState = null, handoff, decision = null, onError, onOpenLink }: Omit<SessionProps, 'entry'>) {
  const entry = useNativeEntry(terminalId);
  return nativeShown(entry) ? <NativeSession key={entry.model.identity!.runtimeSessionId} terminalId={terminalId} projectId={projectId} entry={entry} autoFocus={autoFocus}
    switchState={switchState} handoff={handoff} decision={decision} onError={onError} onOpenLink={onOpenLink} /> : null;
}
