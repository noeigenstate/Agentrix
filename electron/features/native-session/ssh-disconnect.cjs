// Bridges unexpected SSH channel loss on an owner Claude session to provider-neutral disconnect events.
// Without an active query, claude-sdk holds no child process and never observes channel exit; with one,
// SDK exit errors surface as `failed` (`sdk_failed`) instead of `disconnected`. Wrapping the SSH owner
// runtime here lets the router and UI treat SSH Claude disconnects identically to Codex and Antigravity.
const { randomUUID: defaultRandomUUID } = require('node:crypto');

const ENDED_STATES = new Set(['stopped', 'failed', 'disconnected']);
const DEFAULT_DISCONNECT_REASON = 'SSH 连接已断开，请重新连接。';
const TURN_INTERRUPTED_MESSAGE = 'SSH 连接已断开，本轮已中断，不确定远端是否已完成。';
const SEND_DISCONNECTED_ERROR = 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。';

function syntheticEvent(spec, tracker, randomUUID, now, type, payload, turnId = null) {
  return {
    schemaVersion: 1, eventId: randomUUID(), connectionEpoch: tracker.epoch || randomUUID(),
    projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
    providerSessionId: tracker.providerId, runId: null, turnId, itemId: null,
    provider: 'claude', transport: 'claude-sdk',
    sequence: ++tracker.seq, receivedAtMs: now(), occurredAtMs: null, replay: false,
    type, payload,
  };
}

function observeEvent(tracker, event) {
  if (!event) return;
  if (event.connectionEpoch) tracker.epoch = event.connectionEpoch;
  if (Number.isSafeInteger(event.sequence)) tracker.seq = Math.max(tracker.seq, event.sequence);
  if ('providerSessionId' in event) tracker.providerId = event.providerSessionId ?? null;
  if (event.type === 'turn.started') tracker.turnId = event.turnId ?? tracker.turnId;
  else if (event.type === 'turn.completed') tracker.turnId = null;
  else if (event.type === 'session.state') tracker.state = event.payload?.state ?? tracker.state;
  else if (event.type === 'request.opened' && event.payload?.requestId) tracker.openRequests.add(event.payload.requestId);
  else if (event.type === 'request.resolved' && event.payload?.requestId) tracker.openRequests.delete(event.payload.requestId);
  else if (event.type === 'input.receipt' && event.payload?.clientMessageId) {
    const { clientMessageId, status } = event.payload;
    if (['queued', 'delivered'].includes(status)) tracker.pendingInputs.set(clientMessageId, status);
    else tracker.pendingInputs.delete(clientMessageId);
  }
}

// The sends still waiting for their answer, by message id. They are settled before the inner close, whose own words do not name the
// lost connection. `receipts`: the last word on each message the session had taken.
function createSendsInFlight() {
  const inFlight = new Map();
  return {
    follow(id, sent) {
      const answer = Promise.withResolvers();
      inFlight.set(id, answer);
      return Promise.race([sent, answer.promise]).finally(() => { if (inFlight.get(id) === answer) inFlight.delete(id); });
    },
    lose(receipts) {
      for (const [clientMessageId, answer] of inFlight) {
        const receipt = receipts.find(told => told.clientMessageId === clientMessageId);
        if (receipt) answer.resolve(receipt);
        else answer.reject(new Error(SEND_DISCONNECTED_ERROR));
      }
    },
  };
}

// A message is told as delivered before Claude Code's process is given it, so one still queued never left this app. One delivered may have
// been read.
const lostReceipt = ([clientMessageId, status]) => status === 'queued'
  ? { clientMessageId, status: 'rejected', reason: SEND_DISCONNECTED_ERROR } : { clientMessageId, status: 'unknown' };

// The caller's own spec tells of the channel where it can: nativeSpecs and leadScope know it by identity.
function watchChannel(spec, onRemoteChannel) {
  if (!Object.isExtensible(spec)) return { ...spec, onRemoteChannel };
  const prev = spec.onRemoteChannel;
  return Object.defineProperty(spec, 'onRemoteChannel', {
    value: remote => { prev?.(remote); onRemoteChannel(remote); },
    configurable: true, writable: true,
  });
}

function wrapRemoteClaudeRuntime(spec, emit, createInner, deps = {}) {
  if (spec?.kind !== 'ssh' || spec?.owner === 'dispatch') return createInner(spec, emit);
  const randomUUID = deps.randomUUID || defaultRandomUUID, now = deps.now || Date.now;
  const tracker = { epoch: null, seq: 0, providerId: spec.providerSessionId || null, turnId: null, state: 'starting',
    openRequests: new Set(), pendingInputs: new Map() };
  const syntheticEvents = [], sends = createSendsInFlight();
  let channel = null, detachExit = null, started = false, closing = false, disconnected = false, disconnectReason = null;

  const publishSynthetic = (type, payload, turnId = null) => {
    const event = syntheticEvent(spec, tracker, randomUUID, now, type, payload, turnId);
    syntheticEvents.push(event);
    emit(event);
  };

  function handleChannelExit() {
    if (disconnected || closing || !started || ENDED_STATES.has(tracker.state)) return;
    disconnected = true;
    detachExit?.(); detachExit = null;
    disconnectReason = channel?.error || DEFAULT_DISCONNECT_REASON;
    // A channel can tell its exit and still take writes: closed first, nothing told as not sent goes out after all.
    channel?.close?.();
    for (const requestId of tracker.openRequests) publishSynthetic('request.resolved', { requestId, resolution: 'cancelled', reason: null }, tracker.turnId);
    tracker.openRequests.clear();
    const receipts = [...tracker.pendingInputs].map(lostReceipt);
    sends.lose(receipts);
    for (const receipt of receipts) publishSynthetic('input.receipt', receipt, tracker.turnId);
    tracker.pendingInputs.clear();
    if (tracker.turnId) {
      const turnId = tracker.turnId;
      tracker.turnId = null;
      publishSynthetic('turn.completed', { status: 'unknown', terminalReason: 'disconnected', message: TURN_INTERRUPTED_MESSAGE }, turnId);
    }
    tracker.state = 'disconnected';
    publishSynthetic('session.state', { state: 'disconnected', reason: disconnectReason });
    void Promise.resolve().then(() => inner.close()).catch(() => {});
  }

  const interceptEmit = (event, memoryOnly) => {
    if (disconnected) return;
    if (!memoryOnly) observeEvent(tracker, event);
    emit(event, memoryOnly);
  };
  if (emit.captureReply) interceptEmit.captureReply = emit.captureReply;

  const onRemoteChannel = remote => {
    detachExit?.(); channel = remote;
    const listener = remote?.onExit?.(() => handleChannelExit());
    detachExit = () => listener?.dispose?.();
    if (started && remote?.closed) handleChannelExit();
  };
  const inner = createInner(watchChannel(spec, onRemoteChannel), interceptEmit);
  const wrapOpen = open => async (...args) => {
    const result = await open(...args);
    started = true;
    if (channel?.closed && !closing) handleChannelExit();
    return result;
  };

  return {
    ...inner,
    start: wrapOpen((...args) => inner.start(...args)),
    resume: wrapOpen((...args) => inner.resume(...args)),
    send(input) {
      if (disconnected || channel?.closed) { handleChannelExit(); throw new Error(SEND_DISCONNECTED_ERROR); }
      return sends.follow(input.clientMessageId, inner.send(input));
    },
    status() {
      const current = inner.status ? inner.status() : inner.snapshot();
      return !disconnected ? current : { ...current, state: 'disconnected', reason: disconnectReason };
    },
    snapshot() {
      const snap = inner.snapshot();
      return !disconnected ? snap : {
        ...snap, state: 'disconnected', reason: disconnectReason,
        lastSequence: Math.max(snap.lastSequence ?? 0, tracker.seq),
        events: [...(snap.events || []), ...syntheticEvents],
      };
    },
    close() { closing = true; detachExit?.(); detachExit = null; return inner.close(); },
  };
}

module.exports = { wrapRemoteClaudeRuntime };
