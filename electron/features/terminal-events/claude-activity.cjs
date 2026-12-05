const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { createSessionMachine, reduce, cliFields, SCREEN_IDLE_MS } = require('./session-machine.cjs');
const { canMatchOwner, editsFiles, inputFields, inputLookup, inputReceiptId, internalFields, internalKind,
  mergeInputReceipt, noChangeReply, takeOwnerSubmission, transcriptSource } = require('./memory-input.cjs');
const { AgentCalls } = require('../agents/agent-calls.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { createTerminalRoleNotices } = require('./role-notices.cjs');

// The session machine's signal for each state claudeActivity takes.
const SIGNALS = { working: 'start', complete: 'stop', attention: 'attention', progress: 'progress', session: 'session' };
// internalKind's tag for an input Agentrix typed to resume an interrupted turn.
const RESUMED_INPUT = 'continue';
const claudeTranscript = adapterOf('claude').transcript;
const hooksOf = s => adapterOf(s.agent)?.events?.hooks;
const activityOf = s => adapterOf(s.agent)?.transcript?.activity;
function boundOf(s, restore) {
  const activity = activityOf(s);
  return s.cliProviderId || (activity ? activity.bound(s, restore) : s.reportedThreadId || (restore ? s.rootThreadId : undefined));
}
const matchesThread = (s, bound, id) => !bound || !id || bound === id || activityOf(s)?.matches?.(bound, id);
// Prompts the CLI holds back while it works, as the prompt queue and the transcript's queue records show them.
const queuedOf = s => s.promptQueue.list?.().some(item => item.state === 'queued') || !!s.conversation?.queue?.length;
// Background work the round waits for, as CompletionWork reports it.
const backgroundOf = s => !!(s.completionWork?.tasks?.size || s.completionWork?.notifications?.size || s.dispatchHold?.count);

function canonicalTranscriptPath(file, depth = 0) {
  try { return fs.realpathSync.native(file); }
  catch (error) {
    const parent = path.dirname(file);
    if (error.code !== 'ENOENT' || depth >= 32 || parent === file || fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    const base = canonicalTranscriptPath(parent, depth + 1);
    return base ? path.join(base, path.basename(file)) : null;
  }
}

function localTranscript(file, root) {
  try {
    // SessionStart can arrive before Claude creates the transcript. Resolve every existing ancestor first.
    const realRoot = canonicalTranscriptPath(path.resolve(root)), realFile = canonicalTranscriptPath(file);
    if (!realRoot || !realFile) return null;
    const relative = path.relative(realRoot, realFile);
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return realFile;
  } catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
  return null;
}

function claimClaudeHook(state, body, id, at) {
  const matches = hook => hook.preview ? body.startsWith(hook.body) : body === hook.body;
  const exact = state.hooks.get(id);
  const eligible = exact ? [] : [...state.hooks.values()].filter(hook => Math.abs(hook.at - at) < 30000 && matches(hook));
  const first = eligible[0];
  const sameSource = first && eligible.every(item => item.receipt?.speaker_kind === first.receipt?.speaker_kind);
  const hook = exact && matches(exact) ? exact : sameSource ? first : null;
  if (hook) state.hooks.delete(hook.id);
  return hook;
}

const terminalText = value => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
const openClaudeMemoryTurn = state => state.turn ||= { replies: new Map(), model: null };
const claudeMemoryFields = session => ({ speaker_agent: 'claude', provider_session_id: session });
const roleInputReceipt = (s, session, body, proof) => ({
  ...claudeMemoryFields(session), ...inputFields('system'), id: inputReceiptId('claude-terminal', session, proof.id),
  body, occurred_at: proof.at, provenance: 'transcript_backfill', metadata: { terminalId: s.terminalId, ...internalFields(internalKind(null, body, 'role')) },
});
// A round a scheduled self-check started stays scheduled only while every input it takes is one.
function markScheduledRound(round, scheduled) {
  const before = round.hasInput ? round.scheduled === true : round.scheduled !== false;
  round.scheduled = before && scheduled;
}
const restoreContinuation = (s, session, body, at) => s.memoryRestoringPrompt?.sessionId === session
  && body.trim() === '继续' && at >= s.memoryRestoringPrompt.at - 500 && at <= s.memoryRestoringPrompt.at + 30000;

const QUEUE_LOG_SKEW_MS = 200;
const queueFormats = ['enqueue', 'user', 'attachment'];
const deliveryKeys = ['commandUuid', 'deliveryId'];
const pendingEnqueue = input => input.formats.size === 1 && input.formats.has('enqueue');
const deliveryKey = id => typeof id === 'string' && id.length > 0 && id.length <= 200 ? id : undefined;

function findClaudeQueueInput(queue, capture, body, canBeOwner) {
  const { format, at } = capture;
  const candidates = queue.filter(input => !input.formats.has(format) && input.entry.body === body
    && (input.entry.speaker_kind !== 'owner' || canBeOwner)
    && deliveryKeys.every(key => !capture[key] || !input[key] || capture[key] === input[key]));
  const exact = candidates.filter(input => deliveryKeys.some(key => capture[key] && capture[key] === input[key]));
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  // Claude may write a delivery just before its enqueue. Match an unpaired delivery or its user echo once.
  const delivered = candidates.filter(input => !pendingEnqueue(input) && Math.abs(input.at - at) <= QUEUE_LOG_SKEW_MS);
  if (delivered.length) return delivered.length === 1 ? delivered[0] : null;
  // An enqueue already observed in this queue may wait for the active turn for much longer.
  return format !== 'enqueue' ? candidates.find(input => pendingEnqueue(input) && input.at <= at + QUEUE_LOG_SKEW_MS) : null;
}

function linkClaudeQueueInput(queue, entry, capture, paired, key) {
  const { format, at } = capture;
  if (!paired) {
    queue.push({ ...capture, key, entry, formats: new Set([format]) });
    if (queue.length > 1000) queue.shift();
    return entry;
  }
  const preferDelivery = queueFormats.indexOf(format) > queueFormats.indexOf(paired.format);
  const [kept, copy] = preferDelivery ? [entry, paired.entry] : [paired.entry, entry];
  const source = kept.speaker_kind === 'unknown' ? copy : kept;
  const enqueueId = format === 'enqueue' ? entry.id : pendingEnqueue(paired) ? paired.entry.id : paired.entry.metadata.claudeQueue?.enqueueId;
  const internal = source.speaker_kind === 'system' && (kept.metadata.internalKind ?? copy.metadata?.internalKind);
  const metadata = { ...kept.metadata, ...internalFields(internal) }, observation = metadata.claudeQueue;
  const final = { ...kept, ...inputFields(source.speaker_kind), provenance: source.provenance, provisional_id: copy.id,
    metadata: observation && enqueueId ? { ...metadata, claudeQueue: { ...observation, enqueueId } } : metadata };
  paired.entry = final;
  paired.at = at;
  paired.format = preferDelivery ? format : paired.format;
  paired.formats.add(format);
  for (const key of deliveryKeys) paired[key] ||= capture[key];
  return final;
}

// Retires the queued inputs a queue operation takes out of Claude Code's queue. `dropped` are the ones it cleared or dropped
// before Claude Code took them into a turn: a clear, a contentless popAll, a removal cleared on cancel or dropped by a hook.
// `pulled` is the one a popOne put back into the input box for the owner to edit. A named handoff (remove or dequeue
// without such a reason) took its input, and a later clear no longer drops it.
function retireClaudeQueueInputs(state, value, at) {
  const none = { dropped: [], pulled: [] };
  const resume = value.attachment?.type === 'hook_success' && value.attachment.hookName === 'SessionStart:resume';
  const operation = value.type === 'queue-operation' ? value.operation : null;
  if (resume || operation === 'clear' || operation === 'popAll' && value.content == null) {
    const cleared = state.queue.filter(input => pendingEnqueue(input) && input.at <= at);
    state.queue = state.queue.filter(input => !cleared.includes(input));
    return resume ? none : { dropped: cleared.filter(input => !input.handedOff), pulled: [] };
  }
  const dropped = ['cleared_on_cancel', 'dropped_by_hook'].includes(value.reason);
  const handoff = !dropped && ['remove', 'dequeue'].includes(operation) && value.content != null;
  if (!operation || !dropped && !handoff && operation !== 'popOne') return none;
  const body = terminalText(value.content);
  const index = state.queue.findIndex(input => pendingEnqueue(input) && !input.handedOff && input.at <= at && input.entry.body === body);
  if (index < 0) return none;
  if (handoff) { state.queue[index].handedOff = true; return none; }
  const [input] = state.queue.splice(index, 1);
  return dropped ? { dropped: [input], pulled: [] } : { dropped: [], pulled: [input] };
}

function recordClaudeInput(deps, project, s, cwd, state, record, id, at, occurredAt) {
  const enqueued = record.type === 'queue-operation', attachment = record.attachment?.type === 'queued_command';
  const input = enqueued ? record.content : attachment ? record.attachment.prompt : record.message?.content;
  if (Array.isArray(input) && input.some(block => ['tool_result', 'tool_use'].includes(block?.type))) return;
  // A local command's output is no input, and a command is recorded as the line it ran, never as its tags.
  const text = terminalText(input), origin = attachment ? { ...record, ...record.attachment } : record;
  if (claudeTranscript.commandOutput(text)) return;
  const body = claudeTranscript.commandLine(text) || text;
  if (!body.trim() || deps.isLocalAgentCommand?.('claude', body.trim())) return;
  const format = enqueued ? 'enqueue' : attachment ? 'attachment' : record.promptSource === 'queued' ? 'user' : null;
  const capture = format && { format, at, commandUuid: deliveryKey(origin.source_uuid || origin.commandUuid), deliveryId: deliveryKey(origin.delivery_id || origin.deliveryId) };
  const resumed = restoreContinuation(s, state.sessionId, body, at);
  const system = !enqueued && !attachment && deps.terminalRolePrompt?.(s, state.sessionId, body, at, 'record', record.uuid || String(occurredAt));
  // Claude Code writes the enqueue the moment it takes what was typed during a turn: a role notice is received then.
  if (enqueued || attachment) deps.terminalRolePrompt?.(s, state.sessionId, body, at, 'queue', record.uuid || id);
  if (resumed) s.memoryRestoringPrompt = null;
  const inferred = transcriptSource(deps, body, origin, resumed || system ? 'system' : null, s.usageEnv?.AGENTRIX_READING_NOTE);
  const canBeOwner = !resumed && !system && canMatchOwner(origin);
  const paired = capture && findClaudeQueueInput(state.queue, capture, body, canBeOwner);
  const round = enqueued || paired?.entry.turn_id != null ? null : openClaudeMemoryTurn(state);
  const promptId = record.prompt_id || record.promptId || capture?.commandUuid || id;
  const hook = !system && !paired && claimClaudeHook(state, body, promptId, at);
  state.recentInputs.set(promptId, { body, at });
  if (state.recentInputs.size > 64) state.recentInputs.delete(state.recentInputs.keys().next().value);
  const submitted = !paired && canBeOwner && (hook?.receipt?.speaker_kind === 'owner' || s.cliActive && at >= (s.activitySince || 0)
    && takeOwnerSubmission(s, body, at));
  const source = submitted || paired?.entry.speaker_kind === 'owner' ? 'owner' : inferred;
  const internal = source === 'system' && !system && internalKind(origin, body, resumed ? RESUMED_INPUT : null);
  if (round) {
    markScheduledRound(round, internal === 'scheduled_queue');
    round.hasInput = true;
    round.id ||= round.end?.id || id;
  }
  const provenance = source === 'owner' ? paired?.entry.provenance ?? (hook ? 'hook_user_prompt' : 'ipc_send') : 'transcript_backfill';
  const metadata = { terminalId: s.terminalId, ...(capture && { claudeQueue: { ...capture, at: occurredAt } }),
    ...internalFields(internal) };
  const entry = system ? roleInputReceipt(s, state.sessionId, body, system) : { ...claudeMemoryFields(state.sessionId),
    id: `terminal-in:claude:${state.sessionId}:${id}`, body,
    turn_id: enqueued ? null : round?.id ?? paired?.entry.turn_id ?? null,
    ...inputFields(source), occurred_at: occurredAt, provenance, metadata };
  const observed = mergeInputReceipt(entry, canBeOwner || hook?.receipt?.speaker_kind !== 'owner' ? hook?.receipt : null);
  const final = capture ? linkClaudeQueueInput(state.queue, observed, capture, paired, id) : observed;
  deps.recordMemoryRound(project, cwd, { entries: [final],
    ...(!system && !paired && final === entry && !hook?.receipt && { inputLookup: inputLookup('claude-terminal', state.sessionId, promptId, { time: true }) }) });
}

function createClaudeMemory(deps) {
  const sessions = new WeakMap();
  const clock = deps.Date ?? Date;
  const stateOf = (s, sessionId) => {
    if (sessions.get(s)?.sessionId !== sessionId) {
      sessions.set(s, { sessionId, hooks: new Map(), seenHooks: new Set(), seen: new Set(), recentInputs: new Map(), queue: [], turn: null, endedAt: 0 });
    }
    return sessions.get(s);
  };

  function hook(project, s, cwd, event, at, system) {
    const promptEvent = event.hookEvent === 'UserPromptSubmit' || project.kind === 'ssh' && event.hookEvent == null && event.state === 'working';
    if (!deps.recordMemoryRound || s.nativeStructured || !promptEvent || event.agentId || typeof event.prompt !== 'string') return;
    if (!event.prompt.trim() || deps.isLocalAgentCommand?.('claude', event.prompt.trim())) return;
    const state = stateOf(s, event.sessionId), origin = event.memoryOrigin || event;
    const promptId = typeof event.promptId === 'string' && event.promptId.length <= 200 ? event.promptId : null;
    const id = promptId || event.eventId;
    if (state.seenHooks.has(id)) return;
    state.seenHooks.add(id);
    if (state.seenHooks.size > 256) state.seenHooks.delete(state.seenHooks.values().next().value);
    const preview = s.hooks?.channel !== 'http' && event.prompt.length >= 2000;
    const observed = [...state.recentInputs].some(([key, input]) => (key === promptId || !promptId && Math.abs(input.at - at) <= 500)
      && (preview ? input.body.startsWith(event.prompt) : input.body === event.prompt));
    if (observed) return;
    const resumed = restoreContinuation(s, event.sessionId, event.prompt, at);
    const sent = !resumed && !system && canMatchOwner(origin) && takeOwnerSubmission(s, event.prompt, at, preview);
    const body = sent && preview ? sent.text : event.prompt;
    // A queued transcript row already preserves this input when the provider later submits it to the model.
    if (!sent && state.queue.some(input => (pendingEnqueue(input) || Math.abs(input.at - at) <= 500)
      && (preview ? input.entry.body.startsWith(body) : input.entry.body === body))) return;
    const source = transcriptSource(deps, body, origin, resumed || system ? 'system' : sent ? 'owner' : null, s.usageEnv?.AGENTRIX_READING_NOTE);
    const receipt = system ? roleInputReceipt(s, event.sessionId, body, system) : preview && !sent ? null : {
      ...claudeMemoryFields(event.sessionId), ...inputFields(source),
      id: inputReceiptId('claude-terminal', event.sessionId, id), body, occurred_at: Number.isFinite(event.sentAt) ? event.sentAt : at,
      provenance: source === 'owner' ? 'hook_user_prompt' : 'transcript_backfill',
      metadata: { terminalId: s.terminalId, ...internalFields(source === 'system' && internalKind(origin, body, resumed ? RESUMED_INPUT : null)) } };
    if (!system) {
      state.hooks.set(id, { id, at, body, preview: preview && !sent, receipt });
      if (state.hooks.size > 64) state.hooks.delete(state.hooks.keys().next().value);
    }
    if (receipt) deps.recordMemoryRound(project, cwd, { entries: [receipt] });
  }

  function flush(project, s, cwd, sessionId, at, status, boundaryId) {
    if (!deps.recordMemoryRound || s.nativeStructured || !sessionId) return;
    const state = sessions.get(s), round = state?.sessionId === sessionId && state.turn;
    if (!round) return;
    state.turn = null; state.endedAt = Math.max(state.endedAt, at);
    const replies = [...round.replies];
    const last = replies.at(-1);
    const turn = round.id || boundaryId || last?.[0];
    const body = replies.map(([, reply]) => reply.text).join('\n\n');
    // The record keeps a self-check's empty answer; the room history leaves it out.
    const scheduled = round.scheduled === true && { internalTurn: 'scheduled_queue', ...(noChangeReply(body, round.edited) && { suppressedNoChange: true }) };
    const entries = last ? [{ ...claudeMemoryFields(sessionId), id: `terminal:claude:${sessionId}:${turn}:reply`, turn_id: turn,
      kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_model: round.model, speaker_seat: round.seat, provenance: 'transcript_backfill',
      occurred_at: last[1].at, body,
      metadata: { status, terminalId: s.terminalId, ...(status === 'unknown' && { possiblyIncomplete: true }), ...scheduled } }] : [];
    deps.recordMemoryRound(project, cwd, { entries, completed: true });
  }

  function record(project, s, cwd, sessionId, value) {
    if (!deps.recordMemoryRound || s.nativeStructured || value.workOnly || value.isSidechain || value.parent_tool_use_id
      || value.sessionId && value.sessionId !== sessionId) return;
    const occurredAt = clock.parse(value.timestamp), at = occurredAt + (project.kind === 'ssh' ? s.activityClockOffset || 0 : 0);
    if (!Number.isFinite(at)) return;
    const state = stateOf(s, sessionId), timed = `${value.type}:${occurredAt}`;
    if (value.isMeta || value.isCompactSummary || value.isVisibleInTranscriptOnly || value.queueTranscriptOnly) {
      // A hidden scheduled self-check writes no input row, but its round is still the self-check's.
      const scheduled = value.type === 'user' && at >= state.endedAt && !state.turn?.replies.size
        && internalKind(value, terminalText(value.message?.content)) === 'scheduled_queue';
      if (scheduled) markScheduledRound(openClaudeMemoryTurn(state), true);
      return;
    }
    const id = value.uuid || (value.type === 'queue-operation'
      ? `${timed}:${createHash('sha256').update(terminalText(value.content)).digest('hex').slice(0, 16)}` : timed);
    const seenId = value.type === 'queue-operation' && value.operation !== 'enqueue' ? `${id}:${value.operation}` : id;
    if (state.seen.has(seenId)) return;
    state.seen.add(seenId);
    if (state.seen.size > 1000) state.seen.delete(state.seen.values().next().value);
    // A role notice received by its enqueue alone is due again once Claude Code drops it from its queue, and is not received
    // while a popOne holds it in the input box: the owner sends it, or it is typed again once the input is clear.
    const retired = retireClaudeQueueInputs(state, value, at);
    for (const input of retired.dropped) deps.terminalRoleDropped?.(s, sessionId, input.key);
    for (const input of retired.pulled) deps.terminalRolePulled?.(s, sessionId, input.key);
    if (value.type === 'user' || value.attachment?.type === 'queued_command' || value.type === 'queue-operation' && value.operation === 'enqueue') {
      recordClaudeInput(deps, project, s, cwd, state, value, id, at, occurredAt);
      const end = state.turn?.end;
      if (end && state.turn.hasInput) flush(project, s, cwd, sessionId, Math.max(at, end.at), end.status, end.id);
    }
    if (at < state.endedAt) return;
    if (value.type === 'assistant' && value.message?.model !== '<synthetic>') {
      const body = terminalText(value.message?.content);
      if (body) {
        const round = openClaudeMemoryTurn(state);
        round.replies.set(id, { text: body, at: occurredAt });
        if (value.message.model) round.model = value.message.model;
        if (s.cliActive && at >= (s.activitySince || 0)) round.seat = s.memorySeat ?? null;
      }
      if (state.turn && editsFiles(value.message?.content)) state.turn.edited = true;
    }
    const end = claudeTranscript.record(value);
    if (end.done) {
      const status = end.interrupted ? 'interrupted' : 'completed';
      // Claude can put the first user record after its reply. Match it before writing the turn.
      if (state.turn && !state.turn.hasInput && value.type === 'assistant' && state.hooks.size) state.turn.end = { id, at, status };
      else flush(project, s, cwd, sessionId, at, status, id);
    }
  }
  function retire(project, s, cwd, sessionId) {
    const state = sessions.get(s);
    if (state?.sessionId !== sessionId) return;
    const end = state.turn?.end;
    flush(project, s, cwd, sessionId, end?.at ?? state.endedAt, end?.status ?? 'unknown', end?.id);
    state.queue.length = 0;
    state.hooks.clear();
  }
  return { hook, record, flush, retire };
}

// A terminal's Claude Code and Codex activity: hook events, the transcript Claude writes and the turn snapshots
// readers produce become the CLI state, the lights and the completion alert. `deps` is the app shell (main.cjs),
// read on every call so its late values are current; these functions are among its members and reach each other
// through it too, so a later round can replace one of them without editing the rest. A closure a call leaves behind
// (the transcript tail's and monitor's callbacks) keeps the members that call read.
function createClaudeActivity(deps) {
  const { Date = globalThis.Date, setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout } = deps;
  const memory = createClaudeMemory(deps);
  const sessionCwd = (project, s) => s.agentCwd || deps.store?.findTerminal?.(s.terminalId)?.record.restore?.cwd || project.path;
  // Publication observes an existing tracker, including the host retained during a switch; it never creates one.
  function dispatchOf(s) {
    while (s.switchPreviousHost) s = s.switchPreviousHost;
    return (s.calls || AgentCalls.forTerminal(deps.sessions, s.terminalId))?.openDispatch?.() || null;
  }
  function fallbackState(s, snapshot, queued, held) {
    if (!['complete', 'interrupted'].includes(snapshot.state)) { s.dispatchWait = null; return snapshot.state; }
    const previous = s.dispatchWait, now = Date.now();
    const same = previous && previous.threadId === snapshot.threadId && previous.turnId === snapshot.turnId
      && (snapshot.turnId != null || previous.updatedAt === snapshot.updatedAt);
    const expired = !!(same && (previous.expired || Number.isFinite(previous.deadline) && previous.deadline <= now)
      || held?.count && Number.isFinite(held.deadline) && held.deadline <= now);
    s.dispatchWait = { threadId: snapshot.threadId, turnId: snapshot.turnId, updatedAt: snapshot.updatedAt,
      deadline: held?.count ? held.deadline : null, expired };
    return expired ? 'interrupted' : queued || held?.count ? 'working' : snapshot.state;
  }
  function replayCompletion(project, s) {
    if (s && deps.sessions.get(s.terminalId) === s && s.cliActive && (s.activityRawSnapshot || s.activitySnapshot)) {
      deps.applyActivity(project, s, s.activityRawSnapshot || s.activitySnapshot, { replay: true });
    }
  }
  // Claude Code writes each tool call to its transcript; follow it while the session lasts.
  function followClaude(project, s, event) {
    const { sessions, store, claudeConfigDir, prepareReading, callsOf, TranscriptTail, monitorActivity, readEvery, usageHistory,
      claudeConversation, describeActions, claudeRecord, noteSettings, applyActivity } = deps;
    const remote = project.kind === 'ssh', paths = remote ? path.posix : path;
    const cwd = sessionCwd(project, s);
    const reported = typeof event.transcriptPath === 'string' && paths.isAbsolute(event.transcriptPath) ? paths.resolve(event.transcriptPath) : '';
    if (!reported || paths.basename(reported) !== `${event.sessionId}.jsonl`) return;
    // The worker checks remote paths against its own Claude projects folder before reading them.
    const file = remote ? reported : localTranscript(reported, claudeConfigDir());
    if (!file || paths.basename(file) !== `${event.sessionId}.jsonl`) return;
    if (!remote) void prepareReading(s.terminalId, { agent: 'claude', threadId: event.sessionId }, file);
    s.claudeFollowRequest = (s.claudeFollowRequest || 0) + 1;
    s.claudeSessionId = event.sessionId;
    s.approval?.context('claude-session', event.sessionId);
    // The terminal's own calls, not the agent's meter: a hook can bind the transcript before startUsage builds the meter,
    // and the meter it builds keeps these calls and their folder.
    callsOf(s, project).setFolder(remote ? null : path.join(path.dirname(file), event.sessionId, 'subagents'));
    callsOf(s, project).clockOffset = remote && Number.isFinite(s.activityClockOffset) ? s.activityClockOffset : 0;
    if (s.claudeTranscript?.filename !== file) {
      callsOf(s, project).bindBackground(file);
      let tail;
      const readCurrent = () => sessions.get(s.terminalId) === s && (!tail || s.claudeTranscript === tail)
        && (s.cliActive && s.agent === 'claude' || s.claudeResumeId === event.sessionId);
      const onHistory = ready => {
        if (ready) s.conversation.endHistory();
        else { callsOf(s, project).bindBackground(file, true); s.conversation.beginHistory(); s.actions.reset(); s.conversation.reset(); s.usage?.reset(true); }
        if (!ready && s.completionWork?.reset()) store.expectCompletion(project.id, false);
        if (s.completionWork) s.completionWork.reading = !ready;
        usageHistory(s, ready);
      };
      s.activitySnapshot = s.activityRawSnapshot = null;
      tail = s.claudeTranscript = remote ? { filename: file } : new TranscriptTail(file, { onHistory: ready => { if (readCurrent()) onHistory(ready); }, catchUpHistory: true,
        isCurrent: readCurrent,
        onReset: partial => { if (readCurrent() && s.usage?.rates) s.usage.rates.partial = partial; }, onWorkRecord: record => onRecord({ ...record, workOnly: true }) });
      s.activityMonitor?.stop();
      const onRecord = record => {
        if (!readCurrent()) return;
        memory.record(project, s, cwd, event.sessionId, record);
        if (!remote && !s.nativeStructured) {
          const echo = claudeTranscript.fastModeEcho(record);
          if (echo) deps.noteClaudeFastMode?.(echo);
        }
        callsOf(s, project).backgroundRecord(record);
        s.completionWork?.record(record, 'claude', remote ? s.activityClockOffset || 0 : 0);
        // Finish this user round even if later background records replace the poll's final snapshot.
        const endedAt = s.completionWork?.endedAt;
        if (endedAt && endedAt >= (s.activitySince || 0) && endedAt > s.promptQueue.finishedAt) s.promptQueue.finish(endedAt);
        if (record.workOnly) {
          if (['queue-operation', 'user', 'attachment'].includes(record.type)) claudeConversation(s.conversation, record, project.path, { queueOnly: true });
          return;
        }
        const turn = s.completionWork?.turn;
        if (turn && turn.updatedAt >= Math.max(s.activitySince || 0, s.activityRawSnapshot?.updatedAt || 0)) {
          s.activityRawSnapshot = { ...turn, threadId: s.claudeSessionId };
        }
        claudeConversation(s.conversation, record, project.path); describeActions(s, project.path, claudeRecord(s.actions, record, project.path));
        noteSettings(s, 'claude', record);
      };
      const since = Number.isFinite(event.sentAt) ? event.sentAt : s.activitySince || Date.now();
      const remoteStatus = value => {
        if (!value || !readCurrent() || !s.activityMonitor) return null;
        // The host reads the sub-agents after this transcript: their records go first, so a completion below ends a call
        // whose replies are already counted. A reset answer carries none.
        callsOf(s, project).clockOffset = Number.isFinite(s.activityClockOffset) ? s.activityClockOffset : 0;
        callsOf(s, project).remoteRecords(value.subagents);
        if (value.reset) onHistory(false);
        for (const record of Array.isArray(value.records) ? value.records : []) { try { onRecord(record); } catch { } }
        if (value.historyDone) onHistory(true);
        if (s.completionWork) s.completionWork.reading = !value.historyDone;
        if (s.completionWork && value.completionUncertain) s.completionWork.uncertain = true;
        return s.activityRawSnapshot && { ...s.activityRawSnapshot, workVersion: s.completionWork?.version, reading: !!s.completionWork?.reading, transcriptRead: true };
      };
      s.activityMonitor = monitorActivity(async () => {
        if (remote) {
          const subagents = callsOf(s, project).remoteSubagents();
          return s.terminal.request('claude-status', { path: file, since, ...(subagents.length ? { subagents } : {}) }).then(remoteStatus);
        }
        s.roleNoticeTranscriptRead = false;
        const read = await tail.read(onRecord);
        if (!readCurrent()) return null;
        s.roleNoticeTranscriptRead = read === true;
        if (s.completionWork) {
          s.completionWork.reading = tail.historyPending || tail.offset < tail.fileSize || tail.buffer.length > 0;
          s.completionWork.uncertain ||= tail.workHistory?.uncertain;
        }
        return s.activityRawSnapshot && { ...s.activityRawSnapshot, workVersion: s.completionWork?.version, reading: !!s.completionWork?.reading, transcriptRead: true };
      }, snapshot => applyActivity(project, s, snapshot), { interval: () => readEvery(s), watch: () => remote ? null : tail.filename });
      const monitor = s.activityMonitor, stop = monitor.stop;
      monitor.stop = () => {
        memory.retire(project, s, cwd, event.sessionId);
        callsOf(s, project).stopSubagents();
        stop.call(monitor);
      };
    } else void s.activityMonitor?.poll();
  }

  // Restores know the id before Claude emits its next prompt hook.
  async function followClaudeSession(project, s, id) {
    const { sessions, store, findClaudeSession, followClaude } = deps;
    if (project.kind === 'ssh') return false;
    const request = s.claudeFollowRequest = (s.claudeFollowRequest || 0) + 1;
    const cwd = sessionCwd(project, s);
    const file = await findClaudeSession(cwd, id);
    if (!file || sessions.get(s.terminalId) !== s || (!s.cliActive && s.claudeResumeId !== id) || (s.cliActive && s.agent !== 'claude')) return false;
    if (s.claudeFollowRequest !== request) return s.claudeSessionId === id && s.claudeTranscript?.filename === file;
    followClaude(project, s, { sessionId: id, transcriptPath: file });
    store.setRestore(s.terminalId, { threadId: id });
    await s.activityMonitor?.poll();
    return true;
  }


  // A PTY session's CLI-state watermarks and Claude session machine. Main drops them on every shell, launch and exit
  // event; keyed by the session itself, a machine fed before the first publish survives that publish.
  function metaOf(s) {
    if (s.cliStateMeta && s.cliStateMeta.sessionId === s.sessionId) return s.cliStateMeta;
    return s.cliStateMeta = { sessionId: s.sessionId, at: 0, events: new Set(), closed: new Set(), turnId: null, requestId: null,
      machine: createSessionMachine({ terminalSession: s.sessionId, claudeSession: s.cliProviderId || s.claudeSessionId || s.claudeResumeId || null, launch: s.activitySince || 0 }),
      // terminal/ipc.cjs reaches the machine through the session it holds, after validating the renderer's facts; a
      // renderer attaching again restarts its frame revisions.
      screenFacts: facts => claudeScreen(s, facts), screenAttached: () => feed(s, { type: 'attach', at: Date.now(), terminalSession: s.sessionId }) };
  }

  // Feeds a signal to the session machine: its effects, or null when the signal changed nothing.
  function feed(s, signal) {
    const meta = metaOf(s), { state, effects } = reduce(meta.machine, signal), changed = state !== meta.machine || effects.length > 0;
    meta.machine = state;
    watchIdle(s, meta);
    return changed ? effects : null;
  }

  // While the screen looks idle in a working turn, a timer asks the machine to confirm it once the quiet has lasted;
  // a newer fact restarts the quiet, and the timer then waits for the rest of it. While the CLI asks something there is
  // nothing to confirm: the next screen fact, once it is answered, starts the watch again.
  function watchIdle(s, meta) {
    const { machine } = meta;
    if (!machine.idleLooking || machine.phase !== 'working' || meta.idleTimer || s.needsInput) return;
    meta.idleTimer = setTimeout(() => {
      meta.idleTimer = null;
      if (deps.sessions.get(s.terminalId) !== s || s.cliStateMeta !== meta) return;
      if (feed(s, { type: 'confirm', at: Date.now(), asking: !!s.needsInput }) && meta.machine.screenIdle) relight(s, `screen-idle:${meta.machine.screenIdleAt}`);
    }, Math.max(0, machine.quietSince + SCREEN_IDLE_MS - Date.now()));
    meta.idleTimer.unref?.();
  }

  // Publishes the turn's light again after the screen changed it, at the newest watermark it already has so no transcript
  // record of the turn is refused for it. The state stays working; cliState.screenIdle says what the light shows.
  function relight(s, eventId) {
    const at = Math.max(metaOf(s).at, s.activitySince || 0, s.activityInputAt || 0);
    deps.publishCliState(s, 'working', { at, eventId: `${s.sessionId}:${eventId}` });
  }

  // CLI interaction is independent of project completion: progress never arms another completion notification.
  function publishCliState(s, state, { at = Date.now(), observedAt = Date.now(), threadId, turnId, requestId, eventId, message: detail, bind = false, progress = false, expectedRevision, newTurn = false } = {}) {
    const { sessions, broadcast } = deps;
    if (!s.sessionId || s.nativeStructured || !s.cliActive || sessions.get(s.terminalId) !== s || !Number.isFinite(at) || !Number.isFinite(observedAt)) return false;
    const meta = metaOf(s), before = s.cliState;
    if (expectedRevision != null && expectedRevision !== before?.revision) return false;
    const bound = boundOf(s, true);
    if (!bind && !matchesThread(s, bound, threadId)) return false;
    if (at < Math.max(s.activitySince || 0, s.activityInputAt || 0, meta.at)) return false;
    if (eventId && meta.events.has(eventId)) return false;
    if (!bind && turnId && (meta.closed.has(turnId) || state !== 'working' && meta.turnId && turnId !== meta.turnId)) return false;
    // PermissionRequest/Elicitation have no tool_use_id in Claude 2.1.317. A sibling's
    // asynchronous progress cannot prove that such a dialog has been answered. A tool
    // observation only releases a matching wait; it cannot advance a working turn's watermark.
    if (progress && (before?.state !== 'waiting' || !meta.requestId || requestId !== meta.requestId)) return false;
    if (bind && threadId !== bound) { meta.closed.clear(); meta.turnId = null; }
    if (newTurn) { if (meta.turnId) meta.closed.add(meta.turnId); meta.turnId = null; }
    if (threadId) s.cliProviderId = threadId;
    if (turnId && turnId !== meta.turnId) { if (meta.turnId) meta.closed.add(meta.turnId); meta.turnId = turnId; }
    if (eventId) { meta.events.add(eventId); if (meta.events.size > 256) meta.events.delete(meta.events.values().next().value); }
    meta.at = at;
    if (state === 'idle' && turnId) meta.closed.add(turnId);
    const message = state === 'waiting' ? String(detail ?? '').slice(0, 300) : undefined;
    meta.requestId = state === 'waiting' ? requestId || null : null;
    s.needsInput = state === 'waiting' ? { message, since: Date.now() } : null;
    s.cliStateRevision = (s.cliStateRevision || 0) + 1;
    s.dispatchHold = dispatchOf(s);
    // A delayed hook must not outrank a screen drawn after it was sent. Keep publication time monotone in this PTY.
    s.cliState = { sessionId: s.sessionId, revision: s.cliStateRevision,
      updatedAt: Math.max(before?.sessionId === s.sessionId ? before.updatedAt : 0, Math.min(observedAt, Date.now())),
      state, ...(message ? { message } : {}), ...(hooksOf(s) ? cliFields(meta.machine, state, backgroundOf(s)) : {}),
      ...(s.roleNoticeHeld ? { noticeHeld: s.roleNoticeHeld } : {}) };
    s.observeNativeSwitch?.();
    broadcast();
    return true;
  }

  // One place turns an agent's turn state into lights and completion alerts, for Codex and Claude alike.
  function applyActivity(project, s, snapshot, { replay = false } = {}) {
    deps.observeLeadTerminalActivity?.(s, snapshot);
    const { sessions, store, scheduleState, publishCliState, summarizeTask, refreshClaudeAccounts, notifyCompletion, memoryFolder, memoryDir,
      remember, roundsOf, scrubProjectSkills, broadcast } = deps;
    if (sessions.get(s.terminalId) !== s || !s.cliActive) return;
    if (snapshot.updatedAt < (s.activitySince || 0)) return;
    const bound = boundOf(s);
    if (!matchesThread(s, bound, snapshot.threadId)) return;
    const trackTurns = activityOf(s)?.trackTurns;
    if (trackTurns && snapshot.turnId && s.cliStateMeta?.closed.has(snapshot.turnId)
      && (snapshot.state === 'working' || snapshot.turnId !== s.cliStateMeta.turnId)) return;
    // Readers deduplicate snapshots. Retain even a completion hidden by provisional
    // input so that expiring that submission can replay it without another record.
    if (snapshot.updatedAt >= (s.activityRawSnapshot?.updatedAt || 0)) s.activityRawSnapshot = snapshot;
    // Neither a polled result from before new input nor a result from before newer attention can end this interaction.
    // A completion replay may re-evaluate an ended snapshot after idle-time hooks or local commands advanced cliStateMeta.at,
    // provided the lead is not working and no newer input arrived.
    const endedSnapshot = snapshot.ended || ['complete', 'interrupted'].includes(snapshot.state);
    const metaGuard = replay && endedSnapshot && s.cliState?.state !== 'working' ? 0 : (s.cliStateMeta?.at || 0);
    if (snapshot.updatedAt < Math.max(s.activityInputAt || 0, metaGuard)) return;
    // Nor can a terminal's Claude transcript record the session machine finds late: one dated before its turn ended.
    if (hooksOf(s) && !s.nativeStructured && !feed(s, { type: 'record', at: snapshot.updatedAt, state: snapshot.state })) return;
    if (snapshot.ended || ['working', 'complete', 'interrupted'].includes(snapshot.state)) publishCliState(s, snapshot.state === 'working' ? 'working' : 'idle',
      { at: snapshot.updatedAt, threadId: snapshot.threadId, turnId: trackTurns ? snapshot.turnId : undefined,
        eventId: `record:${snapshot.threadId}:${snapshot.turnId}:${snapshot.state}:${snapshot.updatedAt}` });
    if (s.completionWork?.reading) { s.codexActivity = 'working'; scheduleState(); return; }
    if (snapshot.ended || ['complete', 'interrupted'].includes(snapshot.state)) {
      s.completionWork?.end(snapshot.updatedAt);
      s.promptQueue.finish?.(snapshot.updatedAt);
    }
    s.activitySnapshot = snapshot;
    const queued = queuedOf(s), held = dispatchOf(s);
    s.dispatchHold = held;
    if (s.cliState && hooksOf(s) && !s.nativeStructured) s.cliState = { ...s.cliState, background: backgroundOf(s) };
    const state = s.completionWork?.state(snapshot, { queued, held })
      || fallbackState(s, snapshot, queued, held);
    // A Claude terminal's Stop completes its round only on the session machine's completion effect: the newest prompt's
    // Stop, once the final gate agrees it is complete. Asked with the queue as it stands after this round's finish,
    // and asked again whenever this snapshot is replayed (a typed submission expiring, background work ending), as
    // a held round always was; the snapshot's turn is the completion key, so without the effect nothing is raised.
    if (snapshot.hookStop && hooksOf(s) && !s.nativeStructured) {
      const effects = snapshot.state === 'complete'
        ? feed(s, { type: 'settled', at: snapshot.updatedAt, queued, background: backgroundOf(s), blocked: state !== 'complete' }) || [] : [];
      if (!effects.some(effect => effect.type === 'completion')) snapshot = { ...snapshot, turnId: null };
    }
    if (snapshot.ended && snapshot.state === 'unknown' || snapshot.state === 'interrupted' || state === 'interrupted') store.expectCompletion(project.id, false);
    snapshot = { ...snapshot, state };
    s.rootThreadId = snapshot.threadId;
    s.approval?.context('activity', [snapshot.threadId, snapshot.turnId, snapshot.state]);
    // Keep the last prompt that named work; bare continuations and background callbacks cannot replace it.
    const task = summarizeTask(snapshot.prompt, { spoken: true });
    if (task) { s.lastTask = task; s.lastTaskSummary = summarizeTask(snapshot.prompt); s.lastTaskTitle = snapshot.prompt; }
    if (trackTurns) store.setRestore(s.terminalId, { threadId: snapshot.threadId });
    s.codexActivity = snapshot.state;
    if (hooksOf(s)) {
      s.claudeActivitySnapshot = snapshot;
      if (snapshot.state === 'complete' && project.kind !== 'ssh') void refreshClaudeAccounts();
      if (['complete', 'interrupted'].includes(snapshot.state)) {
        // The last poll may still add tool calls. Settle both views afterward, unless another round has started.
        const settle = () => {
          if (sessions.get(s.terminalId) === s && s.cliActive && hooksOf(s) && s.claudeActivitySnapshot === snapshot && s.codexActivity !== 'working' && !(s.activityInputAt > snapshot.updatedAt)) {
            s.actions.settle(); s.conversation.settle();
          }
        };
        if (snapshot.transcriptRead || !s.activityMonitor) settle();
        else void Promise.resolve(s.activityMonitor.poll()).then(settle);
      }
    }
    if (snapshot.state === 'complete' && snapshot.turnId) {
      s.lastCompletedAt = snapshot.updatedAt;
      const allComplete = [...sessions.values()].filter(item => item.projectId === project.id || item.terminalId === project.id)
        .every(item => !item.cliActive || item.codexActivity === 'complete');
      if (allComplete && store.complete(project.id, `${snapshot.threadId}:${snapshot.turnId}`, snapshot.updatedAt)) notifyCompletion(project);
    }
    // The round that ended joins the folder's permanent memory (project-memory.cjs), here or over SSH alike. Claude's
    // transcript is read a moment later, when its last reply has arrived.
    if (['complete', 'interrupted'].includes(snapshot.state) && snapshot.threadId) {
      const agent = activityOf(s) ? s.agent : 'codex', folder = memoryFolder(project, s);
      if (!s.nativeStructured) {
        if (hooksOf(s) && (snapshot.transcriptRead || !s.activityMonitor)) {
          memory.flush(project, s, sessionCwd(project, s), snapshot.threadId, snapshot.updatedAt, snapshot.state === 'complete' ? 'completed' : 'interrupted');
        }
        const archive = () => {
          const entries = s.conversation.list.map(entry => deps.roleNoticeSender?.(snapshot.threadId, entry) ?? entry);
          return remember(memoryDir(), folder, roundsOf(entries, agent, snapshot.threadId)).catch(() => {});
        };
        setTimeout(archive, 1500).unref?.();
      }
      if (project.kind !== 'ssh') void scrubProjectSkills(project).catch(() => {});
    }
    broadcast();
  }

  // Claude Code hooks (HTTP through claudeHook, commands through claude-hook.ps1 and agent-event.cjs): UserPromptSubmit ->
  // working, Stop -> complete, StopFailure -> interrupted. SessionStart, always a command -> the conversation Claude writes from now on: after /clear
  // or /resume the reading view follows the new file at once.
  // Notification -> attention while Claude waits for a permission answer in its own screen; that only
  // sets the waiting indicator and never changes the round's lifecycle.
  function claudeActivity(project, s, event) {
    // StopFailure: the turn ended in an API error. It ends the round like a Stop but is an interrupted round, never a
    // completed one, so it disarms the completion alert instead of raising it.
    const failed = event.state === 'failed';
    if (failed) event = { ...event, state: 'complete' };
    const { store, publishCliState, followClaude, applyActivity, refreshClaudeAccounts, promptText, isLocalAgentCommand } = deps;
    const hooks = hooksOf(s);
    if (!s.cliActive || !hooks || !Object.hasOwn(SIGNALS, event.state)) return;
    if (typeof event.sessionId !== 'string' || !/^[\w-]{1,100}$/.test(event.sessionId) || typeof event.eventId !== 'string' || event.eventId.length > 200) return;
    const at = Number.isFinite(event.sentAt) ? event.sentAt + (project.kind === 'ssh' ? s.activityClockOffset || 0 : 0) : Date.now();
    const bound = s.cliProviderId || s.claudeSessionId || s.claudeResumeId;
    if (at < Math.max(s.activitySince || 0, s.activityInputAt || 0, s.cliStateMeta?.at || 0) || s.cliStateMeta?.events.has(event.eventId)
      || event.state !== 'session' && bound && bound !== event.sessionId) return;
    // Claude Code runs its prompt hooks for automatic turns and some local slash commands (/context, /doctor, /compact)
    // too. Neither is an owner round: an automatic one starts nothing, and a local one opens a screen or prints a line.
    const typed = event.state === 'working' && typeof event.prompt === 'string';
    const system = typed && event.hookEvent === 'UserPromptSubmit' && !event.agentId
      && deps.terminalRolePrompt?.(s, event.sessionId, event.prompt, at, 'hook', event.promptId || event.eventId);
    memory.hook(project, s, sessionCwd(project, s), event, at, system);
    const turnInput = system || !typed || promptText(event.prompt, event) !== null, local = typed && isLocalAgentCommand(s.agent, event.prompt);
    // Every hook names the prompt whose turn it belongs to, and the session machine orders them (session-machine.cjs).
    const before = metaOf(s).machine;
    if (turnInput && !feed(s, { type: SIGNALS[event.state], at, prompt: typeof event.promptId === 'string' ? event.promptId : null, failed, local,
      notice: hooks.isNotice(event.hookEvent), dialog: event.dialog, agent: event.agentId, async: s.hooks?.channel === 'command-async',
      claudeSession: event.sessionId, compact: event.sessionSource === 'compact' })) return;
    const after = metaOf(s).machine;
    const evidence = { at, observedAt: at, threadId: event.sessionId, turnId: event.turnId, requestId: event.requestId, eventId: event.eventId };
    // Hook eventId is an event identity, not a native approval request ID. A different observed event invalidates
    // actions conservatively, even if its message is identical. Duplicate events leave the epoch alone.
    s.approval?.context('claude-event', [event.sessionId, event.eventId, event.state]);
    if (event.state === 'attention') { publishCliState(s, 'waiting', { ...evidence, message: event.message }); return; }
    // A tool hook only releases a matching wait, unless it is a dequeued prompt's first hook or shows that a turn the
    // screen took for idle still runs: then that turn is working.
    const revived = after.phase === 'working' && (before.phase !== 'working' || before.screenIdle);
    if (event.state === 'progress') { publishCliState(s, 'working', { ...evidence, progress: !revived }); return; }
    if (event.state === 'session') {
      if (publishCliState(s, after.phase === 'working' ? 'working' : 'idle', { ...evidence, bind: true })) {
        if (bound !== event.sessionId || s.roleNoticeThreadSince == null) s.roleNoticeThreadSince = s.leadScope || event.sessionSource === 'resume' ? 0 : at;
        s.claudeSessionSource = event.sessionSource; followClaude(project, s, event);
        deps.bindRoleDelivery?.(s, project, event.sessionId);
        deps.watchTerminalRoles?.(s, project);
      }
      return;
    }
    if (s.usage && project.kind !== 'ssh') void refreshClaudeAccounts();
    if (event.state === 'working') {
      if (!turnInput) return;
      if (local) { publishCliState(s, 'working', evidence); return; }
      if (!publishCliState(s, 'working', evidence)) return;
      // UserPromptSubmit is actual input, unlike a polled working snapshot or a Stop callback.
      if (s.claudePromptEventId !== event.eventId) {
        s.claudePromptEventId = event.eventId;
        if (typed && !system) {
          s.activityConfirmedInputAt = Math.max(s.activityConfirmedInputAt || 0, at);
          s.activityInputAt = Math.max(s.activityInputAt || 0, s.activityConfirmedInputAt);
          s.completionWork?.begin(); store.expectCompletion(project.id);
        }
      }
    } else if (before.local) { publishCliState(s, 'idle', evidence); if (s.codexActivity === 'working') replayCompletion(project, s); return; }
    if (event.state === 'complete' && !publishCliState(s, 'idle', evidence)) return;
    const turnId = event.eventId.slice(event.sessionId.length + 1);
    // Remember the conversation and whether its turn is still open, so a restart can resume it and continue.
    store.setRestore(s.terminalId, { threadId: event.sessionId, interrupted: event.state === 'working' && !system });
    followClaude(project, s, event);
    // A Stop's snapshot is marked so applyActivity asks the session machine whether the round completes (hookStop).
    const stopped = event.state === 'complete' && !failed;
    const snapshot = { threadId: event.sessionId, turnId: stopped ? turnId : null, state: failed ? 'interrupted' : event.state, updatedAt: at,
      prompt: typed && !system ? event.prompt.slice(0, 2000) : undefined, ...(stopped ? { hookStop: true } : {}) };
    if (!stopped || !s.activityMonitor) { applyActivity(project, s, snapshot); return; }
    // Stop can beat the last tool-result write. Read it before granting a completion,
    // and let a newer turn, input or waiting dialog win if it started while the read was in flight.
    const promptEvent = s.claudePromptEventId;
    void Promise.resolve(s.activityMonitor.poll()).then(() => {
      if (hooksOf(s) !== hooks || s.cliState?.state !== 'idle' || s.claudeSessionId && s.claudeSessionId !== event.sessionId
        || s.claudePromptEventId !== promptEvent || s.activityInputAt > snapshot.updatedAt
        || s.activityRawSnapshot?.updatedAt > snapshot.updatedAt) return;
      applyActivity(project, s, { ...snapshot, state: s.completionWork?.turn?.state === 'interrupted' ? 'interrupted' : snapshot.state, transcriptRead: true }, { replay: true });
    }).catch(() => {});
  }

  // Screen facts from the renderer (terminal:screenFacts, validated by terminal/ipc.cjs) act only through the machine and
  // only on the light: Esc interrupting a turn runs no hook, so a screen that has looked idle long enough turns the light
  // idle (watchIdle). The round, its completion and every owner action still wait for a Stop, the transcript or Esc.
  function claudeScreen(s, facts) {
    if (deps.sessions.get(s.terminalId) !== s || !s.cliActive || !hooksOf(s)) return;
    const before = metaOf(s).machine;
    if (feed(s, { ...facts, type: 'screen', at: Date.now(), terminalSession: facts.sessionId }) && before.screenIdle && !metaOf(s).machine.screenIdle) {
      relight(s, `screen:${facts.revision}`);
    }
  }

  // An HTTP hook event (hook-ingest.cjs) as the event claude-hook.ps1 sends over the pipe, which claudeActivity hands to
  // the session machine; sub-agent lifecycles and SessionEnd go to the machine directly. An event that lost its payload
  // to the size limit belongs to the session the terminal follows.
  function claudeHook(hookEvent) {
    const { sessions, store, claudeActivity, callsOf, followClaude } = deps;
    const s = sessions.get(hookEvent.terminalId), project = s && store.projects.find(item => item.id === s.projectId);
    const hooks = s && hooksOf(s);
    if (!project || !hooks) return;
    const sessionId = hookEvent.sessionId || s.claudeSessionId || '';
    const { receipt, subagent, end, activity } = hooks.signal(hookEvent.event, hookEvent.payload, hookEvent);
    const current = s.cliActive && /^[\w-]{1,100}$/.test(sessionId)
      && sessionId === (boundOf(s, true) || sessionId) && hookEvent.at >= (s.activitySince || 0);
    if (current && receipt) callsOf(s, project).finishContinuation(receipt.toolUseId, hookEvent.at, receipt.failed);
    const agentId = subagent?.agentId;
    if (current && subagent && /^[\w-]{1,100}$/.test(typeof agentId === 'string' ? agentId : '')) {
      // Bind the parent folder before delivering the signal: changing it resets the old transcript's tracker.
      if (hookEvent.transcriptPath) followClaude(project, s, { sessionId, transcriptPath: hookEvent.transcriptPath });
      const signal = { ...subagent, terminalId: s.terminalId, at: hookEvent.at };
      // Claude Code runs these hooks for its internal helper agents too: the run board holds a call no tool call names.
      for (const effect of feed(s, { type: 'subagent', at: hookEvent.at, claudeSession: sessionId, signal }) || []) callsOf(s, project).subagent(effect.signal, true);
    }
    if (current && end) { feed(s, { type: 'end', at: hookEvent.at, claudeSession: sessionId }); return; }
    if (activity) claudeActivity(project, s, { ...activity, sessionId, eventId: `${sessionId}:${hookEvent.at}-${hookEvent.seq}`, sentAt: hookEvent.at,
      transcriptPath: hookEvent.transcriptPath, promptId: hookEvent.promptId, agentId: hookEvent.agentId,
      memoryOrigin: hookEvent.payload });
  }

  return { followClaude, followClaudeSession, publishCliState, applyActivity, replayCompletion, claudeActivity, claudeHook };
}

module.exports = { createClaudeActivity, createTerminalRoleNotices };
