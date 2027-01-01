const paths = require('node:path');
const { inputFields, inputLookup, inputReceiptId, internalFields, internalKind, mergeInputReceipt, transcriptSource } = require('./memory-input.cjs');
const { PICTURE_ONLY } = require('../../prompt-queue.cjs');
const { deliveryTitle } = require('../../delivery-summary.mjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { positionOf } = require('../../shared/positions.mjs');

// A terminal is the owner's own shell: every CLI typed there runs as it would in any other terminal, untracked.
function onEvent(deps, event, remote) {
  const s = deps.sessions.get(event.projectId);
  if (!s) return;
  const project = deps.store.projects.find(p => p.id === s.projectId);
  if (!project) return;
  if (remote && remote !== (s.remoteConnection || s.terminal)) return;
  if (event.version === 1 && deps.acceptDispatchEvent(s, project, event, remote && (ack => remote.ackDispatch(ack)))) return;
  if (event.sessionKey !== s.sessionKey) return;
  if (deps.acceptDispatchEvent(s, project, event)) return;
  if (!deps.acceptShellEvent(s, event)) return;
  // The one request an SSH terminal makes: the owner typed `agentrix` there.
  if (event.type === 'open-view') { if (remote) deps.openSshView?.(s); return; }
  if (event.type !== 'shell-ready' && event.type !== 'shell-prompt') return;
  // An SSH pane that holds a conversation keeps the conversation's folder, wherever its terminal goes meanwhile.
  resetShellState(deps, s, event, !!remote && !!deps.store.findTerminal(s.terminalId)?.record.restore?.threadId);
  deps.broadcast();
  if (event.type !== 'shell-prompt') return;
  deps.refreshBranch?.(project);
  deps.syncProjectCommits?.(project, event.cwd || project.path);
}

function resetShellState(deps, s, event, keepFolder = false) {
  s.ready = event.type === 'shell-prompt';
  if (s.ready) s.promptSeen = true;
  // A line the owner began before this report (typed ahead of the prompt) is still being typed: the shell is not idle yet.
  s.inputDirty = s.lineOpen === true;
  s.status = 'shell';
  s.codexAvailable = event.codexAvailable === true;
  if (typeof event.codexHome === 'string') s.codexHome = event.codexHome;
  if (!deps.quitting && !keepFolder && typeof event.cwd === 'string') deps.store.setRestore(s.terminalId, { cwd: event.cwd });
}

const MAX_NATIVE_MESSAGES = 512;
const WIRE_PREVIEW = { 'claude-sdk': 65536, 'codex-app-server': 262144, 'agy-acp': 262144 };
const NATIVE_INPUT_PROOF = {
  'claude-sdk': { consumed: true, timedEcho: true, replayId: 'item', replayWithoutTurn: true },
  'codex-app-server': { completedItem: true, replayId: 'client' },
  'agy-acp': { consumed: true },
};
const nativeInputChannel = spec => `${spec.agent}-native`;

function nativeInputEntry(spec, session, input, id, turnId) {
  return { id, ...inputFields(input.source), provenance: input.source === 'owner' ? 'ipc_send' :
    input.source === 'unknown' ? 'transcript_backfill' : 'native_event', speaker_agent: spec.agent,
    provider_session_id: session, turn_id: turnId, body: input.text, occurred_at: input.at,
    metadata: { imageCount: input.imageCount || 0, terminalId: spec.terminalId, ...internalFields(input.internal) } };
}

function matchingNativeInput(state, event) {
  const { clientMessageId, text } = event.payload.content;
  const byId = state.inputs.get(clientMessageId || event.itemId);
  if (byId && (byId.text === text || text.length === WIRE_PREVIEW[event.transport] && byId.text.startsWith(text))) return byId;
  if (clientMessageId || !event.turnId) return null;
  const matched = [...state.inputs.values()].filter(input => !input.finalized && input.turnId === event.turnId && input.text === text);
  return matched.length === 1 ? matched[0] : null;
}

function rememberNativeInput(state, message, source, at) {
  const { inputs } = state;
  if (inputs.has(message.clientMessageId)) return;
  // Agentrix sends a system input itself: a role or CI notice, or the restore continuation.
  const internal = source === 'system' && (message.text.trim() === '继续' ? 'auto_continue' : internalKind(null, message.text, 'role'));
  inputs.set(message.clientMessageId, { id: message.clientMessageId, text: message.text, source: source || 'unknown',
    imageCount: message.images?.length || 0, at, internal });
  if (inputs.size > MAX_NATIVE_MESSAGES) inputs.delete(inputs.keys().next().value);
}

function fileOf(spec, change) {
  if (typeof change.path !== 'string' || !change.path || change.path.includes('\0')) return null;
  const path = spec.kind === 'ssh' ? paths.posix : paths;
  const relative = path.relative(spec.cwd, path.resolve(spec.cwd, change.path));
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return null;
  const kind = change.kind?.type || change.kind;
  const op = { add: 'A', delete: 'D', edit: 'M', update: 'M' }[kind] || 'U';
  return { file_path: relative.split(path.sep).join('/'), op, lines_added: null, lines_deleted: null };
}

// Whether an item may have changed files that no file-change item names: a command or a tool, but for those that only read and Agentrix's own.
const ONLY_READS = /^(?:Read|Glob|Grep|ToolSearch|TodoWrite)$/;
const mayChangeFiles = ({ kind, content = {} }) => kind === 'command' || kind === 'tool' && !ONLY_READS.test(content.name) && !/^(?:mcp__)?agentrix/.test(content.server ?? content.name);

function rememberNativeItem(turn, event, spec) {
  const { type, payload, itemId } = event, content = payload.content || {};
  if (type === 'reply.capture') {
    if (payload.discarded) { turn.replies.delete(itemId); return; }
    if (typeof itemId !== 'string' || typeof payload.text !== 'string') return;
    const previous = turn.replies.get(itemId);
    if (payload.alternate && previous?.captured) {
      if (previous.final !== payload.text && !previous.alternates?.has(payload.text)) {
        (previous.alternates ||= new Set()).add(payload.text);
        turn.replies.set(Symbol(), { final: payload.text, parts: [], captured: true });
      }
      return;
    }
    const item = previous?.captured ? previous : { parts: [], captured: true };
    if (payload.final || payload.alternate) { item.final = payload.text; item.parts = []; }
    else if (item.final === undefined) item.parts.push(payload.text);
    turn.replies.set(itemId, item);
    return;
  }
  if (type === 'item.dropped') turn.possiblyIncomplete = true;
  if (type === 'item.delta' && payload.channel === 'text') {
    const item = turn.replies.get(itemId) || { parts: [] };
    if (!item.captured) { item.parts.push(payload.text); turn.replies.set(itemId, item); }
  }
  if (type !== 'item.upsert') return;
  turn.acted ||= mayChangeFiles(payload);
  if (payload.kind === 'agent-message' && ['completed', 'interrupted'].includes(payload.status)) {
    if (content.discarded) { turn.replies.delete(itemId); return; }
    if (typeof content.text === 'string') {
      const item = turn.replies.get(itemId) || { parts: [] };
      if (!item.captured) { item.final = content.text; turn.replies.set(itemId, item); }
    }
  }
  if (payload.kind === 'file-change' && payload.status === 'completed' && Array.isArray(content.changes)) {
    for (const change of content.changes) {
      const file = fileOf(spec, change);
      if (file) turn.files.set(file.file_path, file);
    }
  }
}

function nativeReply({ parts, final, captured }) {
  if (captured && final !== undefined) return final;
  const streamed = parts.join('');
  // The UI sends a bounded final view of some large items. Its ordered deltas still carry their full text.
  if (final === undefined || streamed.length > final.length && (streamed.startsWith(final) || streamed.endsWith(final))) return streamed;
  return final;
}

function createNativeInputMemory(deps, writeRound) {
  const write = (spec, round) => {
    const project = deps.store.projects.find(project => project.id === spec.projectId);
    if (project) void Promise.resolve().then(() => writeRound(project, spec.cwd, round)).catch(() => {});
  };
  function acceptInput(spec, state, session, event, id, queued) {
    const input = state.inputs.get(id);
    if (!input) return;
    if (!queued && state.turn && state.turn.id === event.turnId) {
      state.turn.inputs.set(id, input);
      input.turnId = event.turnId;
    }
    if (!input.receipt && !input.finalized) {
      const channel = nativeInputChannel(spec);
      const receiptId = session ? inputReceiptId(channel, session, id) : inputReceiptId(`${channel}-unbound`, spec.runtimeSessionId, id);
      input.receipt = nativeInputEntry(spec, session || null, input, receiptId, null);
      write(spec, { entries: [input.receipt] });
    }
    return input;
  }

  function bindAcceptedOwner(spec, session, input) {
    const prior = input.receipt;
    if (prior?.speaker_kind !== 'owner' || prior.provider_session_id) return;
    input.receipt = { ...prior, provider_session_id: session };
    // The session binding corroborates the existing input. The same-ID replay fills its provider and preserves the IPC evidence.
    write(spec, { entries: [{ ...input.receipt, ...inputFields('unknown'), provenance: 'native_event' }] });
  }

  function finalizeInput(spec, state, session, input, key, turnId, lookup) {
    const id = `native-in:${spec.agent}:${session}:${key}`;
    if (input.finalized || state.seen.has(id)) return;
    state.seen.add(id);
    if (state.seen.size > MAX_NATIVE_MESSAGES) state.seen.delete(state.seen.values().next().value);
    input.finalized = true;
    if (input.receipt && !input.receipt.provider_session_id) return;
    const entry = nativeInputEntry(spec, session, input, id, turnId ?? null);
    const final = mergeInputReceipt(entry, input.receipt);
    if (final !== input.receipt) write(spec, { entries: [final], ...(lookup && { inputLookup: lookup }) });
  }

  function observeInput(spec, state, session, event) {
    const { type, payload, turnId, itemId } = event;
    const proof = NATIVE_INPUT_PROOF[event.transport] ?? {};
    if (type === 'turn.started') acceptInput(spec, state, session, event, payload.clientMessageId, false);
    if (type === 'input.receipt') {
      if (payload.status === 'rejected') state.inputs.delete(payload.clientMessageId);
      else if (['queued', 'delivered', 'consumed'].includes(payload.status)) {
        const input = acceptInput(spec, state, session, event, payload.clientMessageId, payload.status === 'queued');
        // Claude supplies the input UUID and agy supplies the accepted request ID on consumption.
        if (session && input && payload.status === 'consumed' && proof.consumed) finalizeInput(spec, state, session, input, input.id, input.turnId);
      }
    }
    if (!session || type !== 'item.upsert' || payload.kind !== 'user-message' || payload.status !== 'completed'
        || payload.content?.unsent || typeof payload.content?.text !== 'string' || !itemId) return;
    const input = matchingNativeInput(state, event);
    if (input) {
      const turn = state.turn?.id === turnId ? state.turn : null;
      if (turn) { turn.inputs.set(input.id, input); input.turnId = turnId; }
      // Claude and agy publish an optimistic echo before passing the prompt to the CLI.
      if (!proof.completedItem && !(proof.timedEcho && (event.replay || event.occurredAtMs != null))) return;
      finalizeInput(spec, state, session, input, itemId, turnId || input.turnId);
      return;
    }
    if (event.replay && (!proof.replayId || !writeRound.recoversInputs)) return;
    const text = payload.content.text, source = transcriptSource(deps, text, null, null, spec.context);
    const fallback = { text, source, at: event.occurredAtMs ?? event.receivedAtMs };
    const key = payload.content.clientMessageId || (proof.replayId === 'item' ? itemId : null);
    const lookup = event.replay && key && inputLookup(nativeInputChannel(spec), session, key, { only: true });
    if (!event.replay || lookup) finalizeInput(spec, state, session, fallback, itemId, proof.replayWithoutTurn && event.replay ? null : turnId, lookup);
  }
  return { observeInput, bindAcceptedOwner };
}

function createNativeRoundMemory(deps, writeRound) {
  const records = new WeakMap(), { observeInput, bindAcceptedOwner } = createNativeInputMemory(deps, writeRound);
  const stateOf = spec => {
    if (!records.has(spec)) records.set(spec, { inputs: new Map(), seen: new Set(), ended: new Set(), model: null, turn: null });
    return records.get(spec);
  };
  const remember = (spec, message, source) => {
    if (writeRound && spec.owner === 'gui') rememberNativeInput(stateOf(spec), message, source, (deps.now ?? Date.now)());
  };

  function observe(spec, event) {
    if (!writeRound || spec.owner !== 'gui' || event.runId) return;
    const state = stateOf(spec), { type, turnId, payload } = event;
    const session = event.providerSessionId || spec.providerSessionId;
    if (event.replay) { if (type === 'item.upsert') observeInput(spec, state, session, event); return; }
    // A fresh Claude SDK query can queue its first prompt before the CLI announces its session ID.
    if (session && state.sessionId !== session) {
      state.sessionId = session;
      for (const input of state.inputs.values()) bindAcceptedOwner(spec, session, input);
    }
    if (type === 'routing.updated') {
      state.model = payload.observed?.model || payload.effective?.model || null;
      return;
    }
    if (type === 'session.state' && ['stopped', 'disconnected', 'failed'].includes(payload.state) && state.turn) {
      finish(spec, state, { ...event, payload: { status: 'unknown' } });
      return;
    }
    if (turnId && !state.ended.has(turnId) && (type === 'turn.started' || !state.turn && type === 'turn.completed') && state.turn?.id !== turnId) {
      state.turn = { id: turnId, at: event.receivedAtMs, inputs: new Map(), replies: new Map(), files: new Map() };
      if (type === 'turn.started') deps.turnFiles?.began(spec, state.turn);
    }
    observeInput(spec, state, session, event);
    const turn = state.turn;
    if (!turn || turn.id !== turnId) return;
    const edited = turn.files.size, acted = turn.acted;
    rememberNativeItem(turn, event, spec);
    if (turn.files.size > edited || turn.acted && !acted) deps.turnFiles?.worked(spec, turn);
    if (type === 'turn.completed') finish(spec, state, event);
  }
  function finish(spec, state, event) {
    const turn = state.turn;
    state.ended.add(turn.id);
    if (state.ended.size > MAX_NATIVE_MESSAGES) state.ended.delete(state.ended.values().next().value);
    state.turn = null;
    const project = deps.store.projects.find(project => project.id === spec.projectId);
    if (!project) return;
    const model = state.model;
    void Promise.resolve().then(() => finishNativeRound(deps, project, spec, model, turn, event)).catch(() => {});
    deps.turnFiles?.ended(spec, turn, event.receivedAtMs);
  }
  return { rememberNativeInput: remember, observeNativeMemory: observe };
}

function finishNativeRound(deps, project, spec, model, turn, event) {
  const session = event.providerSessionId || spec.providerSessionId || null;
  const key = `native:${spec.agent}:${session || spec.runtimeSessionId}:${turn.id}`;
  const items = [...turn.replies.values()];
  const parts = items.map(nativeReply);
  const reply = parts.filter(text => text !== '').join('\n\n');
  const preview = WIRE_PREVIEW[event.transport];
  const possiblyIncomplete = turn.possiblyIncomplete || event.payload.status === 'unknown'
    || items.some((item, index) => !item.captured && (parts[index].length === preview || item.parts.some(text => text.length === preview)));
  const files = [...turn.files.values()];
  const entries = [{ id: key + ':reply', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: spec.agent,
    provider_session_id: session, speaker_model: model, speaker_seat: spec.memorySeat ?? null, provenance: 'native_event',
    turn_id: turn.id, body: reply, occurred_at: event.occurredAtMs ?? event.receivedAtMs,
    files: files.map(file => file.file_path),
    metadata: { status: event.payload.status, terminalId: spec.terminalId, ...(possiblyIncomplete && { possiblyIncomplete: true }) } }];
  const ask = [...turn.inputs.values()].filter(input => input.source === 'owner').map(input => input.text).join('\n\n');
  return deps.recordMemoryRound(project, spec.cwd, { entries,
    ...(files.length && { change: { id: key + ':files', change_kind: 'lead_edit', agent: spec.agent, model: model || 'unreported',
      attribution_confidence: 'unknown', files } }),
    legacy: { key, agent: spec.agent, session, at: turn.at, ask: ask.slice(0, 4000), reply: reply.slice(0, 4000),
      files: files.slice(0, 40).map(file => file.file_path), checks: [] } });
}

const deliveredInput = id => 'native-input:' + id;
const continueKey = (terminalId, runtimeSessionId, clientMessageId) => `${terminalId}:${runtimeSessionId}:${clientMessageId}`;

function rememberNativeMessage(s, id, text, at) {
  s.nativeMessages.set(id, text);
  if (s.nativeMessages.size <= MAX_NATIVE_MESSAGES) return;
  const oldest = s.nativeMessages.keys().next().value;
  s.promptQueue.cancel(s.nativeMessages.get(oldest), at, oldest);
  s.completionWork?.notifications.delete(deliveredInput(oldest));
  s.nativeMessages.delete(oldest);
}

function confirmActivityInput(s, at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return;
  s.activityConfirmedInputAt = Math.max(s.activityConfirmedInputAt || 0, at);
  s.activityInputAt = Math.max(s.activityInputAt || 0, s.activityConfirmedInputAt);
}

function trackNativeInput(deps, s, event) {
  const { type, payload, receivedAtMs, itemId } = event;
  if (type !== 'input.receipt' && (type !== 'item.upsert' || payload.kind !== 'user-message')) return;
  // A steer is delivered to a specific turn. Its echo can arrive after that turn ends and is never another submission.
  const toTurn = event.turnId && adapterOf(s.agent)?.nativePolicy?.steersTurn;
  if (type === 'item.upsert') {
    const { content } = payload, id = content.clientMessageId || itemId;
    if (content.unsent || content.internal || deps.isRoleInput?.(s, id) || toTurn && !s.nativeMessages.has(id)) return;
    const words = content.text || (content.images?.length ? PICTURE_ONLY : '');
    if (!words) return;
    if (!s.nativeMessages.has(id)) rememberNativeMessage(s, id, words, receivedAtMs);
    s.promptQueue.enqueue(s.nativeMessages.get(id), receivedAtMs, id);
    return;
  }
  const id = payload.clientMessageId, text = s.nativeMessages.get(id);
  const status = toTurn && payload.status === 'delivered' ? 'consumed' : payload.status;
  if (status === 'queued' || status === 'delivered') {
    if (text) s.promptQueue.enqueue(text, receivedAtMs, id);
    if (status === 'delivered' && s.promptQueue.deliver(id)) s.completionWork?.notifications.add(deliveredInput(id));
    return;
  }
  if (!['consumed', 'rejected', 'unknown'].includes(status)) return;
  if (!s.nativeMessages.delete(id)) return;
  const delivered = s.completionWork?.notifications.delete(deliveredInput(id));
  if (status === 'consumed') {
    const ended = toTurn && s.activityRawSnapshot?.ended && s.activityRawSnapshot.turnId === event.turnId;
    const confirmed = s.promptQueue.start(text, ended ? s.activityRawSnapshot.updatedAt : receivedAtMs, id);
    if (typeof confirmed === 'number') confirmActivityInput(s, ended ? s.activityRawSnapshot.updatedAt : confirmed);
  } else {
    s.promptQueue.cancel(text, receivedAtMs, id);
    return delivered;
  }
}

function bindNativeQueue(deps, project, s) {
  const id = s.terminalId;
  const refreshCompletion = () => {
    if (deps.replayCompletion) deps.replayCompletion(project, s);
    else if (deps.sessions.get(id) === s && s.cliActive && (s.activityRawSnapshot || s.activitySnapshot)) {
      deps.applyActivity?.(project, s, s.activityRawSnapshot || s.activitySnapshot, { replay: true });
    }
  };
  s.promptQueue = new deps.PromptQueue(expired => {
    if (deps.sessions.get(id) !== s) return;
    deps.scheduleState();
    if (expired?.length) s.activityInputAt = Math.max(s.activityConfirmedInputAt || 0, ...s.promptQueue.items.map(item => item.at));
    if (expired?.length || ['complete', 'interrupted'].includes(s.activitySnapshot?.state)) queueMicrotask(refreshCompletion);
  }, { titleOf: deliveryTitle });
  s.completionWork = new deps.CompletionWork({ changed: refreshCompletion });
}

// The crash marker can share this turn's save. Only the live pane handling the event consumes the continuation.
function turnCompletion(id, event, autoContinue, session) {
  const { origin, clientMessageId } = event.payload;
  if (origin === 'user') return { acknowledge: true };
  if (origin !== 'automatic' || typeof clientMessageId !== 'string') return;
  const key = continueKey(id, event.runtimeSessionId, clientMessageId);
  if (!autoContinue.has(key)) return;
  if (session) {
    autoContinue.delete(key);
    session.continuationTurn = event.turnId;
  }
  return { acknowledge: false };
}

// The restore input has an identity before it is sent. Once accepted, only its own turn can tell us how it ended.
function trackRestore(deps, terminalId, s, event, autoContinue) {
  const { type, payload, runtimeSessionId, providerSessionId, turnId } = event;
  const { agent, nativeSpec } = s;
  const record = (name, reason, code) => deps.diagnosticLog?.record({
    event: name, agent, kind: nativeSpec?.kind || 'local', terminalId, runtimeSessionId, providerSessionId, reason, code,
  });
  if (type === 'error') {
    if (payload.code === 'history_unavailable') record('history_unavailable', 'history', payload.code);
    if (payload.stage === 'auto_continue_check') record('auto_continue_failed', payload.stage, payload.code);
  }
  if (type === 'input.receipt' && ['rejected', 'unknown'].includes(payload.status)
    && autoContinue.delete(continueKey(terminalId, runtimeSessionId, payload.clientMessageId))) {
    record('auto_continue_failed', 'auto_continue_send', payload.status);
  }
  if (type === 'turn.started') return turnCompletion(terminalId, event, autoContinue, s);
  if (type === 'turn.completed' && turnId && turnId === s.continuationTurn) {
    s.continuationTurn = null;
    if (['failed', 'unknown'].includes(payload.status)) record('auto_continue_failed', 'auto_continue_turn', payload.terminalReason || payload.status);
  }
  if (type === 'session.state' && ['stopped', 'failed', 'disconnected'].includes(payload.state)) {
    const prefix = `${terminalId}:${runtimeSessionId}:`;
    let pending = false;
    for (const key of autoContinue) if (key.startsWith(prefix)) { autoContinue.delete(key); pending = true; }
    if (payload.state === 'disconnected' && (pending || s.continuationTurn)) {
      record('auto_continue_failed', pending ? 'auto_continue_send' : 'auto_continue_turn', 'disconnected');
    }
    s.continuationTurn = null;
  }
}

function createNativeSession(deps, id, spec, project, event) {
  const s = { nativeStructured: true, nativeSpec: spec, terminalId: id, projectId: project.id, sessionId: spec.sessionId, skillSessionId: spec.skillSessionId,
    sessionKey: spec.sessionKey, controlCapability: spec.controlCapability, bootstrapFile: spec.bootstrapFile,
    status: 'codex', ready: false, cliActive: true, agent: spec.agent, nativeMode: event.transport,
    activitySince: (deps.now ?? Date.now)(), codexActivity: 'unknown', error: null, nativeMessages: new Map(), usageEnv: spec.env,
    recordRun: (call, value) => deps.dashboard.run(project, call, value),
    terminal: { kill: () => { void deps.nativeSessions.stop(id, event.runtimeSessionId).catch(deps.report); }, resize() {} },
    gate: { dispose: () => deps.paneClosed?.(project, id) },
    actions: new deps.ActionLog(() => {}), conversation: new deps.ConversationLog(() => {}) };
  bindNativeQueue(deps, project, s);
  if (spec.switchHost) { deps.retainAgentState(s, spec.switchHost); delete spec.switchHost; }
  deps.sessions.set(id, s);
  deps.bindDispatchInbox(s, project);
  return s;
}

const FAST_SKIP_EVENTS = new Set([
  'item.delta', 'plan.updated', 'turn.diff', 'request.opened', 'request.resolved',
  'session.notice', 'context.compacted', 'item.dropped',
]);
const USAGE_EVENTS = new Set(['turn.started', 'usage.updated', 'routing.updated', 'limits.updated']);

function rememberProviderSession(s, agent, providerSessionId) {
  if (!providerSessionId) return;
  if (agent === 'claude') s.claudeSessionId = providerSessionId;
  else s.reportedThreadId = providerSessionId;
}

function sameUsageNumber(a, b) {
  return a === b || !!a && !!b && a.input === b.input && a.cached === b.cached && a.output === b.output;
}

function sameUsageSnapshot(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.provider !== b.provider || a.model !== b.model || a.limitsAt !== b.limitsAt || a.limitsFrom !== b.limitsFrom) return false;
  if ((a.context?.used ?? null) !== (b.context?.used ?? null) || (a.context?.window ?? null) !== (b.context?.window ?? null)) return false;
  if (!sameUsageNumber(a.total, b.total) || !sameUsageNumber(a.round, b.round)) return false;
  const ar = a.rate, br = b.rate;
  if (ar !== br && (!ar || !br || ar.outputTokens !== br.outputTokens || ar.activeMs !== br.activeMs
    || ar.samples !== br.samples || ar.updatedAt !== br.updatedAt || ar.partial !== br.partial)) return false;
  if (a.limits?.length !== b.limits?.length) return false;
  for (let i = 0; i < (a.limits?.length || 0); i++) {
    const al = a.limits[i], bl = b.limits[i];
    if (al.minutes !== bl.minutes || al.percent !== bl.percent || al.resetsAt !== bl.resetsAt) return false;
  }
  return true;
}

function applyNativeUsage(deps, id, s, event) {
  if (!USAGE_EVENTS.has(event.type)) { s.nativeUsage.apply(event, null); return false; }
  const track = event.type === 'usage.updated' || event.type === 'limits.updated';
  const canCompare = track && typeof s.nativeUsage.snapshot === 'function';
  const before = canCompare ? s.nativeUsage.snapshot() : null;
  s.nativeUsage.apply(event, event.type === 'usage.updated' ? deps.nativeSessions.tokenRate(id, event.runtimeSessionId) : null);
  return canCompare ? !sameUsageSnapshot(before, s.nativeUsage.snapshot()) : track;
}

function applyNativeRouting(s, payload) {
  const { observed, effective } = payload, prev = s.agentSettings;
  const settings = {};
  let changed = false;
  for (const key of ['model', 'effort', 'fast', 'ultracode']) {
    settings[key] = observed?.[key] ?? effective?.[key] ?? null;
    if (!prev || prev[key] !== settings[key]) changed = true;
  }
  s.agentSettings = settings;
  s.nativeObservedModel = typeof settings.model === 'string' ? settings.model : null;
  return changed;
}

function applyNativeSessionState(deps, id, s, event) {
  const prevNative = s.nativeState, prevStatus = s.status, prevActive = s.cliActive, prevError = s.error;
  s.nativeState = event.payload.state;
  if (['stopped', 'failed', 'disconnected'].includes(event.payload.state)) {
    for (const [clientId, text] of s.nativeMessages) {
      s.promptQueue.cancel(text, event.receivedAtMs, clientId);
      s.completionWork?.notifications.delete(deliveredInput(clientId));
    }
    s.nativeMessages.clear();
    s.calls?.endSession();
    s.status = 'exited'; s.cliActive = false;
    if (event.payload.state === 'stopped' && !s.keepRestoreOnStop) deps.store.setRestore(id, { terminal: false, codex: false });
  }
  if (event.payload.state === 'failed') s.error = event.payload.reason;
  return s.nativeState !== prevNative || s.status !== prevStatus || s.cliActive !== prevActive || s.error !== prevError;
}

function structuredEvent(deps, id, event, autoContinue) {
  if (event.replay || deps.quitting) return;
  if (FAST_SKIP_EVENTS.has(event.type) || event.type === 'item.upsert' && event.payload?.kind !== 'user-message') {
    const s = deps.sessions.get(id);
    if (!s?.nativeStructured || s.nativeRuntimeSessionId !== event.runtimeSessionId || !deps.nativeSpecs.get(id)) return;
    rememberProviderSession(s, s.agent, event.providerSessionId);
    deps.roleInputEvent?.(s, event);
    return;
  }
  if (event.type === 'switch.updated') {
    const s = deps.sessions.get(id);
    if (s && (!s.nativeRuntimeSessionId || s.nativeRuntimeSessionId === event.runtimeSessionId)) { s.switchState = event.payload; s.nativePathReason = event.payload.reason; }
    // The sidebar names the lead's model and CLI from this state, so a switch step shows at once instead of after the coalescing delay.
    (deps.broadcast || deps.scheduleState)(); return;
  }
  const spec = deps.nativeSpecs.get(id), project = deps.store.findTerminal(id)?.project;
  if (!spec || !project) return;
  let s = deps.sessions.get(id), created = false;
  if (!s || !s.nativeStructured || s.nativeRuntimeSessionId !== event.runtimeSessionId) {
    if (event.type !== 'session.state' || event.payload.state !== 'starting') return;
    s = createNativeSession(deps, id, spec, project, event);
    created = true;
  }
  s.nativeRuntimeSessionId = event.runtimeSessionId;
  s.nativeUsage ||= deps.createNativeUsage(spec.agent);
  let stateChanged = created || applyNativeUsage(deps, id, s, event);
  if (event.type === 'error' && event.payload.code === 'native_cli_outdated') {
    deps.store.warning = deps.t(event.payload.message);
    stateChanged = true;
  }
  rememberProviderSession(s, spec.agent, event.providerSessionId);
  if (event.type === 'routing.updated' && applyNativeRouting(s, event.payload)) stateChanged = true;
  const completion = trackRestore(deps, id, s, event, autoContinue);
  if (trackNativeInput(deps, s, event)) deps.replayCompletion?.(project, s);
  if (event.type === 'turn.started') {
    if (s.quiet && s.quiet.input === event.payload.clientMessageId) s.quiet.turnId = event.turnId;
    if (completion) {
      s.completionWork.begin(event.receivedAtMs);
      if (positionOf(project, id) !== 'manager') {
        deps.store.expectCompletion(project.id, true, completion);
        deps.ownerRound?.(project, id);
      }
    }
    confirmActivityInput(s, event.receivedAtMs);
    deps.applyActivity(project, s, { threadId: event.providerSessionId || event.runtimeSessionId, turnId: event.turnId, state: 'working', updatedAt: event.receivedAtMs });
  }
  if (event.type === 'turn.completed') {
    if (s.quiet && s.quiet.turnId === event.turnId) s.quiet.over = true;
    deps.applyActivity(project, s, { threadId: event.providerSessionId || event.runtimeSessionId, turnId: event.turnId,
      state: event.payload.status === 'completed' ? 'complete' : event.payload.status === 'unknown' ? 'unknown' : 'interrupted', ended: true, updatedAt: event.receivedAtMs });
  }
  deps.roleInputEvent?.(s, event);
  if (event.type === 'session.state' && applyNativeSessionState(deps, id, s, event)) {
    stateChanged = true;
    deps.settleRounds?.(project);
  }
  if (stateChanged) deps.scheduleState();
}

function recordTranscriptCompleteness(writeRound, project, cwd, round) {
  if (project.kind !== 'ssh') return writeRound(project, cwd, round);
  // The SSH worker clips transcript text and can skip whole lines. Its live native streams are separate.
  const entries = round.entries.map(entry => entry.kind === 'orchestrator_reply' && entry.provenance === 'transcript_backfill'
    ? { ...entry, metadata: { ...entry.metadata, possiblyIncomplete: true } }
    : entry);
  return writeRound(project, cwd, { ...round, entries });
}

function createShellEvents(deps) {
  const writeRound = deps.recordMemoryRound, autoContinue = new Set();
  const nativeMemory = createNativeRoundMemory(deps, writeRound);
  let starting;
  const recordMemoryRound = writeRound && Object.assign((project, cwd, round) => Promise.resolve()
    .then(() => recordTranscriptCompleteness(writeRound, project, cwd, round)).catch(() => deps.report?.('memory_write_failed')),
  { recoversInputs: writeRound.recoversInputs });
  return {
    ...(recordMemoryRound && { recordMemoryRound }),
    // The router observes the validated event, saves its crash marker, then publishes it, all synchronously.
    observeNativeMemory(spec, event) {
      starting = event.type === 'turn.started' && !event.replay ? event : null;
      nativeMemory.observeNativeMemory(spec, event);
    },
    takeTurnStart(id) {
      const event = starting;
      starting = null;
      if (event?.terminalId !== id || !deps.nativeSpecs.get(id) || positionOf(deps.store.findTerminal(id)?.project, id) === 'manager') return;
      const s = deps.sessions.get(id);
      if (s?.nativeStructured && s.nativeRuntimeSessionId === event.runtimeSessionId) return turnCompletion(id, event, autoContinue);
    },
    rememberNativeInput(spec, message, source) {
      nativeMemory.rememberNativeInput(spec, message, source);
      if (spec.owner !== 'gui' || typeof message?.text !== 'string' || !message.text && !message.images?.length) return;
      const s = deps.sessions?.get(spec.terminalId);
      // Whatever else joins the turn of a note makes it one that works.
      if (s?.quiet && !s.quiet.over && s.quiet.input !== message.clientMessageId) s.quiet = null;
      if (source === 'system' && message.text.trim() === '继续' && typeof message.clientMessageId === 'string') {
        autoContinue.add(continueKey(spec.terminalId, spec.runtimeSessionId, message.clientMessageId));
        if (autoContinue.size > MAX_NATIVE_MESSAGES) autoContinue.delete(autoContinue.values().next().value);
        return;
      }
      if (source !== 'owner') return;
      // Codex can acknowledge a send before its user item arrives.
      if (s?.nativeMessages && s.nativeRuntimeSessionId === spec.runtimeSessionId && !s.nativeMessages.has(message.clientMessageId)) {
        rememberNativeMessage(s, message.clientMessageId, message.text || PICTURE_ONLY, (deps.now ?? Date.now)());
      }
    },
    onEvent: onEvent.bind(null, deps),
    structuredEvent: (id, event) => structuredEvent(deps, id, event, autoContinue),
  };
}

module.exports = { createShellEvents };
