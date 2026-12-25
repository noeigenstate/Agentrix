const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { createEvents, turnItems, parseTimestamp, normalizeMatchText } = require('./events.cjs');
const { createRequests } = require('./requests.cjs');
const { readActualModel, isCatalogModel, observedModel, probeModels } = require('./models.cjs');
const { createConnection, projectExtensions, initialize, openSession, configure, setConfig, effectiveOptions, routeGap, config, modelKey, errorWithCode, SESSION_ID } = require('./session.cjs');
const { refusalMessage } = require('./messages.cjs');
const { listHistory } = require('./history.cjs');
const { agyProfileDir } = require('./profile.cjs');
const { ownAgentsOff } = require('../agent-projection/own-agents.cjs');
const { TurnQueue, turnOutcome } = require('./turns.cjs');

const occupied = new Set();
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const TASK_LOG_READ_LIMIT = 4 * 1024 * 1024;
const TRANSCRIPT_EVENT_CAP = 4000;
const errorCode = error => typeof error.code === 'string' ? error.code : error.message;
const STARTED_OVER = '原 Antigravity 对话不在本项目的资料目录中，无法接回，已开始新对话。';

function sessionBrainDir(profile, sessionId) {
  if (typeof profile !== 'string' || !profile || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  const brainRoot = path.resolve(profile, 'antigravity-cli', 'brain');
  const dir = path.resolve(brainRoot, sessionId);
  const relative = path.relative(brainRoot, dir);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? dir : null;
}

// A previous prompt can leave RUNNING entries even after a restart. Start at this prompt's byte offset, and only
// inspect newly appended, complete lines when a deadline fires. A missing local transcript leaves ACP as the evidence.
function openTaskLog(profile, sessionId) {
  const dir = sessionBrainDir(profile, sessionId);
  if (!dir) return null;
  const file = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
  const decoder = new TextDecoder();
  let offset, partial = '';
  try { offset = fsSync.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0; }
  catch { return null; }
  return visit => {
    let fd;
    try {
      if (!fsSync.lstatSync(dir).isDirectory() || !fsSync.lstatSync(file).isFile()) return;
      fd = fsSync.openSync(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
      const size = fsSync.fstatSync(fd).size;
      if (size <= offset) return;
      const end = Math.min(size, offset + TASK_LOG_READ_LIMIT);
      const bytes = Buffer.alloc(Math.min(512 * 1024, end - offset));
      while (offset < end) {
        const count = fsSync.readSync(fd, bytes, 0, Math.min(bytes.length, end - offset), offset);
        if (!count) return;
        offset += count;
        const lines = decoder.decode(bytes.subarray(0, count), { stream: true }).split('\n');
        const tail = lines.pop();
        for (const part of lines) {
          const line = partial === null ? '' : partial + part;
          partial = '';
          if (!line) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row) visit(row);
        }
        // Keep an unfinished row across chunks and rechecks. Bound a broken row until its next newline.
        if (partial !== null) partial = partial.length + tail.length <= TASK_LOG_READ_LIMIT ? partial + tail : null;
      }
      return offset < size;
    } catch { /* The CLI may not have created its log yet. */ }
    finally { if (fd !== undefined) fsSync.closeSync(fd); }
  };
}

async function readTranscriptFile(file, stat) {
  const start = stat.size > TRANSCRIPT_TAIL_BYTES ? stat.size - TRANSCRIPT_TAIL_BYTES : 0;
  return readTranscriptLines(fsSync.createReadStream(file, { encoding: 'utf8', start }), start > 0);
}

async function readTranscriptLines(source, skipFirst) {
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  const events = [];
  let firstAt = null, lastAt = null;
  const push = entry => {
    events.push(entry);
    if (events.length >= TRANSCRIPT_EVENT_CAP + 2000) events.splice(0, events.length - TRANSCRIPT_EVENT_CAP);
  };
  try {
    for await (const line of lines) {
      if (skipFirst) { skipFirst = false; continue; }
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const at = parseTimestamp(row?.created_at ?? row?.createdAt ?? row?.timestamp ?? row?.at);
      if (at === null) continue;
      if (firstAt === null || at < firstAt) firstAt = at;
      if (lastAt === null || at > lastAt) lastAt = at;
      if (row.type === 'USER_INPUT') push({ kind: 'user-message', at, text: normalizeMatchText(row.content) });
      else if (row.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(row.tool_calls)) {
          for (const call of row.tool_calls) push({ kind: 'tool', at, tool: typeof call?.name === 'string' ? call.name : '' });
        }
        if (typeof row.content === 'string' && row.content.trim()) push({ kind: 'agent-message', at, text: normalizeMatchText(row.content) });
      }
    }
  } catch { return { events: [], firstAt: null, lastAt: null }; }
  finally { lines.close(); source.destroy(); }
  return { events, firstAt, lastAt };
}

async function readReplayTranscript(profile, sessionId) {
  const dir = sessionBrainDir(profile, sessionId);
  if (!dir) return null;
  const dirStat = await fs.lstat(dir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  const logsDir = path.join(dir, '.system_generated', 'logs');
  let fallbackStat = dirStat;
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const file = path.join(logsDir, name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (fallbackStat === dirStat) fallbackStat = stat;
    const parsed = await readTranscriptFile(file, stat);
    if (parsed.events.length || parsed.firstAt !== null) {
      return { ...parsed, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs };
    }
  }
  return { events: [], firstAt: null, lastAt: null, mtimeMs: fallbackStat.mtimeMs, birthtimeMs: fallbackStat.birthtimeMs };
}

function configChoices(options, id, map = value => value) {
  return (config(options, id)?.options ?? []).filter(option => typeof option?.value === 'string')
    .map(({ value, name }) => ({ value: map(value), label: typeof name === 'string' ? name : value }));
}

class AgySession {
  state = 'starting';
  disconnected = false;
  startup = new AbortController();
  routingChanges = [];
  // What the last replies ran on, and the choices a resume could not apply (routeGap).
  seen = {};
  refused = new Set();

  constructor(spec, emit, { connect, dataDir, clientVersion, now, timers, remoteContext }) {
    this.spec = { ...spec, agent: 'agy' };
    Object.assign(this, { connect, dataDir, clientVersion, now, remoteContext });
    this.events = createEvents(this.spec, emit, now, timers);
    this.turns = new TurnQueue({ events: this.events, now, owner: spec.owner === 'gui', setState: this.setState, onModel: actual => this.model(actual),
      onActivity: this.reportActivity,
      beforeTurn: () => this.applyPendingRouting(), ownAgentsOff: () => ownAgentsOff(this.spec),
      onDisconnect: code => { this.disconnect(code); void this.connection.close().catch(() => {}); } });
  }

  setState = (state, reason = null) => {
    this.state = state;
    this.events.publish('session.state', { state, reason });
  };

  reportActivity = evidence => {
    if (this.spec.owner === 'dispatch') this.events.publish('worker.activity', evidence);
  };

  observeProcess = child => {
    this.reportActivity({ workerPid: child.pid });
    child.once('exit', () => {
      this.processExited = true;
      this.reportActivity({ processExitedAt: this.now() });
    });
  };

  checkOpen = () => { if (this.closing || this.disconnected) throw errorWithCode(this.closing ? 'session_closed' : this.disconnectReason || 'disconnected'); };

  disconnect = code => {
    if (this.closing || this.disconnected) return;
    this.disconnected = true;
    this.disconnectReason = code;
    this.rejectRouting(code);
    this.turns.end('unknown', code);
    this.events.dispose?.();
    if (this.state !== 'starting') this.setState('disconnected', code);
  };

  notification = (method, params) => {
    if (this.closing || this.disconnected || method !== 'session/update' || !params?.update || params.sessionId !== this.sessionId) return;
    if (params.update.sessionUpdate === 'usage_update') {
      if (this.state === 'starting') this.historyContext = params.update;
      else this.events.context(params.update, { immediate: this.state === 'idle' });
    } else if (this.historyItems) this.historyItems.update(params.update, params);
    else this.turns.update(params.update);
  };

  // A difference stays told until a later reply or change shows the chosen value: a turn that names no model proves nothing.
  model(actual) {
    const { declared, effective } = this.routing, observed = observedModel(actual, effective, this.options);
    for (const key of ['model', 'effort']) if (observed[key]) { this.seen[key] = observed[key]; this.refused.delete(key); }
    const gap = routeGap(this.routing, this.seen, this.refused, this.options);
    for (const reason of gap?.reasons ?? [actual ? null : 'model_unverified']) {
      this.routing = { declared, effective, observed, reason, ...(gap && { notice: gap.notice }) };
      this.events.publish('routing.updated', this.routing);
    }
    if (gap && gap.notice !== this.toldGap && this.spec.owner !== 'gui') this.events.publish('worker.notice', { text: gap.notice });
    this.toldGap = gap?.notice;
  }

  reserve(profile, sessionId) {
    const key = `${process.platform === 'win32' ? profile.toLowerCase() : profile}\0${sessionId.toLowerCase()}`;
    if (occupied.has(key)) throw errorWithCode('agy_session_in_use');
    occupied.add(key);
    this.lock = key;
  }

  async closeConnection() {
    try { await this.connection?.close(); }
    finally {
      if (this.lock) occupied.delete(this.lock);
      this.lock = null;
    }
  }

  async open(resumed, override) {
    this.checkOpen();
    const spec = Object.assign(this.spec, override, { agent: 'agy' });
    this.setState('starting');
    let openingSession = false;
    try {
      if (resumed && !SESSION_ID.test(spec.providerSessionId)) throw errorWithCode('agy_invalid_session');
      const owner = spec.owner === 'gui';
      const remote = spec.kind === 'ssh';
      const local = remote ? {} : await this.prepareLocal(spec, owner);
      const startedOver = resumed && !remote && await this.startsOver(spec);
      if (startedOver) resumed = false;
      this.connection = await this.connect({ spec, ...local, purpose: 'session', signal: this.startup.signal, rpcTimeoutMs: spec.rpcTimeoutMs, checkOpen: this.checkOpen,
        onMessage: (message, method) => {
          const at = this.now();
          const outcome = method === 'session/prompt' ? message.error ? 'failed' : turnOutcome(message.result).status : null;
          this.reportActivity({ lastMessageAt: at, ...(outcome && { turnEndedAt: at, turnOutcome: outcome, commandRunning: false }) });
        }, onProcess: this.observeProcess,
        onNotification: this.notification, onDisconnect: this.disconnect, onRequest: message => this.requests?.open(message),
        onDropped: bytes => this.historyItems
          ? this.historyItems.drop(bytes)
          : this.events.publish('item.dropped', { reason: 'too_large', bytes }, { replay: this.state === 'starting' }) });
      const { rpc } = this.connection;
      if (remote) {
        spec.cwd = this.connection.cwd;
        Object.assign(spec, this.remoteContext?.(spec, this.connection));
      }
      this.requests = createRequests({ spec, rpc, events: this.events, providerSessionId: () => this.sessionId,
        active: () => this.turns.awaitingApproval(), setState: this.setState });
      const physicalProfile = remote ? `ssh:${this.connection.child.remoteScope || spec.projectId}` : this.profile ? await fs.realpath(this.profile) : 'agy-data-folder';
      this.checkOpen();
      if (resumed) this.reserve(physicalProfile, spec.providerSessionId);
      const initialized = await initialize(this.connection, this.clientVersion);
      this.imagePrompts = initialized.agentCapabilities?.promptCapabilities?.image === true;
      this.checkOpen();
      openingSession = true;
      const session = await this.openProtocolSession(spec, resumed);
      openingSession = false;
      this.checkOpen();
      this.sessionId = session.sessionId;
      if (!resumed) this.reserve(physicalProfile, this.sessionId);
      this.events.provider(this.sessionId);
      this.options = await configure(this.connection, session, spec, { resumed, onFallback: kind => this.refused.add(kind) });
      this.checkOpen();
      this.turns.bind({ rpc, requests: this.requests, profile: this.profile, sessionId: this.sessionId, turnTimeoutMs: spec.turnTimeoutMs,
        cancelTimeoutMs: spec.cancelTimeoutMs, openTaskLog: () => openTaskLog(this.profile, this.sessionId) });
      this.routing = { declared: { model: spec.model ?? null, effort: spec.effort ?? null, fast: null }, effective: effectiveOptions(this.options) };
      this.model(null);
      if (!owner && startedOver) this.events.publish('worker.notice', { text: STARTED_OVER });
      if (this.historyContext) { this.events.context(this.historyContext, { immediate: true }); this.historyContext = null; }
      const activeExtensions = [local.extensions?.hooks && 'agy hooks', local.extensions?.mcp && 'MCP servers'].filter(Boolean);
      if (!owner && activeExtensions.length) {
        const text = `Project ${activeExtensions.join(' and ')} were enabled in this run. Some approvals may have bypassed Agentrix.`;
        this.events.publish('worker.notice', { text });
      }
      this.setState('idle');
      this.reportActivity({ confirmedAt: this.now() });
      return { providerSessionId: this.sessionId };
    } catch (error) {
      // A lost reply only leaves the conversation in doubt for a written new, load or resume request.
      if (!openingSession && error.uncertain) error.uncertain = false;
      try { await this.closeConnection(); } catch {}
      if (!this.closing) {
        const code = errorCode(error);
        const message = ['agy_cli_outdated', 'agy_role_server_conflict'].includes(code) ? error.message : refusalMessage(error) ?? code;
        this.events.publish('error', { code, message, stage: 'startup', retryable: false, willRetry: false });
        this.setState('failed', code);
      }
      throw error;
    }
  }

  async prepareLocal(spec, owner) {
    spec.cwd = path.resolve(spec.cwd);
    const extensions = !owner || spec.mcpServers?.length ? await projectExtensions(spec.cwd) : {};
    this.checkOpen();
    if (spec.geminiDir && !path.isAbsolute(spec.geminiDir)) throw errorWithCode('agy_invalid_data_dir');
    this.profile = spec.serverDataFolder ? null
      : spec.geminiDir ?? agyProfileDir({ dataDir: spec.dataDir ?? this.dataDir, env: spec.env ?? process.env, projectId: spec.projectId ?? null });
    return { profile: this.profile, serverDataFolder: spec.serverDataFolder === true, cwd: spec.cwd, env: spec.env, extensions };
  }

  // A conversation is kept in the profile that made it. One this profile does not hold was made before each project had
  // its own profile (in the owner's ~/.gemini or the retired shared role profile), so it starts over with Agentrix's
  // startup context and handoff instead of failing to load.
  async startsOver(spec) {
    if (!this.profile) return false;
    const recorded = await fs.lstat(sessionBrainDir(this.profile, spec.providerSessionId)).then(stat => stat.isDirectory(), () => false);
    if (!recorded) spec.providerSessionId = null;
    return !recorded;
  }

  async openProtocolSession(spec, resumed) {
    if (!resumed || spec.owner !== 'gui') return openSession(this.connection, spec, resumed);
    const id = randomUUID();
    this.sessionId = spec.providerSessionId;
    this.events.provider(this.sessionId);
    this.events.turn(id);
    this.historyItems = turnItems(this.events, id, true);
    const transcriptPromise = (this.profile ? readReplayTranscript(this.profile, this.sessionId)
      : SESSION_ID.test(this.sessionId) && spec.serverTranscript ? spec.serverTranscript(this.sessionId) : Promise.resolve(null)).catch(() => null);
    try {
      const session = await openSession(this.connection, spec, true);
      const transcript = await transcriptPromise;
      this.checkOpen();
      const sessionEndMs = parseTimestamp(session?.updatedAt ?? session?.createdAt ?? session?.timestamp ?? spec.historyAt);
      this.historyItems.finish('completed', { transcript, sessionEndMs, nowMs: this.now() });
      return session;
    } finally {
      this.historyItems = null;
      this.events.turn(null);
    }
  }

  modelOptions() {
    const { model, effort } = effectiveOptions(this.options);
    const models = configChoices(this.options, 'model', modelKey).filter(option => isCatalogModel(option.value));
    return { model, effort, models, efforts: configChoices(this.options, 'thought_level') };
  }

  async setModelOptions(patch, betweenTurns = false) {
    this.checkOpen();
    if ((!betweenTurns && (this.state !== 'idle' || this.routingChanges.length)) || this.configuring)
      throw errorWithCode('agy_session_busy', '请等待当前操作完成后再切换模型或强度。');
    const options = this.stagedOptions || this.options;
    const asked = patch;
    if (this.stagedOptions && !patch.model) patch = { ...patch, model: this.routing.effective.model };
    const models = betweenTurns ? configChoices(options, 'model', modelKey) : this.modelOptions().models;
    if (patch.model !== undefined && !models.some(option => option.value === patch.model)) throw errorWithCode('agy_invalid_model');
    if (patch.model === undefined && patch.effort !== 'default' && !configChoices(options, 'thought_level').some(option => option.value === patch.effort))
      throw errorWithCode('agy_invalid_effort');
    if (!this.stagedOptions && this.matchesRouting(patch)) return this.modelOptions();
    const pending = this.routingChanges.at(-1);
    this.configuring = true;
    try {
      // The model and level have separate receipts. Keep partial progress private for the next change.
      const next = await configure(this.connection.rpc, { sessionId: this.sessionId, configOptions: options }, patch,
        applied => { this.stagedOptions = applied; });
      const effective = effectiveOptions(next);
      if (patch.effort && patch.effort !== 'default' && effective.effort !== patch.effort) throw errorWithCode('agy_invalid_effort');
      this.checkOpen();
      if (pending === this.routingChanges.at(-1)) {
        this.commitOptions(next, effective, asked);
      }
    } catch (error) {
      // A newer change goes on from the staged settings.
      if (pending === this.routingChanges.at(-1)) await this.restoreOptions(error);
      throw error;
    } finally {
      this.configuring = false;
      if (!betweenTurns && this.routingChanges.length) this.turns.pump();
    }
    return this.modelOptions();
  }

  commitOptions(options, effective, asked) {
    const { declared, effective: before } = this.routing;
    if (asked.model || effective.model !== before.model) this.refused.clear();
    if (asked.effort) this.refused.delete('effort');
    // An earlier reply says nothing about a model or depth chosen since.
    if (effective.model !== before.model) this.seen = {};
    else if (effective.effort !== before.effort) delete this.seen.effort;
    this.options = options;
    this.stagedOptions = null;
    this.routing = { effective, declared: { model: asked.model ?? declared.model ?? effective.model,
      effort: asked.effort ?? (asked.model ? null : declared.effort), fast: null } };
    this.model(null);
  }

  // A refused change holds in no part: the program goes back to the settings it had. Where it does not, those it is on are told
  // and the staged ones stay, which keeps input back until a change holds.
  async restoreOptions(error) {
    if (this.closing || this.disconnected || !this.stagedOptions && !error.uncertain) return;
    const { sessionId, connection: { rpc } } = this;
    try {
      for (const id of ['model', 'thought_level']) {
        const value = config(this.options, id)?.currentValue;
        if (value != null) this.stagedOptions = await setConfig(rpc, sessionId, id, value);
      }
      this.options = this.stagedOptions;
      this.stagedOptions = null;
    } catch (failure) {
      this.options = this.stagedOptions = failure.configOptions ?? this.stagedOptions ?? this.options;
      this.routing.effective = effectiveOptions(this.options);
      this.model(null);
    }
  }

  matchesRouting({ model, effort }) {
    const { seen, routing: { declared, effective } } = this;
    if (model && seen.model && seen.model !== model || effort && effort !== 'default' && seen.effort && seen.effort !== effort) return false;
    return (!model || model === effective.model) && (!effort || effort === effective.effort
      || effort === 'default' && (effective.effort == null || declared.effort === 'default'));
  }

  async applyRouting({ model, effort }) {
    if (!this.routing) await this.opening;
    this.checkOpen();
    if (!this.routing) throw errorWithCode('agy_session_busy');
    const patch = { ...(model && { model }), ...(effort && { effort }) };
    if (!this.configuring && !this.stagedOptions && !this.routingChanges.length && this.matchesRouting(patch)) return this.modelOptions();
    const change = { patch, ...Promise.withResolvers() };
    this.routingChanges.push(change);
    if (this.routingChanges.length === 1) {
      void this.turns.interrupt().catch(error => this.disconnect(errorCode(error)));
    }
    this.turns.pump();
    return change.promise;
  }

  applyPendingRouting() {
    const pending = this.routingChanges.at(-1);
    if (!pending) return false;
    if (this.applying || this.configuring) return true;
    this.applying = true;
    const settle = (method, value) => {
      this.applying = false;
      if (this.routingChanges.at(-1) === pending) {
        if (method === 'reject') this.turns.rejectQueue();
        for (const change of this.routingChanges.splice(0)) change[method](value);
      }
      this.turns.pump();
    };
    void this.setModelOptions(pending.patch, true).then(value => settle('resolve', value), error => settle('reject', error));
    return true;
  }

  rejectRouting(code) {
    for (const pending of this.routingChanges.splice(0)) pending.reject(errorWithCode(code));
  }

  begin(resumed, override) {
    this.checkOpen();
    if (this.opening) throw errorWithCode('session_already_started');
    this.opening = Promise.resolve().then(() => this.open(resumed, override));
    return this.opening;
  }

  start(override) { return this.begin(false, override); }
  resume(override) { return this.begin(true, override); }
  send(input) {
    if (this.spec.owner === 'dispatch' && input?.images?.length && !this.imagePrompts) {
      return Promise.resolve({ clientMessageId: input.clientMessageId, status: 'rejected', reason: '这个角色收不了图片：当前 Antigravity 会话没有提供图片输入。' });
    }
    const available = !this.closing && ((!this.configuring && !this.stagedOptions) || this.routingChanges.length > 0)
      && ['idle', 'running', 'waiting'].includes(this.state);
    return this.turns.send(input, available);
  }
  interrupt(options) { return this.turns.interrupt(options); }
  answer(id, answer) { if (!this.requests) throw errorWithCode('request_expired'); return this.requests.answer(id, answer); }
  cancel(id) { if (!this.requests) throw errorWithCode('request_expired'); return this.requests.cancel(id); }
  workerIntent(id) { return this.requests?.workerIntent(id); }
  activity() { return { known: true, count: 0 }; }
  snapshot() {
    const state = this.state === 'idle' && (this.configuring || this.routingChanges.length) ? 'running' : this.state;
    return { ...this.events.snapshot(), state, requests: this.requests?.snapshot() ?? [] };
  }
  readActualModel() { return this.profile ? readActualModel(this.profile, this.sessionId) : Promise.resolve(null); }
  bindHost() { this.connection?.bindHost?.(); }
  get pid() { return this.connection?.pid; }
  get executionExited() { return this.processExited === true; }

  close() {
    return this.closing ??= Promise.resolve().then(async () => {
      if (!this.connection) this.startup.abort();
      this.setState('stopping');
      this.rejectRouting('session_closed');
      this.turns.end('interrupted', 'session_closed');
      this.events.dispose?.();
      try {
        await this.closeConnection();
        await this.opening?.catch(() => {});
      } finally { this.setState('stopped'); }
    });
  }
}

function createAgyRuntime({ dataDir, clientVersion, now = Date.now, timers = globalThis, report, remoteContext, ...processOptions } = {}) {
  const connect = createConnection(processOptions);
  return {
    create: (spec, emit) => new AgySession(spec, emit, { connect, dataDir, clientVersion, now, timers, remoteContext }),
    history: (spec, { signal } = {}) => listHistory(connect, spec.kind === 'ssh' || spec.geminiDir ? spec
      : { ...spec, geminiDir: agyProfileDir({ dataDir, env: spec.env ?? process.env, projectId: spec.projectId ?? null }) }, { signal, clientVersion }),
    // The catalog probe runs in a throwaway profile beside the neutral one.
    models: (spec, { signal } = {}) => {
      const { cwd, env = process.env, rpcTimeoutMs } = spec;
      return probeModels(connect, spec.kind === 'ssh' ? { spec, signal, clientVersion, rpcTimeoutMs, report }
        : { cwd: path.resolve(cwd), env, profile: agyProfileDir({ dataDir, env }), signal, clientVersion, rpcTimeoutMs, report });
    },
  };
}

module.exports = { createAgyRuntime, readActualModel, readTranscriptLines };
