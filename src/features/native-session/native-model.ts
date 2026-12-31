// A native session's conversation, folded from the events the main process publishes (contract §1). Pure: the same events give the same
// model, and a replayed or repeated event changes nothing. Nothing is invented — a field the events do not carry stays null.
//
// The payload fields read here (the contract fixes the envelope and the event types, not these; native-words.ts reads the item content):
//   item.upsert  kind, status, content (content.discarded: a stream a newer message replaced; content.internal: main's own message, no entry)     item.delta  channel (text|output|plan; a reasoning summary is no part of the model), text
//   request.opened  requestId, kind, blocking, title, preview, questions[{ id, header, question, options[{ label, description }], multiSelect, isSecret, allowFreeText,
//                   type ('string' | 'number' | 'integer' | 'boolean'), required (true unless false) }], asker (the helper that asks), link { url } (a page to visit),
//                   facts (what Agentrix itself states, a line each; preview is the agent's own words alone)
//   session.state  state, reason     input.receipt  clientMessageId, status, reason     path.changed  previous, selected, reason
//   turn.completed  status, error, terminalReason, message, durationMs, costUsdMicros, costEstimated, tokens (how the provider says the turn ended)
//   error  code, message, willRetry     switch.updated  a SwitchState (the whole payload)     limits.updated  providerStatus, notice { code, message, resetsAtMs }
//   context.compacting  active     context.compacted  trigger, preTokens, postTokens     item.dropped  bytes     session.notice  code, path
//                    (the last three become a line of the conversation: native-notices.ts)
//   routing.updated  observed.model, effective.model (the model that speaks from then on; an item keeps the one it began under), declared (what the
//                    owner chose), reason ('model_mismatch', 'effort_mismatch', 'fast_mismatch': another one runs; 'fast_unsupported': a slower tier than asked for runs;
//                    'model_fallback': a resumed conversation's saved model or thinking level is gone and it keeps its own; one event for each), notice (main's sentence)
//   plan.updated  steps[{ step, status }] (the to-do list of the turn under way: the line beside the working line, TaskLine.tsx, and no part of the conversation)
// turn.diff is the agent's work, which the conversation does not show (a step is the working line while it runs); it, a reasoning
// summary's delta and every other sign of work (ACTIVITY) count only as the turn under way still moving.
// usage.updated is not part of the conversation: the usage panel asks the main process for the numbers (ApiUsage). Of limits.updated only
// the provider's own notice that a limit was reached is kept, to be said in the conversation.
import { fastValue } from '../../shared/fast-mode.ts';
import type { FastMode } from '../../shared/types';
import type { AgentEvent, AgentProvider, LimitsPayload, ModeChange, NativeHistoryPage, SwitchState, TokenCounts } from '../../shared/agent-events';

export type Payload = Record<string, unknown>;
export type NativeItem = {
  id: string; kind: string; status: string | null; content: Payload; turnId: string | null; at: number | null; model: string | null;
  // Streamed words, whole from their beginning; a snapshot that carries its own text replaces them.
  deltas: { text: string; output: string; plan: string };
};
// How a turn ended, as its provider said: the reason code, the sentence main wrote for it, and the facts the result gave (each null when it gave none).
export type TurnEnd = {
  reason: string | null; message: string | null; durationMs: number | null; costUsdMicros: number | null; costEstimated: boolean | null; tokens: TokenCounts | null;
};
export type LimitNotice = NonNullable<LimitsPayload['notice']>;
export type NativeRequest = { id: string; kind: string; blocking: boolean; title: string; preview: string; questions: Payload[]; at: number;
  // The helper that asks (absent for the conversation itself), and the address the owner is asked to visit, as it was given.
  asker?: string; link?: string;
  // What Agentrix itself states about the request, in the owner's language (absent when it states nothing).
  facts?: string[] };
export type NativeTasks = { round: string; steps: { step: string; status: 'pending' | 'in-progress' | 'completed' }[] };
export type NativeModel = {
  identity: { runtimeSessionId: string; epoch: string; provider: AgentProvider; transport: string } | null;
  lastSequence: number | null; refused: string[];
  // The provider's own number for the conversation (the envelope's providerSessionId, the newest one given): what a reconnection resumes.
  conversation: string | null;
  session: { state: string; reason: string | null } | null;
  turn: { running: boolean; status: string | null; error: string | null; end: TurnEnd | null };
  // The turn under way (null when none): when it began and when it last gave any sign of work, by the time main heard it. The working line counts
  // from the one and tells a long silence from the other.
  round: { id: string; startedAt: number; lastActivityAt: number } | null;
  // The agent's to-do list in the turn under way (null: none given, or that turn is over). round: the turn's id.
  tasks: NativeTasks | null;
  // items is read by id: its own keys are only the top layer of the items (nextItems), the others inherited.
  order: string[]; items: Record<string, NativeItem>; requests: NativeRequest[]; receipts: Record<string, string>;
  // Why main sent a message back, by its id, as main last said it (a sentence or a code).
  reasons: Record<string, string>;
  // The message the latest turn began with, by its id; null when nobody said so.
  opener: string | null;
  path: { previous: string | null; selected: string; reason: string | null; at: number } | null;
  error: { code: string | null; message: string; willRetry: boolean } | null;
  // What the provider said about its allowance: whether it rejects, and the notice that a limit was reached (null while it says none).
  limits: { providerStatus: string | null; notice: LimitNotice | null } | null;
  // The run-mode change this session is going through (contract addendum): one state for both transports, replaced whole by each event.
  switchState: SwitchState | null;
  // The owner's mode switch waiting on this session's background work (null when none waits): replaced whole by each event.
  modeChange: ModeChange | null;
  // The context is being compacted now (live events only: a replayed one is over).
  compacting: boolean;
  // The model routing last said speaks (null until it says), which the items begun after it keep.
  model: string | null;
  // How what runs differs from the model and thinking level the owner chose, and from the speed (null: no known difference). The same difference
  // reported again keeps the notice it has, so the view tells it once; a report that agrees, or another choice, ends it.
  routingNotice: RoutingNotice | null; speedNotice: SpeedNotice | null;
  // How the session opened, as this model saw it from its first state: 'opening' while it starts, then whether main told of the CLI's global rules file
  // before it was ready ('rules') or not ('none'); null when its first state was not 'starting' (a snapshot's tail), so nothing is said of it.
  opening: 'opening' | 'rules' | 'none' | null;
  // The session's earlier events main keeps out of the snapshot's tail: whether there are any, the cursor that asks for the page before, and that ask.
  history: NativeHistory;
};
// A model and thinking level; null is one nobody reported, never the one asked for.
type Route = { model: string | null; effort: string | null };
// text: main's sentence, or the same one made here where main gave none; it is Chinese, as main's are, and the view translates it.
export type RoutingNotice = { sequence: number; reason: 'model_mismatch' | 'effort_mismatch' | 'model_fallback'; text: string; asked: Route; runs: Route };
export type SpeedNotice = { sequence: number; reason: 'fast_unsupported' | 'fast_mismatch'; asked: FastMode; fast: FastMode; text: string };
export type NativeHistory = { hasEarlier: boolean; cursor: string | null; loading: boolean; error: string | null };
const NO_HISTORY: NativeHistory = { hasEarlier: false, cursor: null, loading: false, error: null };

export const emptyModel = (): NativeModel => ({
  identity: null, lastSequence: null, refused: [], conversation: null, session: null, turn: { running: false, status: null, error: null, end: null }, round: null, tasks: null,
  order: [], items: bottom(), requests: [], receipts: {}, reasons: {}, opener: null, path: null, error: null,
  limits: null, switchState: null, modeChange: null, compacting: false, model: null, routingNotice: null, speedNotice: null, opening: null, history: NO_HISTORY,
});

const SEND_STATES = new Set(['starting', 'idle', 'running', 'waiting']);
const OVER_STATES = new Set(['stopped', 'failed', 'disconnected']);
// The card a channel's first delta creates when the item itself was not announced.
const DELTA_KIND: Record<string, string> = { text: 'agent-message', output: 'command', plan: 'plan' };
// The events that show the turn under way is still at work (a reasoning summary's delta included, though it is no part of the conversation).
const ACTIVITY = new Set(['item.upsert', 'item.delta', 'request.opened', 'request.resolved', 'context.compacting', 'context.compacted', 'turn.diff', 'plan.updated']);

const text = (value: unknown) => (typeof value === 'string' ? value : null);
const object = (value: unknown): Payload => (value && typeof value === 'object' && !Array.isArray(value) ? value as Payload : {});
const objects = (value: unknown): Payload[] => (Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') as Payload[] : []);
const filled = (value: unknown) => typeof value === 'string' && value !== '';
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
// The words a message or plan gives itself: a text, or the text blocks of a list. The view reads them so too (native-words.ts).
export const textOf = (value: unknown) => (Array.isArray(value) ? value.map(entry => typeof entry === 'string' ? entry : text(object(entry).text) ?? '').filter(Boolean).join('\n')
  : text(value) ?? '');
// The words an item's content gives for each streamed channel, '' for none: a message's from its text or its content, a plan's from its text.
export const givenWords = {
  text: (content: Payload) => textOf(content.text) || textOf(content.content),
  output: (content: Payload) => text(content.output) ?? '',
  plan: (content: Payload) => textOf(content.text),
};
const CHANNELS = Object.keys(givenWords) as (keyof typeof givenWords)[];

// A link nobody can read is kept as it came: without it the card would ask to allow something the owner cannot see.
const linkOf = (value: unknown) => (value == null ? undefined : text(object(value).url) ?? JSON.stringify(value));
const factsOf = (value: unknown) => { const facts = Array.isArray(value) ? value.filter(filled) as string[] : []; return facts.length ? facts : undefined; };
// The address a link opens, whole and as the browser gets it; null for anything but a web page.
export function webAddress(url: string) {
  const address = URL.canParse(url) ? new URL(url) : null;
  return address && ['http:', 'https:'].includes(address.protocol) ? address.href : null;
}

// A step without words is none, and one whose state is not known has not begun as far as anyone said.
function tasksOf(round: string, value: unknown): NativeTasks | null {
  const steps = objects(value).flatMap(({ step, status }): NativeTasks['steps'] => {
    const words = text(step)?.trim();
    return words ? [{ step: words, status: status === 'completed' || status === 'in-progress' ? status : 'pending' }] : [];
  });
  return steps.length ? { round, steps } : null;
}

// A turn's counts as it gave them; a count it did not give is null, and a turn that gave none has no tokens.
function tokensOf(value: unknown): TokenCounts | null {
  const found = object(value), tokens = { input: count(found.input), cachedInput: count(found.cachedInput), cacheWrite: count(found.cacheWrite), output: count(found.output), reasoning: count(found.reasoning) };
  return Object.values(tokens).some(entry => entry !== null) ? tokens : null;
}
const endOf = (payload: Payload): TurnEnd => ({
  reason: text(payload.terminalReason), message: text(payload.message), durationMs: count(payload.durationMs), costUsdMicros: count(payload.costUsdMicros),
  costEstimated: typeof payload.costEstimated === 'boolean' ? payload.costEstimated : null, tokens: tokensOf(payload.tokens),
});

// A fold copies the model's lists and maps only on their first change (`own`), so a batch of deltas to one item leaves the order, requests and
// receipts shared with the model before and a long session's batch no longer copies all of them. The copies one fold made are its own to change.
type Owned = 'items' | 'order' | 'requests' | 'receipts' | 'reasons' | 'refused';
let owned = new WeakSet<object>();
function own<K extends Owned>(draft: NativeModel, key: K): NativeModel[K] {
  if (owned.has(draft[key])) return draft[key];
  const value = draft[key], copy = (key === 'items' ? nextItems(draft.items) : Array.isArray(value) ? [...value] : { ...value }) as NativeModel[K];
  owned.add(copy);
  return (draft[key] = copy);
}

// The items are two layers: the ones folds changed lately, in a small top layer, over all the others, which it inherits. A fold copies only the top, so a
// streamed piece costs the same in a conversation of thousands of items as in a short one, and the model before keeps its own layers; a top that has
// grown to TOP_ITEMS items is merged into a new bottom. A bottom has no prototype, so an item id such as `__proto__`, `constructor` or `toString` reads
// as an item or as none, never as what every object has.
const TOP_ITEMS = 64;
type Items = NativeModel['items'];
const bottom = () => Object.create(null) as Items;
// Every item of the layers, written into `into` (a bottom). for…in is the one reading that sees the inherited items too.
function flatten(items: Items, into: Items = bottom()) {
  for (const id in items) into[id] = items[id];
  return into;
}
function nextItems(items: Items): Items {
  const below = Object.getPrototypeOf(items) as Items | null;
  if (below === null) return Object.create(items) as Items;
  return Object.keys(items).length >= TOP_ITEMS ? flatten(items) : Object.assign(Object.create(below) as Items, items);
}

// The conversation's items in its order. A look through the layers costs some twenty times a read of a list, so the list read for an order is kept with it:
// models that share the order and the bottom layer (a streamed piece's do) differ only in the items their tops hold, and only those are looked up again.
type Ordered = { items: Items; list: readonly NativeItem[]; places: ReadonlyMap<string, number> };
const ordered = new WeakMap<string[], Ordered>();
export function itemsInOrder({ order, items }: Pick<NativeModel, 'order' | 'items'>): readonly NativeItem[] {
  const known = ordered.get(order);
  if (known?.items === items) return known.list;
  const below = Object.getPrototypeOf(items) as Items | null, places = known?.places ?? new Map(order.map((id, place) => [id, place]));
  let list: NativeItem[];
  if (known && below && below === Object.getPrototypeOf(known.items)) {
    list = [...known.list];
    // The tops of both: the model asked about may be the older of the two.
    for (const id of [...Object.keys(known.items), ...Object.keys(items)]) list[places.get(id)!] = items[id];
  } else list = order.map(id => items[id]);
  ordered.set(order, { items, list, places });
  return list;
}

function touch(draft: NativeModel, event: AgentEvent, kind: string): NativeItem | null {
  const id = event.itemId;
  if (!id) return null;
  const known = draft.items[id];
  if (!known) own(draft, 'order').push(id);
  return known ?? { id, kind, status: null, content: {}, turnId: event.turnId, at: event.occurredAtMs ?? event.receivedAtMs, model: draft.model, deltas: { text: '', output: '', plan: '' } };
}

function upsert(draft: NativeModel, event: AgentEvent, payload: Payload) {
  const base = touch(draft, event, text(payload.kind) ?? 'other');
  if (!base) return;
  const content = payload.letter ? { ...object(payload.content), letter: payload.letter } : object(payload.content), dropped = content.discarded === true, deltas = { ...base.deltas };
  // A stream a newer message replaced is dropped whole, with the pieces already heard; a snapshot that gives its own words replaces them.
  for (const channel of CHANNELS) if (dropped || givenWords[channel](content)) deltas[channel] = '';
  // The time the record itself gives (a replayed item's own) is the item's; an item first heard as a delta had only the time it was heard.
  const merged = { ...base.content, ...content };
  if (!dropped && givenWords.text(content)) delete merged.discarded;
  own(draft, 'items')[base.id] = { ...base, kind: text(payload.kind) ?? base.kind, status: text(payload.status) ?? base.status, at: event.occurredAtMs ?? base.at, content: merged, deltas };
}

function delta(draft: NativeModel, event: AgentEvent, payload: Payload) {
  const channel = text(payload.channel) ?? 'text', piece = text(payload.text) ?? '';
  if (channel === 'reasoning-summary') return;
  const base = touch(draft, event, DELTA_KIND[channel] ?? 'other');
  if (!base || base.content.discarded === true) return;
  if (channel !== 'output' && channel !== 'plan' && channel !== 'text') return;
  // A stream begins with the words its item already has (a snapshot holds what was written before it as content), as main joins them (native-events.cjs).
  const before = base.deltas[channel] || givenWords[channel](base.content);
  own(draft, 'items')[base.id] = { ...base, deltas: { ...base.deltas, [channel]: before + piece } };
}

// A line of the conversation that is no item of the provider's: it stands where the event came, named by its sequence so a replay makes the same line,
// in the same place (an earlier page may hold its event twice).
function note(draft: NativeModel, event: AgentEvent, kind: string, content: Payload) {
  const id = `notice:${event.sequence}`;
  if (!draft.items[id]) own(draft, 'order').push(id);
  own(draft, 'items')[id] = {
    id, kind, status: 'completed', content, turnId: event.turnId, at: event.occurredAtMs ?? event.receivedAtMs, model: draft.model, deltas: { text: '', output: '', plan: '' },
  };
}

// What runs is what was observed, else what is confirmed to be in effect.
const running = (payload: Payload, key: string) => object(payload.observed)[key] ?? object(payload.effective)[key] ?? null;
const difference = (asked: string, runs: string) => `设置的是 ${asked}，实际运行的是 ${runs}。`;
const SPEEDS = new Map<FastMode, string>([[false, '普通模式'], [true, '快速模式'], ['ultrafast', '极速模式']]);
const differs = (asked: Route, runs: Route, key: keyof Route) => !!asked[key] && !!runs[key] && asked[key] !== runs[key];

// A difference said without main's sentence: the models where both are known, with the levels where those differ. Nothing is said of what nobody reported.
function routeWords(asked: Route, runs: Route) {
  const named = !!asked.model && !!runs.model, level = differs(asked, runs, 'effort');
  const label = (route: Route) => [named && route.model, level && route.effort].filter(Boolean).join(' · ');
  return level || differs(asked, runs, 'model') ? difference(label(asked), label(runs)) : null;
}

// Main tells one event for each difference of a report, and one without a reason when it found none. A runtime that reported only a part of the route
// says nothing of the rest, so a difference stays until a report knows one of the parts that differed.
function hearRoute(draft: NativeModel, sequence: number, payload: Payload) {
  const { reason } = payload, declared = object(payload.declared), asked: Route = { model: text(declared.model), effort: text(declared.effort) };
  const runs: Route = { model: text(running(payload, 'model')), effort: text(running(payload, 'effort')) }, told = draft.routingNotice;
  if (reason === 'model_mismatch' || reason === 'effort_mismatch' || reason === 'model_fallback') {
    const words = text(payload.notice)?.trim() || (reason === 'model_fallback' ? null : routeWords(asked, runs));
    if (words && words !== told?.text) draft.routingNotice = { sequence, reason, text: words, asked, runs };
    else if (!words && told?.reason === 'model_fallback') draft.routingNotice = null;
    return;
  }
  if (!told) return;
  const keys = ['model', 'effort'] as const, off = keys.filter(key => differs(told.asked, told.runs, key));
  const chosenAnew = keys.some(key => told.asked[key] !== asked[key]);
  // A difference of speed is told ahead of the others of its report, so by itself it says nothing of them, unless what runs is not what was told.
  const over = reason === 'fast_unsupported' || reason === 'fast_mismatch' ? keys.some(key => differs(told.runs, runs, key))
    : told.reason === 'model_fallback' || !off.length || off.some(key => runs[key] !== null);
  if (chosenAnew || over) draft.routingNotice = null;
}

// The speed: a slower tier than asked for is told live only, as the short note it is; another one than asked for stands like a difference of the model.
function hearSpeed(draft: NativeModel, sequence: number, payload: Payload, replay: boolean) {
  const { reason } = payload, asked = fastValue(object(payload.declared).fast as FastMode | null), heard = running(payload, 'fast'), fast = fastValue(heard as FastMode | null);
  const told = draft.speedNotice;
  if (reason === 'fast_unsupported' || reason === 'fast_mismatch') {
    if (replay && reason === 'fast_unsupported' || told?.reason === reason && told.asked === asked && told.fast === fast) return;
    draft.speedNotice = { sequence, reason, asked, fast, text: difference(SPEEDS.get(asked)!, SPEEDS.get(fast)!) };
  } else if (told && (told.asked !== asked || heard !== null && fast === asked)) draft.speedNotice = null;
}

// The message a turn began with where its start was not heard (a snapshot leaves out that of a turn that has ended): the first the turn holds.
// Read from the draft itself: itemsInOrder keeps its list by the order, which this fold still adds to.
function openerOf({ order, items }: NativeModel, turnId: string | null) {
  const first = turnId ? order.find(id => items[id].kind === 'user-message' && items[id].turnId === turnId) : undefined;
  return first === undefined ? null : text(items[first].content.clientMessageId) || first;
}

function handle(draft: NativeModel, event: AgentEvent) {
  const payload = object(event.payload), heard = event.receivedAtMs;
  if (draft.round && ACTIVITY.has(event.type)) draft.round = { ...draft.round, lastActivityAt: Math.max(draft.round.lastActivityAt, heard) };
  switch (event.type) {
    case 'session.state': {
      const state = text(payload.state) ?? 'unknown';
      if (!draft.session && state === 'starting') draft.opening = 'opening';
      else if (draft.opening === 'opening' && state !== 'starting') draft.opening = 'none';
      draft.session = { state, reason: text(payload.reason) };
      if (OVER_STATES.has(state)) { draft.requests = []; draft.compacting = false; draft.round = null; draft.tasks = null; }
      break;
    }
    case 'turn.started':
      draft.turn = { running: true, status: null, error: null, end: null }; draft.error = null;
      draft.round = { id: event.turnId ?? `sequence:${event.sequence}`, startedAt: heard, lastActivityAt: heard };
      draft.tasks = null; draft.opener = text(payload.clientMessageId);
      // Main's fallback sentence is about the resume; once a turn begins it is no longer news (main's next routing state drops it too).
      if (draft.routingNotice?.reason === 'model_fallback') draft.routingNotice = null;
      break;
    case 'turn.completed':
      if (!draft.turn.running) draft.opener = openerOf(draft, event.turnId);
      draft.turn = { running: false, status: text(payload.status), error: text(payload.error), end: endOf(payload) };
      draft.compacting = false; draft.round = null; draft.tasks = null;
      break;
    case 'plan.updated': if (draft.round) draft.tasks = tasksOf(draft.round.id, payload.steps); break;
    case 'item.upsert': upsert(draft, event, payload); break;
    case 'item.delta': delta(draft, event, payload); break;
    case 'request.opened': {
      const id = text(payload.requestId);
      if (id && !draft.requests.some(request => request.id === id)) own(draft, 'requests').push({
        id, kind: text(payload.kind) ?? 'tool', blocking: payload.blocking !== false, title: text(payload.title) ?? '', preview: text(payload.preview) ?? '',
        questions: objects(payload.questions), at: event.occurredAtMs ?? event.receivedAtMs, asker: text(payload.asker) || undefined, link: linkOf(payload.link), facts: factsOf(payload.facts),
      });
      break;
    }
    case 'request.resolved': draft.requests = draft.requests.filter(request => request.id !== text(payload.requestId)); break;
    case 'input.receipt': {
      const id = text(payload.clientMessageId), status = text(payload.status), reason = text(payload.reason);
      if (id && status) own(draft, 'receipts')[id] = status;
      if (id && status === 'rejected' && reason) own(draft, 'reasons')[id] = reason;
      break;
    }
    case 'path.changed': draft.path = { previous: text(payload.previous), selected: text(payload.selected) ?? 'unknown', reason: text(payload.reason), at: event.occurredAtMs ?? event.receivedAtMs }; break;
    case 'switch.updated': draft.switchState = event.payload; break;
    case 'mode.updated': draft.modeChange = event.payload.phase === 'stable' ? null : event.payload; break;
    case 'limits.updated': {
      const notice = object(payload.notice), code = text(notice.code), message = text(notice.message), url = text(notice.url);
      // The console action and its address are kept as given; the view opens only the one fixed address (native-words.ts consoleCheck).
      draft.limits = { providerStatus: text(payload.providerStatus), notice: code && message ? { code: code as LimitNotice['code'], message, resetsAtMs: count(notice.resetsAtMs),
        ...(notice.action === 'check-console' ? { action: 'check-console' as const } : {}), ...(url ? { url } : {}) } : null };
      break;
    }
    // The same reading as the usage meter's (electron/features/native-session/agent-usage.cjs): what was observed, else what is in effect.
    case 'routing.updated': {
      draft.model = text(object(payload.observed).model) ?? text(object(payload.effective).model) ?? draft.model;
      hearRoute(draft, event.sequence, payload); hearSpeed(draft, event.sequence, payload, event.replay);
      break;
    }
    case 'context.compacting': draft.compacting = payload.active === true && !event.replay; break;
    case 'context.compacted':
      draft.compacting = false;
      note(draft, event, 'context-compacted', { trigger: text(payload.trigger), preTokens: count(payload.preTokens), postTokens: count(payload.postTokens) });
      break;
    case 'item.dropped': note(draft, event, 'item-dropped', { bytes: count(payload.bytes) }); break;
    case 'session.notice':
      if (payload.code === 'host_rules') {
        note(draft, event, 'host-rules', { path: text(payload.path) });
        if (draft.opening === 'opening') draft.opening = 'rules';
      } else if (payload.code === 'sign_in_route') note(draft, event, 'sign-in-route', { reason: text(payload.reason) });
      else if (payload.code === 'conversation_missing') note(draft, event, 'conversation-missing', {});
      break;
    case 'error': draft.error = { code: text(payload.code), message: text(payload.message) ?? '', willRetry: payload.willRetry === true }; break;
  }
}

// Folds events into the model. One session and one connection epoch only: an event of another is dropped (and asks for one new snapshot
// per such identity), a sequence at or below the last is a repeat, and a gap stops the fold and asks for a snapshot, which covers the
// rest. `strict: false` is the snapshot's own events, which may be compacted.
export function applyEvents(model: NativeModel, events: AgentEvent[], strict = true): { model: NativeModel; resync: boolean } {
  const draft: NativeModel = { ...model };
  let resync = false;
  owned = new WeakSet();
  for (const event of events) {
    const identity = `${event.runtimeSessionId}/${event.connectionEpoch}`;
    if (!draft.identity) draft.identity = { runtimeSessionId: event.runtimeSessionId, epoch: event.connectionEpoch, provider: event.provider, transport: event.transport };
    else if (draft.identity.runtimeSessionId !== event.runtimeSessionId || draft.identity.epoch !== event.connectionEpoch) {
      if (!draft.refused.includes(identity)) { own(draft, 'refused').push(identity); resync = true; }
      continue;
    }
    if (draft.lastSequence !== null && event.sequence <= draft.lastSequence) continue;
    if (strict && draft.lastSequence !== null && event.sequence > draft.lastSequence + 1) { resync = true; break; }
    draft.lastSequence = event.sequence;
    if (event.providerSessionId) draft.conversation = event.providerSessionId;
    handle(draft, event);
  }
  return { model: draft, resync };
}

export function fromSnapshot(snapshot: { lastSequence: number; events: AgentEvent[]; switchState?: SwitchState; hasEarlier?: boolean; historyCursor?: string | null }): NativeModel {
  const { model } = applyEvents(emptyModel(), snapshot.events, false), cursor = snapshot.historyCursor ?? null;
  return { ...model, switchState: snapshot.switchState ?? model.switchState, lastSequence: Math.max(model.lastSequence ?? snapshot.lastSequence, snapshot.lastSequence),
    history: { ...NO_HISTORY, hasEarlier: snapshot.hasEarlier === true && cursor !== null, cursor } };
}

// Main's tail holds, ahead of its own items, the older messages the runtime never settled (refused, waiting or in doubt), whatever lies between them and
// the tail: such an item says nothing of where the tail begins.
const UNSETTLED = new Set(['queued', 'rejected', 'unknown']);
function unsettled({ items, receipts }: NativeModel, id: string) {
  const { kind, content } = items[id];
  return kind === 'user-message' && (content.unsent === true || UNSETTLED.has(receipts[text(content.clientMessageId) || id]));
}

// The items of `earlier` that `model` lacks, in their order and ahead of its own; an unsettled message the tail held ahead of itself takes its place among
// them. Only the conversation grows: the sequence, the session, the turn, requests and usage stay the model's, so an earlier page is never news.
function withEarlier(model: NativeModel, earlier: Pick<NativeModel, 'order' | 'items'>, history: NativeHistory): NativeModel {
  const start = model.order.findIndex(id => !unsettled(model, id)), ahead = new Set(model.order.slice(0, Math.max(start, 0))), own = new Set(earlier.order);
  const before = earlier.order.filter(id => !model.items[id] || ahead.has(id)), items = bottom();
  for (const id of before) items[id] = earlier.items[id];
  return { ...model, order: [...before, ...model.order.filter(id => !ahead.has(id) || !own.has(id))], items: flatten(model.items, items), history };
}

// An earlier page of the same session, folded on its own (its events may span connection epochs) and put before what the model holds.
export function prependHistoryEvents(model: NativeModel, page: NativeHistoryPage): NativeModel {
  const id = model.identity?.runtimeSessionId;
  if (!id || page.runtimeSessionId !== id) return model;
  const draft = emptyModel();
  owned = new WeakSet();
  for (const event of [...page.events].sort((a, b) => a.sequence - b.sequence)) if (event.runtimeSessionId === id) handle(draft, event);
  return withEarlier(model, draft, { hasEarlier: page.hasEarlier && page.historyCursor !== null, cursor: page.historyCursor, loading: false, error: null });
}

// A new snapshot of the same session holds only its tail: the earlier items the window already shows stay ahead of it, with the cursor that reached
// them, so a resync never takes the pages the owner scrolled back to. Without an item in common the tail is newer than all of it and starts afresh.
// A cursor whose page was refused is not kept: the snapshot's own leads back over the pages already shown (they are drawn once) to the older ones.
export function keepEarlier(known: NativeModel, fresh: NativeModel): NativeModel {
  if (!known.identity || known.identity.runtimeSessionId !== fresh.identity?.runtimeSessionId) return fresh;
  const shared = known.order.findIndex(id => !!fresh.items[id] && !unsettled(fresh, id));
  if (shared <= 0) return fresh;
  return withEarlier(fresh, { order: known.order.slice(0, shared), items: known.items }, known.history.error ? fresh.history : known.history);
}

export const canSend = (model: NativeModel) => !!model.session && SEND_STATES.has(model.session.state);
export const isOver = (model: NativeModel) => !!model.session && OVER_STATES.has(model.session.state);
// Cut off while it ran, not stopped by the owner nor failed to start: its process exited or the connection broke. The provider still holds the conversation.
export const isCutOff = (model: NativeModel) => model.session?.state === 'disconnected';
export const isWorking = (model: NativeModel) => model.turn.running || model.session?.state === 'running' || model.session?.state === 'stopping';
