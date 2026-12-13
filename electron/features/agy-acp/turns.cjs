const { createHash, randomUUID } = require('node:crypto');
const { turnItems } = require('./events.cjs');
const { readActualModel, transcriptOffset } = require('./models.cjs');
const { errorWithCode } = require('./session.cjs');
const { toolIntent } = require('./requests.cjs');
const { OWN_AGENT_TOOL } = require('./profile.cjs');

const MAX_QUEUE = 32;
const MAX_RECEIPTS = 256;
// A prompt fails once agy says nothing for silenceMs, and at limitMs whatever it says (stdio-rpc deadlines). A number stays a fixed deadline.
const TURN_TIMEOUT = Object.freeze({ silenceMs: 10 * 60 * 1000, limitMs: 30 * 60 * 1000 });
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
const OWN_AGENT_STOPPED = 'Antigravity 自带的子代理在这个会话里是关闭的，但仍有一个启动了：Agentrix 已停止本轮。';

// agy also ends with end_turn a turn its model never answered: its reply is then a "⚠" line and no usage comes. Only output the
// model reported makes end_turn a completed turn.
const answered = result => Number.isFinite(result?.usage?.outputTokens) && result.usage.outputTokens > 0;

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

class TurnQueue {
  queue = [];
  receipts = new Map();
  active = null;
  stopped = false;

  constructor({ events, now, owner, setState, onModel, onActivity, onDisconnect, beforeTurn, ownAgentsOff }) {
    Object.assign(this, { events, now, owner, setState, onModel, onActivity, onDisconnect, beforeTurn, ownAgentsOff });
  }

  bind({ rpc, requests, profile, sessionId, turnTimeoutMs = TURN_TIMEOUT, cancelTimeoutMs = CANCEL_TIMEOUT_MS }) {
    Object.assign(this, { rpc, requests, profile, sessionId, turnTimeoutMs, cancelTimeoutMs });
  }

  awaitingApproval() {
    const turn = this.active;
    return !!turn && !turn.cancelling && !turn.settling;
  }

  async safeReadModel(offset) {
    try { return await readActualModel(this.profile, this.sessionId, offset); }
    catch { return null; }
  }

  reportModel(turn, actual) {
    if (!actual || this.active !== turn || turn.settling || turn.reportedModel === actual) return;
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
    const turn = this.active;
    if (!turn || turn.settling) return;
    if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && typeof update.toolCallId === 'string') {
      const id = update.toolCallId;
      if (update.kind === 'execute' || toolIntent(update).operation === 'command') turn.commands.add(id);
      if (turn.commands.has(id) && ['in_progress', 'completed', 'failed'].includes(update.status)) {
        if (update.status === 'in_progress') turn.runningCommands.add(id);
        else { turn.runningCommands.delete(id); turn.commands.delete(id); }
        this.onActivity?.({ commandRunning: turn.runningCommands.size > 0 });
      }
    }
    turn.items.update(update);
    this.stopOwnAgent(turn, update);
    this.maybeProbeModel(turn, update);
  }

  // The second line behind the profile's hook, which agy skips when the hook itself fails. agy reports its sub-agent tool
  // completed once the sub-agent has started (a refused call ends failed), and a cancelled turn takes the sub-agent with it.
  stopOwnAgent(turn, update) {
    if (update?.status !== 'completed' || toolIntent(update).tool !== OWN_AGENT_TOOL || turn.cancelling || !this.ownAgentsOff?.()) return;
    this.events.publish('error', { code: 'own_agents_off', message: OWN_AGENT_STOPPED, retryable: false, willRetry: false, stage: 'turn' });
    if (!this.owner) this.events.publish('worker.notice', { text: 'agy started a sub-agent of its own, which a role may not use. Agentrix stopped the turn.' });
    void this.interrupt({ keepQueue: true });
  }

  receipt(entry, status) {
    entry.status = status;
    if (['consumed', 'rejected', 'unknown'].includes(status)) {
      delete entry.content;
      delete entry.text;
    }
    this.events.publish('input.receipt', { clientMessageId: entry.id, status });
    return { clientMessageId: entry.id, status };
  }

  settle(turn, outcome, delivery, result) {
    if (!turn || this.active !== turn || turn.settling) return;
    turn.settling = true;
    clearTimeout(turn.cancelTimer);
    this.requests.clear();
    this.receipt(turn.entry, delivery);
    turn.items.finish(outcome.terminalReason === 'end_turn' ? 'completed' : outcome.status);
    const tokens = this.events.tokens(result?.usage), terminalReason = reasonText(outcome.terminalReason);
    this.events.publish('turn.completed', { ...outcome, terminalReason, error: outcome.error == null ? null : reasonText(outcome.error),
      durationMs: Math.max(0, this.now() - turn.startedAt), tokens });
    this.active = null;
  }

  complete(turn, result) {
    this.settle(turn, turnOutcome(result), 'consumed', result);
  }

  async run(turn) {
    const { entry } = turn;
    try {
      const offset = await transcriptOffset(this.profile, this.sessionId);
      if (this.active !== turn || turn.cancelling) return;
      turn.offset = offset;
      turn.submitted = true;
      turn.result = await this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt: entry.content }, this.turnTimeoutMs, {
        timeoutFromWrite: true, onWritten: () => {
          turn.written = true;
          this.onActivity?.({ turnStartedAt: this.now(), commandRunning: false });
          this.receipt(entry, 'delivered');
        },
      });
      const actual = await this.safeReadModel(offset);
      if (this.active !== turn) return;
      this.reportModel(turn, actual);
      this.complete(turn, turn.result);
    } catch (error) {
      if (this.active !== turn) return;
      const code = errorCode(error);
      if (error.uncertain) this.onDisconnect(code);
      else this.settle(turn, { status: 'failed', terminalReason: code, error: code }, 'rejected');
    } finally {
      if (!this.active && !this.stopped) this.pump();
    }
  }

  pump() {
    if (this.active || this.stopped || this.beforeTurn()) return;
    const entry = this.queue.shift();
    if (!entry) { this.setState('idle'); return; }
    const turnId = randomUUID();
    const turn = {
      entry, items: turnItems(this.events, turnId), startedAt: this.now(), commands: new Set(), runningCommands: new Set(),
      reportedModel: null, modelProbes: 0, modelProbing: false, lastProbePhase: null, lastProbeAt: 0,
    };
    this.active = turn;
    this.events.turn(turnId);
    if (this.owner) this.events.beginRound();
    this.onModel(null);
    this.events.publish('turn.started', { origin: entry.internal ? 'automatic' : 'user', clientMessageId: entry.id });
    if (this.active !== turn) return;
    this.setState('running');
    if (this.active !== turn) return;
    this.events.publish('item.upsert', { kind: 'user-message', status: 'completed',
      content: { text: entry.text, clientMessageId: entry.id, ...(entry.internal && { internal: true }) } },
      { itemId: `${turnId}:input` });
    void this.run(turn);
  }

  async send(input, available) {
    const id = input?.clientMessageId, text = input?.text ?? '';
    if (typeof id !== 'string' || !id || typeof text !== 'string') throw errorWithCode('invalid_input');
    const content = promptContent(input.roomNote ? [text, input.roomNote].filter(Boolean).join('\n\n') : text, input.images);
    const previous = this.receipts.get(id), key = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    if (previous) {
      if (previous.key !== key) throw errorWithCode('input_id_conflict');
      return { clientMessageId: id, status: previous.status };
    }
    if (!available || this.stopped || this.queue.length >= MAX_QUEUE) return { clientMessageId: id, status: 'rejected' };
    const entry = { id, content, text, key, internal: input.internal === true };
    this.receipts.set(id, entry);
    if (this.receipts.size > MAX_RECEIPTS) this.receipts.delete(this.receipts.keys().next().value);
    this.queue.push(entry);
    const accepted = this.receipt(entry, 'queued');
    this.pump();
    return accepted;
  }

  // A plain stop also rejects every queued input, so the owner gets it back unsent; keepQueue stops only the current turn.
  async interrupt(options = {}) {
    const turn = this.active, keepQueue = options?.keepQueue === true;
    if (this.stopped) return;
    if (!keepQueue) for (const entry of this.queue.splice(0)) this.receipt(entry, 'rejected');
    if (!this.awaitingApproval()) return;
    turn.cancelling = true;
    if (turn.submitted) {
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
      this.settle(turn, { status: 'interrupted', terminalReason: 'cancelled', error: null }, 'rejected');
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
    for (const entry of this.queue.splice(0)) this.receipt(entry, 'rejected');
    if (turn?.result) this.complete(turn, turn.result);
    else this.settle(turn, { status, terminalReason, error: status === 'unknown' ? terminalReason : null }, turn?.written ? 'unknown' : 'rejected');
  }
}

module.exports = { TurnQueue, turnOutcome };
