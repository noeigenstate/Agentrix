// The native sessions the window knows, one entry per terminal. Events are subscribed first and a snapshot asked for after (contract §1): the
// events that arrive meanwhile wait and are folded on top of it, repeats drop by sequence, and a gap or an unknown session or connection
// epoch asks for one new snapshot. Entries outlive the view, so a card collapsed or remounted loses nothing.
// Streamed and replayed events are folded a frame at a time, one frame for all terminals, so a burst of them renders once however many answer. An event that
// changes the session's state folds at once, with what its terminal had waiting before it; the views are told with the same frame, since the end of a turn
// brings several, but at once of one that changes what the owner can do (URGENT_EVENTS) and in a window that draws no frame. A session shown in one of the
// overview's small cards is told of more words of a reply it already shows only once a CARD_PACE; all else it is told
// as any other (news). A to-do list that changes is told to its own line alone (useNativeTasks). An opened conversation is drawn again for more words of its last
// reply only as often as they are drawn (useNativeEntry's `drawn`): in between it would be drawn whole and nothing in it would change.
// Where nobody sees a session (a window hidden or minimized, a card another project covers or a search hides) more words are folded but told to no view until
// it is seen again, then all at once (held, tellSeen); all else is told there as anywhere.
import { useSyncExternalStore } from 'react';
import type { AgentEvent, AgentProvider, NativeDraft, NativeHandoff, SwitchState } from '../../shared/agent-events';
import type { ProjectTerminal } from '../../shared/types';
import { isSeen } from '../../shared/seen.ts';
import { onWorkspaceGone, projectGone, showingOf, terminalGone, type Gone } from '../../shared/workspace-gone.ts';
import { nativeBridge } from './native-bridge.ts';
import { type NativeHistory, type NativeModel, type NativeTasks, applyEvents, emptyModel, fromSnapshot, isCutOff, isOver, keepEarlier, prependHistoryEvents } from './native-model.ts';

// The model with the turn that took each message, by the message's id: a Claude message names the turn that ran as it was sent, and only its receipt says
// whether that turn or a later one read it.
// failures: the turns of this session that failed, oldest first. Main tells of each once and leaves it out of its later snapshots, so the window keeps them.
export type TakenModel = NativeModel & { taken?: Readonly<Record<string, string>>; failures?: readonly FailedTurn[] };
// resent: the owner sent what the turn was asked again.
export type FailedTurn = { turnId: string; said: readonly (string | null)[]; resent?: true };
export type NativeEntry = {
  model: TakenModel;
  // The session the owner closed the finished view of: a different session shows again.
  dismissed: string | null;
  // Main's copy of the owner's drafts from the last snapshot, until `takeHandoff` takes it off (draft-handoff.ts says when it is used).
  handoff: NativeHandoff | null;
  // The conversation that broke off where this session starts, until it has opened: one that does not gives it back (followMain).
  before?: TakenModel;
  // The lead the owner chose since, where the session opens only to move to it (LeadMove, below).
  leadMove?: LeadMove;
  // The CLI whose saved conversation this session was to go on from, where that one never opened and was given up.
  leftBehind?: AgentProvider;
};

// A snapshot that fails is asked for again this many times, each after a pause twice as long; a refresh asked for begins anew.
const RESYNC_DELAY = 250, SNAPSHOT_RETRIES = 3;
// What waits is folded with the next frame. A window that draws none (hidden, minimized) folds after BATCH_DELAY, and one whose frame is late after FRAME_LIMIT.
const BATCH_DELAY = 16, FRAME_LIMIT = 50;
// The milliseconds of main-thread work a frame budgets for updating session views (240 Hz target).
const FRAME_WORK = 4.2;
// How often at most (ms) an opened conversation and a small card are told of more words: the paces their replies are drawn at
// (PACE and CARD_PACE of src/features/reading/card-turns.ts; a test holds them equal).
export const PACE = 100, CARD_PACE = 200;
// How long (ms) after the turn's last sign of work a view may go without hearing that its to-do list moved: well before the working line would call the turn
// silent (QUIET_SECONDS of src/features/reading/ResultCard.tsx).
const LIST_WAIT = 60_000;
// The events that change what the owner can do or sees as the session's state: they never wait to be folded.
const CONTROL_EVENTS = new Set(['session.state', 'turn.started', 'turn.completed', 'request.opened', 'request.resolved', 'switch.updated', 'mode.updated', 'input.receipt', 'path.changed', 'error']);
// Of these, the ones a view draws at once: a question to answer, an input that shuts or opens, a failure.
const URGENT_EVENTS = new Set(['request.opened', 'request.resolved', 'switch.updated', 'mode.updated', 'path.changed', 'error']);
// Work the conversation does not show: a sign that the turn still moves, and no more.
const QUIET_EVENTS = new Set(['usage.updated', 'turn.diff', 'plan.updated']);
// Events that mean the account's numbers may have changed, so the usage panel reads them again.
// A switch moving changes how many sessions Settings says are waiting.
const USAGE_EVENTS = new Set(['usage.updated', 'limits.updated', 'path.changed', 'turn.completed', 'switch.updated']);

let entries: ReadonlyMap<string, NativeEntry> = new Map(), usageRevision = 0, stopListening: (() => void) | null = null, stopUsageListening: (() => void) | null = null;
let stopForgetting: (() => void) | null = null, stopWatching: (() => void) | null = null, dismissedSwitches: ReadonlySet<string> = new Set();
const waiting = new Map<string, AgentEvent[]>(), loading = new Set<string>();
// Terminals asked to be read again while a snapshot was on its way (it may be older than what the ask is for), and how often each one's failed in a row.
const pendingRefresh = new Set<string>(), snapshotFailures = new Map<string, number>();
// Who is told of a change, each only of what it reads: the readers of every entry (useNativeEntries, useNativeValue), of one terminal's (useNativeEntry,
// its switch's note) and of the usage revisions. One event tells each reader once at most, and a terminal's news leaves the other cards alone.
type Listener = () => void;
const readers = new Set<Listener>(), usageReaders = new Set<Listener>(), terminalReaders = new Map<string, Set<Listener>>();
// Each terminal's subscribe, one function for all its renders (a new one would subscribe its readers anew each time).
const terminalSubscribes = new Map<string, (listener: Listener) => () => void>();
// One that throws is reported as the uncaught error it is and keeps no other from the news.
const tell = (group: ReadonlySet<Listener> | undefined) => group?.forEach(listener => { try { listener(); } catch (error) { reportError(error); } });
const resyncing = new Map<string, ReturnType<typeof setTimeout>>(), projectRevisions = new Map<string, number>();
const batches = new Map<string, AgentEvent[]>(), historyAsks = new Map<string, Promise<boolean>>();
// Main's word on each terminal (its ProjectTerminal.nativeRuntimeSessionId): null while it holds no native session there. With it, the session
// whose failed start the window already knew when main last spoke (failedStart), else null.
const mainSessions = new Map<string, string | null>(), mainAfterFailure = new Map<string, string | null>();

// A start that failed for good: still starting by the events the window has, with an error main will not try again (the failed state it sent
// after may never have arrived). A start that only had a passing error, or none, is not one.
const failedStart = (model: NativeModel) => model.session?.state === 'starting' && model.error?.willRetry === false;

// A conversation that broke off without the owner's stop, which its CLI still holds: it can be read, and gone back into (NativeCutOff).
const brokeOff = (model: NativeModel) => model.order.length > 0 && (isCutOff(model) || model.session?.state === 'failed' && !!model.conversation);
// Why the newest try to go back into it failed stands at its end, in place of what ended it, which its last round says.
const endedBy = (model: TakenModel, reason: string | null | undefined): TakenModel => reason ? { ...model, session: { ...model.session!, reason } } : model;
const opened = (model: NativeModel) => !!model.session && model.session.state !== 'starting' && !isOver(model);

// A session that is over and that main no longer holds (a restart that could not reopen it) is shown no more, as one the owner closed: the
// conversation without a session comes back until a new session starts there, with the way to start one again. A conversation that broke off stays
// instead, also where a session that was to go on with it did not open: main lets that one go, and nothing else here shows what was said. One not
// over yet (still starting, main has not named it) stays; a start that failed for good goes only on main's word given after its error, since a word
// given before it may be one from before main named the session, and an empty snapshot is never main's word.
function followMain(terminalId: string, entry: NativeEntry): NativeEntry {
  const { model, before } = entry, id = model.identity?.runtimeSessionId;
  if (before && opened(model)) return { ...entry, before: undefined };
  const ended = isOver(model) || failedStart(model) && mainAfterFailure.get(terminalId) === id;
  if (!id || id === entry.dismissed || mainSessions.get(terminalId) !== null || !ended) return entry;
  if (before) return { ...entry, model: endedBy(before, model.error?.message ?? model.session?.reason), before: undefined };
  return brokeOff(model) ? entry : { ...entry, dismissed: id };
}

const put = (terminalId: string, entry: NativeEntry) => { entries = new Map(entries).set(terminalId, followMain(terminalId, entry)); };
// Terminals whose entry changed and whose views are told with the next frame, plus each terminal's last draw time (ms).
const untold = new Set<string>(), drawCosts = new Map<string, number>();
// Of these, the ones with more to tell than words a small card may wait for; when each was last told; and where the view of each stands (placeSession).
const news = new Set<string>(), toldAt = new Map<string, number>(), views = new Map<string, Element>();
// Of these, the ones with nothing to tell but a changed to-do list, and when their views hear of it at the latest: their other news brings it sooner.
const listOnly = new Map<string, number>();
// Of these, the ones whose conversation has more to show than its last reply grown.
const shows = new Set<string>();
// The readers of a terminal's to-do list are kept apart from those of its session, under this key, and so is the view that draws its conversation.
const listKey = (terminalId: string) => `${terminalId}/tasks`, viewKey = (terminalId: string) => `${terminalId}/view`;
// When each conversation was last told to draw (performance.now()'s, as the reply's own pace is), and the timer of the words it has not heard of.
const drawnAt = new Map<string, number>(), viewTimers = new Map<string, ReturnType<typeof setTimeout>>();
let storeGeneration = 0;
// Who asked for a refresh and waits to hear whether the terminal's session shows: told after its views, or once no read is left that could bring it.
const showingWaits = new Map<string, ((shown: boolean) => void)[]>();
function answerWaits(terminalId: string, shown: boolean) {
  const waits = showingWaits.get(terminalId);
  showingWaits.delete(terminalId);
  waits?.forEach(answer => answer(shown));
}
function tellView(terminalId: string) {
  const view = terminalReaders.get(viewKey(terminalId));
  stopView(terminalId);
  if (!view) return;
  drawnAt.set(terminalId, performance.now());
  tell(view);
}
// A reply that grew is told once its pace is over: at once after a pause, and right then, not with the frame after.
function tellGrown(terminalId: string) {
  if (viewTimers.has(terminalId) || !terminalReaders.has(viewKey(terminalId))) return;
  const left = (drawnAt.get(terminalId) ?? -Infinity) + PACE - performance.now();
  if (left > 0) viewTimers.set(terminalId, setTimeout(tellPaced, Math.ceil(left), terminalId)); else tellView(terminalId);
}
// Hidden or covered since, the words wait with those that came after.
function tellPaced(terminalId: string) {
  if (!unseen(terminalId)) { tellView(terminalId); return; }
  stopView(terminalId); untold.add(terminalId);
}
function stopView(terminalId: string) { clearTimeout(viewTimers.get(terminalId)); viewTimers.delete(terminalId); }
// Each terminal's own readers, and the readers of every entry once however many terminals changed. grown: those whose conversation waits for its pace.
function announce(terminalIds: readonly string[], grown: ReadonlySet<string> = new Set()) {
  if (!terminalIds.length) return;
  for (const id of terminalIds) { untold.delete(id); news.delete(id); shows.delete(id); listOnly.delete(id); toldAt.set(id, Date.now()); }
  for (const id of terminalIds) { tell(terminalReaders.get(id)); tell(terminalReaders.get(listKey(id))); if (!grown.has(id)) tellView(id); }
  tell(readers);
  for (const id of grown) tellGrown(id);
  // What shows while the read asked for is still to come is from before the ask: a conversation that broke off here shows all along.
  for (const id of terminalIds) if (nativeShown(entries.get(id)) && !loading.has(id) && !pendingRefresh.has(id)) answerWaits(id, true);
}
function publish(terminalId: string, entry: NativeEntry) { put(terminalId, entry); announce([terminalId]); }

function bump() { usageRevision += 1; tell(usageReaders); }
// One project's numbers changed in main: only that project's usage card reads again.
function bumpProject(change: { projectId?: unknown } | null | undefined) {
  if (typeof change?.projectId !== 'string' || projectGone(change.projectId)) return;
  projectRevisions.set(change.projectId, (projectRevisions.get(change.projectId) ?? 0) + 1);
  tell(usageReaders);
}
// A change the main process already knows about (a key, a path): the usage card reads again without waiting for its timer.
export const usageChanged = bump;

function resync(terminalId: string, delay = RESYNC_DELAY) {
  if (resyncing.has(terminalId)) return;
  resyncing.set(terminalId, setTimeout(() => { resyncing.delete(terminalId); void load(terminalId); }, delay));
}
function stopResync(terminalId: string) { clearTimeout(resyncing.get(terminalId)); resyncing.delete(terminalId); }

const leadBindingChanged = (event: AgentEvent) => !event.replay && event.type === 'switch.updated' && !!event.payload.fromAgent
  && (event.payload.outcome === 'switched' || event.payload.outcome === 'restored');

function withTaken(model: TakenModel, events: readonly AgentEvent[]): TakenModel {
  const found = events.flatMap(event => event.type === 'input.receipt' && event.payload.status === 'consumed' && event.turnId
    ? [[event.payload.clientMessageId, event.turnId] as const] : []);
  return found.length ? { ...model, taken: { ...model.taken, ...Object.fromEntries(found) } } : model;
}

const withFailures = (model: TakenModel, heard: readonly FailedTurn[] = []): TakenModel => {
  const { failures = [] } = model, fresh = heard.filter(({ turnId }) => !failures.some(known => known.turnId === turnId));
  return fresh.length ? { ...model, failures: [...failures, ...fresh] } : model;
};
// What the events say beside the model's own reading of them: of its session who read which message and the turns that failed, and why a start over it,
// whose session never shows, failed.
function withHeard(model: TakenModel, events: readonly AgentEvent[]): TakenModel {
  const session = model.identity?.runtimeSessionId, own = events.filter(event => event.runtimeSessionId === session);
  const failures = own.flatMap(({ type, payload, turnId }) => type === 'turn.completed' && payload.status === 'failed' && turnId
    ? [{ turnId, said: [payload.message ?? null, payload.error] }] : []);
  const refused = own.length < events.length && brokeOff(model) ? events.filter(event => event.runtimeSessionId !== session)
    .flatMap(({ type, payload }) => type === 'error' && payload.willRetry === false ? [payload.message] : []).at(-1) : null;
  return endedBy(withFailures(withTaken(model, own), failures), refused);
}
// The conversation a session read anew is to go on with: the one that broke off here, or the one the session it takes over from was to go on with.
function beforeOf(known: NativeEntry | undefined, model: NativeModel): TakenModel | undefined {
  if (!known || !nativeShown(known)) return undefined;
  return known.model.identity?.runtimeSessionId !== model.identity?.runtimeSessionId && brokeOff(known.model) ? known.model : known.before;
}

// The one frame every terminal's events and views wait for.
let frameTimer: ReturnType<typeof setTimeout> | undefined, paceTimer: ReturnType<typeof setTimeout> | undefined, frame = 0;
const draws = () => typeof requestAnimationFrame === 'function' && !document.hidden && isSeen();
function awaitFrame() {
  if (frameTimer !== undefined) return;
  if (draws()) frame = requestAnimationFrame(flushAll);
  frameTimer = setTimeout(flushAll, frame ? FRAME_LIMIT : BATCH_DELAY);
}
function stopFrame() {
  clearTimeout(frameTimer); clearTimeout(paceTimer); frameTimer = undefined;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
}

// The events still waiting for the frame, taken out of it.
function takeBatch(terminalId: string) {
  const events = batches.get(terminalId) ?? [];
  batches.delete(terminalId);
  return events;
}

async function load(terminalId: string) {
  const bridge = nativeBridge();
  if (!bridge) { answerWaits(terminalId, false); return; }
  if (loading.has(terminalId)) return;
  loading.add(terminalId);
  // What waited for the frame is newer than the model: it folds on top of the snapshot with what arrives meanwhile.
  const early = takeBatch(terminalId);
  if (early.length) waiting.set(terminalId, [...early, ...waiting.get(terminalId) ?? []]);
  const showing = showingOf(terminalId), result = await bridge.snapshot(terminalId).catch(() => null);
  // A terminal forgotten meanwhile (closed, its project removed) takes no entry back, also when it shows again and is being read anew.
  if (showingOf(terminalId) !== showing || !loading.delete(terminalId)) return;
  const known = entries.get(terminalId), asked = waiting.get(terminalId) ?? [];
  waiting.delete(terminalId);
  const snapshot = result?.ok && result.value ? withHeard(fromSnapshot(result.value), result.value.events) : null;
  const base = snapshot ? known ? keepEarlier(known.model, snapshot) : snapshot : known?.model ?? emptyModel();
  const { model: read, resync: again } = applyEvents(base, asked), same = known?.model.identity?.runtimeSessionId === read.identity?.runtimeSessionId;
  const word: MoveWord | null | undefined = result?.ok ? result.value : null, leadMove = word ? moveAfter(known?.leadMove, word) : known?.leadMove;
  const leftBehind = word ? word.leftBehind : known?.leftBehind;
  const model = withHeard(same ? withFailures({ ...read, failures: known?.model.failures }, (base as TakenModel).failures) : read, asked);
  publish(terminalId, { model, dismissed: known?.dismissed ?? null, handoff: result?.ok && result.value ? result.value.handoff ?? null : known?.handoff ?? null,
    before: beforeOf(known, model), ...(leadMove && { leadMove }), ...(leftBehind && { leftBehind }) });
  if (pendingRefresh.delete(terminalId)) { stopResync(terminalId); void load(terminalId); return; }
  const failures = result?.ok ? 0 : (snapshotFailures.get(terminalId) ?? 0) + 1;
  snapshotFailures.set(terminalId, failures);
  if (failures && failures <= SNAPSHOT_RETRIES) resync(terminalId, RESYNC_DELAY * 2 ** (failures - 1));
  else if (again) {
    if (asked.some(leadBindingChanged)) void load(terminalId);
    else resync(terminalId);
  } else answerWaits(terminalId, false);
}

function onEvent(event: AgentEvent) {
  const terminalId = event.terminalId, known = entries.get(terminalId);
  if (!event.replay && USAGE_EVENTS.has(event.type)) bump();
  // A terminal closed or removed keeps no entry: its late events are dropped until the workspace shows it again.
  if (terminalGone(terminalId)) return;
  const rebound = leadBindingChanged(event);
  // The first word of a session in a pane read before it had one: main says with the snapshot what the events do not (leadMove), before it is drawn.
  if (!known?.model.identity || loading.has(terminalId) || rebound) {
    // A committed lead already has a complete new binding in its snapshot.
    if (rebound) stopResync(terminalId);
    waiting.set(terminalId, [...waiting.get(terminalId) ?? [], event]);
    void load(terminalId);
    return;
  }
  const batch = batches.get(terminalId);
  if (batch) batch.push(event);
  else batches.set(terminalId, [event]);
  if (CONTROL_EVENTS.has(event.type)) fold(terminalId);
  if (untold.has(terminalId) && (URGENT_EVENTS.has(event.type) || !draws() && !held(terminalId))) announce([terminalId]);
  if (batches.size || untold.size) awaitFrame();
}

// Folds what every terminal has waiting and tells the views of each change once.
function flushAll() {
  stopFrame();
  // One terminal whose events cannot be folded holds back no other: those folded are told, the rest wait for the next frame.
  try { for (const id of [...batches.keys()]) fold(id); } finally { if (draws()) void tellInTurn(); else announce([...untold].filter(id => !held(id))); if (batches.size) awaitFrame(); }
}

// Tells of a slot that shows again (App.tsx takes one off the page by its style). Without it nothing is taken as covered: its words would wait for no one.
let openings: MutationObserver | undefined;
const slotOf = (view: Element | undefined) => view?.closest<HTMLElement>('.project-slot');
// Of a project whose lead is two positions, the split of the one not shown is off the page as well (ProjectTerminals).
const splitOf = (view: Element | undefined) => view?.closest<HTMLElement>('.terminal-slot');
const covered = (terminalId: string) => !!openings && [slotOf(views.get(terminalId)), splitOf(views.get(terminalId))].some(slot => slot?.style?.display === 'none');
const unseen = (terminalId: string) => !isSeen() || covered(terminalId);
// Whether an untold terminal waits to be seen: it has nothing but more words to tell.
const held = (terminalId: string) => !news.has(terminalId) && unseen(terminalId);
// Tells once, right away and so before their first frame, all that waited of these terminals now seen.
function tellSeen(terminalIds: readonly string[]) {
  try { terminalIds.forEach(fold); } finally { announce(terminalIds.filter(id => untold.has(id) && !unseen(id))); }
}
const windowSeen = () => { if (isSeen()) tellSeen([...new Set([...untold, ...batches.keys()])]); };
function slotsShown(changes: MutationRecord[]) {
  const back = new Set(changes.flatMap(({ oldValue, target }) => oldValue?.includes('display: none') ? [target] : []));
  if (back.size) tellSeen([...views].flatMap(([id, view]) => back.has(slotOf(view)!) || back.has(splitOf(view)!) ? [id] : []));
}

// The pace of a terminal's view in one of the overview's small cards, or in a card behind an opened project where that is not held; 0 for any other.
function cardPace(terminalId: string) {
  const view = views.get(terminalId);
  if (view?.closest('.app-shell:not(.focus-mode) .project-slot')) return CARD_PACE;
  return slotOf(view)?.style?.display === 'none' ? PACE : 0;
}

// How long (ms) an untold terminal still waits: one held, until it is seen (Infinity); of the others only one with nothing but a changed to-do list to tell,
// and a small card, or one behind an opened project, with nothing but more words, do. A card that is opened reads the store in the commit that opens it, so it
// waits with none. A clock set back lets it go at once.
function waitOf(terminalId: string) {
  if (held(terminalId)) return Infinity;
  const due = listOnly.get(terminalId);
  if (due !== undefined) return due - Date.now() > LIST_WAIT ? 0 : Math.max(0, due - Date.now());
  const pace = cardPace(terminalId);
  if (news.has(terminalId) || !pace) return 0;
  const left = (toldAt.get(terminalId) ?? 0) + pace - Date.now();
  return left > pace ? 0 : Math.max(0, left);
}

// Announces together all sessions whose views fit into this frame's budget, judged by each one's last drawing, in one
// commit without yielding between them. Whoever does not fit stays first for the next frame; the first waiting session
// always goes so nobody is left out, and a session not measured yet counts as fitting. No frame is asked for while all that is untold waits for its pace or to be seen.
async function tellInTurn() {
  if (!untold.size) return;
  const picked: string[] = [];
  let used = 0;
  for (const id of untold) {
    if (waitOf(id)) continue;
    const cost = drawCosts.get(id) ?? 0;
    if (picked.length && used + cost > FRAME_WORK) continue;
    picked.push(id);
    used += cost;
  }
  if (picked.length) {
    const generation = storeGeneration, start = performance.now();
    announce(picked, new Set(picked.filter(id => !shows.has(id) && !cardPace(id))));
    await null;
    if (generation !== storeGeneration) return;
    const share = Math.max(0, performance.now() - start) / picked.length;
    for (const id of picked) if (entries.has(id)) drawCosts.set(id, share);
  }
  if (!untold.size) return;
  const wait = Math.min(...[...untold].map(waitOf));
  clearTimeout(paceTimer);
  if (wait === Infinity) return;
  if (wait) paceTimer = setTimeout(awaitFrame, wait); else awaitFrame();
}

// Whether an event only adds to words the model already has (a reply's first ones are news), or shows nothing at all.
const adds = ({ items }: NativeModel, { type, itemId, payload }: AgentEvent) => QUIET_EVENTS.has(type) || type === 'item.delta'
  && (payload.channel === 'reasoning-summary' || !!items[itemId ?? '']?.deltas[payload.channel]);

// Whether an event only adds to the words of the conversation's last reply while its turn runs (they are drawn at the reply's own pace), or shows nothing.
const grows = (model: NativeModel, event: AgentEvent) => adds(model, event) && (event.type !== 'item.delta' || event.payload.channel === 'reasoning-summary'
  || model.turn.running && event.payload.channel !== 'output' && event.itemId === model.order.at(-1));

// Folds one terminal's waiting events in one go; its views are still to be told.
function fold(terminalId: string) {
  const events = takeBatch(terminalId), known = entries.get(terminalId);
  if (!events.length || !known) return;
  const { model, resync: again } = applyEvents(known.model, events);
  put(terminalId, { ...known, model: withHeard(model, events) });
  if (!events.every(event => event.type === 'plan.updated')) listOnly.delete(terminalId);
  else if (!untold.has(terminalId)) listOnly.set(terminalId, (known.model.round?.lastActivityAt ?? 0) + LIST_WAIT);
  untold.add(terminalId);
  if (model.tasks !== known.model.tasks) tell(terminalReaders.get(listKey(terminalId)));
  if (!events.every(event => adds(known.model, event))) news.add(terminalId);
  if (!events.every(event => grows(known.model, event))) shows.add(terminalId);
  // A live state past a gap is main saying its quiet replay is over: the tail it left out is asked for at once, not after the pause.
  if (again && events.some(event => !event.replay && event.type === 'session.state' && event.sequence > (model.lastSequence ?? -1))) {
    stopResync(terminalId);
    void load(terminalId);
  } else if (again) resync(terminalId);
}

// Tells a terminal's views all there is of its session now.
function tellAll(terminalId: string) {
  fold(terminalId);
  if (untold.has(terminalId)) announce([terminalId]);
}

// Where a terminal's view stands, until the returned function is called. A click on its card may open it: the view is told all first, so the reply has every
// word by the opening's commit and none comes into the first frames of the motion.
export function placeSession(terminalId: string, view: Element) {
  const card = slotOf(view), pressed = () => tellAll(terminalId);
  views.set(terminalId, view);
  card?.addEventListener('click', pressed, { capture: true });
  if (card && typeof MutationObserver === 'function') for (const slot of [card, splitOf(view)]) {
    if (slot) (openings ??= new MutationObserver(slotsShown)).observe(slot, { attributeFilter: ['style'], attributeOldValue: true });
  }
  return () => {
    card?.removeEventListener('click', pressed, { capture: true });
    if (views.get(terminalId) === view) views.delete(terminalId);
    if (!views.size) { openings?.disconnect(); openings = undefined; }
  };
}

function listen() {
  if (!stopListening) stopListening = nativeBridge()?.onEvent(onEvent) ?? null;
  if (!stopUsageListening) stopUsageListening = nativeBridge()?.onUsageChanged?.(bumpProject) ?? null;
  stopForgetting ??= onWorkspaceGone(forget);
  const page = globalThis.document;
  if (stopWatching || !page?.addEventListener) return;
  page.addEventListener('visibilitychange', windowSeen);
  stopWatching = () => page.removeEventListener('visibilitychange', windowSeen);
}

function join(group: Set<Listener>, listener: Listener) {
  group.add(listener); listen();
  return () => { group.delete(listener); };
}
const subscribe = (listener: Listener) => join(readers, listener), subscribeUsage = (listener: Listener) => join(usageReaders, listener);
function subscribeTerminal(terminalId: string) {
  let found = terminalSubscribes.get(terminalId);
  if (!found) terminalSubscribes.set(terminalId, found = listener => {
    const group = terminalReaders.get(terminalId) ?? new Set<Listener>(), leave = join(group, listener);
    terminalReaders.set(terminalId, group);
    return () => { leave(); if (!group.size && terminalReaders.get(terminalId) === group) terminalReaders.delete(terminalId); };
  });
  return found;
}

// Every terminal's entry; the map is replaced, never changed, so a component re-renders when it does.
export const useNativeEntries = () => useSyncExternalStore(subscribe, () => entries, () => entries);
// A value read from the entries: the component re-renders only when the value changes (Object.is), so another session's news leaves it alone. The
// value is read again on every change of any entry, so `select` stays cheap and gives a primitive or an object it did not make.
export function useNativeValue<T>(select: (all: ReadonlyMap<string, NativeEntry>) => T) {
  return useSyncExternalStore(subscribe, () => select(entries), () => select(entries));
}
// One terminal's entry, told only of its own session's news: an entry is replaced only when its own session changes. drawn: for the view that draws the
// conversation, told of more words of its last reply only as often as those are drawn (tellGrown); whenever it is drawn it reads all there is.
export function useNativeEntry(terminalId: string, drawn = false) {
  const read = () => entries.get(terminalId);
  return useSyncExternalStore(subscribeTerminal(drawn ? viewKey(terminalId) : terminalId), read, read);
}
// One terminal's to-do list, told only when it changes and with no other news of its session.
export function useNativeTasks(terminalId: string): NativeTasks | null {
  const read = () => entries.get(terminalId)?.model.tasks ?? null;
  return useSyncExternalStore(subscribeTerminal(listKey(terminalId)), read, read);
}
// The window-wide revision, plus the project's own when one is named: each only ever grows, so their sum changes exactly when either does.
const revisionOf = (projectId?: string) => usageRevision + (projectId ? projectRevisions.get(projectId) ?? 0 : 0);
export const useUsageRevision = (projectId?: string) => useSyncExternalStore(subscribeUsage, () => revisionOf(projectId), () => revisionOf(projectId));

// Asks once for a terminal's session, if the window has not heard of it: a window opened onto sessions that already run. `held` is main's
// word on the session it holds there (null for none), which the entry follows; left out, the entry is left as it is.
export function ensureNativeSession(terminalId: string, held?: string | null) {
  listen();
  const known = entries.get(terminalId);
  if (held !== undefined) {
    mainSessions.set(terminalId, held);
    mainAfterFailure.set(terminalId, known && failedStart(known.model) ? known.model.identity?.runtimeSessionId ?? null : null);
  }
  // The pane changed while its conversation is about to move to another lead: main says whether the move has begun, or none will.
  if (known?.leadMove?.about) { if (loading.has(terminalId)) pendingRefresh.add(terminalId); else void load(terminalId); }
  if (!known) void load(terminalId);
  else if (followMain(terminalId, known) !== known) publish(terminalId, known);
}

// Asks again, for a session just started (its first events may have come before anyone listened). A snapshot already on its way may have been taken
// before that start, so another is asked for once it is in. Answers whether the session shows, once it does or no read is left that could bring it
// (main has none, it is over already, every retry failed, the terminal closed).
export function refreshNativeSession(terminalId: string): Promise<boolean> {
  listen();
  snapshotFailures.delete(terminalId);
  const shown = new Promise<boolean>(answer => { showingWaits.set(terminalId, [...showingWaits.get(terminalId) ?? [], answer]); });
  if (loading.has(terminalId)) pendingRefresh.add(terminalId);
  else void load(terminalId);
  return shown;
}

const keep = (terminalId: string, change: (entry: NativeEntry) => NativeEntry) => {
  const known = entries.get(terminalId);
  if (known) publish(terminalId, change(known));
};

// The owner is done with a finished session's view: the launcher comes back until a new session starts there.
export const dismissNative = (terminalId: string) => keep(terminalId, entry => ({ ...entry, dismissed: entry.model.identity?.runtimeSessionId ?? null }));

// The owner sent again what a failed turn was asked: its words stay, its retry goes.
export const failureResent = (terminalId: string, turnId: string) => keep(terminalId, entry => ({ ...entry, model: { ...entry.model,
  failures: entry.model.failures?.map(failure => failure.turnId === turnId ? { ...failure, resent: true as const } : failure) } }));

// Whether the terminal's card shows the native view: a session exists and the owner has not closed its finished view.
export const nativeShown = (entry: NativeEntry | undefined): entry is NativeEntry => !!entry?.model.identity && entry.model.identity.runtimeSessionId !== entry.dismissed;

// An item of the terminal's session as the window knows it right now (not as the last render saw it, and with what waited for the frame); undefined when there is none.
export const nativeItem = (terminalId: string, itemId: string) => { fold(terminalId); return entries.get(terminalId)?.model.items[itemId]; };

const withHistory = (entry: NativeEntry, history: Partial<NativeHistory>): NativeEntry => ({ ...entry, model: { ...entry.model, history: { ...entry.model.history, ...history } } });
const failed = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

// Asks main for the page before the earliest event the terminal's session holds, one ask at a time. The answer is put before the conversation only
// while the session and the cursor are still the ones asked about; any other is dropped without a word. True when a page was added.
export function loadEarlierNativeHistory(terminalId: string): Promise<boolean> {
  const running = historyAsks.get(terminalId);
  if (running) return running;
  const known = entries.get(terminalId), ask = nativeBridge()?.historyPage, sessionId = known?.model.identity?.runtimeSessionId, cursor = known?.model.history.cursor;
  if (!known || !ask || !sessionId || !cursor || !known.model.history.hasEarlier) return Promise.resolve(false);
  publish(terminalId, withHistory(known, { loading: true, error: null }));
  const showing = showingOf(terminalId), asking = ask(terminalId, sessionId, { cursor }).catch(failed).then(result => {
    if (showingOf(terminalId) !== showing) return false;
    historyAsks.delete(terminalId);
    const now = entries.get(terminalId);
    if (!now || now.model.identity?.runtimeSessionId !== sessionId || now.model.history.cursor !== cursor) return false;
    if (!result.ok || result.value.runtimeSessionId !== sessionId) {
      publish(terminalId, withHistory(now, { loading: false, error: result.ok ? null : result.error }));
      return false;
    }
    publish(terminalId, { ...now, model: prependHistoryEvents(now.model, result.value) });
    return true;
  });
  historyAsks.set(terminalId, asking);
  return asking;
}

// Whether the terminal's native view already tells this sentence (the reason its session ended with, or its error), so a bar elsewhere need not say it again.
// A bare code is for no bar to show: a pane that has or had a session here says it in words.
export const nativeTells = (entry: NativeEntry | undefined, text: string) => !!entry && /^[a-z]+(?:_[a-z0-9]+)+$/.test(text)
  || nativeShown(entry) && [entry.model.session?.reason, entry.model.error?.message].some(told => told === text);

// ── The run-mode switch ──
// Phases in the order a change goes through them: when two copies of one change differ, the later phase is the newer copy.
const PHASES: SwitchState['phase'][] = ['waiting-turn', 'awaiting-choice', 'waiting-background', 'preparing', 'switching', 'rolling-back', 'stable'];

// The one state a terminal's card shows. ProjectTerminal.switchState and the event stream's (switch.updated, snapshot.switchState) are the same
// state from main, seen at different moments. A newer revision may return to an earlier phase if the owner starts a turn.
export const resolveSwitch = (terminal: SwitchState | null | undefined, entry: NativeEntry | undefined) =>
  newerSwitch(terminal, entry && !isOver(entry.model) ? entry.model.switchState : null);
function newerSwitch(terminal: SwitchState | null | undefined, events: SwitchState | null): SwitchState | null {
  if (!terminal || !events) return terminal ?? events;
  if (terminal.changeId !== events.changeId) return terminal.changeId > events.changeId ? terminal : events;
  if (terminal.revision !== undefined || events.revision !== undefined) return (terminal.revision ?? 0) > (events.revision ?? 0) ? terminal : events;
  return PHASES.indexOf(terminal.phase) > PHASES.indexOf(events.phase) ? terminal : events;
}

// ── The lead a saved conversation is about to move to ──
// The owner chose another lead since, so the conversation opens in its own program and is then handed over. What the owner sends until then is for that lead (to):
// the view keeps it among the unsent drafts (NativeSessionView). Main says so with the session's snapshot, before anything of it is drawn, and a later one says
// when the move has begun or none will (about, ensureNativeSession); change: the switch as it stood by then.
export type LeadMove = { readonly to: AgentProvider; readonly about: boolean; readonly change: SwitchState | null };
type MoveWord = Pick<ProjectTerminal, 'leadMovesTo' | 'switchState'> & { leftBehind?: AgentProvider };
const moveAfter = (known: LeadMove | undefined, { leadMovesTo: to, switchState = null }: MoveWord): LeadMove | undefined =>
  to ? { to, about: true, change: null } : known?.about ? { ...known, about: false, change: switchState } : known;
// What was sent for it has gone to its lead, or is the owner's again.
export const endLeadMove = (terminalId: string) => keep(terminalId, ({ leadMove: _, ...entry }) => entry);
// The lead those words wait for, the owner's latest choice: until the move began, while it goes on and until the new session is drawn. null: the move failed or none began.
export function awaitedLead({ to, about, change }: LeadMove, seen: SwitchState | null): AgentProvider | null {
  if (about) return to;
  const now = newerSwitch(change, seen);
  return now?.fromAgent && now.toAgent && now.fromAgent !== now.toAgent && (now.phase !== 'stable' || now.outcome === 'switched') ? now.toAgent : null;
}

// A failed switch's note, closed by the owner for that change only: the next change's failure shows again.
const noteKey = (terminalId: string, state: SwitchState) => `${terminalId}/${state.changeId}`;
export const useSwitchNoteShown = (terminalId: string, state: SwitchState | null) =>
  !useSyncExternalStore(subscribeTerminal(terminalId), () => dismissedSwitches, () => dismissedSwitches).has(state ? noteKey(terminalId, state) : '');
export function dismissSwitchNote(terminalId: string, state: SwitchState) {
  dismissedSwitches = new Set(dismissedSwitches).add(noteKey(terminalId, state));
  tell(terminalReaders.get(terminalId));
}

// Main's copy of the drafts, taken off the entry: its pictures stay in memory no longer than it takes to read them.
export function takeHandoff(terminalId: string): NativeDraft | null {
  const known = entries.get(terminalId), handoff = known?.handoff;
  if (!known || !handoff) return null;
  publish(terminalId, { ...known, handoff: null });
  return handoff.draft;
}

// Terminals the workspace no longer has (closed, or their project removed), and removed projects: their sessions, main's word on them,
// their timers and the projects' usage revisions go, so a long-lived window holds only what it still shows.
function forget({ terminalIds, projectIds }: Gone) {
  const closed = new Set(terminalIds);
  for (const id of closed) {
    takeBatch(id); stopResync(id); stopView(id); answerWaits(id, false);
    for (const held of [waiting, mainSessions, mainAfterFailure, historyAsks, loading, pendingRefresh, snapshotFailures, untold, news, shows, listOnly, toldAt, drawnAt, drawCosts]) held.delete(id);
  }
  for (const id of projectIds) projectRevisions.delete(id);
  const kept = new Map([...entries].filter(([id]) => !closed.has(id)));
  const switches = new Set([...dismissedSwitches].filter(key => !closed.has(key.slice(0, key.lastIndexOf('/')))));
  if (kept.size === entries.size && switches.size === dismissedSwitches.size) return;
  entries = kept; dismissedSwitches = switches;
  for (const id of [...closed].flatMap(terminalId => [terminalId, listKey(terminalId), viewKey(terminalId)])) { tell(terminalReaders.get(id)); terminalSubscribes.delete(id); }
  tell(readers); tell(usageReaders);
}

// Tests: forget everything and stop listening.
export function disposeNativeStore() {
  stopListening?.(); stopListening = null; stopUsageListening?.(); stopUsageListening = null; stopForgetting?.(); stopForgetting = null;
  stopWatching?.(); stopWatching = null; openings?.disconnect(); openings = undefined;
  for (const timer of resyncing.values()) clearTimeout(timer);
  stopFrame();
  for (const id of [...viewTimers.keys()]) stopView(id);
  for (const id of [...showingWaits.keys()]) answerWaits(id, false);
  batches.clear(); untold.clear(); news.clear(); shows.clear(); listOnly.clear(); toldAt.clear(); drawnAt.clear(); views.clear(); drawCosts.clear(); historyAsks.clear(); storeGeneration++;
  entries = new Map(); usageRevision = 0; dismissedSwitches = new Set(); waiting.clear(); loading.clear(); resyncing.clear(); projectRevisions.clear();
  pendingRefresh.clear(); snapshotFailures.clear();
  for (const group of [readers, usageReaders, terminalReaders, terminalSubscribes]) group.clear();
  mainSessions.clear(); mainAfterFailure.clear();
}
