import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent } from 'react';
import { ArrowDown, Image as ImageIcon, Info, PaperPlaneRight, Stop } from '@phosphor-icons/react';
import type { AgentCommand, ProjectTerminal } from '../../shared/types';
import { leadRoutingFailure, leadRoutingNotices, leadRoutingPending, leadRoutingScope, leadRoutingSnapshot, pendingRoutingWords,
  routingNotice as formatRoutingNotice, subscribeLeadRouting, unverifiedSwitchWords } from '../../shared/lead-routing-notices.ts';
import { dictateInto } from '../voice/voice-input';
import { VoiceButton } from '../voice/VoiceButton';
import { beginScreenPaste, bindApproval, readScreen, useScreen } from '../terminal/terminal-screen';
import { parseAgentScreen, waitingTitle } from '../agents/agent-screen';
import { hasImageLabel, inputImageLabels, isPasteSummary, screenAgent, screenLabel, screenOf, signInScreen, unverifiedScreenCommand } from '../cli-screens/index.ts';
import { autoTrusted } from '../terminal/folder-trust.ts';
import { takeFirstMessage } from '../../shared/first-message.ts';
import { cliDialogShown, cliInputAvailable, cliInputDraft, isAtPrompt, isCliWorking } from './cli-panel';
import { readingState, nextCliState, type CliState } from './reading-state.ts';
import { cliReady, dismissDialog, endDialog, observeDialog, rearmDialog, rememberReady, startDialog } from './reading-ready';
import { popupIdentity } from './popup-identity.ts';
import { WaitingCard } from './WaitingCard';
import { ReadingWelcome } from './ReadingWelcome';
import { typeReadingCommand } from './reading-command';
import { dataUrl, thumbnail } from '../../shared/image-thumbnail';
import { useCliInput, type CliInput } from './cli-input';
import { rememberPicture } from './pasted-pictures';
import { useWelcomeStarting } from './reading-welcome';
import { ReadingTerminalPopup } from './ReadingTerminalPopup';
import { setChoiceVisible, SHOW_TERMINAL_EVENT } from './reading-mode';
import { CliNotice, cliNoticeText } from './CliNotice';
import { hasEditingFocus, isTyping, markTyping } from './typing';
import { useHeldTrue } from './useHeldTrue';
import { useStickToBottom } from './useStickToBottom';
import { useReadingHistory } from './useReadingConversation';
import { blocks, useVisibleTail } from './useVisibleTail';
import './reading.css';
import './reading-flow.css';
import { t } from '../../shared/i18n';
import { isRoutingCommand, openSeats, readRoutingCommand } from '../../shared/routing-command.ts';
import { termWords } from '../../shared/reason-words/term.ts';
import { composerHints } from './composer-hints';
import { fullHintProps, HIDDEN_NOTE, useFittingHint } from '../../shared/useFittingHint';
import { useMentions } from './useMentions';
import { MentionPalette, MentionTargets } from './MentionPalette';
import { leadMarked, sendToRoom, splitTargets, type MentionTarget } from './room-mentions.ts';
import { useComposerHistory } from './useComposerHistory';
import { useCommandPalette } from './useCommandPalette';
import { commandList, composerAria } from './CommandList';
import { isTypedCommand, matchesPrompt, normalizePrompt, pendingPromptCards, reconcileOutbox, sameMessage as matchesDraft,
  type PendingPrompt, type WaitingAttempt, type WaitingMessage } from './pending-prompts';
import { usePendingPrompts } from './usePendingPrompts';
import { missedWords, PendingPromptEntries, UserImages } from './PendingPromptEntries';
import { TimelineStep } from './Timeline';
import { OwnerDecisionLine, ResultActions, ResultChecks, ResultStatus, WorkingLine } from './ResultCard';
import { ResultLead } from './ReplyQuote';
import { latestResult, turnOpen } from './result-round';
import { AgentCommandRun } from './AgentCommandRun';
import { QuoteChip } from './ReadingQuote';
import { quoteExcerpt, withQuote, type MessageQuote } from './message-quote';
import { offerKey } from './reading-draft.ts';

import { ConversationDecorations, ConversationFeed, StepLabel, latestModel, useLeadSpeaker, type FeedInsert } from './ConversationFeed';
export { Markdown } from './Markdown';
export { groupSummary } from './ResultCard';

// The room's earlier conversations load as a chunk of their own, so the history never stands between a new session and its message box.
// Both are skipped while their props stay the same: typing in the box redraws neither.
const RoomHistory = lazy(() => import('../room/RoomHistory').then(module => ({ default: memo(module.RoomHistory) })));
const RoomLiveSource = lazy(() => import('../room/RoomLive').then(module => ({ default: memo(module.RoomLiveSource) })));

// A handler that keeps its identity and runs the latest render's code: what the conversation is handed stays the same while the box is typed in.
function useSteady<A extends unknown[], R>(run: (...args: A) => R) {
  const latest = useRef(run); latest.current = run;
  return useRef((...args: A) => latest.current(...args)).current;
}

// The draft's way across a run-mode switch, bound to this terminal by the grid (this view never reaches the bridge): `offer` states the draft as it
// is now, `incoming` is a draft the previous session left for this one and `take` hands it over once, `locked` is main holding the draft while
// the switch goes. Undelivered messages come back for the owner to take. Carried attachments go with the next send only.
type HandoffMessage = { clientMessageId: string; text: string; images?: string[] };
type HandoffDraft = { text: string; images: string[]; undelivered: HandoffMessage[] };
export type ReadingHandoff = {
  locked: boolean; offer(draft: HandoffDraft & { queuedInput?: true }): void;
  incoming: object | null; take(): HandoffDraft | null;
};

// Switching to the CLI unmounts the composer; sent messages still belong to that terminal.
const history = new Map<string, string[]>();
type Leftover = { text: string; again: string | null };
const waitingMessages = new WeakMap<object, WaitingMessage[]>();
let nextWaitingMessage = 0;
// Retain actual message text across reading/terminal switches, bounded to this terminal's current conversation.
const sentMessages = new Map<string, { session: string | null; thread?: string; texts: string[] }>();
// A picture waits in this box, saved as a file where the agent runs, until its message is sent. original: the picture
// itself for a run-mode switch (src is its thumbnail); whole: that picture once read, or null when it cannot go whole (wholePicture);
// id: this picture among all (offerKey).
type Picture = { id: number; generation: number; src: string; original?: string; path?: string; error?: string; ready?: Promise<void>; sent?: boolean;
  whole?: Promise<string | null> };
let nextPicture = 0;
// The picture itself as a data URL, where a native session and main's room can take it (PNG, JPEG or WebP up to 5 MB); otherwise, or unreadable, null.
const wholePicture = (file: Blob) => /^image\/(png|jpeg|webp)$/.test(file.type) && file.size <= 5 * 1024 * 1024
  ? dataUrl(file).catch(() => null) : Promise.resolve(null);
// The entries on screen when /clear (or Codex's /new) was sent from here, per conversation. The agent starts a new
// conversation at once, but its file only appears with the next message; until then these stay hidden.
const cleared = new Map<string, ReadonlySet<string>>();
// The transcript keeps its enqueue records. Keep the owner's decision when that history is reopened.
const dismissedUndelivered = new Set<string>();
const undeliveredKey = (id: string) => `agentrix:undelivered:${id}`;
function undeliveredDismissed(id: string) {
  if (dismissedUndelivered.has(id)) return true;
  try { return localStorage.getItem(undeliveredKey(id)) === '1'; } catch { return false; }
}
function dismissUndelivered(id: string) {
  dismissedUndelivered.add(id);
  try { localStorage.setItem(undeliveredKey(id), '1'); } catch { /* keep the decision in this window */ }
}
// Picture previews may still be decoding after the CLI has accepted the attachment.
const exactInput = (text: string, input: string) => !!input && normalizePrompt(text) === normalizePrompt(input);
const awaitsReceipt = (message?: WaitingMessage) => message?.uncertain
  && message.attempt?.phase !== 'ready' && message.attempt?.phase !== 'rejected' && message.attempt?.paste?.status !== 'refused';
// The agent's conversation laid out for reading: your prompts, its answers as Markdown with copyable code,
// and its tool calls folded between them. The real terminal stays underneath; what is written here goes to
// it, and its live screen opens in the terminal popup here. autoFocus: the card is expanded and
// this is its terminal in use, so the message box takes the keyboard (never a small card's).
// projectPath: the folder the owner added; the CLI's question whether to trust it is answered by the terminal (folder-trust.ts), never shown here.
// onNewTerminal: a terminal of the owner's own beside this one, for what only the command line can do.
export function ReadingView({ projectId, terminal, remote = false, autoFocus, active = true, visible = true, handoff, projectPath, onNewTerminal, onError, onOpenLink }: {
  projectId: string; terminal: ProjectTerminal; remote?: boolean; autoFocus: boolean; active?: boolean; visible?: boolean; handoff?: ReadingHandoff;
  projectPath?: string; onNewTerminal?: () => void; onError: (message: string) => void; onOpenLink: (target: string) => void;
}) {
  const readingView = useRef<HTMLDivElement>(null);
  const kind = screenAgent(terminal.agent ?? terminal.readingHistory?.agent);
  const sameMessage = (text: string, draft: string) => matchesDraft(text, draft, kind);
  const facet = screenOf(kind), receiptOnScreen = facet?.receiptOnScreen === true;
  const inputMatches = facet?.inputMatches ?? (() => false);
  const readingSession = terminal.sessionId;
  const thread = terminal.readingHistory?.threadId;
  const identity = useRef({ id: terminal.id, session: readingSession, thread, epoch: 0 });
  if (identity.current.id !== terminal.id || identity.current.session !== readingSession || thread && identity.current.thread && thread !== identity.current.thread) {
    identity.current = { id: terminal.id, session: readingSession, thread, epoch: identity.current.epoch + 1 };
  } else if (thread) identity.current.thread = thread;
  const epoch = identity.current.epoch;
  const conversation = JSON.stringify([terminal.id, readingSession, epoch]);
  const previousMessages = sentMessages.get(terminal.id);
  const ownHistory = previousMessages?.session === readingSession && (!thread || !previousMessages.thread || previousMessages.thread === thread)
    ? previousMessages : { session: readingSession, thread, texts: [] };
  if (thread) ownHistory.thread = thread;
  sentMessages.set(terminal.id, ownHistory);
  const historyPage = useReadingHistory(terminal.id, terminal.sessionId, terminal.readingHistory);
  const conversationEntries = historyPage.entries;
  const [hidden, setHidden] = useState(() => cleared.get(conversation));
  useEffect(() => { setHidden(cleared.get(conversation)); }, [conversation]);
  // What /clear hid stays hidden only while that conversation is the one shown: once the agent has moved to another
  // (its new conversation came in), resuming the old one later shows it again rather than an empty page.
  useEffect(() => {
    if (!hidden || !conversationEntries.length || conversationEntries.some(entry => hidden.has(entry.id))) return;
    cleared.delete(conversation); setHidden(undefined);
  }, [conversationEntries, hidden, conversation]);
  const routingScope = facet?.picker ? leadRoutingScope(terminal) : '';
  const routingSnapshot = () => leadRoutingSnapshot(routingScope);
  const routes = useSyncExternalStore(subscribeLeadRouting, routingSnapshot, routingSnapshot);
  const routingFailureSnapshot = () => leadRoutingFailure(routingScope);
  const failedRoute = useSyncExternalStore(subscribeLeadRouting, routingFailureSnapshot, routingFailureSnapshot);
  const routingPendingSnapshot = () => leadRoutingPending(routingScope);
  const pendingRoute = useSyncExternalStore(subscribeLeadRouting, routingPendingSnapshot, routingPendingSnapshot);
  const notices = useMemo(() => leadRoutingNotices(conversationEntries, routes), [conversationEntries, routes]);
  const entries = useMemo(() => conversationEntries.filter(entry => !entry.queued && !hidden?.has(entry.id) && notices.get(entry.id) !== null),
    [conversationEntries, hidden, notices]);
  const roundEntries = useMemo(() => notices.size ? entries.filter(entry => !notices.has(entry.id)) : entries, [entries, notices]);
  const steps = useMemo(() => entries.flatMap(entry => entry.tool ? [entry.tool] : []), [entries]);
  const { pending, echo, cancelEcho } = usePendingPrompts(terminal.id, readingSession, conversationEntries, thread);
  // Queued records wait after the active turn, with or without a renderer echo. They never start a new agent turn.
  const cards = useMemo(() => pendingPromptCards(pending, conversationEntries.filter(entry => !hidden?.has(entry.id))), [pending, conversationEntries, hidden]);
  const queued = (prompt: PendingPrompt) => cards.queuedIds.has(prompt.id);
  // A send's delayed Enter must see queue receipts that arrived after the send started.
  const latestMessages = useRef({ cards, pending, entries: conversationEntries }); latestMessages.current = { cards, pending, entries: conversationEntries };
  const queuedInput = (text: string) => {
    const current = latestMessages.current.cards;
    return current.prompts.some(prompt => current.queuedIds.has(prompt.id) && sameMessage(prompt.text, text));
  };
  const receivedInput = (text: string) => latestMessages.current.entries.some(entry => entry.role === 'user' && entry.sender?.kind !== 'system'
    && !entry.queued && !entry.cancelled && sameMessage(entry.text ?? '', text));
  const cancelledInput = (text: string) => latestMessages.current.entries.filter(entry =>
    entry.role === 'user' && entry.undeliveredAt === undefined && exactInput(entry.text ?? '', text)).at(-1)?.cancelled === true;
  const ownInput = (text: string) => latestMessages.current.cards.prompts.some(prompt => !prompt.undelivered && sameMessage(prompt.text, text))
    || latestMessages.current.entries.some(entry => entry.role === 'user' && entry.sender?.kind !== 'system' && entry.undeliveredAt === undefined
      && (sameMessage(entry.text ?? '', text) || sameMessage(entry.original ?? '', text)))
    || ownHistory.texts.some(message => sameMessage(message, text));
  const sendCounter = useRef(0);
  const visibleScreen = useScreen(terminal.id, terminal.sessionId);
  const parsedScreen = useMemo(() => {
    const parsed = parseAgentScreen(kind, visibleScreen?.rows ?? [], visibleScreen?.agentVersion);
    // The folder question answered by the terminal itself is no choice here: no card, no popup, nothing waits on the owner.
    const trusting = autoTrusted(kind, parsed.choice, projectPath);
    return { ...parsed, choice: trusting ? null : bindApproval(parsed.choice, kind, visibleScreen), ...(trusting ? { waiting: null } : {}), inputHint: visibleScreen?.inputHint, trusting };
  }, [kind, visibleScreen, projectPath]);
  // Readiness outlives this component: a dialog with no input box must still show after a trip to the raw terminal.
  // Rendering only reads it; the effect remembers it.
  const inputShown = cliInputAvailable(kind, visibleScreen?.rows ?? [], visibleScreen?.agentVersion);
  const run = { session: terminal.sessionId, thread, start: terminal.agentStartedAt, active: terminal.cliActive };
  const preview = !!terminal.readingHistory && !cliReady(terminal.id, run, inputShown);
  useEffect(() => rememberReady(terminal.id, run, inputShown));
  const screen = useMemo(() => preview ? { ...parsedScreen, choice: null, waiting: null } : parsedScreen, [preview, parsedScreen]);
  const latestSignal = useRef<CliState | null>(null);
  const latestTerminal = useRef(terminal); latestTerminal.current = terminal;
  const signal = latestSignal.current = nextCliState(latestSignal.current, terminal);
  const state = readingState(kind, visibleScreen?.rows ?? [], parsedScreen, terminal, signal, visibleScreen);
  const idleInput = state.idle;
  const live = terminal.cliActive && !!terminal.sessionId && terminal.status !== 'exited';
  const working = live && state.working;
  const hasChoice = live && state.waiting && !parsedScreen.trusting;
  const waitingShown = hasChoice;
  const welcomeIsStarting = useWelcomeStarting(terminal.agentStartedAt, screen);
  const choiceVisible = useRef(hasChoice), mounted = useRef(true);
  const choiceHost = useRef<HTMLDivElement>(null), restoreComposer = useRef(false), wasChoice = useRef(false), editingAtChoice = useRef(false);
  const [draft, setDraft] = useState('');
  const [routingNotice, setRoutingNotice] = useState<{ text: string } | null>(null);
  // What the room's roles say, which the conversation takes between its turns by time (src/features/room).
  const [roomInserts, setRoomInserts] = useState<readonly FeedInsert[]>([]);
  const routingRequest = useRef(0);
  // Model routing owns /model, /effort and /fast only in conductor mode; until the mode is read it is assumed to.
  const routingOwned = useRef(true);
  useEffect(() => {
    const api = window.agentrix;
    if (!api?.routingSeats) return;
    let active = true;
    let revision = 0;
    const load = () => {
      const request = ++revision;
      void api.routingSeats(projectId ?? null, terminal.id).then(info => {
        if (active && revision === request) routingOwned.current = info?.conductor !== false;
      }, () => {});
    };
    load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId, terminal.id]);
  useEffect(() => {
    if (!routingNotice) return;
    const timer = setTimeout(() => setRoutingNotice(null), 2000);
    return () => clearTimeout(timer);
  }, [routingNotice]);
  const [outbox, setOutbox] = useState<WaitingMessage[]>(() => waitingMessages.get(ownHistory) ?? []);
  const directPaste = useRef<number | null>(null);
  const saveOutbox = (messages: WaitingMessage[]) => {
    if (messages.length) waitingMessages.set(ownHistory, messages); else waitingMessages.delete(ownHistory);
    setOutbox(messages);
  };
  useLayoutEffect(() => { setOutbox(waitingMessages.get(ownHistory) ?? []); }, [ownHistory]);
  // A receipt resolves uncertainty even while a dialog, an inactive view or a pending parse prevents another send.
  useEffect(() => {
    const messages = waitingMessages.get(ownHistory) ?? [];
    const remaining = reconcileOutbox(messages, conversationEntries);
    if (remaining !== messages) {
      for (const message of messages) if (message.retryOf && !remaining.some(item => item.id === message.id)) dismissUndelivered(message.retryOf);
      saveOutbox(remaining);
    }
  }, [conversationEntries, ownHistory]);
  const [commands, setCommands] = useState<AgentCommand[]>([]), [requested, setRequested] = useState(false);
  const caret = useRef<number | null>(null), sending = useRef(false);
  const drainOutbox = useRef<(parsed?: boolean) => void>(() => {});
  const retryUndelivered = (prompt: PendingPrompt) => {
    const messages = waitingMessages.get(ownHistory) ?? [];
    if (!prompt.text || !terminal.sessionId || inputBlocked || undeliveredDismissed(prompt.id) || messages.some(item => item.retryOf === prompt.id)) return;
    saveOutbox([...messages, { id: ++nextWaitingMessage, text: prompt.text, at: Date.now(), retryOf: prompt.id }]);
  };
  // The composer's draft a send in flight took, until the composer changes: another Enter on it is that same message.
  const sendingDraft = useRef<string | null>(null);
  // A message to roles reading its pictures whole: the box holds its pictures and takes no second send meanwhile.
  const talking = useRef(false);
  const pictureGeneration = useRef(0);
  const native = useCliInput({ owner: conversation, terminalId: terminal.id, sessionId: readingSession, agent: kind,
    onParsed: () => drainOutbox.current(true),
    blocked: frame => choiceVisible.current || !!frame && readingState(kind, frame.rows, parseAgentScreen(kind, frame.rows, frame.agentVersion), latestTerminal.current,
      nextCliState(latestSignal.current, latestTerminal.current), frame).waiting });
  // Reserve file-backed slots before saving, so Send can await them in order.
  const pictures = useRef<Picture[]>([]), [, setPictureTick] = useState(0);
  const clearPictures = () => { pictures.current = []; setPictureTick(tick => tick + 1); };
  // A send lets go of the pictures it took only: one put in the box since stays.
  const dropPictures = (sent: readonly Picture[]) => { pictures.current = pictures.current.filter(picture => !sent.includes(picture)); setPictureTick(tick => tick + 1); };
  useLayoutEffect(() => { pictureGeneration.current++; clearPictures(); }, [conversation]);
  // One quoted message waits for the next message; the newest wins. The ref is what a send in flight reads.
  const [quote, setQuote] = useState<MessageQuote | null>(null), quoteRef = useRef<MessageQuote | null>(null);
  const holdQuote = (next: MessageQuote | null) => { quoteRef.current = next; setQuote(next); };
  useLayoutEffect(() => { holdQuote(null); }, [conversation]);
  const scroller = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null), input = useRef<HTMLTextAreaElement>(null), composer = useRef<HTMLDivElement>(null);
  const dialogScope = JSON.stringify([terminal.id, readingSession, visibleScreen?.epoch]);
  const dialogIdentity = preview ? null : popupIdentity(parsedScreen), dialogInstance = useRef('');
  const [terminalPopup, setTerminalPopup] = useState<{ command: string; focus?: boolean; prompt?: string; untilInputClears?: boolean } | null>(null);
  const currentPopup = useRef(terminalPopup); currentPopup.current = terminalPopup;
  const inputBlocked = preview || !live || !!handoff?.locked || !!parsedScreen.unsupported;
  // As in its terminal, a busy agent takes a message: only a dialog, a menu or the popup holds one back.
  const deliveryBlocked = !state.accepting || terminalPopup !== null;
  // What the message box shows is steadier than the frames it is read from: a half-drawn redraw (no input box, no spinner row)
  // must not blink the hint, the interrupt button or its enabled state. A dialog, a menu or the popup shows at once.
  const showOpen = state.waiting || terminalPopup !== null;
  const shownBlocked = !useHeldTrue(state.accepting, showOpen), shownWorking = useHeldTrue(working, state.waiting || !live);
  const canWrite = useRef(state.canDeliver); canWrite.current = state.canDeliver;
  const workingNow = useRef(working); workingNow.current = working;
  choiceVisible.current = hasChoice || terminalPopup !== null;
  const focusAfterPopup = useRef(false);
  const popupReady = useRef<(() => void) | null>(null);
  const readyPopup = () => { popupReady.current?.(); popupReady.current = null; };
  const cancelSend = () => { sendCounter.current++; sending.current = false; directPaste.current = null; readyPopup(); };
  const closePopup = (restoreFocus = true, implicit = false) => {
    if (terminalPopup?.prompt) (implicit ? rearmDialog : dismissDialog)(terminal.id, terminalPopup.prompt);
    cancelSend(); focusAfterPopup.current = restoreFocus; setTerminalPopup(null);
  };
  // The terminal popup on the owner's word (a button here, or the decision page's): over a waiting prompt it is that
  // prompt's popup, the way the waiting card opens it; otherwise the live terminal as it is.
  const openTerminal = useSteady(() => {
    if (!terminal.sessionId) return;
    cancelSend();
    if (hasChoice && dialogInstance.current) { startDialog(terminal.id, dialogInstance.current, true); setTerminalPopup({ command: '', prompt: dialogInstance.current }); }
    else setTerminalPopup({ command: '' });
  });
  useEffect(() => {
    if (typeof window.addEventListener !== 'function') return;
    const requested = (event: Event) => { if ((event as CustomEvent<{ terminalId?: string }>).detail?.terminalId === terminal.id) openTerminal(); };
    window.addEventListener(SHOW_TERMINAL_EVENT, requested);
    return () => window.removeEventListener(SHOW_TERMINAL_EVENT, requested);
  }, [terminal.id]);
  useEffect(() => {
    if (hasChoice || !state.canDeliver || !terminalPopup) return;
    if (terminalPopup.prompt || terminalPopup.untilInputClears && !cliInputDraft(kind, visibleScreen?.rows ?? [], parsedScreen)) closePopup(false, true);
  }, [hasChoice, state.canDeliver, terminalPopup, kind, visibleScreen, parsedScreen]);
  // Restore focus after the popup has left the DOM, without taking it from another editor.
  useLayoutEffect(() => {
    if (terminalPopup !== null || !focusAfterPopup.current) return;
    focusAfterPopup.current = false;
    (inputBlocked ? composer.current : input.current)?.focus({ preventScroll: true });
  }, [terminalPopup, inputBlocked]);
  useLayoutEffect(() => {
    currentPopup.current = null;
    setTerminalPopup(null);
    return () => {
      if (currentPopup.current?.prompt) rearmDialog(terminal.id, currentPopup.current.prompt);
      cancelSend();
    };
  }, [terminal.id, terminal.sessionId, epoch, terminal.cliActive]);
  const ownership = useRef({ active, autoFocus, visible, locked: handoff?.locked });
  useLayoutEffect(() => {
    const previous = ownership.current; ownership.current = { active, autoFocus, visible, locked: handoff?.locked };
    if (previous.active && !active || previous.autoFocus && !autoFocus || previous.visible && !visible || !previous.locked && handoff?.locked) closePopup(false, true);
  }, [active, autoFocus, visible, handoff?.locked]);
  // Only positive waiting evidence opens the TUI. One dialog episode is shared across remounts;
  // a hidden view never consumes its opening, and explicit dismissal survives redraws and remounts.
  // Observe parse counters so collapse rearms on the next frame rather than the popup's own state commit.
  useEffect(() => {
    if (!live || !hasChoice && state.canDeliver) { endDialog(terminal.id); return; }
    const now = Date.now(), inputFrames = visibleScreen?.inputFrames?.[kind];
    const prompt = observeDialog(terminal.id, dialogScope, dialogIdentity, now, inputFrames)
      ?? (hasChoice ? observeDialog(terminal.id, dialogScope, 'waiting', now) : null);
    if (prompt) dialogInstance.current = prompt;
    if (!hasChoice) return;
    const popup = currentPopup.current;
    if (popup?.prompt && prompt && popup.prompt !== prompt) {
      startDialog(terminal.id, prompt, true);
      setTerminalPopup(current => current?.prompt ? { ...current, prompt } : current);
      return;
    }
    const open = () => {
      if (!visible || !active || inputBlocked) return;
      if (popup || !prompt || !startDialog(terminal.id, prompt)) return;
      const focus = !editingAtChoice.current && !hasEditingFocus(document.body) && !hasEditingFocus(readingView.current) && !isTyping(document.activeElement);
      cancelSend(); setTerminalPopup({ command: '', focus, prompt });
    };
    open();
  }, [terminal.id, dialogScope, dialogIdentity, visibleScreen?.parse, live, hasChoice, active, visible, autoFocus, inputBlocked, state.canDeliver]);
  const { stuck, unseen, toBottom, ready, holdPosition } = useStickToBottom(scroller, content, entries, conversation);
  useEffect(() => { if (stuck) void historyPage.compact(); }, [stuck, conversationEntries, historyPage.compact]);
  // A step hops only when the pointer moves onto it: moving arms the hops, any scroll disarms them until it moves again,
  // so the steps sliding under a still pointer stay put (marked on the element itself, without a render).
  useEffect(() => {
    const node = scroller.current; if (!node) return;
    const onMove = () => { if (!('hover' in node.dataset)) node.dataset.hover = ''; };
    const onScroll = () => { if ('hover' in node.dataset) delete node.dataset.hover; };
    node.addEventListener('pointermove', onMove, { passive: true }); node.addEventListener('scroll', onScroll, { passive: true });
    return () => { node.removeEventListener('pointermove', onMove); node.removeEventListener('scroll', onScroll); };
  }, [conversation]);
  useLayoutEffect(() => { if (caret.current !== null) { input.current?.setSelectionRange(caret.current, caret.current); caret.current = null; } });
  useEffect(() => { if (draft.startsWith('/') || !entries.length) setRequested(true); }, [draft, entries.length]);
  // Disabling a textarea can blur it before effects. Capture ownership before that DOM commit.
  if (hasChoice && !wasChoice.current) {
    restoreComposer.current = document.activeElement === input.current;
    editingAtChoice.current = hasEditingFocus(document.body) || hasEditingFocus(readingView.current) || isTyping(document.activeElement);
  }
  useLayoutEffect(() => {
    setChoiceVisible(terminal.id, hasChoice || terminalPopup !== null);
    if (hasChoice && restoreComposer.current && document.activeElement === document.body) composer.current?.focus({ preventScroll: true });
    if (!hasChoice && wasChoice.current) {
      if (restoreComposer.current && idleInput && (document.activeElement === document.body || document.activeElement === composer.current)) input.current?.focus();
      restoreComposer.current = false; editingAtChoice.current = false;
    }
    wasChoice.current = hasChoice;
  }, [terminal.id, hasChoice, terminalPopup, idleInput]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false; setChoiceVisible(terminal.id, false);
    };
  }, [terminal.id]);
  useEffect(() => {
    setCommands([]);
    if (!requested) return;
    let active = true;
    void window.agentrix.terminalCommands(terminal.id).then(result => {
      if (active) { setCommands(result.ok ? result.value : []); if (!result.ok) onError(result.error); }
    }).catch(error => { if (active) onError(String(error)); });
    return () => { active = false; };
  }, [terminal.id, terminal.agent, requested]);
  const recall = useComposerHistory({ messages: () => history.get(terminal.id) || [], draft, setDraft, input });
  // A command recalled from history (↑) is sent as it is: the list stays shut, so ↑ goes on through history.
  const blockedCommand = (text: string, frame?: typeof visibleScreen) => {
    const cli = unverifiedScreenCommand(kind, text, () => {
      const current = frame === undefined ? readScreen(terminal.id) : frame;
      return current?.sessionId === terminal.sessionId && current?.agent === kind ? current.agentVersion : undefined;
    });
    return cli ? unverifiedSwitchWords(cli, t) : undefined;
  };
  const disabledCommand = (command: AgentCommand) => command.source === 'builtin' ? blockedCommand(command.name, visibleScreen) : undefined;
  const palette = useCommandPalette({ disabledReason: disabledCommand, id: terminal.id, commands, draft, blocked: inputBlocked,
    recalled: recall.recalled, showEmpty: true, complete: command => complete(command), send: () => void send() });
  const edit = (value: string) => { sendingDraft.current = null; setDraft(value); palette.dismiss(false); recall.forget(); };
  const lastNativeDraft = useRef({ conversation, text: '' });
  // Reflect terminal edits only when they replace the last reflected draft. A separate reading draft wins a conflict.
  useEffect(() => {
    if (lastNativeDraft.current.conversation !== conversation) { lastNativeDraft.current = { conversation, text: '' }; setDraft(''); }
    if (!state.canDeliver || sending.current || pictures.current.length) return;
    const text = cliInputDraft(kind, visibleScreen?.rows ?? [], parsedScreen);
    const previous = lastNativeDraft.current.text;
    lastNativeDraft.current.text = text;
    if (text === previous || text && (ownInput(text) || hasImageLabel(text)
      || waitingMessages.get(ownHistory)?.some(message => awaitsReceipt(message) && inputMatches(visibleScreen?.rows ?? [], message.text)))) return;
    setDraft(current => !current || current === previous ? text : current);
  }, [conversation, visibleScreen, state.canDeliver]);
  const complete = useSteady((command: AgentCommand) => {
    caret.current = command.name.length + 1; edit(command.name + ' '); input.current?.focus();
  });
  // The members the next message goes to (none: the lead), and the messages sent to members from this terminal's box.
  const [targets, setTargets] = useState<MentionTarget[]>([]);
  const mentions = useMentions({ projectId, terminalId: terminal.id, draft, input, disabled: inputBlocked || /^\/[^\s]*$/.test(draft), edit, onError, targets, onTargets: setTargets,
    reveal: () => toBottom() });
  useEffect(() => {
    if (!autoFocus || hasEditingFocus(readingView.current)) return;
    if (choiceVisible.current) { restoreComposer.current = true; (choiceHost.current?.firstElementChild as HTMLElement | null)?.focus(); }
    else if (terminalPopup === null) input.current?.focus();
  }, [terminal.id, autoFocus]);
  const agent = screenLabel(kind);
  const reasonWords = (code: string) => code === 'term.paste_rejected'
    ? t('这条消息未能粘贴到终端，重试也未成功。请取回消息后重新发送。') : t(termWords[code], { agent });
  const grouped = useMemo(() => blocks(entries, true), [entries]);
  const tail = useVisibleTail(grouped, conversation, scroller, stuck, holdPosition, historyPage.paged ? historyPage : undefined);
  // Reaching the top while scrolled up draws a page more, whichever way the history is held; never at the end, where a short conversation shows its top too.
  // The room's history above waits while the CLI starts or the conversation's first page is still on its way, and while the conversation has earlier
  // pages of its own; the room's items older than what is shown wait with those pages.
  const restoring = !!terminal.agentStarting || historyPage.paged && historyPage.loading && !conversationEntries.length, earlier = restoring || tail.hasEarlier;
  const showEarlier = useSteady(() => void tail.showEarlier());
  useEffect(() => {
    const node = scroller.current, sentinel = node?.querySelector('.conversation-feed > .reading-earlier');
    if (!node || !sentinel || !tail.hasEarlier || historyPage.loading || stuck || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) showEarlier(); }, { root: node, rootMargin: '200px 0px 0px' });
    observer.observe(sentinel); return () => observer.disconnect();
  }, [conversation, tail.hasEarlier, tail.earlier, historyPage.loading, stuck]);
  // Returning from session A to B to A must not revive an earlier send's delayed keys.
  const ownsSend = (owner: number) => mounted.current && sendCounter.current === owner;
  const ownsPicture = (generation: number) => mounted.current && pictureGeneration.current === generation;
  const pictureNotSent = () => onError(t('图片没有交给 {agent}：它的输入框这会儿接不了。图片和文字都还在这里，稍后再发送即可。', { agent }));
  const routeCommand = (text: string, own: boolean) => {
    if (!isRoutingCommand(text) || !routingOwned.current) return false;
    if (own) edit('');
    const target = { projectId, terminalId: terminal.id }, request = ++routingRequest.current, epoch = identity.current.epoch;
    void readRoutingCommand(target).then(({ info, notice }) => {
      if (!mounted.current || request !== routingRequest.current || epoch !== identity.current.epoch) return;
      setRoutingNotice({ text: t(notice) });
      if (info) openSeats({ ...target, info });
    });
    return true;
  };
  const send = async (text = draft.trim(), own = true, automatic = false, attempt?: WaitingAttempt, retryId?: string) => {
    if (inputBlocked || talking.current || !text && !pictures.current.length) return false;
    // A command keeps the marks for the next message.
    if (own && targets.length && !isTypedCommand(text)) return mentioned(text);
    return toLead(text, own, automatic, attempt, retryId);
  };
  // mark: the names the owner marked, the lead's first, so its message goes as "@总指挥 @测试 <words>", as the box showed it; batch: the pictures
  // the send took when it began (mentioned), else the box's own.
  const toLead = async (text: string, own = true, automatic = false, attempt?: WaitingAttempt, retryId?: string, mark: readonly string[] = [],
    batch?: readonly Picture[]) => {
    const unavailable = blockedCommand(text);
    if (unavailable) { onError(unavailable); return false; }
    if (routeCommand(text, own)) return true;
    // The gate is the held one the box shows: a half-drawn redraw does not send a message to the outbox; the send waits
    // for the input itself. A dialog, a menu or the popup holds it at once.
    if (shownBlocked && !automatic || outbox.length && !automatic || sending.current) {
      if (automatic || own && sendingDraft.current === text) return false;
      // Pictures stay in the box with the words; only words wait in the outbox.
      if (pictures.current.length) { if (own) pictureNotSent(); return false; }
      hold(text, own, undefined, undefined, mark);
      return false;
    }
    const owner = ++sendCounter.current, place = ++nextWaitingMessage;
    sending.current = true; sendingDraft.current = own ? text : null;
    try {
      const sent = await deliver(text, own, owner, automatic, place, attempt, retryId, mark, batch);
      // The input went away between this render and the write (a dialog came up): the message waits, as one sent then would.
      if (sent === false && !automatic && ownsSend(owner) && !pictures.current.length && (!own || input.current?.value.trim() === text)) {
        hold(text, own, undefined, undefined, mark);
      }
      return sent;
    } catch (error) { if (ownsSend(owner)) onError(String(error)); } finally {
      if (ownsSend(owner)) { sending.current = false; sendingDraft.current = null; directPaste.current = null; setOutbox(messages => [...messages]); }
    }
  };
  // A message with marks: main's room takes it for the marked roles at once, never waiting on the lead (no outbox, no terminal), and @总指挥
  // sends it the box's own way as well, each way on its own. Both ways take the pictures of one batch, taken at the Enter: the lead's CLI as files,
  // main's room each picture whole, read before anything leaves the box (main gives a plain reason for one a role cannot take, said as it is).
  // So neither way empties the other's pictures: the lead's way lets go of the batch once its CLI took it; the roles' way only when the lead
  // was not marked. With the lead marked its way owns the box and the quote: words and pictures it did not take stay there. What a way did not
  // take comes back to the box with its marks (the roles' words, pictures and quote too when the lead was not marked). The lead's words carry its
  // mark and the roles' marked with it ("@总指挥 @测试 帮我看下"): the lead's message is the send's one message, and the room records the roles' copy as
  // part of it (withLead), never as a second bubble. Pictures alone carry none, since a bare "@…" left last in the CLI's input would open its file list.
  const mentioned = async (text: string) => {
    if (!pictures.current.length) return mentionedWith(text, [], []);
    talking.current = true;
    try {
      const batch = pictures.current.slice(), images = await roomPictures(splitTargets(targets).roles.length ? batch : []);
      if (!mounted.current) return false;
      if (images) return await mentionedWith(text, batch, images);
      onError(t('有图片没法发给角色：角色只收 5 MB 以内、能读取的 PNG、JPEG 或 WebP 图片。请换一张，或只发给总指挥。'));
      return false;
    } finally { talking.current = false; }
  };
  const mentionedWith = async (text: string, batch: readonly Picture[], images: string[]) => {
    const to = targets, { lead, roles } = splitTargets(to), quoted = quoteRef.current;
    const mark = text && lead ? [...to.filter(target => target.lead), ...roles].map(target => target.name) : [];
    setTargets([]);
    if (!lead) { edit(''); holdQuote(null); }
    toBottom();
    const talk = async () => {
      const sent = await sendToRoom({ projectId, terminalId: terminal.id, text: withQuote(quoted?.excerpt, text, quoted?.who), images, targets: roles, withLead: lead });
      const said = sent.error ?? (sent.missed.length ? missedWords(sent.missed) : null);
      if (said) onError(said);
      return sent.delivered || sent.waiting;
    };
    const [led, talked] = await Promise.all([lead && toLead(text, true, false, undefined, undefined, mark, batch), roles.length > 0 && talk()]);
    if (!mounted.current) return led === true || talked;
    const leadKept = lead && led !== true && input.current?.value.trim() === text;
    if (!lead && talked) dropPictures(batch);
    if (!lead && !talked) { setDraft(current => current || text); if (!quoteRef.current) holdQuote(quoted); }
    const missed = to.filter(target => target.lead ? leadKept : !talked && (leadKept || !lead));
    if (missed.length) setTargets(current => current.length ? current : missed);
    return led === true || talked;
  };
  // Each picture of a batch whole, as main's room takes it, or null when one of them cannot go whole (wholePicture).
  const roomPictures = async (batch: readonly Picture[]) => {
    const whole = await Promise.all(batch.map(picture => picture.whole ?? null));
    return whole.every((src): src is string => !!src) ? whole : null;
  };
  // The message waits in its conversation's outbox, in the order its send began, with the quote it was sent with. The
  // composer and the quote chip let go of it only while they still show it: what the owner wrote or picked since stays.
  // A view that went away meanwhile (the raw terminal, another session) keeps it in that outbox, shown when the
  // conversation is, and the owner is told. mark: the marks its words go with (toLead).
  const hold = (text: string, own: boolean, quote = own && !isTypedCommand(text) ? quoteRef.current : null, place = ++nextWaitingMessage, mark: readonly string[] = []) => {
    const messages = [...(waitingMessages.get(ownHistory) ?? []), { id: place, text: withQuote(quote?.excerpt, leadMarked(mark, text), quote?.who), at: Date.now() }].sort((a, b) => a.id - b.id);
    if (!mounted.current || identity.current.epoch !== epoch) {
      waitingMessages.set(ownHistory, messages); onError(t('视图已切换，这条消息还没写进终端，已留在原会话的待发消息里。'));
      return;
    }
    saveOutbox(messages);
    if (quote && quoteRef.current === quote) holdQuote(null);
    if (own && input.current?.value.trim() === text) edit('');
  };
  // Esc stops a round, on a parsed frame with no dialog (which it would answer instead) that shows the agent at work: the
  // Stop button outlasts a round by a moment, and Esc at an idle prompt opens Claude Code's history. A frame drawn halfway
  // (no input, or no spinner row yet) gets quiet looks for half a second. Then a round that is over leaves nothing to
  // stop and nothing is said; a dialog, or a frame that never drew, is reported.
  const interrupt = async () => {
    const owns = () => mounted.current && !choiceVisible.current;
    for (let waited = 0; owns(); waited += 50) {
      const current = native.readInput();
      if (!waited && canWrite.current && workingNow.current || current && isCliWorking(kind, current.rows, parseAgentScreen(kind, current.rows, current.version))) {
        window.agentrix.writeTerminal(terminal.id, '\x1b'); return;
      }
      if (native.dialogShown() || waited >= 500) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (mounted.current && (workingNow.current || choiceVisible.current || native.dialogShown())) onError(t('终端还没准备好，这次没有中断，请稍后再试。'));
  };
  // Words of ours left unsubmitted in the CLI's input hold the outbox; the owner submits or clears them from here.
  // again: the message that met them, when it is those same words; it goes once the input is clear.
  const [leftover, setLeftover] = useState<Leftover | null>(null);
  useLayoutEffect(() => { setLeftover(null); }, [conversation]);
  const leftoverShown = leftover && sameMessage(cliInputDraft(kind, visibleScreen?.rows ?? [], parsedScreen), leftover.text) ? leftover : null;
  // Words in the input were delivered only on evidence: Claude Code empties its input when it takes a message (2.1.317 draws
  // its queue outside the input), so its words there never went; Codex keeps a sent message shown, so its receipt does,
  // unless another send of the same words is still unconfirmed here.
  const unconfirmed = (text: string) => pending.filter(prompt => !queued(prompt) && sameMessage(prompt.text, text));
  const leftoverDelivered = !!leftoverShown && !receiptOnScreen && (queuedInput(leftoverShown.text) || receivedInput(leftoverShown.text))
    && !unconfirmed(leftoverShown.text).length;
  // An action reads the input again: a dialog may have come up, or the words gone, since the notice was drawn. Then it
  // writes nothing and the notice is drawn from the screen as it is now.
  const leftoverOwns = () => mounted.current && !choiceVisible.current;
  const leftoverStill = async (shown: Leftover) => {
    if (native.parsing()) await native.settle(leftoverOwns);
    const current = leftoverOwns() ? native.readInput() : null;
    if (current && sameMessage(current.text, shown.text)) return current;
    setLeftover(value => value === shown ? { ...shown } : value);
    return null;
  };
  const submitLeftover = async (shown: Leftover) => {
    if (!await leftoverStill(shown) || !sameMessage(shown.text, native.readInput()?.text ?? '')) return;
    const unavailable = blockedCommand(shown.text);
    if (unavailable) { onError(unavailable); return; }
    setLeftover(null); window.agentrix.writeTerminal(terminal.id, '\r');
  };
  // The outbox waits while the input is cleared: a message pasted meanwhile would be cleared with it.
  const leftoverClearing = useRef(false);
  const clearLeftover = async (shown: Leftover) => {
    const current = await leftoverStill(shown);
    if (!current) return;
    leftoverClearing.current = true;
    const cleared = await native.clearInput(leftoverOwns, current.epoch, current.text).finally(() => { leftoverClearing.current = false; });
    if (!mounted.current) return;
    setLeftover(cleared ? null : { ...shown });
    if (!cleared) return;
    // The owner gave those words up: their unconfirmed card goes too, or the safety net would send them again. The latest
    // one only, and never a card Claude Code has queued.
    const card = unconfirmed(shown.text).at(-1);
    if (card) cancelEcho(card.id);
    if (shown.again) hold(shown.again, false);
  };
  // A waiting message met our own words in the input: the notice shows them, and a message that is those very words is
  // held by the notice itself (sent from the input, or after it is cleared), so it cannot go twice.
  const leftBehind = (text: string, head: WaitingMessage) => {
    const again = sameMessage(head.text, text) && (!receiptOnScreen || !queuedInput(text) && !receivedInput(text));
    if (again) saveOutbox((waitingMessages.get(ownHistory) ?? []).filter(message => message.id !== head.id));
    setLeftover({ text, again: again ? head.text : null });
  };
  const keepNativeInput = () => {
    setTerminalPopup({ command: '', focus: false, untilInputClears: receiptOnScreen });
    onError(t('终端输入框中还有先前发送的消息。为避免丢失或重复发送，请先在终端中处理；本次输入已保留。'));
  };
  const typeCommand = async (text: string, own: boolean, owner: number, remember: () => void) => {
    if (own) edit('');
    remember();
    const ready = new Promise<void>(resolve => { popupReady.current = resolve; });
    setTerminalPopup({ command: text });
    await ready;
    const active = () => ownsSend(owner) && !wasChoice.current && !blockedCommand(text);
    const sent = await typeReadingCommand(text, value => window.agentrix.writeTerminal(terminal.id, value), active, () => canWrite.current);
    const unavailable = blockedCommand(text);
    if (unavailable && ownsSend(owner)) { closePopup(false); if (own) edit(text); onError(unavailable); return; }
    if (sent === null && ownsSend(owner)) {
      closePopup(false); if (own && !input.current?.value) edit(text);
      onError(t('终端还没准备好，这条命令没有输入，请稍后再发送。'));
      return false;
    }
    if (sent && facet?.clears?.(text)) { const ids = new Set(conversationEntries.map(entry => entry.id)); cleared.set(conversation, ids); setHidden(ids); }
    return sent ? true : undefined; // A cancelled command may already have written keys.
  };
  type Delivery = CliInput | null;
  type MessageSend = {
    text: string; words: string; own: boolean; owner: number; automatic: boolean; place: number; attempt?: WaitingAttempt; retryId?: string;
    uploads: Picture[]; pictureSend: boolean; attached: string[]; carried: MessageQuote | null; mark: readonly string[]; remember: () => void;
  };
  // The CLI recognises slash commands and shell mode from typed keys, not bracketed paste.
  // own: written in the composer here (it is cleared, with its pictures); otherwise a message sent again, which leaves
  // whatever is being written now alone and takes no pictures with it.
  const deliver = async (words: string, own: boolean, owner: number, automatic: boolean, place: number, attempt?: WaitingAttempt, retryId?: string,
    mark: readonly string[] = [], batch: readonly Picture[] = pictures.current) => {
    if (inputBlocked || shownBlocked && !automatic) return false;
    const unavailable = blockedCommand(words);
    if (unavailable) { if (!automatic) onError(unavailable); return; }
    if (routeCommand(words, own)) return true;
    const uploads = own ? batch.slice() : [], pictureSend = uploads.length > 0;
    // A command is typed key by key and cannot carry a picture; the pictures wait for an ordinary message.
    if (pictureSend && isTypedCommand(words)) { onError(t('请先发送或移除输入框中的图片，再发送这条消息。')); return; }
    if (pictureSend) {
      await Promise.all(uploads.map(picture => picture.ready));
      if (!ownsSend(owner)) return;
      if (choiceVisible.current) { pictureNotSent(); return; }
      const failed = uploads.find(picture => !ownsPicture(picture.generation) || !picture.path);
      if (failed) { onError(failed.error ?? t('未送达：助手没有收到这条消息')); return; }
    }
    const attached = uploads.map(picture => picture.src).filter(Boolean);
    // The quote goes only with the owner's own ordinary message: a command is typed as it is and leaves it for the next
    // message, and a message sent again (own = false) already carries its quote.
    const carried = own && words && !isTypedCommand(words) ? quoteRef.current : null;
    const text = withQuote(carried?.excerpt, leadMarked(mark, words), carried?.who);
    if ((!text && !pictureSend) || !terminal.sessionId) return;
    const remember = () => {
      if (!ownsSend(owner)) return;
      if (words) history.set(terminal.id, [...(history.get(terminal.id) || []), words].slice(-50));
      if (text && !isTypedCommand(text)) ownHistory.texts = [...ownHistory.texts, text].slice(-50);
    };
    if (isTypedCommand(text)) return typeCommand(text, own, owner, remember);
    return deliverMessage({ text, words, own, owner, automatic, place, attempt, retryId, uploads, pictureSend, attached, carried, mark, remember });
  };
  const deliverMessage = async (message: MessageSend) => {
    const { text, words, own, owner, automatic, place, uploads, pictureSend, attached, carried, mark } = message;
    // The screen may have changed since this render, and a busy agent's redraw can leave the input out for a moment.
    // The owner's text echoes while waiting for input; an automatic attempt echoes only after the paste so retries under
    // heavy output do not add and cancel a card without typing anything.
    const textOnly = !pictureSend && !!text;
    let pendingId = textOnly && !automatic ? echo(text, [], 0) : null;
    if (textOnly) { toBottom(); if (own) edit(''); }
    const initialInput = native.readInput(true) ?? await native.awaitInput(() => ownsSend(owner) && !choiceVisible.current, 2000, true);
    if (!initialInput || !ownsSend(owner) || choiceVisible.current) {
      if (!textOnly) { if (ownsSend(owner)) pictureNotSent(); return false; }
      if (pendingId) cancelEcho(pendingId);
      if (automatic) return false;
      hold(words, own, carried, place, mark);
      return;
    }
    const readyInput = () => {
      const current = ownsSend(owner) && !choiceVisible.current ? native.readInput() : null;
      return current && current.epoch === initialInput.epoch ? current : null;
    };
    if (!textOnly) pendingId = echo(text, attached, uploads.length);
    if (pendingId) toBottom();
    if (native.parsing()) await native.settle(() => ownsSend(owner), 2000);
    if (!readyInput()) {
      if (pendingId) cancelEcho(pendingId);
      if (automatic) return false;
      if (pictureSend) { if (ownsSend(owner)) pictureNotSent(); } else hold(words, own, carried, place, mark);
      return;
    }
    return submitFromInput(message, readyInput, pendingId, initialInput.epoch);
  };
  const submitFromInput = async (message: MessageSend, readyInput: () => Delivery, pendingId: string | null, inputEpoch?: number) => {
    const { text, words, own, automatic, place, attempt, pictureSend, carried, mark } = message;
    const currentInput = text || pictureSend ? readyInput() : null;
    const left = currentInput?.text ?? '';
    const hasPictureInput = pictureSend || hasImageLabel(left);
    const matchesInput = (current: Delivery) => !!current?.text && (receiptOnScreen && !hasPictureInput
      ? inputMatches(current.rows, text) : sameMessage(text, current.text));
    const matchingInput = matchesInput(currentInput);
    if (attempt?.resuming && (!left || !matchingInput || !waitingMessages.get(ownHistory)?.some(message => message.attempt === attempt))) return;
    const queuedLeft = !!left && queuedInput(left);
    const ownedLeft = !!left && ownInput(left);
    if (receiptOnScreen && !attempt?.resuming && !pictureSend && left && !ownedLeft && (automatic || left !== lastNativeDraft.current.text)) {
      if (pendingId) cancelEcho(pendingId);
      if (!attempt) hold(words, own, carried, place, mark);
      return false;
    }
    const returnedQueued = receiptOnScreen && ownedLeft && !queuedLeft && cancelledInput(left)
      && currentInput !== null && isAtPrompt(kind, currentInput.rows, parseAgentScreen(kind, currentInput.rows, currentInput.version));
    const unsent = sameMessage(text, left) && (attempt?.resuming || !queuedLeft && !receivedInput(left) && (automatic || pending.some(prompt => sameMessage(prompt.text, left))));
    // Pictures never join words of ours already in the input: the owner settles those in the terminal first.
    if (ownedLeft && (pictureSend || !returnedQueued && !unsent)) {
      if (pendingId && (own || !automatic)) cancelEcho(pendingId);
      if (automatic) {
        if (outbox[0]?.text !== words) return;
        leftBehind(left, outbox[0]); return false;
      }
      if (pictureSend) { keepNativeInput(); return; }
      const again = sameMessage(text, left) && (!receiptOnScreen || !queuedLeft && !receivedInput(left));
      if (!again) hold(words, own, carried, place, mark);
      else if (carried && quoteRef.current === carried) holdQuote(null);
      setLeftover({ text: left, again: again ? text : null });
      return;
    }
    if (unsent && !automatic && pendingId) cancelEcho(pendingId); // Its earlier card stands for it.
    if (carried && quoteRef.current === carried) holdQuote(null);
    if (left && !pictureSend && (attempt?.resuming || !queuedLeft || returnedQueued) && matchingInput) {
      if (!matchesInput(readyInput())) return false;
      return submitMatchingInput(message, returnedQueued, hasPictureInput, inputEpoch);
    }
    return replaceInputAndSubmit(message, left, queuedLeft, returnedQueued, readyInput, pendingId, inputEpoch);
  };
  const clearSentDraft = ({ own, words }: MessageSend) => { if (own && input.current?.value.trim() === words) edit(''); };
  const submitMatchingInput = async (message: MessageSend, returnedQueued: boolean, hasPictureInput: boolean, inputEpoch?: number) => {
    const { text, own, owner, automatic, attempt, retryId, uploads, pictureSend, remember } = message;
    if (automatic) echo(text, [], 0, retryId); // These words were already pasted by the earlier send.
    uploads.forEach(picture => { picture.sent = true; });
    if (pictureSend) clearSentDraft(message);
    if (own) dropPictures(uploads);
    if (attempt) attempt.phase = 'entered';
    toBottom(); window.agentrix.writeTerminal(terminal.id, '\r');
    // Recovery owns this Enter and waits for a receipt before removing the outbox entry.
    if (attempt?.resuming) { remember(); return; }
    await submitted(text, owner, returnedQueued, inputEpoch, hasPictureInput);
    remember(); return true;
  };
  const replaceInputAndSubmit = async (message: MessageSend, left: string, queuedLeft: boolean, returnedQueued: boolean,
    readyInput: () => Delivery, pendingId: string | null, inputEpoch?: number) => {
    const { words, own, owner, automatic, place, pictureSend, carried, mark } = message;
    const restoreQuote = () => { if (carried && !quoteRef.current && ownsSend(owner)) holdQuote(carried); };
    if (left && (returnedQueued || !queuedLeft && pending.some(prompt => sameMessage(prompt.text, left)))) {
      if (!sameMessage(left, readyInput()?.text ?? '')) return false;
      window.agentrix.writeTerminal(terminal.id, '\r');
      await submitted(left, owner, returnedQueued, inputEpoch);
      if (returnedQueued && ownsSend(owner)) {
        const current = native.readInput();
        if (!current || current.text) {
          if (pendingId) cancelEcho(pendingId);
          if (!pictureSend) {
            if (!automatic) hold(words, own, carried, place, mark);
            return false;
          }
          restoreQuote();
          if (own && !input.current?.value) edit(words);
          return;
        }
      }
    } else if (left && !hasImageLabel(left) && !await native.clearInput(() => ownsSend(owner) && !choiceVisible.current, inputEpoch, left)) {
      if (pendingId) cancelEcho(pendingId);
      if (automatic) return false;
      if (pictureSend) { restoreQuote(); pictureNotSent(); return; }
      hold(words, own, carried, place, mark);
      return;
    }
    if (native.parsing()) await native.settle(() => ownsSend(owner), 2000);
    if (!readyInput()) {
      if (pendingId) cancelEcho(pendingId);
      if (automatic) return false;
      if (pictureSend) { restoreQuote(); if (ownsSend(owner)) pictureNotSent(); return; }
      hold(words, own, carried, place, mark); return;
    }
    return pasteAndSubmit(message, readyInput, pendingId, restoreQuote);
  };
  // Each picture goes to the CLI as the path of its saved file, pasted on its own: Claude Code and Codex turn a paste that
  // holds only picture paths into attachments ([Image #1]) whatever their version, and the clipboard is never used. A CLI
  // that keeps the paths as words still sends them, and its model opens the files. Gives back the check that the input
  // still holds them, or null when it never showed them.
  const attachPictures = async ({ uploads, owner }: MessageSend, readyInput: () => Delivery) => {
    const before = readyInput();
    if (!before || !terminal.sessionId) return null;
    const paths = uploads.map(picture => /\s/.test(picture.path!) ? `"${picture.path}"` : picture.path!).join(' ');
    const labels = inputImageLabels(before.text).length + uploads.length, words = paths.replace(/\s+/g, '');
    const holds = (current: Delivery) => !!current && (inputImageLabels(current.text).length >= labels || current.text.replace(/\s+/g, '').includes(words));
    if (!(await window.agentrix.pasteTerminal(terminal.id, paths, terminal.sessionId)).ok) return null;
    for (let waited = 0; waited < 5000 && ownsSend(owner); waited += 80) {
      if (holds(readyInput())) return holds;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return null;
  };
  // A picture send that stopped short: its pictures and words stay in the box, and what it put in the CLI's input goes.
  const keepPictureSend = ({ own, owner, words }: MessageSend, pendingId: string | null, restoreQuote: () => void) => {
    if (pendingId) cancelEcho(pendingId);
    if (!ownsSend(owner)) return;
    restoreQuote();
    if (own && !input.current?.value) edit(words);
    pictureNotSent();
    void native.clearInput(() => ownsSend(owner) && !choiceVisible.current, undefined, undefined, true);
  };
  const pasteAndSubmit = async (message: MessageSend, readyInput: () => Delivery, pendingId: string | null, restoreQuote: () => void) => {
    const { text, words, own, owner, automatic, place, pictureSend, uploads, carried, mark, remember } = message;
    let attempt = message.attempt;
    const before = readyInput();
    if (!before || !terminal.sessionId) return false;
    const attached = pictureSend ? await attachPictures(message, readyInput) : null;
    if (pictureSend && !attached) { keepPictureSend(message, pendingId, restoreQuote); return; }
    const tracked = receiptOnScreen && !pictureSend;
    if (tracked && before.text) {
      if (pendingId) cancelEcho(pendingId);
      if (!attempt) hold(words, own, carried, place, mark);
      return false;
    }
    const direct = tracked && !attempt;
    if (direct) {
      attempt = { phase: 'ready', epoch: before.epoch, parse: before.parse };
      directPaste.current = place;
      const messages = waitingMessages.get(ownHistory) ?? [];
      saveOutbox([...messages, waitingAttempt({ id: place, text, at: Date.now() }, attempt, pendingId)].sort((a, b) => a.id - b.id));
    }
    if (text) {
      if (attempt) {
        attempt.phase = 'pasting';
        const canWrite = tracked && workingNow.current ? () => readyInput()?.text === '' : undefined;
        attempt.paste = beginScreenPaste(terminal.id, terminal.sessionId, text, tracked, canWrite);
        attempt.echo = pendingId ?? undefined;
      }
      const pasted = await window.agentrix.pasteTerminal(terminal.id, text, terminal.sessionId);
      const waiting = attempt?.paste?.status === 'pending' && attempt.paste.waiting;
      if (waiting && ownsSend(owner)) {
        if (pendingId) cancelEcho(pendingId);
        pendingId = null;
        directPaste.current = null;
        setOutbox(messages => [...messages]);
        await waiting;
      }
      if (attempt) attempt.phase = pasted.ok ? 'pasted' : 'rejected';
      if (!ownsSend(owner)) return;
      if (attempt?.paste?.status === 'refused') { if (pendingId) cancelEcho(pendingId); return; }
      if (!pasted.ok && pictureSend) { keepPictureSend(message, pendingId, restoreQuote); return; }
      if (!pasted.ok) {
        if (pendingId) cancelEcho(pendingId);
        if (tracked) { onError(pasted.error); return; }
        restoreQuote();
        if (own && !input.current?.value) edit(words);
        onError(pasted.error); return;
      }
      if (automatic || waiting) { pendingId = echo(text, [], 0, message.retryId); if (attempt && pendingId) attempt.echo = pendingId; }
      remember();
    }
    if (pictureSend) clearSentDraft(message);
    toBottom();
    if (text) await new Promise(resolve => setTimeout(resolve, 400));
    // The words are in the terminal now. Handing them back on a frame that only has not parsed yet would leave them in
    // both places, so this waits longer for one (a send of them again still meets them there as a leftover).
    if (native.parsing()) await native.settle(() => ownsSend(owner), 2000);
    if (attempt?.paste?.status === 'refused') { if (pendingId) cancelEcho(pendingId); return; }
    const current = readyInput();
    if (attached && !attached(current)) { keepPictureSend(message, pendingId, restoreQuote); return; }
    if (!current || tracked && (attempt?.paste?.status !== 'accepted' || !current.text || !inputMatches(current.rows, text)
      && !(isPasteSummary(current.text, kind) && sameMessage(text, current.text)))) {
      if (pendingId) cancelEcho(pendingId);
      if (tracked) return;
      restoreQuote();
      if (ownsSend(owner) && own && !input.current?.value) edit(words);
      return;
    }
    uploads.forEach(picture => { picture.sent = true; });
    if (own) dropPictures(uploads);
    if (attempt) attempt.phase = 'entered';
    window.agentrix.writeTerminal(terminal.id, '\r');
    if (direct) saveOutbox((waitingMessages.get(ownHistory) ?? []).filter(message => message.id !== place));
    if (text) await submitted(text, owner, false, before.epoch, pictureSend);
    return true;
  };
  // Ordinary Claude text keeps its echo for a late receipt. The other paths can finish a known idle input.
  const submitted = async (text: string, owner: number, returnedQueued = false, epoch?: number, pictureSend = false) => {
    if (receiptOnScreen && !returnedQueued && !pictureSend) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 700));
      if (!ownsSend(owner) || choiceVisible.current) return;
      if (returnedQueued ? !cancelledInput(text) : queuedInput(text) || receivedInput(text)) return;
      if (native.parsing() && !await native.settle(() => ownsSend(owner))) return;
      const current = native.readInput();
      if (!current || current.epoch !== epoch || !sameMessage(text, current.text) || !isAtPrompt(kind, current.rows, parseAgentScreen(kind, current.rows, current.version))) return;
      window.agentrix.writeTerminal(terminal.id, '\r');
    }
  };
  const sendRef = useRef(send); sendRef.current = send;
  const outboxAttempt = useRef('');
  const waitingAttempt = (message: WaitingMessage, attempt: WaitingAttempt, echoId?: string | null): WaitingMessage => ({
    ...message, uncertain: true, attempt, recoveries: (message.recoveries ?? 0) + (message.uncertain ? 1 : 0),
    ...(!message.uncertain ? { at: Date.now(), seen: latestMessages.current.entries.map(entry => entry.id),
      earlier: latestMessages.current.pending.filter(prompt => prompt.id !== echoId && !latestMessages.current.cards.queuedIds.has(prompt.id)) } : {}),
  });
  drainOutbox.current = (parsed = false) => {
    const messages = waitingMessages.get(ownHistory) ?? [], head = messages[0];
    if (!active || inputBlocked || !head || isTypedCommand(head.text) && !visible || sending.current || choiceVisible.current || leftoverClearing.current || pictures.current.length) return;
    const input = native.readInput(true);
    if (!input) return;
    const held = input.text;
    let resume = false;
    if (head.uncertain) {
      const attempt = head.attempt;
      // Absence from history alone proves nothing. Require this attempt's same PTY and a completed, newer parse.
      if (!attempt || native.parsing() || input.epoch !== attempt.epoch || (input.parse ?? 0) <= (attempt.parse ?? 0)) return;
      const receipt = latestMessages.current.entries.some(entry => entry.role === 'user' && entry.sender?.kind !== 'system' && !entry.cancelled && !head.seen?.includes(entry.id)
        && Number.isFinite(entry.receivedAt ?? entry.at) && matchesPrompt(head, entry));
      const exact = receiptOnScreen ? !!held && inputMatches(input.rows, head.text) : sameMessage(head.text, held);
      resume = attempt.phase === 'pasted' && attempt.paste?.status === 'accepted' && exact && !receipt;
      const neverPasted = !held && (attempt.phase === 'ready' || attempt.phase === 'rejected' || attempt.paste?.status === 'refused');
      if (!resume && (!neverPasted || attempt.paste?.status !== 'refused' && (head.recoveries ?? 0) >= 1)) return;
      if (attempt.echo) cancelEcho(attempt.echo);
    }
    // Never replace a draft the owner is editing in the terminal. Words of ours there (an Enter the CLI did not take)
    // get the notice that sends or clears them; the same words as the waiting message are that message.
    if (held && !resume) { if (!parsed && !leftoverShown && ownInput(held)) leftBehind(held, head); return; }
    const attemptKey = JSON.stringify([conversation, head.id, input.epoch, input.parse, signal?.revision]);
    if (outboxAttempt.current === attemptKey) return;
    outboxAttempt.current = attemptKey;
    // A raw/reading switch can interrupt this async send. Persist uncertainty before writing so a remount never replays it.
    const attempt: WaitingAttempt = { phase: resume ? 'pasted' : 'ready', epoch: input.epoch, parse: input.parse,
      resuming: resume, paste: resume ? head.attempt?.paste : undefined };
    saveOutbox(messages.map(message => message.id === head.id ? waitingAttempt(message, attempt) : message));
    void sendRef.current(head.text, false, true, attempt).then(sent => {
      if (!mounted.current || identity.current.epoch !== epoch) return;
      const messages = waitingMessages.get(ownHistory) ?? [];
      if (!messages.some(message => message.id === head.id && message.attempt === attempt)) return;
      if (sent && head.retryOf) dismissUndelivered(head.retryOf);
      saveOutbox(sent ? messages.filter(message => message.id !== head.id)
        : messages.map(message => message.id === head.id ? { ...message, uncertain: attempt.resuming || sent !== false } : message));
    });
  };
  // The owner's first message, written in the pane before its CLI ran (src/shared/first-message.ts), waits in this conversation's outbox and goes
  // as any held message does, once the CLI's input is there.
  useEffect(() => {
    const first = terminal.sessionId ? takeFirstMessage(terminal.id) : null;
    if (first) hold(first.text, false);
  }, [terminal.id, terminal.sessionId]); // eslint-disable-line react-hooks/exhaustive-deps -- taken once per conversation
  useEffect(() => { drainOutbox.current(); });
  // A command another part of the window sends this agent (the activity pane's limit reset) goes as one typed here
  // would, its popup showing what the agent answers.
  useEffect(() => {
    const take = (event: Event) => {
      const detail = (event as CustomEvent<{ terminalId: string; text: string }>).detail;
      if (detail?.terminalId !== terminal.id) return;
      event.preventDefault(); void sendRef.current(detail.text, false);
    };
    window.addEventListener('agentrix:command', take);
    return () => window.removeEventListener('agentrix:command', take);
  }, [terminal.id]);
  // The safety net: a message no record has shown once its echo timed out, while the agent sits idle, is sent again
  // (twice at most). Only the pending-prompt reconciler can acknowledge a matching, newly observed record.
  const retries = useRef({ conversation, counts: new Map<string, number>() });
  if (retries.current.conversation !== conversation) retries.current = { conversation, counts: new Map() };
  const resent = retries.current.counts;
  const [idleSince, setIdleSince] = useState(() => Date.now()), [tick, setTick] = useState(0);
  useEffect(() => { if (!working) setIdleSince(Date.now()); }, [working]);
  // A message in Claude Code's queue has arrived: it is taken up when the current step is done, never sent again.
  const stalled = pending.filter(prompt => !prompt.sending && !queued(prompt) && !outbox.some(message => message.uncertain && sameMessage(message.text, prompt.text))), idle = !preview && !working && terminalPopup === null && !hasChoice && Date.now() - idleSince >= 5000;
  useEffect(() => {
    if (preview || !stalled.length || working || terminalPopup !== null || hasChoice) return;
    const wait = idleSince + 5000 - Date.now();
    if (wait > 0) { const timer = setTimeout(() => setTick(tick => tick + 1), wait + 50); return () => clearTimeout(timer); }
    for (const prompt of stalled) {
      if (receiptOnScreen || prompt.imageCount) continue; // A missing Claude receipt cannot prove the Enter did not land.
      const tries = resent.get(prompt.id) ?? 0;
      if (tries >= 2 || sending.current) continue;
      resent.set(prompt.id, tries + 1);
      void sendRef.current(prompt.text, false, true, undefined, prompt.id);
      break;
    }
  });
  const undelivered = (prompt: PendingPrompt) => !!prompt.undelivered || (idle && !prompt.sending && !queued(prompt)
    && (receiptOnScreen || !!prompt.imageCount || (resent.get(prompt.id) ?? 0) >= 2));
  const resend = useSteady((prompt: PendingPrompt) => {
    if (prompt.imageCount) { onError(t('图片是否送达尚未确认。请先在终端中检查对话，再决定是否重新发送。')); return; }
    if (prompt.undelivered) { retryUndelivered(prompt); return; }
    cancelEcho(prompt.id); void send(prompt.text, false, true);
  });
  const discard = useSteady((prompt: PendingPrompt) => {
    if (prompt.undelivered) { dismissUndelivered(prompt.id); setTick(tick => tick + 1); }
    else cancelEcho(prompt.id);
  });
  // Dictation into this terminal lands here while the reading view shows: the words appear at the cursor as
  // soon as they are recognised. Enter (or the shortcut again) allows a second to edit before sending normally.
  const voiceInput = useRef({ inputBlocked, edit });
  voiceInput.current = { inputBlocked, edit };
  useEffect(() => dictateInto(terminal.id, text => {
    if (voiceInput.current.inputBlocked) return;
    const node = input.current, value = node?.value ?? '', here = !!node && document.activeElement === node;
    const at = here ? node.selectionStart : value.length, end = here ? node.selectionEnd : value.length;
    const next = value.slice(0, at) + text + value.slice(end);
    caret.current = at + text.length; voiceInput.current.edit(next); node?.focus();
  }, { available: () => !voiceInput.current.inputBlocked, sessionId: terminal.sessionId ?? undefined }), [terminal.id, terminal.sessionId]);
  // src: a picture carried over a run-mode switch, shown and carried on as it came.
  const attachPicture = (file: Blob, src = '') => {
    const generation = pictureGeneration.current, picture: Picture = { id: ++nextPicture, generation, src, ...(src && { original: src }) };
    pictures.current.push(picture);
    setPictureTick(tick => tick + 1);
    const retained = () => ownsPicture(generation) && (picture.sent || pictures.current.includes(picture));
    picture.ready = file.arrayBuffer().then(bytes => window.agentrix.saveImage(terminal.id, bytes, file.type)).then(saved => {
      if (!retained()) return;
      if (!saved.ok) throw new Error(saved.error);
      picture.path = saved.value;
      if (picture.src) rememberPicture(saved.value, picture.src);
    }).catch(error => { if (retained()) { picture.error = String(error instanceof Error ? error.message : error); if (!sending.current) onError(picture.error); } });
    // What a switch to a native session carries and main's room sends a role: the picture itself, when they can take it.
    picture.whole = src ? Promise.resolve(src) : wholePicture(file).then(original => { if (original && retained()) picture.original = original; return original; });
    if (src) return;
    void thumbnail(file).catch(() => dataUrl(file)).then(small => {
      if (!retained()) return;
      picture.src = small;
      if (picture.path) rememberPicture(picture.path, small);
      setPictureTick(tick => tick + 1);
    }).catch(() => { if (retained()) onError(t('无法读取这张图片。')); });
  };
  // A pasted picture waits here, saved as a file where the agent runs (this computer, or the SSH host), and nothing reaches
  // the CLI until the message is sent: removing it is local, and the clipboard is read only by this paste.
  const pasteImage = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    if (data.getData('text/plain')) return;
    const item = [...data.items].find(item => item.kind === 'file' && item.type.startsWith('image/'));
    if (!item) return;
    event.preventDefault();
    if (sending.current || talking.current || inputBlocked) return;
    if (!terminal.cliActive || !terminal.sessionId) { onError(t('助手启动后才能粘贴图片。')); return; }
    const file = item.getAsFile();
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) { onError(t('图片太大（超过 25 MB），请压缩后再粘贴。')); return; }
    if (pictures.current.length >= 4) { onError(t('最多附加 4 张图片，请先移除一张。')); return; }
    attachPicture(file);
  };
  const shownImages = pictures.current.map(picture => picture.src), attachedCount = pictures.current.length;
  const removeImage = (index: number) => {
    input.current?.focus();
    if (sending.current || talking.current) return;
    pictures.current.splice(index, 1); setPictureTick(tick => tick + 1);
  };
  // What a switch carries: the draft's words, its pictures and the messages not yet written — the waiting ones (one whose delivery is
  // unconfirmed may be in the CLI already, so it is not offered) and those that came unsent from an earlier switch; and what arrives with this
  // session, kept apart from the box until the owner takes it.
  const [kept, setKept] = useState<HandoffMessage[]>([]), [leftImages, setLeftImages] = useState<string[]>([]);
  const move = terminal.switchState;
  const fromAnotherCli = !!move?.fromAgent && !!move.toAgent && move.fromAgent !== move.toAgent;
  const recoverPictures = (sources: string[]) => {
    const left: string[] = [];
    for (const src of sources) {
      if (pictures.current.some(picture => picture.src === src || picture.original === src)) continue;
      const header = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(src);
      if (!header || pictures.current.length >= 4) { left.push(src); continue; }
      try {
        const bytes = Uint8Array.from(atob(src.slice(header[0].length)), char => char.charCodeAt(0));
        attachPicture(new Blob([bytes], { type: header[1] }), src);
      } catch { left.push(src); }
    }
    if (left.length) setLeftImages(list => [...list, ...left]);
  };
  const unwritten = [...kept, ...outbox.filter(message => !message.uncertain).map(message => ({ clientMessageId: `waiting-${message.id}`, text: message.text }))];
  const awaitingOutbox = outbox.some(message => !message.uncertain);
  const offering = offerKey(draft, pictures.current, unwritten, awaitingOutbox);
  // Only a CLI whose screen tells main its facts takes role notices typed into it (src/features/cli-screens: the facet's facts).
  const roleNoticeSession = !remote && !!screenOf(kind)?.facts && terminal.sessionId;
  const composerBlocked = !!(draft || quote || attachedCount || leftImages.length || outbox.length || unwritten.length || pending.some(message => message.sending));
  useLayoutEffect(() => {
    if (roleNoticeSession) window.agentrix.screenFacts?.(terminal.id, { sessionId: roleNoticeSession, composerBlocked });
  }, [terminal.id, roleNoticeSession, composerBlocked]);
  useLayoutEffect(() => {
    if (roleNoticeSession) return () => window.agentrix.screenFacts?.(terminal.id, { sessionId: roleNoticeSession, composerBlocked: false });
  }, [terminal.id, roleNoticeSession]);
  useEffect(() => {
    const images = pictures.current.map(picture => picture.original || picture.src).filter(Boolean);
    handoff?.offer({ text: draft, images, undelivered: unwritten, ...(awaitingOutbox && { queuedInput: true }) });
  }, [offering, handoff?.offer]);
  useEffect(() => {
    const arrived = !inputBlocked && handoff?.incoming ? handoff.take() : null;
    if (!arrived) return;
    const words = arrived.text.trim() ? { clientMessageId: `draft-${Date.now()}`, text: arrived.text } : null;
    if (words && !draft.trim()) edit(arrived.text);
    if (fromAnotherCli) recoverPictures(arrived.images);
    else setLeftImages(list => [...list, ...arrived.images, ...arrived.undelivered.flatMap(message => message.images ?? [])]);
    // A draft that comes back to the view it left (a switch that failed) is already here: it is shown once, in the box.
    const typed = draft.trim() !== '' && draft.trim() !== arrived.text.trim();
    setKept(list => [...list, ...(words && typed ? [words] : []), ...arrived.undelivered.filter(message => !list.some(held => held.clientMessageId === message.clientMessageId) && !outbox.some(waiting => `waiting-${waiting.id}` === message.clientMessageId))]);
  }, [handoff?.incoming, inputBlocked]);
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (inputBlocked) { event.preventDefault(); event.stopPropagation(); return; }
    markTyping(event.currentTarget);
    if (event.nativeEvent.isComposing) return;
    // Shift+Tab acts the moment it arrives (at an edit prompt it allows every edit): a parsed frame with no dialog only.
    if (event.key === 'Tab' && event.shiftKey && state.canDeliver && terminalPopup === null) { event.preventDefault(); window.agentrix.writeTerminal(terminal.id, '\x1b[Z'); return; }
    if (mentions.keys(event)) return;
    if (palette.keys(event)) return;
    if (!palette.open) {
      if (event.key === 'Escape') { if (working && !deliveryBlocked) { event.preventDefault(); void interrupt(); } return; }
      if (recall.keys(event)) return;
    }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); }
  };
  // What the agent is doing, written at the end of the conversation the way its CLI writes it, never in a corner.
  // The line and what a round settles into (its result card, the hint after it, the feed's liveness) are display: they follow the
  // held shownWorking, so a half-drawn redraw does not blink them, and a round's result waits out the hold. Notifications and
  // confirmations are the main process's and never read this.
  // The line speaks as the conversation's turns do: the lead's role and the model's mark, the model of its latest reply (else the one it was started with).
  // Everything handed to the conversation below is made again only when what it shows changes, never by the message box: typing redraws the box alone.
  const leadModel = useMemo(() => latestModel(entries), [entries]) ?? terminal.agentSettings?.model ?? null;
  const speaker = useLeadSpeaker(projectId, kind, leadModel);
  const choiceKind = screen.choice?.kind, choiceShown = !!screen.choice;
  const status = useMemo(() => hasChoice && choiceKind === 'question' ? <div className="reading-status is-waiting" role="status">{t('等待你回答问题')}</div>
    // Without a choice to answer here (one the reading view cannot lay out), the terminal is a click away.
    : hasChoice && state.message != null ? <div className="reading-status is-waiting" role="status"><span>{t('等待你确认：{message}', { message: state.message })}</span>
      {!choiceShown && <button type="button" className="text-button" onClick={openTerminal}>{t('打开终端小窗')}</button>}</div>
    // A role call names its role and task here as in the feed (a wait or stop names only the run, which earlier calls told).
    : shownWorking ? <WorkingLine key={terminal.sessionId} agent={kind}
      label={terminal.action ? <StepLabel tool={terminal.action} projectId={projectId} steps={steps} /> : t('正在思考')} />
    // A message that calls the owner (@主人) and has no answer yet; the box stays open for the answer.
    : terminal.awaitingDecision ? <OwnerDecisionLine projectId={projectId} decision={terminal.awaitingDecision ?? null} />
    : null, [hasChoice, choiceKind, state.message, choiceShown, shownWorking, terminal.sessionId, kind, terminal.action, projectId, steps, terminal.awaitingDecision]);
  // The latest round once it has ended gets its status above the result and its actions under it; nothing while the agent
  // works or waits, and nothing for earlier rounds.
  const settled = !shownWorking && terminal.cliActive && !cards.prompts.length && !hasChoice, interrupted = terminal.codexActivity === 'interrupted';
  const result = useMemo(() => latestResult(roundEntries, { idle: settled, interrupted }), [roundEntries, settled, interrupted]);
  // Only the owner's click on a message's 引用 gets here, so only it moves the keyboard to the message box.
  const quoteMessage = useSteady((who: string, text: string) => {
    const excerpt = quoteExcerpt(text);
    if (excerpt) { holdQuote({ who, excerpt }); input.current?.focus(); }
  });
  const continueWith = useSteady((prefill?: string) => {
    if (prefill && !draft.trim()) { caret.current = prefill.length; edit(prefill); }
    input.current?.focus();
  });
  const canSend = !inputBlocked && !!terminal.sessionId;
  const resultStatus = useMemo(() => result && <ResultStatus result={result} taskTitle={terminal.taskTitle} />, [result, terminal.taskTitle]);
  const resultLead = useMemo(() => result && <ResultLead result={result} />, [result]);
  const resultActions = useMemo(() => result && <>
    {result.kind === 'code' && <ResultChecks result={result} />}
    <ResultActions result={result} projectId={projectId} canSend={canSend} onContinue={continueWith} onRetry={() => void sendRef.current(result.request, false)}
      onShowTerminal={openTerminal} onError={onError} />
  </>, [result, projectId, canSend, onError]);
  const statusInTurn = turnOpen(roundEntries) && pending.every(queued);
  const unplacedRoute = failedRoute && !tail.visible.some(block => block.kind === 'message' && notices.get(block.entry.id) === failedRoute.notice);
  const routeWait = useMemo(() => pendingRoute && !failedRoute && <p className="reading-status reading-routing-notice" role="status">{pendingRoutingWords(pendingRoute, t)}</p>,
    [pendingRoute, failedRoute]);
  const shownPrompts = useMemo(() => cards.prompts.filter(prompt => !prompt.undelivered || !undeliveredDismissed(prompt.id) && !outbox.some(message => message.retryOf === prompt.id)),
    [cards.prompts, outbox, tick]);
  const showWelcome = !terminal.agentCommand && !entries.length && !shownPrompts.length;
  // The messages not in the conversation yet go between its turns by the time they were sent, with the room's items; the working line stays last.
  // A card reads whether it waits or was lost through steady handlers, so their answers are what makes its insert again.
  const queuedPrompt = useSteady(queued), lostPrompt = useSteady(undelivered);
  const promptStates = shownPrompts.map(prompt => `${prompt.id}:${+queued(prompt)}${+undelivered(prompt)}`).join('\n');
  const unconfirmedNote = receiptOnScreen ? reasonWords('term.receipt_missing') : undefined;
  const inserts = useMemo(() => [...roomInserts, ...shownPrompts.map(prompt => ({ key: `pending:${prompt.id}`, at: prompt.at, keep: true, node: <PendingPromptEntries
    prompts={[prompt]} queued={queuedPrompt} queuedNote={t('已送达，它会在当前工作结束后读到')} unconfirmedNote={unconfirmedNote} lead={speaker.lead} members={speaker.members}
    undelivered={lostPrompt} resendBlocked={!canSend} onResend={resend} onDiscard={discard} onOpenTerminal={openTerminal} /> }))],
  [roomInserts, shownPrompts, promptStates, unconfirmedNote, speaker.lead, speaker.members, canSend]);
  const lastAt = pending.at(-1)?.at ?? entries.at(-1)?.at;
  const afterFeed = useMemo(() => <>
    {unplacedRoute && <p className="reading-status reading-routing-notice" role="status">{formatRoutingNotice(failedRoute.notice, t)}</p>}
    {!showWelcome && routeWait}
    {status && !statusInTurn && <TimelineStep at={lastAt} kind="agent" who={speaker.name} detail={speaker.detail} state={shownWorking ? 'running' : null} agent={kind}
      mark={speaker.mark}>{status}</TimelineStep>}</>,
  [unplacedRoute, failedRoute, showWelcome, routeWait, status, statusInTurn, lastAt, speaker.name, speaker.detail, shownWorking, kind, leadModel]);
  // The screen reaches only what draws it: the command's run and the welcome, so its frames do not make the rest again.
  const commandRows = terminal.agentCommand ? visibleScreen?.rows : undefined, welcomeScreen = showWelcome ? screen : null;
  const beforeFeed = useMemo(() => terminal.agentCommand ? <AgentCommandRun agent={kind} command={terminal.agentCommand} rows={commandRows ?? []} onShowTerminal={openTerminal} />
    : welcomeScreen ? <><ReadingWelcome agent={kind} commands={commands} complete={complete} disabled={inputBlocked} screen={welcomeScreen} starting={welcomeIsStarting} />{routeWait}</> : <>
    {tail.hasEarlier && <button type="button" className="text-button reading-earlier" disabled={historyPage.loading} onClick={showEarlier}>
      {historyPage.paged ? t('显示更早的对话') : t('显示更早的对话（{count}）', { count: tail.earlier })}</button>}
    {historyPage.error && <p role="status">{t(historyPage.error)}</p>}</>,
  [terminal.agentCommand, kind, commandRows, welcomeScreen, commands, inputBlocked, welcomeIsStarting, routeWait, tail.hasEarlier, historyPage.loading, historyPage.paged,
    tail.earlier, historyPage.error]);
  const quoting = useMemo(() => ({ disabled: inputBlocked ? t('输入框暂时不可用，等它可用后再引用') : null, pick: quoteMessage }), [inputBlocked]);
  const veiled = !!entries.length && !ready;
  const decorations = useMemo(() => ({ start: tail.earlier, hasEarlier: earlier, status: statusInTurn ? status : null, running: shownWorking, anchor: result?.anchor,
    ended: resultStatus, asks: result?.asks, beforeResult: resultLead, afterResult: resultActions, notices, quote: quoting,
    frame: { ref: content, style: { visibility: veiled ? 'hidden' as const : undefined }, before: beforeFeed } }),
  [tail.earlier, earlier, statusInTurn, status, shownWorking, result, resultStatus, resultLead, resultActions, notices, quoting, veiled, beforeFeed]);
  const body = useMemo(() => <ConversationDecorations.Provider value={decorations}>
      <ConversationFeed entries={terminal.agentCommand ? [] : entries} agent={kind} projectId={projectId} live={!settled} inserts={inserts} onError={onError}
        onOpenLink={onOpenLink}>{afterFeed}</ConversationFeed>
    </ConversationDecorations.Provider>, [decorations, terminal.agentCommand, entries, kind, projectId, settled, inserts, onError, onOpenLink, afterFeed]);
  // The hint, longest first: the box shows the first that fits its width, so a narrow composer gets a short hint instead of a cut-off one.
  // The first is the full hint: when the box shows a shorter one (or none), it is the box's tooltip and accessible description.
  const commandReason = blockedCommand(draft, visibleScreen);
  const reasonInPalette = palette.open && palette.matches.some(item => item.name === draft.trim() && disabledCommand(item));
  const hints = composerHints({ locked: handoff?.locked, preview, live, hasChoice, shownBlocked, result: !!result, cliActive: terminal.cliActive, agent });
  const hint = useFittingHint(input, hints), hintId = `reading-hint-${terminal.id}`, fullHint = fullHintProps(hints, hint, hintId);
  const shownOutbox = outbox.filter(message => message.id !== directPaste.current);
  const head = shownOutbox[0];
  const pasteRejected = head?.attempt?.phase === 'rejected' && head.attempt.paste?.status !== 'refused' && (head.recoveries ?? 0) >= 1;
  const waitingForParse = head?.attempt?.paste?.status === 'pending' && !!head.attempt.paste.waiting;
  // Why the outbox waits is read only while it shows: the last reason reads the CLI's input, which a keystroke must not do.
  const outboxReason = !head ? null : pasteRejected ? 'term.paste_rejected' : waitingForParse ? 'term.cli_not_ready' : sending.current ? null : awaitsReceipt(head) ? 'term.receipt_missing'
    : parsedScreen.choice?.kind === 'question' ? 'term.waiting_question'
    : parsedScreen.choice?.kind === 'permission' ? 'term.waiting_permission'
    : hasChoice && !cliDialogShown(kind, visibleScreen?.rows ?? [], parsedScreen) ? 'term.reported_waiting'
    : hasChoice ? 'term.menu_open' : terminalPopup !== null ? 'term.popup_open'
    // A notice Agentrix typed into the lead is no draft of the owner's: it is sent by itself, and the message goes after it.
    : leftoverShown || !signal?.noticeSending && cliInputDraft(kind, visibleScreen?.rows ?? [], parsedScreen) ? 'term.input_has_draft' : 'term.cli_not_ready';
  const rows = visibleScreen?.rows ?? [];
  const noticeText = cliNoticeText(agent, { live, unsupported: !!parsedScreen.unsupported,
    signingIn: live && !inputShown && !hasChoice && !!signInScreen(kind, rows, visibleScreen?.agentVersion, visibleScreen?.columns),
    atShell: !!terminal.sessionId && !terminal.cliActive && terminal.shellReady && !terminal.agentStarting });
  return <div className="reading-view" data-agent={kind} ref={readingView}>
    {noticeText && <CliNotice text={noticeText} onOpenTerminal={terminal.sessionId ? openTerminal : undefined} onNewTerminal={onNewTerminal} />}
    <div className="reading-scroll-area">
      <div className="reading-scroll" ref={scroller} tabIndex={0}>
        <Suspense fallback={null}><RoomHistory projectId={projectId} terminalId={terminal.id} session={thread ?? readingSession ?? null} scroller={scroller} held={earlier}
          autoLoad={!stuck} onError={onError} onOpenLink={onOpenLink} /></Suspense>
        {body}
        <Suspense fallback={null}><RoomLiveSource projectId={projectId} terminalId={terminal.id} onError={onError} onInserts={setRoomInserts} /></Suspense>
      </div>
      {!stuck && <div className="reading-latest">
        {unseen > 0 && <span className="reading-unseen" role="status">{t('{count} 条新消息', { count: unseen })}</span>}
        <button type="button" className="icon-button reading-jump" title={t('跳到最新消息')} aria-label={t('跳到最新消息')} onClick={() => toBottom('smooth')}><ArrowDown size={18} /></button>
      </div>}
      {routingNotice && <div className="native-toast" role="status"><Info size={16} aria-hidden="true" />{routingNotice.text}</div>}
      {terminalPopup !== null && <ReadingTerminalPopup key={sendCounter.current} terminalId={terminal.id} sessionId={terminal.sessionId} command={terminalPopup.command} focus={terminalPopup.focus} onReady={readyPopup} onClose={closePopup} onError={onError} />}
    </div>
    {attachedCount > 0 && <div className="reading-attachments" role="status"><ImageIcon size={14} />
      {t('已附加 {count} 张图片，随下一条消息发送', { count: attachedCount })}<UserImages images={shownImages} onRemove={removeImage} /></div>}
    {leftImages.length > 0 && <div className="reading-attachments" role="status"><ImageIcon size={14} />{t('有 {count} 张图片没有带过来，请重新粘贴', { count: leftImages.length })}<UserImages images={leftImages} onRemove={index => setLeftImages(list => list.filter((_, at) => at !== index))} /></div>}
    {kept.length > 0 && <div className="reading-outbox" role="status"><span>{t('未发送的消息')}</span><ul>{kept.map(message => <li key={message.clientMessageId}><span className="reading-notice-text" title={message.text}>{message.text}</span>
      <div className="reading-notice-actions"><button type="button" className="button small" disabled={!!draft.trim() || inputBlocked}
        onClick={() => {
          setKept(list => list.filter(item => item !== message)); edit(message.text);
          if (fromAnotherCli && message.images) recoverPictures(message.images);
        }}>{t('取回')}</button></div></li>)}</ul></div>}
    {quote && <QuoteChip quote={quote} onRemove={() => { holdQuote(null); input.current?.focus(); }} />}
    {leftoverShown && <div className="reading-leftover" role="status"><span>{leftoverDelivered ? t('终端输入框里留着已发送的文字') : t('终端输入框里还有一段文字，新消息排在它后面')}</span><ul><li><span className="reading-notice-text" title={leftoverShown.text}>{leftoverShown.text}</span>
      <div className="reading-notice-actions">
        {!leftoverDelivered && <button type="button" className="button small" disabled={inputBlocked || deliveryBlocked} onClick={() => void submitLeftover(leftoverShown)}>{t('先发送终端里这段')}</button>}
        <button type="button" className="button small" disabled={inputBlocked || deliveryBlocked} onClick={() => void clearLeftover(leftoverShown)}>{t('清空它，再发送新消息')}</button></div></li></ul></div>}
    {shownOutbox.length > 0 && <div className="reading-outbox" role="status">
      <span data-reason={outboxReason ?? undefined}>{outboxReason ? reasonWords(outboxReason) : t('发送中')}</span>
      <ul>{shownOutbox.map(message => <li key={message.id}>
        <span className="reading-notice-text" title={message.text}>{message.text}</span>
        {!(message === head && waitingForParse) && awaitsReceipt(message) && <span>{sending.current ? t('发送中') : t('送达未确认，请在终端检查')}</span>}
      <div className="reading-notice-actions"><button type="button" className="button small" disabled={!!draft || sending.current}
        onClick={() => {
          if (draft || sending.current) return;
          if (message.retryOf) dismissUndelivered(message.retryOf);
          saveOutbox(outbox.filter(item => item.id !== message.id)); edit(message.text);
        }}>{t('取回')}</button></div></li>)}</ul></div>}
    {waitingShown && terminalPopup === null && <div className="reading-choice-host" ref={choiceHost}><WaitingCard title={waitingTitle(screen)} terminalId={terminal.id} onOpenTerminal={() => { startDialog(terminal.id, dialogInstance.current, true); setTerminalPopup({ command: '', prompt: dialogInstance.current }); }} /></div>}
    {/* The command list is part of the page, above the message box, not a popup over the conversation. */}
    {commandList(palette)}
    {commandReason && !reasonInPalette && <p className="reading-notice" role="status">{commandReason}</p>}
    <div ref={composer} tabIndex={-1} className="reading-composer" style={terminal.agentCommand ? { display: 'none' } : undefined}>
      <MentionPalette mentions={mentions} />
      {targets.length > 0 && <MentionTargets targets={targets} onRemove={seat => { setTargets(list => list.filter(member => member.seat !== seat)); input.current?.focus(); }} />}
      {fullHint['aria-describedby'] && <span id={hintId} style={HIDDEN_NOTE}>{hints[0]}</span>}
      <textarea ref={input} rows={1} disabled={inputBlocked} onPaste={pasteImage} onSelect={mentions.trackCaret} aria-label={t('给 {agent} 的消息', { agent })} {...composerAria(palette, mentions)} placeholder={hint} {...fullHint} value={draft} onChange={event => edit(event.target.value)} onKeyDown={keys}
        onFocus={() => window.agentrix.terminalFocus(terminal.id, false)} />
      <VoiceButton terminalId={terminal.id} sessionId={terminal.sessionId} name={agent} size={15} disabled={inputBlocked} onError={onError} />
      {shownWorking && <button type="button" className="icon-button" disabled={inputBlocked || shownBlocked} title={t('中断（Esc）')} aria-label={t('中断（Esc）')} onClick={interrupt}><Stop size={15} weight="fill" /></button>}
      <button type="button" className="icon-button reading-send" title={t('发送')} aria-label={t('发送')}
        disabled={inputBlocked || !!commandReason || (!draft.trim() && !attachedCount) || !terminal.sessionId} onClick={() => void send()}><PaperPlaneRight size={15} weight="fill" /></button>
    </div>
  </div>;
}
