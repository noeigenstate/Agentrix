const { randomUUID } = require('node:crypto');

const CONTROL_TYPES = new Set(['session.state', 'routing.updated', 'limits.updated', 'path.changed', 'switch.updated', 'mode.updated', 'request.opened']);
const PENDING_RECEIPTS = new Set(['queued', 'rejected', 'unknown']);
const NOTICE_TYPES = new Set(['context.compacted', 'item.dropped', 'session.notice']);
const isHistoryEvent = event => event.type === 'item.upsert' || NOTICE_TYPES.has(event.type);
const isUnsentUser = event => event.type === 'item.upsert' && event.payload?.kind === 'user-message' && event.payload.content?.unsent === true;

function isVisibleHistoryEvent(event) {
  if (NOTICE_TYPES.has(event.type)) return true;
  if (event.type !== 'item.upsert') return false;
  const { kind, content } = event.payload || {};
  if (content?.discarded === true) return false;
  if (kind === 'user-message') return content?.internal !== true;
  if (kind === 'agent-message' || kind === 'plan') return true;
  return kind === 'command' && typeof event.itemId === 'string' && event.itemId.startsWith('shell:');
}

function capPayloadImages(type, payload) {
  if (type !== 'item.upsert' || !payload.content?.images || Buffer.byteLength(JSON.stringify(payload)) <= 1024 * 1024) return payload;
  const { images, ...content } = payload.content;
  return { ...payload, content: { ...content, images: [], imagesOmitted: true } };
}

function collectTailSnapshot(ordered, tailVisible, tailRaw) {
  const latestTurnStarted = ordered.findLast(event => event.type === 'turn.started');
  const latestTurnCompleted = ordered.findLast(event => event.type === 'turn.completed');
  const kept = new Set(), pendingIds = new Set();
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
  const hasEarlier = history.slice(0, startIndex).some(event => !kept.has(event));
  const historyCursor = hasEarlier && startIndex < history.length ? `mem:${history[startIndex].sequence}` : null;
  return { events: ordered.filter(event => kept.has(event)).map(event => ({ ...event, replay: true })), hasEarlier, historyCursor };
}

function createEventStream(spec, emit, now = Date.now) {
  const { agent: provider, transport } = spec;
  let sequence = 0, providerSessionId = spec.providerSessionId || null, turnId = null, state = 'starting';
  const events = new Map(), epoch = randomUUID();
  const sizes = new Map(); let bytes = 0;
  function publish(type, payload, { itemId = null, replay = false, occurredAtMs = null, silent = false } = {}) {
    const notice = type === 'session.notice' && `notice:${payload.code}:${payload.reason ?? payload.path ?? ''}`;
    if (notice && events.has(notice)) return events.get(notice);
    payload = capPayloadImages(type, payload);
    const event = { schemaVersion: 1, eventId: randomUUID(), sequence: ++sequence, connectionEpoch: epoch,
      provider, transport,
      projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
      providerSessionId, runId: spec.runId || null, turnId, itemId, receivedAtMs: now(), occurredAtMs, replay, type, payload };
    if (type === 'session.state') state = payload.state;
    if (type === 'turn.started' && !replay) {
      for (const field of ['plan.updated', 'turn.diff']) { events.delete(field); bytes -= sizes.get(field) || 0; sizes.delete(field); }
    }
    const key = NOTICE_TYPES.has(type) ? notice || `notice:${sequence}`
      : type.startsWith('item.') ? `item:${itemId}` : type.startsWith('request.') ? `request:${payload.requestId}` : type === 'input.receipt' ? `input:${payload.clientMessageId}` : type;
    if (type === 'item.delta') {
      const previous = events.get(key);
      const field = payload.channel === 'output' ? 'output' : 'text';
      const content = { ...(previous?.payload.content || {}), [field]: ((previous?.payload.content?.[field] || '') + payload.text).slice(-262144) };
      events.set(key, { ...event, type: 'item.upsert', payload: { kind: previous?.payload.kind || (payload.channel === 'reasoning-summary' ? 'reasoning-summary' : 'agent-message'), status: 'in-progress', content } });
    } else if (type === 'item.upsert') {
      const previous = events.get(key);
      const content = { ...previous?.payload.content, ...payload.content };
      events.set(key, { ...event, payload: { ...payload, content } });
    } else events.set(key, event);
    bytes -= sizes.get(key) || 0;
    const size = Buffer.byteLength(JSON.stringify(events.get(key))); sizes.set(key, size); bytes += size;
    while (events.size > 1000 || bytes > 4 * 1024 * 1024) {
      const removable = [...events.keys()].find(key => key.startsWith('item:') || key.startsWith('notice:')) || [...events.keys()].find(key => events.get(key).type !== 'request.opened');
      if (!removable) break;
      bytes -= sizes.get(removable) || 0; sizes.delete(removable); events.delete(removable);
    }
    if (!silent) emit(event);
    return event;
  }
  function historyEvent(type, payload, { itemId = null, turnId: eventTurnId = null, providerSessionId: eventProviderId = providerSessionId, occurredAtMs = null } = {}) {
    return { schemaVersion: 1, eventId: randomUUID(), sequence: 0, connectionEpoch: epoch,
      provider, transport,
      projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
      providerSessionId: eventProviderId, runId: spec.runId || null, turnId: eventTurnId, itemId,
      receivedAtMs: now(), occurredAtMs, replay: true, type, payload: capPayloadImages(type, payload) };
  }
  function snapshot(options) {
    const ordered = [...events.values()].sort((a, b) => a.sequence - b.sequence);
    if (options == null) {
      return { runtimeSessionId: spec.runtimeSessionId, lastSequence: sequence, state,
        events: ordered.map(event => ({ ...event, replay: true })) };
    }
    const tailVisible = Number.isSafeInteger(options.tailVisible) && options.tailVisible > 0 ? options.tailVisible : 20;
    const tailRaw = Number.isSafeInteger(options.tailRaw) && options.tailRaw > 0 ? options.tailRaw : 80;
    return { runtimeSessionId: spec.runtimeSessionId, lastSequence: sequence, state, ...collectTailSnapshot(ordered, tailVisible, tailRaw) };
  }
  function historyPage({ cursor, limit = 20 } = {}) {
    const match = typeof cursor === 'string' && /^mem:(\d+)$/.exec(cursor);
    const beforeSeq = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 0) throw new Error('无效的历史游标。');
    const visibleLimit = limit === undefined ? 20 : limit;
    if (!Number.isSafeInteger(visibleLimit) || visibleLimit < 1 || visibleLimit > 100) throw new Error('无效的原生会话请求。');
    const rawLimit = visibleLimit * 4;
    const earlier = [...events.values()]
      .filter(event => isHistoryEvent(event) && !isUnsentUser(event) && event.sequence < beforeSeq)
      .sort((a, b) => a.sequence - b.sequence);
    let startIndex = earlier.length, visible = 0, raw = 0;
    for (let i = earlier.length - 1; i >= 0; i--) {
      if (visible >= visibleLimit || raw >= rawLimit) break;
      startIndex = i; raw++;
      if (isVisibleHistoryEvent(earlier[i])) visible++;
    }
    const selected = earlier.slice(startIndex).map(event => ({ ...event, replay: true }));
    const hasEarlier = startIndex > 0;
    return { runtimeSessionId: spec.runtimeSessionId, events: selected,
      historyCursor: hasEarlier ? `mem:${selected[0].sequence}` : null, hasEarlier };
  }
  return { runtimeSessionId: spec.runtimeSessionId, publish, historyEvent, provider(id) { providerSessionId = id; }, turn(id) { turnId = id; }, snapshot, historyPage };
}
module.exports = { createEventStream };
