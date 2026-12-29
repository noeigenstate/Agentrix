const { createHash, randomUUID } = require('node:crypto');
const { turnItems, toolOutput, parseTimestamp } = require('./events.cjs');
const { readActualModel, transcriptOffset } = require('./models.cjs');
const { errorWithCode, SESSION_ID, TRANSPORT } = require('./session.cjs');
const { toolIntent } = require('./requests.cjs');
const { turnRefusal, refusalMessage } = require('./messages.cjs');
const { OWN_AGENT_TOOL } = require('./profile.cjs');

const MAX_RECEIPTS = 256;
// session/prompt stays open for the whole turn; silence (and TASK_WAIT_LIMIT_MS during silent background waits) bounds it.
const TURN_TIMEOUT = Object.freeze({ silenceMs: 10 * 60 * 1000, limitMs: null });
// Even a missing final tool update must eventually give the ordinary prompt watchdogs control again.
const TASK_WAIT_LIMIT_MS = 2 * 60 * 60 * 1000;
const TASK_RECHECK_MS = 60_000;
// The tools whose call can end while what it started goes on.
const BACKGROUND_TOOLS = new Set(['run_command', 'schedule', 'run_workflow']);
// A turn agy does not end within this long after session/cancel disconnects the session, which stops the process tree.
const CANCEL_TIMEOUT_MS = 15_000;
const MODEL_PROBE_LIMIT = 4;
const MODEL_PROBE_INTERVAL_MS = 5000;
const MODEL_UPDATE_PHASE = new Map([
  ['agent_thought_chunk', 'thought'],
  ['tool_call', 'tool'],
  ['tool_call_update', 'tool'],
  ['agent_message_chunk', 'message'],
]);
const STOP_STATUS = new Map([['end_turn', 'unknown'], ['cancelled', 'interrupted']]);
const REASON_LIMIT = 160;
const errorCode = error => typeof error.code === 'string' ? error.code : error.message;
// A turn end's reason as the session reports it (native-session/validate.cjs): text, never empty, at most REASON_LIMIT characters.
// An empty or long stop reason or error text from agy is kept as far as it fits, so the router never refuses the turn's end.
const reasonText = value => (typeof value === 'string' ? value.replaceAll('\0', '').trim() : '').slice(0, REASON_LIMIT) || 'missing_stop_reason';
const OWN_AGENT_STOPPED = 'Antigravity 自带的子代理在这个会话里是关闭的，但仍有一个启动了：Kapelo 已停止本轮。';

// agy also ends with end_turn a turn its model never answered: its reply is then a "⚠" line and no usage comes. Only output the
// model reported makes end_turn a completed turn.
const answered = result => Number.isFinite(result?.usage?.outputTokens) && result.usage.outputTokens > 0;
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ownerKey = ({ text, images }) => fingerprint([text, images]);

function turnOutcome(result) {
  const terminalReason = result?.stopReason ?? 'missing_stop_reason';
  const status = terminalReason === 'end_turn' && answered(result) ? 'completed' : STOP_STATUS.get(terminalReason) || 'failed';
  return { status, terminalReason, error: status === 'failed' ? terminalReason : null };
}

function promptContent(text, images) {
  const content = text ? [{ type: 'text', text }] : [];
  for (const value of images || []) {
    const image = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(value);
    if (!image) throw errorWithCode('invalid_image');
    content.push({ type: 'image', mimeType: image[1], data: image[2] });
  }
  if (!content.length) throw errorWithCode('empty_input');
  return content;
}

function taskOptions(name, input) {
  // NotificationTimeoutSeconds is a reminder. Only a timer has a known end before its result arrives.
  const seconds = name === 'schedule' ? input?.DurationSeconds : null;
  const duration = typeof seconds === 'string' && /^\d+$/.test(seconds) ? Number(seconds) : seconds;
  const ms = seconds == null ? Infinity : Number.isSafeInteger(duration) && duration > 0 ? Math.min(duration * 1000, TASK_WAIT_LIMIT_MS) : 0;
  const condition = name === 'schedule' && typeof input?.TimerCondition === 'string' ? input.TimerCondition.replace(/^"|"$/g, '') : null;
  return { name, ms, condition, daemon: input?.IsDaemon === true || input?.IsDaemon === 'true', hasInput: input != null };
}

const isTask = (sessionId, id) => !!id?.startsWith(sessionId + '/') && /^task-\d+$/.test(id.slice(sessionId.length + 1));

// The task a call's own result says it became. Output that only quotes these words, or names another session's task, starts nothing.
function backgroundId(sessionId, text) {
  if (typeof text !== 'string') return;
  const id = /^(?:Created At: [^\n]*\n)?Tool is running as a background task with task id: (\S+)/.exec(text.slice(0, 512))?.[1];
  if (isTask(sessionId, id)) return id;
}

const callId = row => row.tool_call_id ?? row.call_id ?? row.toolCallId;

// ACP supplies the task ID in the output of the named call. A transcript may repeat that launch without its call ID.
function taskLaunches(tools) {
  const byCall = new Map(), byTask = new Map();
  let pending = new Set(), replies;
  function confirm(id, tool, task) {
    if (task) byTask.set(task, id);
    if (tool.hasInput || !byCall.has(id)) byCall.set(id, tool);
  }
  function plan(calls) {
    pending = new Set();
    replies = { remaining: 0 };
    if (!Array.isArray(calls)) return;
    for (const call of calls) {
      if (!BACKGROUND_TOOLS.has(call?.name)) continue;
      const id = callId(call) ?? call.id, confirmed = tools.get(id) ?? byCall.get(id);
      const tool = confirmed?.hasInput ? confirmed : taskOptions(call.name, call.args);
      if (id != null) byCall.set(id, tool);
      pending.add({ id, tool });
      if (!tool.daemon) replies.remaining++;
    }
  }
  function match(row, task) {
    const confirmed = byTask.get(task), id = callId(row) ?? confirmed;
    const exact = byCall.get(confirmed) ?? tools.get(id) ?? byCall.get(id);
    const name = exact?.name ?? row.tool_name ?? row.toolName ?? row.name ?? row.tool;
    const candidates = [...pending].filter(call => (id == null || call.id == null || call.id === id) && (!name || call.tool.name === name));
    const identified = id == null ? null : candidates.find(call => call.id === id);
    const call = identified ?? (candidates.length === 1 ? candidates[0] : null);
    if (call) {
      pending.delete(call);
      if (!call.tool.daemon) replies.remaining--;
      return exact?.hasInput ? exact : call.tool;
    }
    if (exact) return exact;
    if (candidates.length && candidates.every(call => call.tool.daemon)) return { daemon: true };
    // Identical anonymous launch lines cannot identify a timer. Count only the replies expected from non-daemons,
    // without assigning one call's deadline or daemon flag to another task ID.
    if (!name && id == null && candidates.length > 1) return { ...taskOptions(), replies };
    return taskOptions(name, row.rawInput ?? row.args);
  }
  return { confirm, plan, match };
}

// ACP completes a background launch before the work finishes. agy appends the eventual reply as a SYSTEM_MESSAGE
// from the task or sub-agent, leaving the original RUNNING row intact. Only the current prompt owns these IDs.
// It says how long a silent prompt is waited for; what keeps the process is runningWork.
function promptWork(sessionId, now, readLog) {
  const tools = new Map(), jobs = new Map(), inactive = new Set();
  const started = now(), launches = taskLaunches(tools);
  function retire(id) {
    jobs.delete(id);
    inactive.add(id);
  }
  // Parallel results may arrive in any order. Only a conversation ID can be paired with a later reply.
  function agentStarted(text) {
    if (typeof text !== 'string') return false;
    const id = /^(?:Created At: [^\n]*\n)?Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    if (!id || !SESSION_ID.test(id)) return false;
    if (!inactive.has(id)) jobs.set(id, { until: Infinity });
    return true;
  }
  function launch(tool, id, at) {
    if (!id || inactive.has(id)) return;
    if (tool.daemon) { retire(id); return; }
    // ACP and the transcript can describe the same launch with different amounts of detail.
    const previous = jobs.get(id);
    jobs.set(id, { until: Math.min(previous?.until ?? Infinity, at + tool.ms), condition: tool.condition ?? previous?.condition, replies: tool.replies });
  }
  function record(row) {
    if (row.type === 'PLANNER_RESPONSE') return launches.plan(row.tool_calls);
    if (row.type === 'GENERIC') {
      if ((row.status === 'DONE' || row.status === 'RUNNING') && agentStarted(row.content)) return;
      const id = row.status === 'RUNNING' && backgroundId(sessionId, row.content);
      if (id) launch(launches.match(row, id), id, parseTimestamp(row.created_at) ?? started);
      return;
    }
    if (row.type !== 'SYSTEM_MESSAGE' || typeof row.content !== 'string') return;
    const message = /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=(.*)/m.exec(row.content.slice(0, 1024));
    if (!message) return;
    const [, sender, content] = message;
    if (content.startsWith('Background command is still running after ')) return;
    if (!isTask(sessionId, sender) && !SESSION_ID.test(sender)) return;
    const replies = jobs.get(sender)?.replies;
    if (replies) replies.remaining--;
    retire(sender);
    for (const [id, timer] of jobs) if (timer.condition === sender || timer.condition === 'any') retire(id);
  }
  function update(frame) {
    const { toolCallId: id, status } = frame, previous = tools.get(id);
    const name = frame.name ?? previous?.name, input = frame.rawInput ?? frame.args;
    const tool = previous && !input && previous.name === name ? previous : taskOptions(name, input);
    if (status === 'completed' || status === 'failed') {
      tools.delete(id);
      if (status === 'failed') return;
      if (name === OWN_AGENT_TOOL) agentStarted(toolOutput(frame));
      else if (BACKGROUND_TOOLS.has(name)) {
        const task = backgroundId(sessionId, toolOutput(frame));
        if (readLog) launches.confirm(id, tool, task);
        launch(tool, task, now());
      }
    } else if (status === 'in_progress' || status === 'pending') {
      tools.set(id, { ...tool, running: status === 'in_progress' && !tool.daemon });
    }
  }
  function deferMs(waitedMs) {
    const remaining = Math.min(TASK_RECHECK_MS, TASK_WAIT_LIMIT_MS - waitedMs);
    if (remaining <= 0) return 0;
    for (const tool of tools.values()) if (tool.running) return remaining;
    if (readLog?.(record)) return remaining; // More rows remain beyond this check's read budget.
    let until = 0;
    for (const job of jobs.values()) if (!job.replies || job.replies.remaining > 0) until = Math.max(until, job.until);
    return Math.min(remaining, until - now());
  }
  return { update, deferMs };
}

// A row of agy's log that could not be read (index.cjs openTaskLog).
const UNREADABLE = Object.freeze({ type: 'UNREADABLE' });
// The words agy's own reader of its log goes by.
const AGENT_LAUNCHED = /^(?:Created At: [^\n]*\n)?Created the following subagent:/;
const MESSAGE = /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=(.*)/m;
const ALL_STOPPED = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const HEAD = 1024;
const bare = value => String(value ?? '').replace(/^"|"$/g, '');

// What one agy process started and was not seen to end, over all its turns. ACP's frames and agy's log each tell of a start, and only they
// tell of an end: a stop, a finished reply or time that passed is none. What stays in doubt counts as running.
function runningWork(sessionId, readLog) {
  const calls = new Map(), tasks = new Map(), ended = new Set();
  // `due`: the logged calls whose results are still to come. `planned`: the tools of those calls, null while the log has not said.
  let due = 0, planned = null, agents = false, doubt = false, behind = true;

  function start(id, { name, input } = {}) {
    if (ended.has(id) || !name && tasks.has(id)) return;
    const timer = name === 'schedule';
    tasks.set(id, { once: timer && Number(bare(input?.DurationSeconds)) > 0, waits: timer && bare(input?.IsDaemon) !== 'true' });
  }
  function end(id) {
    tasks.delete(id);
    ended.add(id);
  }
  function kill(target) {
    refresh();
    for (const id of [...tasks.keys()]) if (id === target || id.endsWith('/' + target)) end(id);
  }

  function update(frame) {
    const { toolCallId: id, status } = frame, previous = calls.get(id);
    const call = { name: frame.name ?? previous?.name, kind: frame.kind ?? previous?.kind, input: frame.rawInput ?? frame.args ?? previous?.input };
    if (status !== 'completed' && status !== 'failed') { calls.set(id, call); return; }
    calls.delete(id);
    // A call no frame named may be any tool.
    const output = toolOutput(frame), starter = BACKGROUND_TOOLS.has(call.name);
    const task = (starter || !call.name) && backgroundId(sessionId, output);
    if (task) start(task, call);
    else if (status === 'failed') return;
    else if (call.name === OWN_AGENT_TOOL) agents = true;
    else if (call.name === 'manage_task' && bare(call.input?.Action) === 'kill') kill(bare(call.input.TaskId));
    // Without a word of what came of it, a command may as well have gone to the background.
    else if (!output && (starter || call.kind === 'execute')) calls.set(id, call);
  }

  function result({ status, content }) {
    due = Math.max(0, due - 1);
    const text = typeof content === 'string' ? content.slice(0, HEAD) : '';
    // agy's log names no tool in a result: the calls it answers say what it can have started.
    if (AGENT_LAUNCHED.test(text) && (!planned || planned.has(OWN_AGENT_TOOL))) agents = true;
    else if (status === 'RUNNING') {
      const task = (!planned || [...BACKGROUND_TOOLS].some(name => planned.has(name))) && backgroundId(sessionId, text);
      if (task) start(task); else doubt = true;
    }
  }
  function record(row) {
    if (row === UNREADABLE) doubt = true;
    else if (row.type === 'PLANNER_RESPONSE') {
      doubt ||= due > 0;
      const made = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      due = made.length;
      planned = new Set(made.map(call => call?.name));
    } else if (row.type === 'GENERIC') result(row);
    else if (row.type === 'SYSTEM_MESSAGE' && typeof row.content === 'string') {
      const [, sender, content] = MESSAGE.exec(row.content.slice(0, HEAD)) ?? [];
      if (sender === 'system' && ALL_STOPPED.test(content)) { tasks.clear(); agents = false; }
      else if (sender && (content.startsWith(`Task id "${sender}" `) || tasks.get(sender)?.once)) end(sender);
    }
  }
  // Only a log read to its end says that nothing else was started.
  function refresh() { behind = readLog?.(record) !== false; }

  return {
    update,
    unfinished() { refresh(); return behind || doubt || agents || due > 0 || calls.size > 0 || tasks.size > 0; },
    // The commands known to go on by themselves. A timer agy waits for is none.
    background() { refresh(); return [...tasks.values()].filter(task => !task.waits).length; },
  };
}

class TurnQueue {
  queue = [];
  receipts = new Map();
  active = null;
  stopped = false;
  running = null;
  // The last limits.updated of this conversation.
  limits = null;

  constructor({ events, spec, words, now, owner, setState, onModel, onActivity, onDisconnect, beforeTurn, ownAgentsOff, limited = new Set() }) {
    Object.assign(this, { events, spec, words, now, owner, setState, onModel, onActivity, onDisconnect, beforeTurn, ownAgentsOff, limited });
  }

  // Binds the queue to a new process, which starts with nothing running.
  bind({ rpc, requests, profile, sessionId, openTaskLog, turnTimeoutMs = TURN_TIMEOUT, cancelTimeoutMs = CANCEL_TIMEOUT_MS }) {
    Object.assign(this, { rpc, requests, profile, sessionId, openTaskLog, turnTimeoutMs, cancelTimeoutMs });
    this.running = runningWork(sessionId, openTaskLog?.());
  }

  // Why a message was not sent: the owner's sentence, or for a role a code the page has words for.
  unsent(why) { return this.words?.UNSENT[why] ?? 'input_rejected'; }
  lost(code) { return this.words?.lostMessage(code, false) ?? 'worker_ended'; }

  awaitingApproval() {
    const turn = this.active;
    return !!turn && !turn.cancelling && !turn.settling;
  }

  async safeReadModel(offset) {
    try { return await readActualModel(this.profile, this.sessionId, offset); }
    catch { return null; }
  }

  reportModel(turn, actual) {
    if (!actual || this.active !== turn || turn.cancelling || turn.settling || turn.reportedModel === actual) return;
    turn.reportedModel = actual;
    this.onModel(actual);
  }

  maybeProbeModel(turn, update) {
    const phase = MODEL_UPDATE_PHASE.get(update?.sessionUpdate);
    if (!phase || !this.profile || turn.cancelling || turn.offset === undefined
      || turn.reportedModel || turn.modelProbing || turn.modelProbes >= MODEL_PROBE_LIMIT) return;
    const at = this.now();
    if (turn.modelProbes > 0 && phase === turn.lastProbePhase && at - turn.lastProbeAt < MODEL_PROBE_INTERVAL_MS) return;
    turn.modelProbing = true;
    turn.modelProbes += 1;
    turn.lastProbePhase = phase;
    turn.lastProbeAt = at;
    void this.safeReadModel(turn.offset).then(actual => {
      turn.modelProbing = false;
      this.reportModel(turn, actual);
    });
  }

  update(update) {
    const turn = this.active, called = ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate);
    // An end can come after its turn.
    if (called) this.running?.update(update);
    if (!turn || turn.settling) return;
    turn.heardAt = this.now();
    let tool;
    if (called && typeof update.toolCallId === 'string') {
      const id = update.toolCallId, intent = toolIntent(update);
      if (id) turn.work?.update(update);
      if (update.kind === 'execute' || intent.operation === 'command') turn.commands.add(id);
      if (turn.commands.has(id) && ['in_progress', 'completed', 'failed'].includes(update.status)) {
        if (update.status === 'in_progress') turn.runningCommands.add(id);
        else { turn.runningCommands.delete(id); turn.commands.delete(id); }
        this.onActivity?.({ commandRunning: turn.runningCommands.size > 0 });
      }
      tool = this.callTool(turn, id, intent.tool, update.status);
    }
    turn.items.update(update);
    if (tool === OWN_AGENT_TOOL) this.stopOwnAgent(turn, update);
    this.maybeProbeModel(turn, update);
  }

  // The tool a call of this turn named in its first frame: agy can leave the name out of the frames that follow. An ended call forgets it.
  callTool(turn, id, named, status) {
    const tool = turn.tools.get(id) ?? named;
    if (status === 'completed' || status === 'failed') turn.tools.delete(id);
    else if (tool) turn.tools.set(id, tool);
    return tool;
  }

  // The second line behind the profile's hook, which agy skips when the hook itself fails. agy reports its sub-agent tool
  // completed once the sub-agent has started (a refused call ends failed), and a cancelled turn takes the sub-agent with it.
  stopOwnAgent(turn, update) {
    if (update.status !== 'completed' || turn.cancelling || !this.ownAgentsOff?.()) return;
    this.events.publish('error', { code: 'own_agents_off', message: OWN_AGENT_STOPPED, retryable: false, willRetry: false, stage: 'turn' });
    if (!this.owner) this.events.publish('worker.notice', { text: 'agy started a sub-agent of its own, which a role may not use. Kapelo stopped the turn.' });
    void this.interrupt({ keepQueue: true });
  }

  // Resend has a fresh ID. Match one returned copy by the owner's words and pictures, excluding the room note.
  replaceUnsent(message) {
    let key;
    for (const prior of this.receipts.values()) {
      if (!prior.unsentKey || prior.unsentKey !== (key ??= ownerKey(message))) continue;
      delete prior.unsentKey;
      this.events.publish('item.upsert', { kind: 'user-message', status: 'interrupted',
        content: { clientMessageId: prior.id, text: '', images: [], unsent: false, discarded: true } }, { itemId: prior.id });
      break;
    }
  }

  // `reason`: why a rejected one was not sent, a sentence for the owner or a code the page has words for.
  receipt(entry, status, reason) {
    entry.status = status;
    if (status === 'rejected') entry.reason = reason ?? 'input_rejected';
    // pump takes the message before publishing it.
    if (status === 'rejected' && this.owner && entry.message && !entry.message.internal) {
      entry.unsentKey = ownerKey(entry.message);
      this.events.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { ...entry.message, unsent: true } }, { itemId: entry.id });
    }
    if (['consumed', 'rejected', 'unknown'].includes(status)) {
      delete entry.content;
      delete entry.message;
    }
    const told = this.told(entry);
    this.events.publish('input.receipt', told);
    return { ...told };
  }

  told({ id, status, reason }) { return { clientMessageId: id, status, ...(reason && { reason }) }; }

  // `reason`: why the message was not sent, when the turn's own sentence does not say it.
  settle(turn, outcome, delivery, { result, reason = outcome.message } = {}) {
    if (!turn || this.active !== turn || turn.settling) return;
    turn.settling = true;
    clearTimeout(turn.cancelTimer);
    this.requests.clear();
    this.receipt(turn.entry, delivery, reason);
    turn.items.finish(outcome.terminalReason === 'end_turn' ? 'completed' : outcome.status);
    const tokens = this.events.tokens(result?.usage), terminalReason = reasonText(outcome.terminalReason);
    // A role's run keeps the code, which its lead's list has words for.
    const error = outcome.error == null ? null : reasonText(this.owner && outcome.message || outcome.error);
    this.events.publish('turn.completed', { ...outcome, terminalReason, error,
      durationMs: Math.max(0, this.now() - turn.startedAt), tokens });
    if (outcome.status === 'completed') this.clearLimits();
    this.active = null;
  }

  // A completed turn proves the account usable again for every conversation of it. Each project shows its own notice, so the conversation that
  // told of the limit takes it back; for one that has ended, the next completed turn of its project does.
  clearLimits() {
    const remote = ({ spec }) => spec.kind === 'ssh';
    for (const queue of [...this.limited]) {
      const sameProject = queue.spec.projectId === this.spec.projectId;
      if (remote(queue) !== remote(this) || remote(this) && !sameProject || queue.stopped && !sameProject) continue;
      this.limited.delete(queue);
      (queue.stopped ? this : queue).reportLimit(null);
    }
  }

  // The shared notice of a limit agy refused a prompt for, until a turn completes again. agy names no time for its end.
  reportLimit(notice) {
    if (notice) this.limited.add(this);
    this.limits = { scopeId: this.spec?.kind === 'ssh' ? 'agy-ssh-account' : 'agy-account', billingRoute: 'subscription', observedAtMs: this.now(),
      state: notice ? 'unavailable' : 'ready', limitsById: {}, resetCredits: null, ordinaryUsageAllowed: !notice, source: TRANSPORT,
      ...(notice && { providerStatus: 'rejected', notice: { ...notice, resetsAtMs: null } }) };
    this.events.publish('limits.updated', this.limits);
  }

  complete(turn, result) {
    const outcome = turnOutcome(turn.cancelling ? { stopReason: 'cancelled' } : result);
    const message = this.words?.stopMessage(outcome);
    this.settle(turn, { ...outcome, ...(message && { message }) }, 'consumed', { result });
  }

  async run(turn) {
    const { entry } = turn;
    try {
      const offset = await transcriptOffset(this.profile, this.sessionId);
      if (this.active !== turn || turn.cancelling) return;
      turn.offset = offset;
      let deadline = this.turnTimeoutMs;
      if (deadline && typeof deadline === 'object') {
        turn.work = promptWork(this.sessionId, this.now, this.openTaskLog?.());
        turn.heardAt = this.now();
        deadline = { ...deadline, deferMs: () => {
          // An approval waits for its owner, however long.
          if (this.requests.snapshot().length) { turn.heardAt = this.now(); return TASK_RECHECK_MS; }
          return turn.work.deferMs(this.now() - turn.heardAt);
        } };
      }
      turn.submitted = true;
      turn.result = await this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt: entry.content }, deadline, {
        timeoutFromWrite: true, onWritten: () => {
          turn.written = true;
          delete entry.message;
          this.onActivity?.({ turnStartedAt: this.now(), commandRunning: false });
          this.receipt(entry, 'delivered');
        },
      });
      const actual = turn.cancelling ? null : await this.safeReadModel(offset);
      if (this.active !== turn) return;
      this.reportModel(turn, actual);
      this.complete(turn, turn.result);
    } catch (error) {
      if (this.active !== turn) return;
      const code = errorCode(error);
      if (error.uncertain) this.onDisconnect(code);
      else if (turn.cancelling) this.settle(turn, turnOutcome({ stopReason: 'cancelled' }), turn.written ? 'unknown' : 'rejected', { reason: this.unsent('stopped') });
      else {
        const { code: terminalReason, limit } = turnRefusal(error), message = this.words ? this.words.refusedMessage(error, this.spec) : refusalMessage(error);
        if (limit) this.reportLimit(limit);
        this.settle(turn, { status: 'failed', terminalReason, error: terminalReason, ...(message && { message }) }, 'rejected');
      }
    } finally {
      if (!this.active && !this.stopped) this.pump();
    }
  }

  pump() {
    if (this.active || this.stopped || this.beforeTurn()) return;
    const entry = this.queue.shift();
    if (!entry) { this.setState('idle'); return; }
    const turnId = randomUUID(), { message } = entry;
    const turn = {
      entry, items: turnItems(this.events, turnId), startedAt: this.now(), commands: new Set(), runningCommands: new Set(), tools: new Map(),
      reportedModel: null, modelProbes: 0, modelProbing: false, lastProbePhase: null, lastProbeAt: 0,
    };
    this.active = turn;
    this.events.turn(turnId);
    if (this.owner) this.events.beginRound();
    this.onModel(null);
    this.events.publish('turn.started', { origin: message.internal ? 'automatic' : 'user', clientMessageId: entry.id });
    if (this.active !== turn) return;
    this.setState('running');
    if (this.active !== turn) return;
    const sent = entry.content.find(block => block.type === 'text')?.text ?? '';
    this.events.places?.heard(`${turnId}:input`, { kind: 'user-message', content: { text: sent, images: message.images } });
    this.events.publish('item.upsert', { kind: 'user-message', status: 'completed', content: message }, { itemId: `${turnId}:input` });
    void this.run(turn);
  }

  // `refusal`: why the session can take no message now, null when it can.
  async send(input, refusal) {
    const id = input?.clientMessageId, text = input?.text ?? '';
    if (typeof id !== 'string' || !id || typeof text !== 'string') throw errorWithCode('invalid_input');
    const content = promptContent(input.roomNote ? [text, input.roomNote].filter(Boolean).join('\n\n') : text, input.images);
    const previous = this.receipts.get(id), key = fingerprint(content);
    if (previous) {
      if (previous.key !== key) throw errorWithCode('input_id_conflict');
      return this.told(previous);
    }
    if (refusal) return { clientMessageId: id, status: 'rejected', reason: refusal };
    const message = { text, clientMessageId: id };
    if (input.internal === true) message.internal = true;
    else if (this.owner && input.images?.length) message.images = [...input.images];
    const entry = { id, content, message, key };
    this.receipts.set(id, entry);
    if (this.receipts.size > MAX_RECEIPTS) this.forgetReceipt();
    this.queue.push(entry);
    if (this.owner && !message.internal) this.replaceUnsent(message);
    const accepted = this.receipt(entry, 'queued');
    this.pump();
    return accepted;
  }

  // The oldest one that is settled: a message that still waits keeps its receipt.
  forgetReceipt() {
    for (const [id, entry] of this.receipts) if (!entry.content) { this.receipts.delete(id); return; }
  }

  rejectQueue(reason) {
    for (const entry of this.queue.splice(0)) this.receipt(entry, 'rejected', reason);
  }

  // A plain stop also rejects every queued input, so the owner gets it back unsent; keepQueue stops only the current turn.
  async interrupt(options = {}) {
    const turn = this.active, keepQueue = options?.keepQueue === true;
    if (this.stopped) return;
    if (!keepQueue) this.rejectQueue(this.unsent('stopped'));
    if (!this.awaitingApproval()) return;
    turn.cancelling = true;
    if (turn.result) {
      // The peer already ended its turn. A transcript read may still be pending.
      this.complete(turn, turn.result);
      this.pump();
    } else if (turn.submitted) {
      // A backpressured prompt may still be waiting to write. Cancel follows it on the wire.
      try { this.rpc.notify('session/cancel', { sessionId: this.sessionId }); }
      finally { this.requests.clear(); }
      if (this.active === turn && !turn.settling && !turn.result && !this.stopped) {
        turn.cancelTimer = setTimeout(() => {
          if (this.active === turn && !turn.settling && !turn.result) this.onDisconnect('cancel_timeout');
        }, this.cancelTimeoutMs);
        turn.cancelTimer.unref?.();
      }
    } else {
      this.settle(turn, { status: 'interrupted', terminalReason: 'cancelled', error: null }, 'rejected', { reason: this.unsent('stopped') });
      this.pump();
    }
  }

  end(status, terminalReason) {
    if (this.stopped) return;
    this.stopped = true;
    const turn = this.active;
    clearTimeout(turn?.cancelTimer);
    if (status === 'interrupted' && turn?.written && !turn.cancelling && !turn.result) {
      try { this.rpc.notify('session/cancel', { sessionId: this.sessionId }); } catch {}
    }
    // Otherwise the session was closed, a code the page has words for.
    const lost = status === 'unknown', reason = lost ? this.lost(terminalReason) : terminalReason;
    const message = lost && this.words?.lostMessage(terminalReason, turn?.written);
    this.rejectQueue(reason);
    if (turn?.result) this.complete(turn, turn.result);
    else this.settle(turn, { status, terminalReason, error: lost ? terminalReason : null, ...(message && { message }) },
      turn?.written ? 'unknown' : 'rejected', { reason });
  }
}

module.exports = { TurnQueue, turnOutcome, UNREADABLE };
