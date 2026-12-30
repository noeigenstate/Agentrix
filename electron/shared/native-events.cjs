const { randomUUID } = require('node:crypto');

const CONTROL_TYPES = new Set(['session.state', 'routing.updated', 'limits.updated', 'path.changed', 'switch.updated', 'mode.updated', 'request.opened']);
const PENDING_RECEIPTS = new Set(['queued', 'rejected', 'unknown']);
const UNFINISHED = /^(running|in-progress|pending)$/;
const NOTICE_TYPES = new Set(['context.compacted', 'item.dropped', 'session.notice']);
const TEXT_LIMIT = 262144, REASON_LIMIT = 2000;
const ROUTER_MANAGED = Symbol.for('agentrix.routerManagedStream');
const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const isHistoryEvent = event => event.type === 'item.upsert' || NOTICE_TYPES.has(event.type);
const isUnsentUser = event => event.type === 'item.upsert' && event.payload?.kind === 'user-message' && event.payload.content?.unsent === true;
const isReasoningSummary = (type, payload) =>
  type === 'item.delta' && payload?.channel === 'reasoning-summary'
  || type === 'item.upsert' && payload?.kind === 'reasoning-summary';

function isVisibleHistoryEvent(event) {
  if (NOTICE_TYPES.has(event.type)) return true;
  if (event.type !== 'item.upsert') return false;
  const { kind, content } = event.payload || {};
  if (content?.discarded === true) return false;
  if (kind === 'user-message') return content?.internal !== true;
  if (kind === 'agent-message' || kind === 'plan') return true;
  return kind === 'command' && typeof event.itemId === 'string' && event.itemId.startsWith('shell:');
}

// A receipt's reason and an item's pictures, kept to what an event may carry. Left-out pictures are counted.
function capPayload(type, payload) {
  if (type === 'input.receipt' && payload.reason?.length > REASON_LIMIT) return { ...payload, reason: payload.reason.slice(0, REASON_LIMIT) };
  if (type !== 'item.upsert' || !payload.content?.images?.length || jsonBytes(payload) <= 1024 * 1024) return payload;
  const { images, ...content } = payload.content;
  return { ...payload, content: { ...content, images: [], imagesOmitted: true, missingImages: images.length + (content.missingImages ?? 0) } };
}

// Two lone surrogates cost six JSON bytes each. Joined, they cost four UTF-8 bytes.
function pairSaving(left, right) {
  if (!left.length || !right.length) return 0;
  const hi = left.charCodeAt(left.length - 1), lo = right.charCodeAt(0);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? 8 : 0;
}

// An update changes what an item says, never where it stands: it keeps the sequence, turn and time it first had. `updated` is its newest sequence.
function snapshotEntry(event, previous) {
  if (event.type !== 'item.upsert' && event.type !== 'item.delta') return { event, bytes: jsonBytes(event) };
  const updated = event.sequence, first = previous?.event, prior = first?.payload;
  if (first) event = { ...event, sequence: first.sequence, turnId: first.turnId, occurredAtMs: event.occurredAtMs ?? first.occurredAtMs };
  let payload = event.payload, contentBytes;
  const content = { ...prior?.content, ...(event.type === 'item.upsert' && payload.content) };
  if (event.type === 'item.delta') {
    const { channel, text } = payload, field = channel === 'output' ? 'output' : 'text';
    const before = content[field];
    if (typeof before === 'string' && typeof text === 'string' && typeof previous?.contentBytes === 'number') {
      if (before.length >= TEXT_LIMIT) {
        if (before.length > TEXT_LIMIT) content[field] = before.slice(0, TEXT_LIMIT);
        else contentBytes = previous.contentBytes;
      } else {
        const remaining = TEXT_LIMIT - before.length;
        const added = text.length > remaining ? text.slice(0, remaining) : text;
        if (added.length) {
          content[field] = before + added;
          // Subtract the two JSON quotes around added; a surrogate pair can form across the join.
          contentBytes = previous.contentBytes + jsonBytes(added) - 2 - pairSaving(before, added);
        } else {
          contentBytes = previous.contentBytes;
        }
      }
    } else {
      const joined = (before || '') + text;
      content[field] = joined.length > TEXT_LIMIT ? joined.slice(0, TEXT_LIMIT) : joined;
    }
    payload = {
      kind: prior?.kind || (channel === 'reasoning-summary' ? 'reasoning-summary' : channel === 'plan' ? 'plan' : 'agent-message'),
      status: 'in-progress',
    };
  }
  contentBytes ??= jsonBytes(content);
  // Remeasure the envelope (sequence, timestamps, turn, etc.) with an empty object in place of the content.
  const snapshot = { ...event, type: 'item.upsert', payload: { ...payload, content: {} } };
  const bytes = jsonBytes(snapshot) - 2 + contentBytes;
  snapshot.payload.content = content;
  return { event: snapshot, bytes, contentBytes, updated };
}

function collectTailSnapshot(ordered, tailVisible, tailRaw, updatedAt) {
  const latestTurnStarted = ordered.findLast(event => event.type === 'turn.started');
  const latestTurnCompleted = ordered.findLast(event => event.type === 'turn.completed');
  const kept = new Set(), pendingIds = new Set();
  // The running turn's list of tasks, as it stands.
  const plan = ordered.findLast(event => event.type === 'plan.updated');
  if (plan && latestTurnStarted && plan.sequence > latestTurnStarted.sequence) kept.add(plan);
  for (const event of ordered) {
    if (CONTROL_TYPES.has(event.type) || event.type === 'turn.completed') kept.add(event);
    else if (event.type === 'error' && (!latestTurnStarted || event.sequence > latestTurnStarted.sequence)) kept.add(event);
    else if (event.type === 'turn.started' && (!latestTurnCompleted || event.sequence > latestTurnCompleted.sequence)) kept.add(event);
    else if (event.type === 'input.receipt') {
      kept.add(event);
      if (PENDING_RECEIPTS.has(event.payload?.status) && event.payload.clientMessageId) pendingIds.add(event.payload.clientMessageId);
    }
  }
  for (const event of ordered) {
    if (event.type !== 'item.upsert' || event.payload?.kind !== 'user-message') continue;
    const id = event.payload.content?.clientMessageId || event.itemId;
    if (event.payload.content?.unsent === true || id && pendingIds.has(id)) kept.add(event);
  }
  const history = ordered.filter(event => isHistoryEvent(event) && !isUnsentUser(event));
  let lastUserIndex = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i];
    if (event.type === 'item.upsert' && event.payload?.kind === 'user-message' && event.payload.content?.internal !== true && event.payload.content?.unsent !== true) {
      lastUserIndex = i; break;
    }
  }
  let startIndex = history.length, visible = 0, raw = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const inLatestTurn = lastUserIndex >= 0 && i >= lastUserIndex;
    if (!inLatestTurn && (visible >= tailVisible || raw >= tailRaw)) break;
    startIndex = i; raw++;
    if (isVisibleHistoryEvent(history[i])) visible++;
  }
  for (let i = startIndex; i < history.length; i++) kept.add(history[i]);
  // Older work that still moved within the tail comes along: its next piece must find the item it belongs to.
  for (const event of history.slice(0, startIndex)) {
    if (UNFINISHED.test(event.payload.status) && updatedAt(event) > history[startIndex].sequence) kept.add(event);
  }
  const hasEarlier = history.slice(0, startIndex).some(event => !kept.has(event));
  const historyCursor = hasEarlier && startIndex < history.length ? `mem:${history[startIndex].sequence}` : null;
  return { events: ordered.filter(event => kept.has(event)).map(event => ({ ...event, replay: true })), hasEarlier, historyCursor };
}

function selectHistoryPage(stored, runtimeSessionId, { cursor, limit = 20 } = {}) {
  const match = typeof cursor === 'string' && /^mem:(\d+)$/.exec(cursor);
  const beforeSeq = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 0) throw new Error('无效的历史游标。');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('无效的原生会话请求。');
  const rawLimit = limit * 4;
  const earlier = stored
    .filter(event => isHistoryEvent(event) && !isUnsentUser(event) && event.sequence < beforeSeq)
    .sort((a, b) => a.sequence - b.sequence);
  let startIndex = earlier.length, visible = 0, raw = 0;
  for (let i = earlier.length - 1; i >= 0; i--) {
    if (visible >= limit || raw >= rawLimit) break;
    startIndex = i; raw++;
    if (isVisibleHistoryEvent(earlier[i])) visible++;
  }
  const selected = earlier.slice(startIndex).map(event => ({ ...event, replay: true }));
  const hasEarlier = startIndex > 0;
  return { runtimeSessionId, events: selected, historyCursor: hasEarlier ? `mem:${selected[0].sequence}` : null, hasEarlier };
}

function createEventStream(spec, emit, now = Date.now) {
  const { agent: provider, transport } = spec;
  const routerManaged = spec?.[ROUTER_MANAGED] === true;
  let sequence = 0, providerSessionId = spec.providerSessionId || null, turnId = null, state = 'starting';
  const entries = new Map(), seenNotices = routerManaged ? new Map() : null, epoch = randomUUID();
  const storedEvents = () => Array.from(entries.values(), entry => entry.event);
  let bytes = 0, evicted = false;
  function remove(key) {
    bytes -= entries.get(key)?.bytes || 0;
    entries.delete(key);
  }
  const envelope = () => ({ schemaVersion: 1, eventId: randomUUID(), connectionEpoch: epoch, provider, transport,
    projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId, runId: spec.runId || null, receivedAtMs: now() });
  function publish(type, payload, { itemId = null, replay = false, occurredAtMs = null, silent = false } = {}) {
    const notice = type === 'session.notice' && `notice:${payload.code}:${payload.reason ?? payload.path ?? ''}`;
    if (notice && (entries.has(notice) || seenNotices?.has(notice))) return entries.get(notice)?.event ?? seenNotices.get(notice);
    payload = capPayload(type, payload);
    const event = { ...envelope(), sequence: ++sequence, providerSessionId, turnId, itemId, occurredAtMs, replay, type, payload };
    if (type === 'session.state') state = payload.state;
    if (type === 'turn.started' && !replay) {
      for (const field of ['plan.updated', 'turn.diff']) remove(field);
    }
    // High-frequency thinking summaries are live activity signals only, and router-managed runtimes keep live snapshots in the router.
    if (isReasoningSummary(type, payload) || routerManaged && !silent) {
      if (notice) seenNotices?.set(notice, event);
      if (!silent) emit(event);
      return event;
    }
    const key = NOTICE_TYPES.has(type) ? notice || `notice:${sequence}`
      : type.startsWith('item.') ? `item:${itemId}` : type.startsWith('request.') ? `request:${payload.requestId}` : type === 'input.receipt' ? `input:${payload.clientMessageId}` : type;
    const previous = entries.get(key), entry = snapshotEntry(event, previous);
    entries.set(key, entry);
    bytes += entry.bytes - (previous?.bytes || 0);
    while (entries.size > 1000 || bytes > 4 * 1024 * 1024) {
      const keys = [...entries.keys()];
      // The receipt of a message that arrived goes as its message does; kept, the receipts of a long conversation left no room for its talk.
      const arrived = key => key.startsWith('input:') && !PENDING_RECEIPTS.has(entries.get(key).event.payload.status);
      const removable = keys.find(key => key.startsWith('item:') || key.startsWith('notice:') || arrived(key)) || keys.find(key => entries.get(key).event.type !== 'request.opened');
      if (!removable) break;
      evicted ||= removable.startsWith('item:');
      remove(removable);
    }
    if (!silent) emit(event);
    return event;
  }
  function historyEvent(type, payload, { itemId = null, turnId: eventTurnId = null, providerSessionId: eventProviderId = providerSessionId, occurredAtMs = null } = {}) {
    return { ...envelope(), sequence: 0, providerSessionId: eventProviderId, turnId: eventTurnId, itemId, occurredAtMs, replay: true, type, payload: capPayload(type, payload) };
  }
  function snapshot(options) {
    const ordered = storedEvents().sort((a, b) => a.sequence - b.sequence);
    const facts = { runtimeSessionId: spec.runtimeSessionId, lastSequence: sequence, state };
    if (options == null) return { ...facts, events: ordered.map(event => ({ ...event, replay: true })) };
    return { ...facts, ...collectTailSnapshot(ordered, positive(options.tailVisible, 20), positive(options.tailRaw, 80), event => entries.get(`item:${event.itemId}`)?.updated) };
  }
  // The items still held, oldest first, and whether older ones were dropped: a provider's own older pages end where these begin.
  const held = () => ({ evicted, items: storedEvents().filter(event => event.type === 'item.upsert' && !isUnsentUser(event))
    .map(({ itemId, turnId }) => ({ itemId, turnId })) });
  return {
    runtimeSessionId: spec.runtimeSessionId, publish, historyEvent, held,
    provider(id) { providerSessionId = id; }, turn(id) { turnId = id; },
    snapshot, historyPage: options => selectHistoryPage(storedEvents(), spec.runtimeSessionId, options),
  };
}
module.exports = { createEventStream };
