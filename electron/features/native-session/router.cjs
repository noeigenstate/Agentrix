const { randomUUID } = require('node:crypto');
const { validEvent, validHistoryPageRequest } = require('./validate.cjs');
const { createEventStream } = require('./events.cjs');
const { readRuntimeDiagnostics } = require('./diagnostics.cjs');
const { nextPath } = require('./usage.cjs');
const { createSwitches, withinDeadline } = require('./switches.cjs');
const { captureRoomSnapshot, modelOf, rememberRoomInput, SNAPSHOT_ENTRIES } = require('./room-snapshot.cjs');
const { adapters, adapterOf, bindNativeAdapters, defaultNativeAgent, support, supportsNative } = require('../cli-adapters/registry.cjs');
const { retainLimits } = require('../agents/agent-usage.cjs');
const { routingOwned, routingPatch, routingText } = require('../agents/agent-command.cjs');
const { hasOwnerMention } = require('../agents/owner-mention.mjs');
const { isNoticeText } = require('../agents/lead-runs.cjs');
const TAIL_VISIBLE = 20, TAIL_RAW = 80, INITIAL_REPLAY_LIMIT = 40, MAX_HISTORY_CURSORS = 256, MAX_INPUT_RECEIPTS = 2048;
const UNFINISHED_STATUS = new Set(['running', 'in-progress', 'pending']);
const initialReplayPatch = (spec, nativePolicy) => nativePolicy?.structuredHistory && spec.owner !== 'dispatch' && spec.initialReplayLimit === undefined
  ? { initialReplayLimit: INITIAL_REPLAY_LIMIT } : {};
const remoteNative = spec => spec.kind === 'ssh' && supportsNative(spec.agent, spec.kind);
const wirePath = path => path === 'native' ? 'subscription' : path;
const turnBoundary = event => event.type === 'turn.started' || event.type === 'turn.completed';
// Provider history replays without Agentrix's own sender flag. Only there are complete system envelopes recognised
// by their text, matched strictly so owner prose is never hidden; role and CI notices have one reader in lead-runs.cjs.
const INTERNAL_ENVELOPES = [
  new RegExp("^Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before\\. "
    + 'Agentrix runs this session in (?:native|conductor) mode: [^\\r\\n]+$'),
  new RegExp('^Agentrix: the owner changed model routing\\. These seats replace the ones you were told before, '
    + 'including the table in the routing guide: [^\\r\\n]+$'),
];
const isInternalEnvelope = text => isNoticeText(text) || typeof text === 'string' && INTERNAL_ENVELOPES.some(pattern => pattern.test(text.trim()));
function boundMap(map, key, value) {
  map.set(key, value);
  while (map.size > SNAPSHOT_ENTRIES) map.delete(map.keys().next().value);
}
function recordInputStatus(record, clientMessageId, status) {
  record.inputs.set(clientMessageId, status);
  if (record.inputs.size <= MAX_INPUT_RECEIPTS) return;
  for (const [id, value] of record.inputs) {
    if (value === 'queued') continue;
    if (['delivered', 'consumed', 'unknown'].includes(value)) record.hasHistory = true;
    record.inputs.delete(id);
    if (record.inputs.size <= MAX_INPUT_RECEIPTS) break;
  }
}
function registerExternalCursor(record, providerCursor) {
  if (typeof providerCursor !== 'string' || !providerCursor) return null;
  const byToken = record.historyCursors ||= new Map();
  const byValue = record.historyCursorByValue ||= new Map();
  const existing = byValue.get(providerCursor);
  if (existing) return existing;
  if (byToken.size >= MAX_HISTORY_CURSORS) {
    const oldest = byToken.keys().next().value;
    byValue.delete(byToken.get(oldest));
    byToken.delete(oldest);
  }
  const token = `ext:${randomUUID()}`;
  byToken.set(token, providerCursor);
  byValue.set(providerCursor, token);
  return token;
}
function providerHistoryCursor(record) {
  const cursor = record.runtime?.historyCursor?.();
  return typeof cursor === 'string' && cursor ? cursor : null;
}
function settleHistoryEvent(event) {
  if (event.type !== 'item.upsert' || !UNFINISHED_STATUS.has(event.payload?.status)) return event;
  return { ...event, payload: { ...event.payload, status: 'unknown' } };
}
// The messages Agentrix itself sent to this session, kept within the room snapshot's bound.
function rememberInternal(record, { clientMessageId, text }) {
  const body = typeof text === 'string' ? text : '';
  boundMap(record.internalInputs ||= new Map(), clientMessageId, body);
  boundMap(record.pendingInternals ||= new Map(), clientMessageId, body);
}
function clearPendingInternal(record, clientMessageId) {
  record.automaticInputs?.delete(clientMessageId);
  record.pendingInternals?.delete(clientMessageId);
}
function markInternalItem(record, event) {
  if (event.type !== 'item.upsert' || event.payload.kind !== 'user-message') return event;
  const content = event.payload.content;
  if (!content) return event;
  const itemId = event.itemId;
  const directId = content.clientMessageId || itemId;
  let matchedId = record.internalInputs?.has(directId) ? directId : itemId && record.internalItems?.get(itemId) || null;
  let internal = content.internal === true || !!matchedId || !!(itemId && record.internalItems?.has(itemId));
  if (!internal && !event.replay && !content.clientMessageId && typeof content.text === 'string') {
    const turnClientId = event.turnId && record.internalTurns?.get(event.turnId);
    if (turnClientId && record.internalInputs?.get(turnClientId) === content.text) {
      matchedId = turnClientId;
      internal = true;
    } else if (record.pendingInternals?.size) {
      for (const [id, text] of record.pendingInternals) {
        if (text === content.text) { matchedId = id; internal = true; break; }
      }
    }
  }
  if (!internal && isInternalEnvelope(content.text)) internal = true;
  if (!internal) return event;
  if (matchedId) record.pendingInternals?.delete(matchedId);
  if (itemId) boundMap(record.internalItems ||= new Map(), itemId, matchedId);
  if (content.internal === true && (content.clientMessageId || !matchedId)) return event;
  return {
    ...event,
    payload: {
      ...event.payload,
      content: { ...content, ...(!content.clientMessageId && matchedId && { clientMessageId: matchedId }), internal: true },
    },
  };
}
function markOwnerMentionItem(event) {
  if (event.type !== 'item.upsert' || !['agent-message', 'plan'].includes(event.payload?.kind)) return event;
  const content = event.payload.content;
  if (!content || content.discarded === true) return event;
  const mentions = hasOwnerMention(content.text);
  if (mentions === (content.mentionsOwner === true)) return event;
  const next = { ...content };
  if (mentions) next.mentionsOwner = true;
  else delete next.mentionsOwner;
  return { ...event, payload: { ...event.payload, content: next } };
}
const switchStartReasons = {
  cli_not_installed: '本机未安装目标命令行工具。',
  api_unavailable: 'Claude API 路径当前不可用，请检查 API 密钥和额度。',
  codex_auth_required: '请先登录 Codex。',
  terminal_ready_timeout: 'Claude Code 未能及时就绪，请确认已登录。',
  switch_target_unavailable: '当前安装不支持目标运行方式。',
  native_ready_timeout: '目标命令行工具握手超时。',
  rpc_timeout: '目标命令行工具握手超时。',
  timeout: '目标命令行工具握手超时。',
  resume_not_idle: '目标会话连接后未进入空闲状态。',
};
function switchStartupError(error, spec) {
  const code = String(error.code || (/^[a-z][\w.-]+$/.test(error.message) ? error.message : 'switch_start_failed'));
  const policy = adapterOf(spec.agent)?.nativePolicy;
  const reason = switchStartReasons[code] || (error.beforeInput ? error.message : null)
    || policy?.startupMessage?.({ code, message: error.message }, spec);
  return Object.assign(new Error(reason || code), { code, beforeInput: !!reason });
}
function createRouter({
  settings, resolveSpec, terminal, emit, changed = () => {}, now = Date.now,
  saveSession = () => {}, saveModelOptions = () => {}, invalidateSession = () => {}, saveInterrupted = () => {}, readHistory = async () => null,
  readCommands = async () => [],
  terminalSessions = () => [], observeTerminal = () => ({ state: 'unknown' }), prepareTerminal, activateNative = () => {},
  prepareConversation = () => {}, refreshHandoff, rememberNativeInput, observeNativeMemory,
  chooseSwitchTarget, checkSwitchTarget, prepareHandoff, reserveLeadHandoff, reopenHistory, settleLeadSwitch, savePendingLeadSwitch = () => {},
  rooms, roomRoles = () => [], roomTerminal = () => null, roomNoticeSender = null, roomError = () => {}, claimRoomNote = () => null, onOwnerReply,
  retireTerminal = () => {}, settleStart = () => {}, diagnosticLog = null, switchOptions = {}, ...providers
}) {
  const nativeAdapterOf = bindNativeAdapters(providers);
  // The existing key and billing endpoints belong to the API provider.
  const { native: api } = nativeAdapterOf(defaultNativeAgent);
  const sessions = new Map(), terminalStreams = new Map(), busy = new Set(), occupied = new Set(), closing = new Map(), reconnecting = new Map();
  const leadCandidates = new WeakSet(), restoredPanes = new Map();
  const agents = Object.fromEntries(adapters().map(({ manifest: { id } }) => [id, { path: null, reason: null, limits: null }]));
  const projectLimits = new Map(), historyReads = new Map();
  let closed = false;
  const ended = new Set(['stopped', 'failed', 'disconnected']);
  const eventStream = spec => createEventStream(spec, event => { emit(event); changed(spec.terminalId, event); }, now);
  function history(id, { agent, list = false } = {}) {
    if (closed) return Promise.reject(new Error('session_closed'));
    const key = JSON.stringify([id, agent, list]);
    if (historyReads.has(key)) return historyReads.get(key).task;
    const entry = { abort: new AbortController() };
    entry.terminalId = id;
    entry.task = Promise.resolve().then(() => {
      if (entry.abort.signal.aborted) throw new Error('session_closed');
      return readHistory(id, { signal: entry.abort.signal, agent, list });
    }).finally(() => { if (historyReads.get(key) === entry) historyReads.delete(key); });
    historyReads.set(key, entry); return entry.task;
  }
  // A running session's path; a failed switch that kept the API holds it there as if API-only.
  function selection(spec, retained = false) {
    const { native, nativePolicy } = nativeAdapterOf(spec.agent);
    const { path, wire } = nativePolicy.select?.(native, spec, spec.terminalId, settings.get(), {
      retained: retained && switches.retained(spec.terminalId), running: true,
    }) ?? { path: nativePolicy.path, wire: null };
    return { path, reason: wire };
  }
  function pathChanged(agent, path, reason) {
    agents[agent] = { ...agents[agent], path, reason, ...(path === 'terminal' ? { limits: null } : {}) };
  }
  function current(id, runtimeSessionId) {
    const record = sessions.get(id);
    if (!record || record.spec.runtimeSessionId !== runtimeSessionId) throw new Error('会话已变化，请刷新后重试。');
    // Resolve again: a removed project must not leave an accessible runtime.
    resolveSpec(id, record.spec.agent, false, true);
    return record;
  }
  function requireStarted(record) {
    if (busy.has(record.spec.terminalId)) throw new Error('会话正在启动，请稍后重试。');
  }
  function flushFailures(record) {
    for (const event of record.failures || []) record.stream.publish(event.type, event.payload);
    record.failures = [];
  }
  function unsent(record, message, reason) {
    recordInputStatus(record, message.clientMessageId, 'rejected');
    record.stream.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: message.text, images: message.images, clientMessageId: message.clientMessageId, unsent: true } }, { itemId: message.clientMessageId });
    record.stream.publish('input.receipt', { clientMessageId: message.clientMessageId, status: 'rejected' });
    return { status: 'rejected', reason };
  }
  function makeRecord(spec, staged = false, restoreFactory, onStageLost) {
    const { native, nativePolicy } = nativeAdapterOf(spec.agent);
    const record = { spec, nativePolicy, runtime: null, lock: null, inputs: new Map(), staged, buffered: [], roomStartedAt: now() };
    record.stream = eventStream(spec);
    const receive = (event, memoryOnly = false) => {
      if (record.staged) {
        record.buffered.push([event, memoryOnly]);
        if (event.type === 'session.state' && ended.has(event.payload.state)) onStageLost?.(event.payload.state);
        return;
      }
      forward(record, event, memoryOnly);
    };
    // The runtimes hand off assistant text before building the bounded renderer event.
    if (observeNativeMemory && spec.owner === 'gui') receive.captureReply = (turnId, itemId, payload) =>
      receive({ type: 'reply.capture', turnId, itemId, payload }, true);
    nativePolicy.configure?.(spec, () => settings.get(), () => selection(spec, true).path === nativePolicy.path);
    record.runtime = restoreFactory ? restoreFactory(spec, receive) : native.create(spec, receive);
    return record;
  }
  function rememberSession(record, providerSessionId) {
    if (!providerSessionId || record.persisted) return;
    record.persisted = true;
    saveSession(record.spec.terminalId, { agent: record.spec.agent, providerSessionId, ...(record.nativePolicy.historyList && { cwd: record.spec.cwd }) });
  }
  function rememberRuntimeEvent(spec, event) {
    try { observeNativeMemory?.(spec, event); } catch {}
  }
  function rememberRuntimeInput(spec, message, source) {
    try { rememberNativeInput?.(spec, message, source); } catch {}
  }
  function observeRoom(record) {
    if (!rooms || !record.roomReady || record.spec.owner !== 'gui') return;
    const { spec, roomModel, roomStartedAt } = record;
    const providerSessionId = record.providerSessionId ?? spec.providerSessionId ?? record.roomProviderSessionId ?? null;
    if (record.roomBinding?.id === providerSessionId && record.roomBinding.model === roomModel) return;
    record.roomBinding = { id: providerSessionId, model: roomModel };
    try { rooms.observe({ ...spec, providerSessionId }, roomStartedAt, { model: roomModel, roles: roomRoles(spec) }); }
    catch (error) { roomError(error); }
  }
  function roomEvent(record, event) {
    if (!rooms || record.spec.owner !== 'gui') return;
    if (!event.replay && event.type === 'routing.updated') record.roomModel = modelOf(event) ?? record.roomModel;
    if (record.roomModel && event.itemId && !event.replay && ['item.upsert', 'item.delta'].includes(event.type)) {
      const models = record.roomModels ||= new Map();
      models.set(event.itemId, record.roomModel);
      if (models.size > SNAPSHOT_ENTRIES) models.delete(models.keys().next().value);
    }
    observeRoom(record);
  }
  function recordDiagnostic(eventName, record, { code = null, reason = null, error = null, diagnostics = null } = {}) {
    if (!diagnosticLog || !record) return;
    const { spec } = record;
    const providerSessionId = record.providerSessionId ?? spec.providerSessionId ?? null;
    const pending = diagnostics ? Promise.resolve(diagnostics) : readRuntimeDiagnostics(record.runtime, error);
    void pending.then(info => diagnosticLog.record({
      event: eventName, agent: spec.agent, kind: spec.kind || 'local', terminalId: spec.terminalId,
      runtimeSessionId: spec.runtimeSessionId, providerSessionId,
      code: code ?? error?.code ?? error?.message ?? null, reason: reason ?? error?.message ?? null,
      exitCode: info?.exitCode ?? null, signal: info?.signal ?? null, stderr: info?.stderr ?? null,
      hosts: record.runtime?.connection?.hosts,
    })).catch(() => {});
  }
  function canAutoReconnectIdle(id, record, previousState) {
    const providerSessionId = record.providerSessionId ?? record.spec.providerSessionId ?? null;
    if (closed || record.releasing || record.retiring || busy.has(id) || reconnecting.has(id)) return false;
    if (!record.nativePolicy.historyList || record.spec.owner === 'dispatch' || record.autoReconnected || !providerSessionId) return false;
    if (previousState !== 'idle' || record.turnActive || record.lastTurnStatus === 'unknown') return false;
    if (record.ownerSends || [...record.inputs.values()].includes('queued') || record.runtime.snapshot().requests?.length) return false;
    const switchPhase = switches.state(id)?.phase;
    return !switchPhase || switchPhase === 'stable';
  }
  function reconnectIdle(id, record, disconnectEvent) {
    const { spec, nativePolicy } = record, { agent } = spec;
    const providerSessionId = record.providerSessionId ?? spec.providerSessionId;
    const disconnectDiag = diagnosticLog ? readRuntimeDiagnostics(record.runtime) : null;
    recordDiagnostic('disconnected', record, { code: disconnectEvent.payload.reason, reason: disconnectEvent.payload.reason, diagnostics: disconnectDiag });
    record.reconnecting = true;
    record.releasing = true;
    busy.add(id);
    let next = null;
    const entry = { cancel: () => Promise.resolve().then(() => next && closeRecord(next).catch(() => {})) };
    const task = (async () => {
      let nextSpec = null;
      try {
        await closeRecord(record).catch(() => {});
        if (closed || sessions.get(id) !== record) return;
        const lock = `${agent}:${providerSessionId}`;
        if (occupied.has(lock)) throw Object.assign(new Error('该会话正在其他终端运行。'), { code: 'agy_session_in_use' });
        nextSpec = { ...spec, runtimeSessionId: randomUUID(), providerSessionId, ...initialReplayPatch(spec, nativePolicy) };
        next = makeRecord(nextSpec, true);
        next.autoReconnected = true;
        next.lock = lock;
        occupied.add(lock);
        const startup = await next.runtime.resume(nextSpec);
        if (closed || sessions.get(id) !== record) { await closeRecord(next).catch(() => {}); return; }
        sessions.set(id, next);
        next.persisted = true;
        next.staged = false;
        next.roomReady = true;
        next.roomProviderSessionId = startup?.providerSessionId ?? providerSessionId;
        const buffered = next.buffered; next.buffered = [];
        for (const [bufferedEvent, memoryOnly] of buffered) forward(next, bufferedEvent, memoryOnly);
        observeRoom(next);
        next.runtime.bindHost?.();
        const selected = wirePath(nativePolicy.path);
        next.stream.publish('path.changed', { previous: selected, selected, reason: null });
        pathChanged(agent, nativePolicy.path, null);
        changed();
      } catch (error) {
        if (next) {
          const failDiag = diagnosticLog ? readRuntimeDiagnostics(next.runtime, error) : null;
          recordDiagnostic('reconnect_failed', next, { error, diagnostics: failDiag });
          await closeRecord(next).catch(() => {});
        } else {
          recordDiagnostic('reconnect_failed', record, { error });
        }
        if (closed || sessions.get(id) !== record || !record.reconnecting) return;
        record.reconnecting = false;
        const reason = nativePolicy.startupMessage?.(error, nextSpec || spec) || disconnectEvent.payload.reason || null;
        record.stream.provider(providerSessionId);
        record.stream.publish('session.state', { state: 'disconnected', reason });
      } finally {
        if (reconnecting.get(id) === entry) reconnecting.delete(id);
        busy.delete(id);
      }
    })();
    entry.task = task;
    reconnecting.set(id, entry);
  }
  function forward(record, event, memoryOnly = false) {
    const { spec, nativePolicy } = record, { agent, terminalId: id } = spec;
    const active = sessions.get(id) === record;
    if (!active && !record.releasing) return;
    if (memoryOnly) { rememberRuntimeEvent(spec, event); return; }
    if (!validEvent(event) || event.projectId !== spec.projectId || event.terminalId !== id || event.runtimeSessionId !== spec.runtimeSessionId ||
      record.epoch && event.connectionEpoch !== record.epoch || event.sequence <= (record.sequence || 0)) return;
    if (event.type === 'turn.started') {
      if (record.automaticInputs?.delete(event.payload.clientMessageId)) {
        event = { ...event, payload: { ...event.payload, origin: 'automatic' } };
      }
      if (event.turnId && record.internalInputs?.has(event.payload.clientMessageId)) {
        boundMap(record.internalTurns ||= new Map(), event.turnId, event.payload.clientMessageId);
      }
    }
    // An Agentrix wake-up must not be shown or remembered as the owner's message.
    event = markOwnerMentionItem(markInternalItem(record, event));
    record.epoch = event.connectionEpoch; record.sequence = event.sequence;
    if (event.providerSessionId) record.providerSessionId = event.providerSessionId;
    if (event.provider === agent) rememberRuntimeEvent(spec, event);
    if (!active || record.reconnecting) return;
    if (event.provider === agent) roomEvent(record, event);
    const deferHistory = remoteNative(spec) && !nativePolicy.rememberModelOptions;
    // SSH has no local rollout check. A thread/start reply alone does not establish history.
    if (deferHistory && event.type === 'turn.started' && !event.replay) rememberSession(record, event.providerSessionId);
    if (nativePolicy.canContinueInterrupted && !event.replay && turnBoundary(event)) {
      saveInterrupted(id, !record.ownerStopped && (event.type === 'turn.started' || ['interrupted', 'unknown'].includes(event.payload.status)));
    }
    if (event.type === 'turn.started') { record.turnActive = true; record.lastTurnStatus = null; }
    if (event.type === 'turn.completed') {
      record.turnActive = false; record.lastTurnStatus = event.payload.status;
      if (!event.replay && event.payload.status === 'completed') record.autoReconnected = false;
    }
    if (turnBoundary(event)) record.turnRevision = (record.turnRevision || 0) + 1;
    if (!record.retiring && event.type === 'session.state' && ended.has(event.payload.state)
      && switches.failed(id, spec.runtimeSessionId)) return;
    if (event.type === 'session.state') {
      const previousState = record.lastState;
      record.lastState = event.payload.state;
      if (event.payload.state === 'disconnected') {
        if (canAutoReconnectIdle(id, record, previousState)) { reconnectIdle(id, record, event); return; }
        recordDiagnostic('disconnected', record, { code: event.payload.reason, reason: event.payload.reason });
      }
    }
    if (nativePolicy.fallbackEnabled && (event.type === 'error' && event.payload.stage === 'startup' && nativePolicy.fallbackEnabled(settings.get())
      || record.failures?.length && event.type === 'session.state' && event.payload.state === 'failed')) {
      (record.failures ||= []).push(event); return;
    }
    if (event.providerSessionId && !record.lock && !record.releasing) {
      record.lock = `${agent}:${event.providerSessionId}`; occupied.add(record.lock);
    }
    if (!deferHistory && (!nativePolicy.rememberModelOptions || !event.replay && event.type === 'routing.updated')) rememberSession(record, event.providerSessionId);
    if (nativePolicy.rememberModelOptions && !event.replay && event.type === 'routing.updated' && record.persisted) {
      const { model, effort } = event.payload.effective;
      saveModelOptions(id, { model, effort });
    }
    if (event.type === 'limits.updated') {
      const limits = projectLimits.get(spec.projectId) || {};
      limits[agent] = retainLimits(limits[agent], event.payload); projectLimits.set(spec.projectId, limits);
      if (spec.kind !== 'ssh') agents[agent].limits = limits[agent];
    }
    if (!event.replay && (event.type === 'limits.updated' || event.type === 'usage.updated')) reconcile();
    if (event.type === 'input.receipt') {
      recordInputStatus(record, event.payload.clientMessageId, event.payload.status);
      if (event.payload.status === 'rejected') clearPendingInternal(record, event.payload.clientMessageId);
    }
    // A proved empty rejected turn continues on the terminal. It must not announce an
    // interrupted round before the same owner input has reached its destination.
    if (event.type === 'turn.completed' && nativePolicy.fallbackEnabled && spec.quotaFallback?.() && record.runtime.fallbackInput?.()?.safe) {
      record.quotaCompletion = event; return;
    }
    record.stream.provider(event.providerSessionId); record.stream.turn(event.turnId);
    record.stream.publish(event.type, event.payload, { itemId: event.itemId, replay: event.replay, occurredAtMs: event.occurredAtMs, silent: event.replay === true });
    if (!event.replay) switches.observe(id);
  }
  function releaseLock(record) {
    if (record.lock) occupied.delete(record.lock);
    record.lock = null;
  }
  async function closeRecord(record) {
    record.releasing = true;
    record.closing ||= Promise.resolve().then(() => record.runtime.close()).finally(() => {
      releaseLock(record); record.closeSettled = true;
    });
    return record.closing;
  }
  // A start that fails leaves no session on the pane: main drops it with the reason, so the pane is the conversation with its message box
  // again. A failed session kept there shut the box and left the owner only a separate button.
  async function failStart(id, record, error, resume) {
    const { spec, nativePolicy, stream } = record, { agent } = spec;
    const failDiag = diagnosticLog ? readRuntimeDiagnostics(record.runtime, error) : null;
    record.releasing = true;
    releaseLock(record);
    const target = !nativePolicy.startupMessage && nativePolicy.fallback?.(error, settings.get(), true);
    if (target === 'terminal') {
      const notice = error.beforeInput ? error.message : error.code || error.message;
      stream.publish('path.changed', { previous: nativePolicy.path, selected: target, reason: notice });
      terminalStreams.set(id, stream);
      try { await closeRecord(record); } catch { throw error; }
      sessions.delete(id); await terminal(spec, notice);
      terminalStreams.set(id, stream); pathChanged(agent, target, notice); changed();
      return { runtimeSessionId: spec.runtimeSessionId };
    }
    recordDiagnostic('startup_failed', record, { error, diagnostics: failDiag });
    if (remoteNative(spec) && resume && nativePolicy.invalidateResume?.(error)) invalidateSession(id, spec.providerSessionId, agent);
    // Drop the active slot before closing so teardown's stopped event cannot clear saved restore state.
    if (sessions.get(id) === record) sessions.delete(id);
    await closeRecord(record).catch(() => {});
    const message = nativePolicy.startupMessage?.(error, spec);
    if (message) {
      const code = typeof error.code === 'string' ? error.code : nativePolicy.startupCode;
      stream.publish('error', { code, message, retryable: true, willRetry: false, stage: 'startup' });
      stream.publish('session.state', { state: 'failed', reason: message });
    } else flushFailures(record);
    // A bare code (rpc_timeout) is no reason for the owner.
    settleStart(spec, message ?? (/^[a-z][a-z0-9_.-]*$/i.test(error.message || '') ? '没有启动成功。' : error.message));
    throw message ? Object.assign(new Error(message), { code: error.code || nativePolicy.startupCode }) : error;
  }
  async function start(id, { agent, resume = false, launch = null, sessionId, restoring = false }) {
    if (busy.has(id)) throw new Error('会话正在启动。');
    busy.add(id);
    try {
      if (closing.has(id)) await closing.get(id).catch(() => {});
      const { native, nativePolicy } = nativeAdapterOf(agent);
      const config = settings.get(), resolved = resolveSpec(id, agent, resume, false, nativePolicy.launchOptions ? launch : null);
      const spec = { ...resolved, agent, runtimeSessionId: randomUUID(), ...(resume ? initialReplayPatch(resolved, nativePolicy) : {}) };
      if (resume && !spec.providerSessionId && launch?.providerSessionId) spec.providerSessionId = launch.providerSessionId;
      if (sessionId && spec.providerSessionId !== sessionId) {
        spec.providerSessionId = sessionId;
        if (nativePolicy.rememberModelOptions) Object.assign(spec, resolved.launchModelOptions);
      }
      if (resume && !spec.providerSessionId) {
        const latest = (await history(id, { agent }))?.[agent] || null;
        spec.providerSessionId = latest?.id || null;
        if (Number.isSafeInteger(latest?.at) && latest.at >= 0) spec.historyAt = latest.at;
        resolveSpec(id, agent, false, true);
        if (!spec.providerSessionId) {
          if (nativePolicy.missingResume && launch?.resume) throw new Error(nativePolicy.missingResume);
          resume = false;
        }
      }
      terminalStreams.delete(id);
      const previous = sessions.get(id);
      if (previous && !ended.has(previous.runtime.snapshot().state)) throw new Error('请先停止当前会话。');
      switches.forget(id);
      if (!restoring) { restoredPanes.delete(id); savePendingLeadSwitch(id, null); }
      if (previous) {
        sessions.delete(id);
        if (!previous.closeSettled) await closeRecord(previous);
      }
      if (nativePolicy.refresh) await nativePolicy.refresh(native);
      nativePolicy.claimTrial?.(native, spec, config);
      const decision = nativePolicy.select?.(native, spec, id, config, {}) ?? { path: nativePolicy.path, wire: null };
      if (!decision.path) throw new Error(decision.message || nativePolicy.unavailable);
      if (decision.path === 'terminal') {
        const stream = eventStream(spec);
        stream.publish('path.changed', { previous: null, selected: 'terminal', reason: decision.wire }); terminalStreams.set(id, stream);
        await terminal(spec, decision.wire); pathChanged(agent, 'terminal', decision.wire); changed();
        return { runtimeSessionId: spec.runtimeSessionId };
      }
      const lock = spec.providerSessionId ? `${agent}:${spec.providerSessionId}` : null;
      if (lock && occupied.has(lock)) throw new Error('该会话正在其他终端运行。');
      if (refreshHandoff) {
        await refreshHandoff(spec);
        resolveSpec(id, agent, false, true);
        if (lock && occupied.has(lock)) throw new Error('该会话正在其他终端运行。');
      }
      const record = makeRecord(spec); record.lock = lock;
      if (lock) occupied.add(lock);
      const runtime = record.runtime; sessions.set(id, record);
      let startup;
      try { startup = await runtime[resume ? 'resume' : 'start'](spec); }
      catch (error) { return await failStart(id, record, error, resume); }
      record.roomReady = true;
      record.roomProviderSessionId = startup?.providerSessionId;
      observeRoom(record);
      if (remoteNative(spec) && resume) rememberSession(record, startup?.providerSessionId);
      const reason = startup?.reason || decision.wire;
      record.stream.publish('path.changed', { previous: null, selected: wirePath(decision.path), reason });
      pathChanged(agent, decision.path, reason); settleStart(spec, null); changed(); return { runtimeSessionId: spec.runtimeSessionId };
    } finally { busy.delete(id); }
  }
  function localSessions() {
    return [...sessions.values()].filter(record => {
      const state = switches.state(record.spec.terminalId);
      return record.fallbackReason || state?.fromAgent && state.phase !== 'stable' || switches.recovering(record.spec.terminalId)
        || !ended.has(record.runtime.snapshot().state);
    })
      .map(record => ({ identity: record, record, path: record.nativePolicy.path,
        spec: { ...record.spec, providerSessionId: record.providerSessionId ?? record.spec.providerSessionId } }))
      .concat(terminalSessions().filter(session => !sessions.has(session.spec.terminalId)));
  }
  function carryHistory(source, target, inputs) {
    for (const event of source?.snapshot().events || []) {
      if (!['item.upsert', 'input.receipt', 'usage.updated', 'plan.updated', 'turn.diff'].includes(event.type)) continue;
      if (event.type === 'input.receipt') inputs?.set(event.payload.clientMessageId, event.payload.status);
      target.turn(event.turnId);
      target.publish(event.type, event.payload, { itemId: event.itemId, replay: true, occurredAtMs: event.occurredAtMs ?? event.receivedAtMs, silent: true });
    }
    target.turn(null);
  }
  function keepFallbackInput(draft, refused) {
    const returned = [refused.input, ...(refused.remaining || [])];
    if (!draft.text && !draft.images.length && !draft.undelivered.length && returned.length === 1 && !refused.input.images?.length) {
      draft.text = refused.input.text;
      return;
    }
    for (const input of returned) {
      if (!draft.undelivered.some(kept => kept.clientMessageId === input.clientMessageId)) draft.undelivered.push(input);
    }
  }
  // A cross-CLI start uses the pane's control binding with a fresh provider configuration and identity.
  function freshSwitchSpec(source, target, handoffFile) {
    const { owner, kind, projectId, terminalId, cwd, sessionId, sessionKey, controlCapability, bootstrapFile, skillSessionId, leadScope } = source;
    return { owner, kind, projectId, terminalId, cwd, sessionId, sessionKey, controlCapability, bootstrapFile, skillSessionId, leadScope,
      agent: target.agent, model: target.model ?? null, runtimeSessionId: randomUUID(), providerSessionId: null, handoffFile,
      takeover: { fromAgent: source.agent, fromModel: source.model } };
  }
  function addSwitchContext(spec) {
    const file = spec.handoffFile?.replace(/\\/g, '/');
    const note = file && !spec.context?.includes(file) ? `Before your first reply, read the lead handoff in ${file}.` : null;
    if (note) spec.context = [spec.context, note].filter(Boolean).join('\n\n');
  }
  function resumedSwitchSpec(session, original, previousStream) {
    const { record } = original;
    const providerSessionId = original.spec.providerSessionId ?? record?.providerSessionId
      ?? record?.runtime.snapshot().events.findLast(event => event.providerSessionId)?.providerSessionId ?? null;
    const hasHistory = original.spec.hasHistory || record?.hasHistory || [...(record?.inputs.values() || [])].some(status => ['delivered', 'consumed', 'unknown'].includes(status))
      || previousStream?.snapshot().events.some(event => event.type === 'item.upsert' && event.payload.content?.unsent !== true);
    if (!providerSessionId && hasHistory) throw new Error('missing_resume_identity');
    return { ...original.spec, sessionId: session.spec.sessionId, providerSessionId, runtimeSessionId: randomUUID(), allowFreshResume: !hasHistory,
      ...initialReplayPatch(original.spec, adapterOf(original.spec.agent)?.nativePolicy) };
  }
  async function prepareSwitch(session, selected, handoff, currentChange, restoring, transition) {
    const target = typeof selected === 'string' ? { agent: session.spec.agent, path: selected } : selected;
    const original = restoring || session, old = session.record;
    if (restoring?.retirement) await restoring.retirement;
    transition.signal?.throwIfAborted();
    if (!restoring && !transition.crossProvider) session.restoreFactory = old?.rollbackFactory || old?.runtime.checkpoint?.();
    const previousStream = transition.crossProvider ? null : old?.stream || terminalStreams.get(session.spec.terminalId);
    const spec = transition.crossProvider && !restoring ? freshSwitchSpec(session.spec, target, transition.handoffFile)
      : resumedSwitchSpec(session, original, previousStream);
    const stage = target.path === 'terminal' ? stageTerminal : stageNative;
    try {
      return await stage({ session, target, spec, handoff, currentChange, restoring, transition, previousStream });
    } catch (error) {
      throw transition.crossProvider ? switchStartupError(error, spec) : error;
    }
  }
  async function quotaTerminalNotice(old, spec, handoff, prepared) {
    const { native, nativePolicy } = nativeAdapterOf(spec.agent), id = spec.terminalId;
    const notices = nativePolicy.quotaSwitchNotices?.(native, spec, id, () => settings.get());
    if (!notices) return old?.fallbackReason || null;
    const refused = old?.runtime.fallbackInput?.();
    if (!refused || old.fallbackTaken) return notices[0];
    old.fallbackTaken = true;
    const draft = handoff.draft;
    let status = 'rejected';
    if (refused.safe && !draft.text && !draft.images.length && !draft.undelivered.length && !refused.input.images?.length) {
      try { status = (await prepared.send?.(refused.input))?.status || 'rejected'; }
      catch { status = 'unknown'; }
      if (status !== 'rejected') switches.input(id, spec.runtimeSessionId);
    }
    if (status === 'delivered') return notices[0];
    keepFallbackInput(draft, refused);
    return notices[1];
  }
  function keepCrossSwitchInput(old, handoff, transition) {
    if (!transition.crossProvider || transition.recovering) return;
    const refused = old?.runtime.fallbackInput?.();
    if (refused && !old.fallbackTaken) keepFallbackInput(handoff.draft, refused);
  }
  async function retireSource(old) {
    if (!old) return null;
    try { await closeRecord(old); return null; }
    catch { return '旧会话未能完全退出，已保留新会话。'; }
  }
  async function retireAfterSwitch(old, { crossProvider, recovering }, reason = null) {
    const retirement = retireSource(old);
    return crossProvider && !recovering ? { retirement } : { reason: (await retirement) || reason };
  }
  function terminalExitFor(session) {
    const host = session.identity;
    if (session.record || !host.terminal?.onExit || host.status === 'exited') return null;
    const { promise, resolve } = Promise.withResolvers();
    let listener;
    const dispose = () => listener?.dispose?.();
    listener = host.terminal.onExit(() => { dispose(); resolve(); });
    return { promise, dispose };
  }
  function captureRoom(session, transition) {
    if (!rooms || session.spec.owner !== 'gui' || !transition.crossProvider && !transition.newConversation) return null;
    const providerSessionId = session.record?.providerSessionId ?? session.spec.providerSessionId ?? session.record?.roomProviderSessionId ?? null;
    const spec = { ...session.spec, providerSessionId };
    const source = { ...session, spec }, at = now();
    let snapshot, sourceRoles;
    try {
      const loaded = !session.record && rooms.readingEntries(session.identity, spec) || [];
      const mapEntry = !session.record && roomNoticeSender ? entry => roomNoticeSender(spec, entry) : null;
      snapshot = transition.recovering ? null : captureRoomSnapshot(source, session.record?.stream, loaded, mapEntry);
      sourceRoles = roomRoles(spec, session.identity);
    } catch (error) { roomError(error); }
    return { source, at, snapshot, sourceRoles };
  }
  function commitRoom(captured, spec, transition, record, host) {
    if (!captured) return;
    const { source, at, snapshot, sourceRoles } = captured;
    try {
      const routing = record?.buffered.findLast(([event]) => !event.replay && event.type === 'routing.updated')?.[0];
      rooms.commit(source, spec, at, { snapshot, sourceRoles, targetRoles: roomRoles(spec, host), targetHost: host,
        targetModel: routing ? modelOf(routing) : null, recovering: transition.recovering,
        runIds: transition.roomRunIds?.(), newConversation: transition.newConversation });
    } catch (error) { roomError(error); }
  }
  async function stageTerminal({ session, target, spec, handoff, currentChange, transition, previousStream }) {
    if (!prepareTerminal) throw new Error('terminal_preparation_unavailable');
    const id = spec.terminalId, old = session.record;
    const prepared = await prepareTerminal(spec, handoff, currentChange, { ...transition, terminalReadyTimeoutMs: switchOptions.terminalReadyTimeoutMs });
    const failure = () => {
      const host = prepared.session.identity;
      return new Error(host?.status === 'exited' || host?.switchCliExited ? 'terminal_agent_exited' : 'resume_not_idle');
    };
    return { session: prepared.session, cancel: prepared.cancel, ready: prepared.ready, failure, async commit(handoff, commit) {
      commit.beforeCommit();
      if (commit.discardBackground) await old?.runtime.stopBackground?.();
      if (prepared.ready?.() === false) throw switchStartupError(failure(), spec);
      if (transition.crossProvider && !transition.recovering) session.restoreFactory = old?.rollbackFactory || old?.runtime.checkpoint?.();
      commit.beginCommit();
      const captured = captureRoom(session, commit);
      await prepared.commit(commit);
      commitRoom(captured, spec, commit, null, prepared.session.identity);
      sessions.delete(id);
      const stream = eventStream(spec);
      stream.provider(spec.providerSessionId); terminalStreams.set(id, stream);
      if (previousStream) carryHistory(previousStream, stream);
      keepCrossSwitchInput(old, handoff, transition);
      const reason = transition.crossProvider ? null : await quotaTerminalNotice(old, spec, handoff, prepared);
      stream.publish('session.state', { state: 'idle', reason: null });
      stream.publish('path.changed', { previous: wirePath(session.path), selected: target.path, reason });
      pathChanged(spec.agent, target.path, reason); changed();
      return retireAfterSwitch(old, commit, reason);
    } };
  }
  async function startStagedNative(record, transition) {
    const { runtime, spec, nativePolicy } = record, { signal, crossProvider } = transition;
    const initialized = await runtime[spec.providerSessionId ? 'resume' : 'start'](spec);
    signal?.throwIfAborted();
    if (initialized?.providerSessionId) spec.providerSessionId = initialized.providerSessionId;
    if (nativePolicy.prepareResume) {
      const prepared = await nativePolicy.prepareResume(runtime, { allowFresh: spec.allowFreshResume === true, silent: spec.owner !== 'dispatch' });
      if (prepared && Object.hasOwn(prepared, 'providerSessionId')) spec.providerSessionId = prepared.providerSessionId;
      record.preparedResume = true;
    }
    if (crossProvider) await nativePolicy.checkSwitchReady?.(runtime);
    const failure = nativeStageFailure(record);
    if (failure) throw failure;
  }
  function flushBuffered(record) {
    const pending = record.buffered;
    record.buffered = [];
    if (!record.preparedResume) {
      for (const [event, memoryOnly] of pending) forward(record, event, memoryOnly);
      return;
    }
    const seen = new Set(pending.filter(([, memoryOnly]) => !memoryOnly).map(([event]) => event.sequence));
    const archived = (record.runtime.snapshot().events || [])
      .filter(event => !seen.has(event.sequence) && ['item.upsert', 'context.compacted', 'item.dropped'].includes(event.type));
    const live = pending.filter(([, memoryOnly]) => !memoryOnly).map(([event]) => event);
    for (const event of [...live, ...archived].sort((a, b) => a.sequence - b.sequence)) forward(record, event, false);
    for (const [event, memoryOnly] of pending) if (memoryOnly) forward(record, event, true);
  }
  function nativeStageFailure(record) {
    const { state, reason } = record.runtime.snapshot();
    if (state === 'idle') return null;
    if (state === 'disconnected' || state === 'stopped') return new Error('switch_target_exited');
    return new Error(state === 'failed' && typeof reason === 'string' ? reason : 'resume_not_idle');
  }
  async function stageNative({ session, target, spec, restoring, transition, previousStream }) {
    const { crossProvider, signal } = transition, id = spec.terminalId;
    const finishPreparation = restoring ? null : prepareConversation(spec, transition);
    if (crossProvider && !restoring) addSwitchContext(spec);
    let record, closing;
    const lost = crossProvider ? Promise.withResolvers() : null;
    const cancel = () => closing ||= Promise.resolve().then(() => record && closeRecord(record)).finally(() => finishPreparation?.(false));
    const start = async () => {
      if (!crossProvider && refreshHandoff) await refreshHandoff(spec);
      signal?.throwIfAborted();
      if (crossProvider) spec.switchStaged = true;
      record = makeRecord(spec, true, restoring?.restoreFactory, state => {
        if (state === 'disconnected') lost?.reject(new Error('switch_target_exited'));
        transition.onStageLost?.();
      });
      await startStagedNative(record, transition);
    };
    try {
      const timeout = switchOptions.nativeReadyTimeoutMs ?? 35000 * Math.max(1, Number(process.env.AGENTRIX_TEST_TIMEOUT_SCALE) || 1);
      // Cross-CLI launch has its own overall deadline. Existing same-provider resume keeps its provider's deadline.
      if (crossProvider) await withinDeadline(() => Promise.race([start(), lost.promise]), timeout, 'native_ready_timeout', signal);
      else await start();
    } catch (error) { await cancel().catch(() => {}); throw error; }
    const ready = () => record.runtime.snapshot().state === 'idle';
    const failure = () => switchStartupError(nativeStageFailure(record) || new Error('resume_not_idle'), spec);
    return { session: { identity: record, record, spec, path: target.path }, cancel, ready, failure, async commit(handoff, commit) {
      const old = session.record;
      commit.beforeCommit();
      if (commit.discardBackground) await old?.runtime.stopBackground?.();
      if (!ready()) throw failure();
      if (crossProvider && !restoring) session.restoreFactory = old?.rollbackFactory || old?.runtime.checkpoint?.();
      commit.beginCommit();
      const captured = captureRoom(session, commit);
      const terminalExit = crossProvider && !restoring ? terminalExitFor(session) : null;
      try { await activateNative(spec, handoff, commit); }
      catch (error) { terminalExit?.dispose(); throw error; }
      saveSession(id, { agent: spec.agent, providerSessionId: spec.providerSessionId, cwd: spec.cwd, ...(crossProvider && { interrupted: false }) });
      record.persisted = !!spec.providerSessionId;
      sessions.set(id, record); terminalStreams.delete(id);
      commitRoom(captured, spec, commit, record);
      finishPreparation?.(true);
      if (spec.providerSessionId) { record.lock = `${spec.agent}:${spec.providerSessionId}`; occupied.add(record.lock); }
      record.handoff = handoff;
      record.staged = false;
      record.roomReady = true;
      keepCrossSwitchInput(old, handoff, transition);
      if (previousStream) carryHistory(previousStream, record.stream, record.inputs);
      flushBuffered(record);
      observeRoom(record);
      record.runtime.bindHost?.();
      delete spec.switchStaged;
      record.stream.publish('path.changed', { previous: wirePath(session.path), selected: wirePath(target.path), reason: null });
      pathChanged(spec.agent, target.path, null); changed();
      return terminalExit ? { terminalExit: terminalExit.promise } : retireAfterSwitch(old, commit);
    } };
  }
  function leadTarget(session) {
    return chooseSwitchTarget?.(session, nextAgent => {
      const next = nativeAdapterOf(nextAgent);
      return next?.native ? selection({ ...session.spec, agent: nextAgent, apiTrial: null }) : { path: next?.nativePolicy.path };
    });
  }
  function chooseTarget(session) {
    const { agent } = session.spec, adapter = nativeAdapterOf(agent);
    if (!adapter || session.path === 'terminal' && adapter.terminal.redirect) return null;
    const target = leadTarget(session);
    if (!target?.agent || target.agent === agent) leadCandidates.delete(session.identity);
    const restored = switches.state(session.spec.terminalId)?.outcome === 'restored';
    if (target && (!target.agent || target.agent === agent || restored || leadCandidates.has(session.identity))) return target;
    if (session.record?.fallbackReason) return { path: 'terminal', reason: session.record.fallbackReason };
    return adapter.native && adapter.nativePolicy.select ? selection(session.spec) : null;
  }
  function switchActivity(session, target) {
    const { record } = session;
    if (!record) return observeTerminal(session);
    const background = record.runtime.activity?.() || { known: true, count: 0 };
    if (record.fallbackReason && session.spec.agent === target.agent) return { state: 'idle', background: { known: true, count: 0 } };
    const snapshot = record.runtime.snapshot();
    return { state: snapshot.state, background, providerSessionId: record.providerSessionId, confirmedInputAt: record.confirmedInputAt,
      pending: !!snapshot.requests?.length || !!record.ownerSends || [...record.inputs.values()].includes('queued') };
  }
  async function inspectTarget(session, target, signal) {
    const adapter = nativeAdapterOf(target.agent);
    const available = target.path === 'terminal' ? prepareTerminal && adapter?.terminal && !adapter.terminal.redirect
      : adapter?.native?.create && adapter.nativePolicy.path === target.path;
    if (!available) throw switchStartupError(new Error('switch_target_unavailable'), target);
    try { await checkSwitchTarget?.(session, target, signal); }
    catch (error) { throw switchStartupError(error, target); }
    if (target.path === 'api' && selection({ ...session.spec, agent: target.agent, apiTrial: null }).path !== 'api') {
      throw switchStartupError(new Error('api_unavailable'), target);
    }
  }
  const switches = createSwitches({
    ...switchOptions,
    list: localSessions, choose: chooseTarget, observe: switchActivity, checkTarget: inspectTarget,
    prepareHandoff, reserveLeadHandoff,
    savePendingLeadSwitch,
    publish: (session, state) => {
      let stream = session.record?.stream || terminalStreams.get(session.spec.terminalId);
      if (!stream || stream.runtimeSessionId !== session.spec.runtimeSessionId) { stream = eventStream(session.spec); terminalStreams.set(session.spec.terminalId, stream); }
      stream.publish('switch.updated', state);
      if (state.outcome === 'failed' && session.record?.quotaCompletion) {
        const event = session.record.quotaCompletion; session.record.quotaCompletion = null;
        stream.publish(event.type, event.payload);
      }
      if (state.phase === 'stable') return settleLeadSwitch?.(session.spec.terminalId, state);
    },
    async retire(session, reason) {
      const message = reason === '原会话恢复失败，草稿已保留，请重新启动会话。' ? reason : 'API 路径已不可用，会话已停止；未发送的内容已保留。';
      if (session.record) {
        session.record.retiring = true;
        await closeRecord(session.record);
        session.record.stream.publish('session.state', { state: 'stopped', reason: message });
      } else retireTerminal(session, message);
      return { reason: message };
    },
    prepare: prepareSwitch,
  });
  let reconcileQueued = null, retryRequested = false;
  const reroutedProjects = new Set();
  // One pass per burst of requests. The promise is the settle point: it resolves once the pass has run and every change it
  // started has settled, so a caller awaits it instead of counting event-loop turns.
  function reconcile(retryFailed = false) {
    retryRequested ||= retryFailed;
    return reconcileQueued ||= Promise.resolve().then(() => {
      reconcileQueued = null;
      const retry = retryRequested, projects = new Set(reroutedProjects);
      retryRequested = false; reroutedProjects.clear();
      switches.reconcile((session, target) => session.spec.agent === target.agent ? retry : projects.has(session.spec.projectId));
      return switches.settled();
    });
  }
  function reconcileLead(projectId, terminals = new Set()) {
    for (const session of localSessions()) {
      if (session.spec.projectId === projectId && session.spec.kind !== 'ssh' && terminals.has(session.spec.terminalId)) leadCandidates.add(session.identity);
    }
    reroutedProjects.add(projectId);
    return reconcile();
  }
  function markRestoredLead(id) {
    const pending = restoredPanes.get(id);
    const session = localSessions().find(candidate => candidate.spec.terminalId === id && candidate.spec.kind !== 'ssh');
    if (!session || pending.threadId && !session.spec.providerSessionId) return;
    restoredPanes.delete(id);
    if (session.spec.agent !== pending.fromAgent || pending.threadId && session.spec.providerSessionId !== pending.threadId
      || leadTarget(session)?.agent !== pending.toAgent) {
      savePendingLeadSwitch(id, null); return;
    }
    leadCandidates.add(session.identity);
    return reconcile();
  }
  const unsubscribeAvailability = api.onAvailabilityChange?.(() => reconcile());
  return { start,
    history,
    async openPrevious(id, changeId) {
      const unavailable = () => new Error('这次切换的原对话已无法打开。');
      const past = switches.previousHistory(id, changeId);
      if (closed || !past || !reopenHistory) throw unavailable();
      if (past.pane && localSessions().some(session => session.spec.terminalId === past.pane)) return past.pane;
      past.opening ||= (async () => {
        if (await past.exit || closed || switches.previousHistory(id, changeId) !== past) throw unavailable();
        const { spec } = past;
        past.pane = await reopenHistory(start, spec, { agent: spec.agent, providerSessionId: spec.providerSessionId });
        return past.pane;
      })().finally(() => { past.opening = null; });
      return past.opening;
    },
    async continueInterrupted(id, runtimeSessionId, beforeSend) {
      const record = current(id, runtimeSessionId), revision = record.turnRevision;
      if (!record.nativePolicy.canContinueInterrupted || record.continued || record.ownerInput || record.ownerStopped || !record.runtime.canContinueInterrupted) return;
      const unfinished = await record.runtime.canContinueInterrupted();
      if (current(id, runtimeSessionId) !== record || record.turnRevision !== revision || record.continued || record.ownerInput || record.ownerStopped || !unfinished) return;
      record.continued = true;
      beforeSend();
      const message = { clientMessageId: randomUUID(), text: '继续', images: [] };
      rememberRuntimeInput(record.spec, message, 'system');
      (record.automaticInputs ||= new Set()).add(message.clientMessageId);
      rememberInternal(record, message);
      let receipt;
      try { receipt = await record.runtime.send({ ...message, internal: true }); }
      catch (error) { clearPendingInternal(record, message.clientMessageId); throw error; }
      if (!['queued', 'delivered', 'consumed'].includes(receipt.status)) {
        clearPendingInternal(record, message.clientMessageId);
        throw new Error('恢复后的继续消息未确认投递，请查看会话状态。');
      }
      return receipt;
    },
    async runOptions(id, runtimeSessionId, patch) {
      const record = current(id, runtimeSessionId);
      if (!record.runtime.runOptions) throw new Error('此会话不支持运行选项。');
      if (routingPatch(patch)) throw routingOwned();
      const permissions = support(adapterOf(record.spec.agent).manifest, 'permissionChoice').ok;
      if (!permissions && patch.permissions !== undefined) throw new Error('此会话不支持切换权限。');
      const result = await record.runtime.runOptions(patch);
      current(id, runtimeSessionId);
      if (permissions && result.permissions !== undefined) record.spec.permissions = result.permissions;
      return result;
    },
    async applyRouting(id, seat) {
      const record = sessions.get(id);
      if (!record?.runtime.applyRouting || ended.has(record.runtime.snapshot().state)) return null;
      const { model = null, effort = null, fast = false } = seat;
      const update = Promise.resolve(record.routing).catch(() => {}).then(async () => {
        if (sessions.get(id) !== record || record.releasing || ended.has(record.runtime.snapshot().state)) return null;
        if (record.spec.model === model && record.spec.effort === effort && (record.spec.fast === true) === fast) return null;
        const result = await record.runtime.applyRouting({ model, effort, fast });
        Object.assign(record.spec, { model, effort, fast });
        return result;
      });
      record.routing = update;
      return update;
    },
    async shell(id, runtimeSessionId, clientMessageId, command) {
      const record = current(id, runtimeSessionId);
      if (!record.runtime.shell) throw new Error('此会话不支持运行命令。');
      if (record.nativePolicy.trackShellInput) {
        requireStarted(record);
        if (switches.state(id)?.phase && switches.state(id).phase !== 'stable') throw new Error('会话正在切换，请稍后重试。');
        record.ownerInput = true; record.ownerStopped = false; switches.input(id, runtimeSessionId);
      }
      const result = await record.runtime.shell(clientMessageId, command);
      current(id, runtimeSessionId); return result;
    },
    async newConversation(id, runtimeSessionId) {
      const previous = current(id, runtimeSessionId);
      const phase = switches.state(id)?.phase;
      if (busy.has(id) || phase && phase !== 'stable'
        || previous.runtime.snapshot().state !== 'idle' || previous.runtime.activity?.().count > 0) {
        throw new Error('请等待当前任务结束后再开始新对话。');
      }
      busy.add(id);
      let next, finishPreparation;
      try {
        const spec = { ...previous.spec, runtimeSessionId: randomUUID(), providerSessionId: null, threadId: null, leadScope: randomUUID(),
          handoffFile: undefined, takeover: undefined };
        const { newConversationIdentity, path } = previous.nativePolicy;
        finishPreparation = prepareConversation(spec, { newConversation: true });
        if (refreshHandoff) await refreshHandoff(spec);
        next = makeRecord(spec, true);
        const started = await next.runtime.start();
        if (newConversationIdentity) spec.providerSessionId = newConversationIdentity(started);
        current(id, runtimeSessionId);
        const transition = { newConversation: true };
        const captured = captureRoom({ spec: previous.spec, record: previous }, transition);
        await activateNative(spec, null, { newConversation: true });
        sessions.set(id, next); switches.forget(id);
        onOwnerReply?.(id, { projectId: previous.spec.projectId, runtimeSessionId: previous.spec.runtimeSessionId, forget: true });
        commitRoom(captured, spec, transition, next);
        if (!remoteNative(spec) || next.nativePolicy.rememberModelOptions) {
          saveSession(id, { agent: spec.agent, providerSessionId: newConversationIdentity ? spec.providerSessionId : null });
          next.persisted = !!newConversationIdentity;
        }
        next.staged = false;
        next.roomReady = true;
        for (const [event, memoryOnly] of next.buffered) forward(next, event, memoryOnly);
        observeRoom(next);
        next.runtime.bindHost?.();
        next.buffered = [];
        const selected = wirePath(path);
        next.stream.publish('path.changed', { previous: selected, selected, reason: null });
        if (previous.lock) occupied.delete(previous.lock);
        // The new binding is committed. A cleanup error must not tell the renderer
        // that its still-active old binding survived the transition.
        try { await previous.runtime.close(); } catch { }
        return { runtimeSessionId: spec.runtimeSessionId };
      } catch (error) {
        if (next && sessions.get(id) !== next) await closeRecord(next).catch(() => {});
        throw error;
      }
      finally { finishPreparation?.(!!next && sessions.get(id) === next); busy.delete(id); }
    },
    async commands(id, runtimeSessionId) {
      const record = current(id, runtimeSessionId);
      const fallback = record.nativePolicy.fileCommands ? await readCommands(record.spec) : [];
      const commands = await record.runtime.commands?.(fallback) || [];
      if (current(id, runtimeSessionId) !== record) throw new Error('会话已变化，请刷新后重试。');
      return commands;
    },
    async send(id, runtimeSessionId, message, source = 'unknown') {
      const record = current(id, runtimeSessionId), { nativePolicy } = record;
      if (record.spec.owner !== 'dispatch' && routingText(message.text)) throw routingOwned();
      requireStarted(record);
      // A read-only popup query is not the owner's message: it keeps their stop and input flags, leaves no item in the conversation and, mid-switch, says so
      // instead of leaving an unsent bubble behind.
      const observation = nativePolicy.observationCommands.includes(message.text.trim()) && record.spec.owner !== 'dispatch';
      const switchState = switches.state(id), phase = switchState?.phase;
      const automatic = source === 'system';
      if (!observation && !automatic) record.ownerInput = true;
      if (record.inputs.has(message.clientMessageId)) return { status: record.inputs.get(message.clientMessageId) };
      const waitingLead = switchState?.fromAgent && ['waiting-turn', 'awaiting-choice', 'waiting-background'].includes(phase);
      const ownerMessage = source === 'owner' && !observation;
      if (phase && phase !== 'stable' && !(ownerMessage && waitingLead)) {
        if (observation) throw new Error('会话正在切换，请稍后重试。');
        if (automatic) return { status: 'rejected', reason: 'switch_in_progress' };
        return unsent(record, message, 'switch_in_progress');
      }
      if (nativePolicy.select) {
        const selected = selection(record.spec, true);
        if (selected.path !== nativePolicy.path) {
          reconcile();
          if (observation) throw new Error(nativePolicy.observationUnavailable);
          return unsent(record, message, selected.reason || 'api_unavailable');
        }
      }
      if (automatic) { (record.automaticInputs ||= new Set()).add(message.clientMessageId); rememberInternal(record, message); }
      else if (!observation) { switches.input(id, runtimeSessionId); record.ownerStopped = false; }
      if (ownerMessage) record.ownerSends = (record.ownerSends || 0) + 1;
      try {
        if (rooms && ownerMessage) rememberRoomInput(record, message);
        if (!observation) rememberRuntimeInput(record.spec, message, source);
        const note = ownerMessage && !/^\s*[!/]/.test(message.text) ? claimRoomNote(record.spec.projectId, id) : undefined;
        const sent = automatic ? { ...message, internal: true } : note ? { ...message, roomNote: note.text } : message;
        const receipt = await record.runtime.send(sent);
        if (receipt.status === 'rejected') {
          note?.restore();
          if (automatic) clearPendingInternal(record, message.clientMessageId);
        }
        if (ownerMessage && ['queued', 'delivered', 'consumed'].includes(receipt.status)) {
          onOwnerReply?.(id, { projectId: record.spec.projectId, runtimeSessionId });
        }
        if (ownerMessage && ['delivered', 'consumed'].includes(receipt.status)) {
          record.confirmedInputAt = Math.max(now(), (record.confirmedInputAt || 0) + 1);
        }
        return !automatic && receipt.status === 'rejected' && !record.inputs.has(message.clientMessageId)
          ? unsent(record, message, receipt.reason || 'input_rejected') : receipt;
      }
      catch (error) {
        if (automatic) clearPendingInternal(record, message.clientMessageId);
        if (nativePolicy.fallback?.(error, settings.get()) !== 'terminal') {
          flushFailures(record); throw error;
        }
        record.fallbackReason = error.message;
        reconcile(); return unsent(record, message, 'path_changed');
      } finally {
        if (ownerMessage) { record.ownerSends--; switches.observe(id); }
      }
    },
    interrupt(id, runtimeSessionId) {
      const record = current(id, runtimeSessionId);
      record.ownerStopped = true;
      if (record.nativePolicy.canContinueInterrupted) saveInterrupted(id, false);
      return record.runtime.interrupt();
    },
    answer(id, runtimeSessionId, requestId, answer) {
      if (answer.switch || answer.handoff) {
        resolveSpec(id, sessions.get(id)?.spec.agent || defaultNativeAgent, false, true);
        if (answer.handoff) {
          const inputs = sessions.get(id)?.inputs;
          answer = { handoff: { ...answer.handoff, draft: { ...answer.handoff.draft,
            undelivered: answer.handoff.draft.undelivered.filter(input => !['delivered', 'consumed', 'unknown'].includes(inputs?.get(input.clientMessageId))) } } };
        }
        return switches.answer(id, runtimeSessionId, answer);
      }
      return current(id, runtimeSessionId).runtime.answer(requestId, answer);
    },
    async stop(id, runtimeSessionId) {
      const record = current(id, runtimeSessionId);
      switches.forget(id);
      const pending = reconnecting.get(id);
      if (pending) {
        reconnecting.delete(id);
        await pending.cancel();
        record.reconnecting = false;
        record.stream.publish('session.state', { state: 'stopped', reason: null });
        return;
      }
      await closeRecord(record);
    },
    tokenRate(id, runtimeSessionId) { return current(id, runtimeSessionId).runtime.tokenRate?.() || null; },
    snapshot(id) {
      const record = sessions.get(id);
      if (!record) {
        const snapshot = terminalStreams.get(id)?.snapshot({ tailVisible: TAIL_VISIBLE, tailRaw: TAIL_RAW }) || null;
        if (snapshot) { snapshot.switchState = switches.state(id); snapshot.handoff = switches.handoff(id); }
        if (snapshot) resolveSpec(id, snapshot.events[0]?.provider || defaultNativeAgent, false, true);
        return snapshot;
      }
      current(id, record.spec.runtimeSessionId);
      const snap = record.stream.snapshot({ tailVisible: TAIL_VISIBLE, tailRaw: TAIL_RAW });
      if (!snap.hasEarlier) {
        const extCursor = providerHistoryCursor(record);
        if (extCursor) { snap.hasEarlier = true; snap.historyCursor = registerExternalCursor(record, extCursor); }
      }
      return { ...snap, switchState: switches.state(id), handoff: switches.handoff(id) || record.handoff };
    },
    async historyPage(id, runtimeSessionId, request) {
      if (!validHistoryPageRequest(request)) throw new Error('无效的原生会话请求。');
      const record = current(id, runtimeSessionId);
      const { cursor, limit = 20 } = request;
      if (cursor.startsWith('mem:')) {
        const page = record.stream.historyPage({ cursor, limit });
        if (!page.hasEarlier) {
          const extCursor = providerHistoryCursor(record);
          if (extCursor) { page.hasEarlier = true; page.historyCursor = registerExternalCursor(record, extCursor); }
        }
        return page;
      }
      if (!cursor.startsWith('ext:')) throw new Error('无效的历史游标。');
      const providerCursor = record.historyCursors?.get(cursor);
      if (!providerCursor || typeof record.runtime?.loadOlderHistory !== 'function') throw new Error('无效的历史游标。');
      const loaded = await record.runtime.loadOlderHistory({ cursor: providerCursor, limit });
      if (current(id, runtimeSessionId) !== record || record.releasing) throw new Error('会话已变化，请刷新后重试。');
      const providerId = record.providerSessionId ?? record.spec.providerSessionId ?? null;
      const events = [];
      for (const item of Array.isArray(loaded?.events) ? loaded.events : []) {
        let event = record.stream.historyEvent(item.type, item.payload, {
          itemId: item.itemId ?? null, turnId: item.turnId ?? null, providerSessionId: providerId, occurredAtMs: item.occurredAtMs ?? null,
        });
        event = settleHistoryEvent(markOwnerMentionItem(markInternalItem(record, event)));
        if (validEvent(event)) events.push(event);
      }
      const nextToken = registerExternalCursor(record, loaded?.nextCursor);
      return { runtimeSessionId, events, historyCursor: nextToken, hasEarlier: !!nextToken };
    },
    usage({ cli = {}, limits = {} } = {}, projectId) {
      const config = settings.get(), snapshot = structuredClone(agents);
      for (const { manifest: { id: agent } } of adapters()) {
        const { native, nativePolicy } = nativeAdapterOf(agent);
        if (projectId) {
          snapshot[agent].limits = structuredClone(projectLimits.get(projectId)?.[agent] || null);
          const running = localSessions().findLast(session => session.spec.projectId === projectId && session.spec.agent === agent);
          snapshot[agent].path = running?.path || null;
          snapshot[agent].reason = running?.record?.stream.snapshot().events.findLast(event => event.type === 'path.changed')?.payload.reason || null;
        }
        snapshot[agent].next = nextPath(agent, config, nativePolicy.usageFacts?.(native, projectId), cli[agent]);
        snapshot[agent].limits ||= structuredClone(limits[agent] || null);
        if (snapshot[agent].limits?.billingRoute === limits[agent]?.billingRoute &&
          Number.isFinite(limits[agent]?.observedAtMs) && limits[agent].observedAtMs > (snapshot[agent].limits.observedAtMs ?? -Infinity)) {
          snapshot[agent].limits = structuredClone(retainLimits(snapshot[agent].limits, limits[agent]));
        }
      }
      return { ...api.usage.summary(), agents: snapshot, switches: { waiting: switches.waiting() } };
    },
    keyClear() {
      // Retain an in-memory rollback capability before deleting the saved key, even for a lazy idle query.
      for (const record of sessions.values()) if (record.nativePolicy.checkpointOnKeyClear) { try { record.rollbackFactory ||= record.runtime.checkpoint?.(); } catch {} }
      const result = api.credentials.clear();
      for (const record of sessions.values()) record.runtime.policyChanged?.();
      reconcile(true); return result;
    },
    keySave(key) { const result = api.credentials.save(key); for (const record of sessions.values()) record.rollbackFactory = null; reconcile(true); return result; },
    // The same settle point without asking for a pass: whatever was already requested has run and every change has settled.
    settled: () => Promise.resolve(reconcileQueued)
      .then(() => Promise.allSettled([...reconnecting.values()].map(entry => entry.task)))
      .then(() => switches.settled()),
    reconcile, reconcileLead, awaitingLeadInput: switches.awaitingLeadInput,
    reconcileRestored(id, pending, threadId) { restoredPanes.set(id, { ...pending, threadId }); return markRestoredLead(id); },
    observe(id) {
      if (restoredPanes.has(id)) markRestoredLead(id);
      if (rooms && !sessions.has(id)) {
        try {
          const session = roomTerminal(id);
          if (session) rooms.observe(session.spec, session.identity.activitySince, { host: session.identity, roles: roomRoles(session.spec, session.identity) });
        } catch (error) { roomError(error); }
      }
      switches.observe(id);
    },
    observeTerminalBackground: switches.observeTerminalBackground,
    input: (id, runtimeSessionId) => switches.input(id, runtimeSessionId, true),
    failed: (id, runtimeSessionId) => switches.failed(id, runtimeSessionId),
    switchState: id => switches.state(id),
    async forget(id) {
      restoredPanes.delete(id);
      const reads = [];
      for (const [key, pending] of historyReads) if (pending.terminalId === id) {
        pending.abort.abort(); historyReads.delete(key); reads.push(pending.task);
      }
      const pendingReconnect = reconnecting.get(id);
      if (pendingReconnect) reconnecting.delete(id);
      const switchCleanup = switches.forget(id);
      const record = sessions.get(id); sessions.delete(id); terminalStreams.delete(id);
      const prior = closing.get(id);
      const task = (async () => {
        try {
          await Promise.allSettled([prior, switchCleanup, pendingReconnect?.cancel(), pendingReconnect?.task]);
          if (record) await closeRecord(record);
        } finally {
          await Promise.allSettled(reads);
          if (closing.get(id) === task) closing.delete(id);
        }
      })();
      closing.set(id, task);
      return task;
    },
    forgetProject(projectId) {
      projectLimits.delete(projectId);
    },
    async close() {
      closed = true; unsubscribeAvailability?.();
      const reads = [...historyReads.values()]; for (const entry of reads) entry.abort.abort();
      const pendingReconnects = [...reconnecting.values()]; reconnecting.clear();
      await Promise.allSettled(pendingReconnects.map(entry => entry.cancel()));
      await switches.close();
      await Promise.allSettled([...sessions.values()].map(record => record.runtime.close())
        .concat([...closing.values()], reads.map(entry => entry.task), pendingReconnects.map(entry => entry.task)));
      sessions.clear(); terminalStreams.clear(); closing.clear(); occupied.clear(); projectLimits.clear();
    },
    providerSessionId: id => {
      const record = sessions.get(id);
      return record?.providerSessionId ?? record?.spec?.providerSessionId ?? record?.roomProviderSessionId ?? null;
    },
    has: id => sessions.has(id),
  };
}
module.exports = { createRouter };
