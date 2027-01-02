const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawn, execFile } = require('node:child_process');
const { MAX_FRAME, jsonFrames } = require('../../oversized-record.cjs');
const codexAccountUsage = require('./codex-account-usage.cjs');
const { workerOf, brokerMethods } = require('../cli-adapters/workers.cjs');
const { diagnosticLine } = require('./start-failure.cjs');
const { MAX_SEAT_REPLICAS, parseSeatReplica } = require('./call-seat.cjs');
const { runId: roleId } = require('../team/inbox.cjs');

/**
 * @typedef {{operation:'read'|'edit'|'command'|'network'|'other', toolName:string, cwd:string|null,
 * paths:string[], command:string|null, argv:string[]|null, requestsNetwork:boolean|null}} ToolIntent
 * @typedef {{behavior:'allow'|'deny'|'ask', reasonCode:string, reason:string}} ToolDecision
 * A converts Claude tools to ToolIntent and applies its policy. This channel never executes a tool.
 */

const validId = value => typeof value === 'string' && /^[\w-]{1,160}$/.test(value);
const status = value => ['queued', 'delivered', 'consumed', 'rejected', 'unknown'].includes(value);
const registrationCodes = new Set(['dispatch.session_mismatch', 'dispatch.control_unbound', 'dispatch.unknown_run',
  'dispatch.project_mismatch', 'dispatch.duplicate_run', 'dispatch.remote_project', 'dispatch.conductor_off', 'dispatch.off_team', 'dispatch.role_limit', 'dispatch.seat_busy']);
// Run ids once admitted over SSH (a run binds there at most once); the newest REMOTE_ADMITTED are kept.
const REMOTE_ADMITTED = 4096;
const RECEIPT_RETENTION_MS = 60_000;

function seatBusy(run, peers) {
  if (!run.seat) return false; // Legacy seatless registrations.
  const slot = parseSeatReplica(run.seat);
  if (!slot || slot.replica > MAX_SEAT_REPLICAS) return true;
  const base = run.baseSeat ?? slot.base;
  if (base === 'orchestrator') return true;
  let count = 0;
  for (const { run: other } of peers) {
    if (run.seat === other.seat) return true;
    const taken = parseSeatReplica(other.seat);
    if (!taken || (other.baseSeat ?? taken.base) !== base) continue;
    if (taken.replica === slot.replica || ++count >= MAX_SEAT_REPLICAS) return true;
  }
  return false;
}
const leadModes = new Set(['native', 'codex', 'native-independent']);
function makeReceiptRoom(receipts, limit) {
  if (receipts.size < limit) return true;
  for (const [key, entry] of receipts) {
    if (entry.settled) return receipts.delete(key);
  }
  return false;
}
function rememberReceipt(receipts, id, signature, task) {
  const receipt = { signature, settled: false, promise: task.finally(() => { receipt.settled = !receipt.waiting; }) };
  receipts.set(id, receipt);
  return receipt.promise;
}
function frames(socket, receive, disconnected) {
  let queue = [], bytes = 0, blocked = false, ended = false;
  const flush = () => {
    while (!blocked && queue.length && !socket.destroyed) {
      const line = queue.shift(); bytes -= Buffer.byteLength(line); blocked = !socket.write(line);
    }
  };
  socket.on('drain', () => { blocked = false; flush(); });
  const read = jsonFrames(value => {
    if (socket.destroyed) { read.clear(); return; }
    if (!value || value.v !== 1) { socket.destroy(); read.clear(); return; }
    try { receive(value); } catch { socket.destroy(); }
    if (socket.destroyed) read.clear();
  }, (envelope, bytes) => {
    if (envelope.type === 'result') receive({ v: 1, type: 'result', requestId: envelope.requestId, ok: false, error: 'control_frame_limit' });
    else if (envelope.type === 'request') {
      try { send({ type: 'result', requestId: envelope.requestId, ok: false, error: 'control_frame_limit' }); } catch {}
    }
  }, () => socket.destroy());
  socket.on('data', read);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => { read.clear(); if (!ended) { ended = true; disconnected(); } });
  const send = value => {
    if (socket.destroyed) throw new Error('control_disconnected');
    const line = JSON.stringify({ ...value, v: 1 }) + '\n', size = Buffer.byteLength(line);
    if (size > MAX_FRAME || bytes + size > MAX_FRAME * 2) throw new Error('control_frame_limit');
    queue.push(line); bytes += size; flush();
  };
  return send;
}

// A failed request's code, and for run_failed one redacted line of why: without it a role that never started cannot be told apart.
const REASON_LIMIT = 300;
const IMAGE_ERROR_CODES = new Set(['image_unsupported', 'image_rejected', 'image_expired',
  'too_many_images', 'images_too_large', 'invalid_image_type', 'invalid_images']);
function failedResult(error) {
  if (error?.message === 'control_unavailable') return { error: 'control_unavailable' };
  const code = IMAGE_ERROR_CODES.has(error?.code) ? error.code : 'run_failed';
  const reason = diagnosticLine(error?.message, { limit: REASON_LIMIT });
  return { error: code, ...(reason && { reason }) };
}
// The helper's error for a failed result: the code stays the message's start, so a result without a reason reads as before.
function resultError({ error, reason }) {
  const line = error !== 'control_unavailable' ? diagnosticLine(reason, { limit: REASON_LIMIT }) : '';
  return Object.assign(new Error(line ? `${error}: ${line}` : error), { code: error, ...(line && { reason: line }) });
}

const optional = (value, test) => value === undefined || test(value);
const shortText = limit => value => typeof value === 'string' && value.length <= limit;
// The letters of the two positions. Who writes is the bound pane, so a request that names a sender or a receiver is none of these.
const LETTER_FIELDS = { 'letters.send': ['kind', 'title', 'text', 'task', 'first', 'result'], 'letters.stop': ['reason'], 'letters.status': [], 'letters.words': ['task'],
  'letters.task': ['task'] };
const LETTER_VALUES = { kind: shortText(20), title: shortText(400), text: shortText(24000), task: Number.isSafeInteger, first: value => typeof value === 'boolean',
  result: shortText(20), reason: shortText(2000) };
// Who discusses a question, for one discussion or as the project's setting (null clears a field there). Only the types: main says in words what does not fit.
const fewOf = test => value => Array.isArray(value) && value.length <= 100 && value.every(test);
const MODEL_VALUES = { model: shortText(200), effort: shortText(200), count: Number.isSafeInteger };
const DISCUSSION_VALUES = { count: Number.isSafeInteger, members: fewOf(shortText(200)), models: fewOf(entry => entry !== null && typeof entry === 'object'
  && Object.entries(entry).every(([key, value]) => Object.hasOwn(MODEL_VALUES, key) && MODEL_VALUES[key](value))) };
const discussionField = (key, value) => Object.hasOwn(DISCUSSION_VALUES, key) && DISCUSSION_VALUES[key](value);
function leadPayload(method, payload) {
  if (Object.hasOwn(LETTER_FIELDS, method)) return Object.entries(payload).every(([key, value]) => LETTER_FIELDS[method].includes(key) && LETTER_VALUES[key](value));
  // The jobs check every field themselves and refuse in words (schedules/index.cjs request).
  if (method === 'schedule') return true;
  if (method === 'discussion.plan') return Object.entries(payload).every(([key, value]) => discussionField(key, value));
  if (method === 'team.edit') {
    return Object.entries(payload).every(([key, value]) => typeof value === 'string' || value === null && Object.hasOwn(DISCUSSION_VALUES, key) || discussionField(key, value));
  }
  if (method === 'risk.waive') {
    return Array.isArray(payload.runIds) && payload.runIds.length > 0 && payload.runIds.length <= 100 && payload.runIds.every(roleId)
      && typeof payload.reason === 'string' && !!payload.reason.trim() && [...payload.reason].length <= 1000 && Object.keys(payload).length === 2;
  }
  return method === 'ci.watch'
    ? optional(payload.commitSha, shortText(64)) && ['timeoutSeconds', 'limit'].every(key => optional(payload[key], Number.isSafeInteger))
    : method === 'ci.cancel' && ['watchId', 'commitSha'].every(key => optional(payload[key], shortText(160)));
}

// A lead control connection makes one request for its own pane. Only the desktop can bind a waiver or a team change to its conversation.
async function leadRequest({ ciWatch, letters, schedules }, lead, { method, payload = {} }) {
  if (Object.hasOwn(LETTER_FIELDS, method)) {
    const desk = typeof letters === 'function' ? letters() : letters;
    return desk?.[method.slice('letters.'.length)](lead, payload) ?? { available: false, reason: 'letters_unavailable' };
  }
  if (method === 'discussion.plan') {
    if (lead.position === 'manager') return { refused: 'Only the Researcher brings researchers together: start a read-only member with start_role instead.' };
    return lead.planDiscussion?.(payload) ?? { available: false, reason: 'discussion_unavailable' };
  }
  if (method === 'schedule') return schedules?.()?.request(lead, payload) ?? { available: false, reason: 'schedules_unavailable' };
  if (lead.position === 'researcher' && method !== 'team.edit') {
    return { available: false, reason: 'position_refused', refused: 'The Researcher does not do this: hand it to the Engineering Manager with hand_over.' };
  }
  if (method === 'risk.waive') return lead.waiveCheck?.(payload) ?? { available: false, reason: 'risk_check_unavailable' };
  if (method === 'team.edit') return lead.editTeam?.(payload) ?? { available: false, reason: 'team_edit_unavailable' };
  const service = typeof ciWatch === 'function' ? ciWatch() : ciWatch;
  if (!service) return { available: false, reason: 'ci_watch_control_unavailable' };
  if (method === 'ci.cancel') return service.cancel({ terminalId: lead.projectId, watchId: payload.watchId, commitSha: payload.commitSha });
  return service.watch({ project: lead.project, terminalId: lead.projectId, cwd: lead.cwd, commitSha: payload.commitSha,
    timeoutSeconds: payload.timeoutSeconds, limit: payload.limit });
}

// resolveRun: main's { run } or { refused: code, leadMode? }, each with `readsOnly` where the helper may only read whatever it was told;
// injected bindings may return the run directly. It names the run's agent:
// channel does not look it up, and only a run bound to 'claude' may request a Claude SDK run.
// accountKey: this process's key for naming Codex accounts (accountScopeId). Only a run main's resolver marks local
// receives it, so a local helper names a worker's account as main does; an SSH host's account keeps its own channel.
// ciWatch: the CI watch service, or a function returning it, for leadControl registrations; without it they read unavailable.
// letters: the letter desk (native-session/letters.cjs createLetterDesk), or a function returning it, for the letters.* requests.
// schedules: returns the scheduled jobs (schedules/index.cjs createSchedules), for the schedule request of any lead.
// accept(socket, registration, via): `via`, an SSH pane's channel (ssh/control-tunnel.cjs) the run binds to in place of the pane's
// credentials; `via.limit` ({ pane, size }) caps that pane's runs at once.
// `pushMs`: how long a pushed control waits for the helper's answer before its caller hears `unknown`.
function createDispatchControl({ resolveRun, ciWatch, letters, schedules, accountKey, now = Date.now, pushMs = 3000 }) {
  const clients = new Map(), handlers = new Map(), sockets = new Set(), receipts = new Map(), admitted = new Set();
  const drains = new Set(), disconnects = new Set(), receiptTimers = new Map();
  const leaving = new AbortController();
  let server, address, socketDirectory, closed = false;
  function clearReceiptTimer(runId) {
    const timer = receiptTimers.get(runId);
    if (!timer) return;
    clearTimeout(timer);
    receiptTimers.delete(runId);
  }
  function scheduleReceiptCleanup(runId) {
    if (closed) return;
    clearReceiptTimer(runId);
    const prefix = `${runId}:`;
    const stale = [];
    for (const [key, entry] of receipts) {
      if (key.startsWith(prefix)) stale.push([key, entry]);
    }
    if (!stale.length) return;
    const timer = setTimeout(() => {
      receiptTimers.delete(runId);
      if (closed || clients.has(runId)) return;
      for (const [key, entry] of stale) {
        if (receipts.get(key) === entry && entry.settled && !entry.waiting) receipts.delete(key);
      }
    }, RECEIPT_RETENTION_MS);
    timer.unref?.();
    receiptTimers.set(runId, timer);
  }
  function track(pending, task) {
    pending.add(task);
    const settled = () => pending.delete(task);
    task.then(settled, settled);
  }
  function disconnect(client) {
    const control = client.control;
    if (!control) return;
    client.control = null;
    track(disconnects, Promise.resolve().then(() => control({ type: 'disconnect' })));
  }
  function closeListener(listener) {
    if (!listener) return;
    const directory = socketDirectory;
    socketDirectory = null;
    listener.close(() => { if (directory) { try { fs.rmdirSync(directory); } catch {} } });
  }
  function accept(socket, registration, via) {
    sockets.add(socket);
    let client, registering = false, send, narrowed = {};
    const refuse = (runId, code, leadMode) => {
      send({ type: 'refused', runId, code: registrationCodes.has(code) ? code : 'dispatch.control_unbound',
        ...(leadModes.has(leadMode) ? { leadMode } : {}), ...narrowed }); socket.end();
    };
    const handle = async value => {
      if (!client) {
        if (registering || value.type !== 'register') return socket.destroy();
        if (value.leadControl === true) return via ? socket.destroy() : registerLead(value);
        if (!validId(value.runId)) return socket.destroy();
        if (via && admitted.has(value.runId)) return refuse(value.runId, 'dispatch.duplicate_run');
        // A connection binds a whole run: there is no narrower purpose (the room-only one went with role-to-role questions).
        if (value.purpose !== undefined) return refuse(value.runId, 'dispatch.control_unbound');
        registering = true;
        // Credentials are consumed by main's resolver, never retained or sent to the provider.
        const result = await resolveRun({ runId: value.runId, projectId: value.projectId, sessionKey: value.sessionKey, capability: value.capability,
          cwd: value.cwd, agent: value.agent, allow: value.allow, readOnly: value.readOnly, ...(via && { via }) });
        if (socket.destroyed) return;
        // Told with either answer: a Codex helper starts its CLI by its own arguments, bound or not.
        if (result?.readsOnly === true) narrowed = { readOnly: true };
        if (result?.refused) return refuse(value.runId, result.refused, result.leadMode);
        const verified = result?.run || result;
        if (!verified || verified.runId !== value.runId || verified.projectId !== value.projectId || !path.isAbsolute(verified.cwd || '') || !Array.isArray(verified.allow)) return refuse(value.runId, 'dispatch.control_unbound', verified?.leadMode);
        // A worker may tighten its admitted mode (for example --permission plan), never loosen main's binding.
        const run = { ...verified, readOnly: !!verified.readOnly || value.readOnly === true };
        if (clients.has(run.runId) || via && admitted.has(run.runId)) return refuse(run.runId, 'dispatch.duplicate_run', run.leadMode);
        const pane = via && result.limit?.pane;
        const peers = [...clients.values()].filter(other => via ? other.pane === pane : !other.pane && other.run.projectId === run.projectId);
        if (via && (!pane || typeof result.limit?.size !== 'number' || peers.length >= result.limit.size)) {
          return refuse(run.runId, 'dispatch.role_limit', run.leadMode);
        }
        if (seatBusy(run, peers)) return refuse(run.runId, 'dispatch.seat_busy', run.leadMode);
        if (via) {
          admitted.add(run.runId);
          if (admitted.size > REMOTE_ADMITTED) admitted.delete(admitted.values().next().value);
        }
        client = { run, send, pending: new Map(), control: null, requests: new Map(), delivered: new Map(), brokerRequested: false, supportsFinish: value.finishProtocol === 1,
          ...(via && { pane: result.limit.pane }) };
        clearReceiptTimer(run.runId);
        clients.set(run.runId, client); socket.setTimeout(0);
        const key = accountKey === undefined ? codexAccountUsage.accountKey : accountKey;
        send({ type: 'registered', runId: run.runId, ...(key && verified.local === true ? { accountKey: key } : {}), ...narrowed });
        return;
      }
      if (client.lead) {
        if (value.type !== 'request' || !validId(value.requestId) || client.requested) return socket.destroy();
        client.requested = true;
        if (!leadPayload(value.method, value.payload ?? {})) {
          return send({ type: 'result', requestId: value.requestId, ok: false, error: 'unsupported_request' });
        }
        const result = await leadRequest({ ciWatch, letters, schedules }, client.lead, { method: value.method, payload: value.payload ?? {} })
          .catch(() => ({ available: false,
            reason: { 'risk.waive': 'risk_check_failed', 'team.edit': 'team_edit_failed', 'discussion.plan': 'discussion_failed' }[value.method] ?? 'ci_watch_failed' }));
        send({ type: 'result', requestId: value.requestId, ok: true, value: result });
        return;
      }
      if (value.type === 'receipt' && validId(value.messageId) && status(value.status)) {
        const task = client.pending.get(value.messageId);
        if (task) {
          clearTimeout(task.timer); client.pending.delete(value.messageId);
          task.resolve({ messageId: value.messageId, status: value.status,
            ...(value.status === 'rejected' && typeof value.reason === 'string' && { reason: value.reason.slice(0, 300) }) });
        }
      } else if (value.type === 'request' && validId(value.requestId) && typeof value.method === 'string') {
        if (client.requests.has(value.requestId) || !makeReceiptRoom(client.requests, 4000)) return socket.destroy();
        const request = { settled: false };
        client.requests.set(value.requestId, request);
        const broker = brokerMethods.has(value.method);
        if (broker) {
          if (workerOf(client.run.agent)?.brokerMethod !== value.method || client.brokerRequested) {
            request.settled = true;
            return send({ type: 'result', requestId: value.requestId, ok: false, error: 'run_binding_rejected' });
          }
          client.brokerRequested = true;
        }
        const handler = value.method === 'control.finish' ? async (_run, payload) => client.control
          ? client.control({ type: 'finish', ...(payload?.allowContinuation === false && { allowContinuation: false }) }) : { status: 'delivered' }
          : value.method === 'control.deliver' ? async (run, payload) => {
          if (!client.control || !validId(payload?.messageId) || !['intervene', 'stop'].includes(payload.type)) throw new Error('control_unavailable');
          const previous = client.delivered.get(payload.messageId), signature = JSON.stringify(payload);
          if (previous) { if (previous.signature !== signature) throw new Error('message_id_conflict'); return previous.promise; }
          if (!makeReceiptRoom(client.delivered, 2000)) throw new Error('control_limit');
          return rememberReceipt(client.delivered, payload.messageId, signature, Promise.resolve().then(() => client.control(payload)));
        } : handlers.get(value.method);
        return respond(value, handler, request, broker);
      }
    };
    async function respond({ requestId, payload }, handler, request, broker) {
      try {
        if (!handler) return send({ type: 'result', requestId, ok: false, error: 'unsupported_request' });
        const result = await handler(client.run, payload, {
          supportsFinish: client.supportsFinish,
          waitOnClose(task) { track(drains, task); },
          // Closing an existing runtime publishes its last events even after the helper has disconnected.
          emit(event) { if (!socket.destroyed) send({ type: 'event', requestId, event }); },
          onControl(fn) {
            if (socket.destroyed) throw new Error('control_disconnected');
            client.control = fn;
            return () => { if (client.control === fn) client.control = null; };
          },
        });
        if (!socket.destroyed) send({ type: 'result', requestId, ok: true, value: result });
      } catch (error) { if (!socket.destroyed) send({ type: 'result', requestId, ok: false, ...failedResult(error) }); }
      finally { request.settled = true; if (broker) client.control = null; }
    }
    async function registerLead(value) {
      registering = true;
      // Credentials are consumed by main's resolver, never retained.
      const result = await resolveRun({ leadControl: true, projectId: value.projectId, sessionKey: value.sessionKey, capability: value.capability,
        cwd: value.cwd });
      if (socket.destroyed) return;
      const lead = result?.lead;
      if (!lead?.local || lead.projectId !== value.projectId || !path.isAbsolute(lead.cwd || '')) {
        return refuse(undefined, result?.refused, result?.leadMode);
      }
      client = { lead };
      // A watch request reads GitHub before it answers (10 s per gh call, more for failed runs' jobs), so it waits longer than an answer.
      socket.setTimeout(60000);
      send({ type: 'registered' });
    }
    send = frames(socket, value => { void handle(value).catch(() => socket.destroy()); }, () => {
      sockets.delete(socket);
      if (!client || client.lead) return;
      const runId = client.run.runId;
      if (clients.get(runId) === client) clients.delete(runId);
      const pending = [...client.pending];
      client.pending.clear();
      client.requests.clear();
      client.delivered.clear();
      for (const [messageId, task] of pending) { clearTimeout(task.timer); task.resolve({ messageId, status: 'unknown' }); }
      if (!clients.has(runId)) scheduleReceiptCleanup(runId);
      disconnect(client);
    });
    // The helper gives up on registration after 2 s; this idle limit is longer, so the helper's wait is the one that ends it.
    socket.setTimeout(2500, () => socket.destroy());
    if (registration) void handle(registration).catch(() => socket.destroy());
  }
  return {
    accept,
    // Aborted as the app begins to quit (leave), before close: a broker then tells no role's helper what the quit does to its session.
    leaving: leaving.signal,
    leave() { leaving.abort(); },
    async listen() {
      if (server) return { address };
      const name = `agx-control-${randomUUID()}`;
      if (process.platform === 'win32') address = `\\\\.\\pipe\\${name}`;
      else {
        const prefix = path.join(os.tmpdir(), 'agx-control-');
        socketDirectory = fs.mkdtempSync(Buffer.byteLength(prefix) + 18 > 100 ? '/tmp/agx-control-' : prefix);
        address = path.join(socketDirectory, 'control.sock');
      }
      server = net.createServer(socket => accept(socket));
      try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(address, resolve); });
        if (socketDirectory) fs.chmodSync(address, 0o600);
      } catch (error) {
        const failed = server; server = null;
        closeListener(failed);
        throw error;
      }
      return { address };
    },
    onRequest(type, handler) { handlers.set(type, handler); return () => handlers.delete(type); },
    pushControl(runId, control) {
      if (!validId(control?.messageId) || !['intervene', 'stop'].includes(control.type) || control.type === 'intervene' && (typeof control.text !== 'string' || !control.text.trim() || control.text.length > 4000)) return Promise.reject(new Error('invalid_control'));
      const key = `${runId}:${control.messageId}`, signature = JSON.stringify(control), prior = receipts.get(key);
      if (prior) return prior.signature === signature ? prior.promise : Promise.reject(new Error('message_id_conflict'));
      if (!makeReceiptRoom(receipts, 10000)) return Promise.reject(new Error('control_limit'));
      const client = clients.get(runId);
      const promise = !client ? Promise.resolve({ messageId: control.messageId, status: 'queued' }) : new Promise(resolve => {
        const timer = setTimeout(() => {
          const { messageId } = control;
          if (control.type !== 'intervene' || control.room !== true) {
            client.pending.delete(messageId);
            return resolve({ messageId, status: 'unknown' });
          }
          // The caller gets its timeout now. Keep this slot in the bounded receipt cache until this connection answers or closes.
          const cached = receipts.get(key);
          if (!cached) {
            client.pending.delete(messageId);
            return resolve({ messageId, status: 'unknown' });
          }
          const late = Promise.withResolvers();
          cached.waiting = true;
          client.pending.set(messageId, { resolve(result) {
            cached.waiting = false;
            cached.promise = Promise.resolve(result);
            cached.settled = true;
            late.resolve({ ...result, runId });
          } });
          resolve({ messageId, status: 'unknown', late: late.promise });
        }, pushMs);
        timer.unref?.();
        client.pending.set(control.messageId, { resolve, timer });
        try {
          // The push is a wake-up. The helper obtains the actual control from its durable inbox.
          client.send({ type: 'control.push', messageId: control.messageId, at: now() });
        } catch { clearTimeout(timer); client.pending.delete(control.messageId); resolve({ messageId: control.messageId, status: 'unknown' }); }
      });
      return rememberReceipt(receipts, key, signature, promise);
    },
    async close() {
      closed = true;
      for (const timer of receiptTimers.values()) clearTimeout(timer);
      receiptTimers.clear();
      for (const socket of sockets) socket.destroy();
      closeListener(server);
      // A socket may emit close later. Start its disconnect once before taking the shutdown snapshot.
      for (const client of clients.values()) {
        for (const task of client.pending.values()) clearTimeout(task.timer);
        disconnect(client);
      }
      try {
        const [workers, controls] = await Promise.all([Promise.allSettled(drains), Promise.allSettled(disconnects)]);
        const failed = [...workers, ...controls].find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        return workers;
      } finally {
        for (const timer of receiptTimers.values()) clearTimeout(timer);
        receiptTimers.clear();
        receipts.clear();
      }
    },
  };
}

// onReadOnly: main says that this run may only read. It is heard before the answer to the registration; an older main never says it.
function connectDispatchControl({ address, runId, projectId, sessionKey, capability, cwd, agent, allow, readOnly = false, leadControl,
  onControl = async () => 'queued', onEvent = () => {}, onDisconnect = () => {}, onReadOnly = () => {}, timeout = 2000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address), pending = new Map();
    let registered = false, connected = false, failure, counter = 0, serial = Promise.resolve();
    const unavailable = category => Object.assign(new Error('control_unavailable'), {
      stage: connected ? 'control_register' : 'control_connect', category });
    socket.once('error', error => { failure ||= unavailable(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM'].includes(error.code) ? error.code : 'socket_error'); });
    const timer = setTimeout(() => { failure = unavailable('timeout'); socket.destroy(); reject(failure); }, timeout);
    const send = frames(socket, value => {
      if (!registered && ['registered', 'refused'].includes(value.type) && value.runId === runId && value.readOnly === true) onReadOnly();
      if (!registered && value.type === 'registered' && value.runId === runId) {
        registered = true; clearTimeout(timer);
        if (typeof value.accountKey === 'string' && /^[a-f\d]{64}$/.test(value.accountKey)) client.accountKey = value.accountKey;
        resolve(client);
      }
      else if (!registered && value.type === 'refused' && value.runId === runId) {
        failure = unavailable(registrationCodes.has(value.code) ? value.code : 'dispatch.control_unbound');
        if (registrationCodes.has(value.code) && leadModes.has(value.leadMode)) failure.leadMode = value.leadMode;
        clearTimeout(timer); reject(failure); socket.destroy();
      } else if (registered && value.type === 'control.push') {
        serial = serial.catch(() => {}).then(async () => {
          let receipt;
          try { receipt = await onControl(value.messageId); } catch { receipt = 'unknown'; }
          const result = typeof receipt === 'string' ? { status: receipt } : receipt;
          send({ type: 'receipt', messageId: value.messageId, status: status(result?.status) ? result.status : 'unknown',
            ...(result?.status === 'rejected' && typeof result.reason === 'string' && { reason: result.reason.slice(0, 300) }) });
        });
        void serial.catch(() => {});
      } else if (registered && value.type === 'event') onEvent(value.event);
      else if (registered && value.type === 'result') {
        const task = pending.get(value.requestId); if (!task) return;
        pending.delete(value.requestId);
        if (value.ok) task.resolve(value.value); else task.reject(resultError(value));
      }
    }, () => {
      clearTimeout(timer);
      if (!registered) reject(failure || unavailable('registration_closed'));
      else onDisconnect();
      for (const task of pending.values()) task.reject(Object.assign(new Error('control_disconnected'), { uncertain: true }));
      pending.clear();
    });
    const client = {
      accountKey: null,
      get connected() { return registered && !socket.destroyed; },
      request(method, payload) {
        return new Promise((resolve, reject) => {
          const requestId = String(++counter); pending.set(requestId, { resolve, reject });
          try { send({ type: 'request', requestId, method, payload }); } catch (error) { pending.delete(requestId); reject(error); }
        });
      }, close() { socket.destroy(); },
    };
    socket.once('connect', () => {
      connected = true;
      try {
        send({ type: 'register', runId, projectId, sessionKey, capability, cwd, agent, allow, readOnly, leadControl, finishProtocol: 1 });
      } catch { socket.destroy(); }
    });
  });
}

// One request on a short control connection with the pane's credentials from its bootstrap file.
async function requestControl(bootstrap, registration, method, payload) {
  if (!bootstrap || fs.statSync(bootstrap).size > 256 * 1024) throw new Error('Role control is unavailable.');
  const { controlAddress: address, projectId, sessionKey, controlCapability: capability } = JSON.parse(fs.readFileSync(bootstrap, 'utf8').replace(/^﻿/, ''));
  if (!address || !sessionKey || !capability) throw new Error('Role control is unavailable.');
  const client = await connectDispatchControl({ ...registration, address, projectId, sessionKey, capability });
  try { return await client.request(method, payload); }
  finally { client.close(); }
}

// Ends what a CLI that has exited left in its process group (macOS, Linux), after a moment to leave by itself: a tool server may
// still be saving. A group keeps its number while a member runs, so without its leader it is still the CLI's; a living process of
// that number is a stranger who got it after the group had emptied. `now` of the answer skips the moment.
const LEAVE_MS = 500;
function endLeftGroup(pid) {
  const { promise: ended, resolve } = Promise.withResolvers();
  if (process.platform === 'win32') { resolve(); return { ended, now() {} }; }
  const now = () => {
    clearTimeout(timer);
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') try { process.kill(-pid, 'SIGKILL'); } catch { /* Nothing of it runs. */ } }
    resolve();
  };
  const timer = setTimeout(now, LEAVE_MS);
  return { ended, now };
}

// A role's helper on Windows first joins a job of its own (integration/process-job.cs): whatever ends the helper, all the role
// started ends with it. Everything the run has to save is saved before the helper ends by itself.
const JOIN_TIMEOUT_MS = 5000, LEFT_OPEN_MS = 3000;
function joinOwnJob(folder) {
  const file = path.join(folder, 'process-job.exe');
  if (process.platform !== 'win32' || !fs.existsSync(file)) return Promise.resolve();
  return new Promise(resolve => {
    execFile(file, ['attach'], { windowsHide: true, timeout: JOIN_TIMEOUT_MS }, (error, _stdout, stderr) => {
      if (error) console.error(`This role is in no job of its own, what it starts may outlive it: ${stderr.trim() || error.message}`);
      resolve();
    });
  });
}

// The program of a detached run's helper process (dispatch.cjs startDetached); `load` gives that module. What stops it before its
// run reports goes to its log with the stack and the code.
function runHelper(load, dispatchFile, receiptFile) {
  const report = error => console.error((error?.stack || error?.message || String(error)) + (error?.code ? ` (code ${error.code})` : ''));
  const fail = error => { report(error); process.exit(1); };
  process.on('uncaughtException', fail).on('unhandledRejection', fail);
  const joined = joinOwnJob(path.dirname(dispatchFile)), { runDetached } = load();
  joined.then(() => runDetached(receiptFile, { pinnedSeats: true })).then(code => { process.exitCode = code; })
    .catch(error => { report(error); process.exitCode = 1; })
    // A pipe held by a program the role left would keep the helper, and that program with it.
    .finally(() => setTimeout(() => process.exit(), LEFT_OPEN_MS).unref());
}

// The app's main process, as it wrote itself down beside the bootstrap files. Null when nothing was written.
const MAIN_PROCESS_FILE = 'main-process.json';
function mainProcess(env) {
  if (process.platform !== 'win32' || !env.AGENTRIX_BOOTSTRAP) return null;
  try {
    const { pid, startedAt } = JSON.parse(fs.readFileSync(path.join(path.dirname(env.AGENTRIX_BOOTSTRAP), MAIN_PROCESS_FILE), 'utf8'));
    return Number.isSafeInteger(pid) && Number.isSafeInteger(startedAt) ? { pid, startedAt } : null;
  } catch { return null; }
}
const recordMainProcess = folder => fs.writeFileSync(path.join(folder, MAIN_PROCESS_FILE),
  JSON.stringify({ pid: process.pid, startedAt: Math.round(Date.now() - process.uptime() * 1000) }), { mode: 0o600 });

// The lead's CLI and all it starts are in a job that ends with that CLI, and a role must not: its helper starts as a child of main.
// `launch` stands in for spawn; process-job.exe waits for the helper in its place until `release`. When it cannot, spawn starts it.
function outsideLauncher(env, folder) {
  const main = mainProcess(env), file = path.join(folder, 'process-job.exe');
  // A role started the plain way ends with the lead's CLI: its log says so, or its lost work has no explanation.
  const plainly = (command, args, options, why) => {
    const log = options.stdio?.[2];
    try { if (Number.isInteger(log)) fs.writeSync(log, `\nStarted inside the lead's process tree (${why}): this role ends if the lead's CLI does.\n`); } catch {}
    return spawn(command, args, options);
  };
  // Nothing to escape: no app started this process, or it is main itself.
  if (process.platform !== 'win32' || !env.AGENTRIX_BOOTSTRAP || main?.pid === process.pid) return { launch: spawn, release() {} };
  if (!main || !fs.existsSync(file)) {
    const why = main ? 'process-job.exe is missing' : 'the main process is not on record';
    return { launch: (...call) => plainly(...call, why), release() {} };
  }
  let proxy;
  const launch = (command, args, options) => {
    const child = new EventEmitter();
    let unref = false, plain = null;
    child.kill = () => { if (plain) return plain.kill(); try { return process.kill(child.pid); } catch { return false; } };
    child.unref = () => { unref = true; for (const item of [proxy, proxy.stdin, proxy.stdout, plain]) item?.unref?.(); };
    const started = pid => { child.pid = pid; child.emit('spawn'); };
    proxy = spawn(file, ['under', String(main.pid), String(main.startedAt), command, ...args], { ...options, detached: false, stdio: ['pipe', 'pipe', options.stdio[2]] });
    let failed = false;
    const instead = () => {
      if (failed || child.pid) return;
      failed = true;
      try { plain = plainly(command, args, options, 'the start under the main process failed'); } catch (error) { child.emit('error', error); return; }
      plain.once('spawn', () => started(plain.pid)).once('error', error => child.emit('error', error)).once('exit', (...end) => child.emit('exit', ...end));
      if (unref) plain.unref();
    };
    proxy.stdin?.on('error', () => {});
    proxy.stdout?.once('data', text => started(Number(text)));
    proxy.once('error', instead);
    proxy.once('close', code => { if (child.pid && !plain) child.emit('exit', code, null); else instead(); });
    return child;
  };
  return { launch, release: () => proxy?.stdin?.destroy() };
}

module.exports = { createDispatchControl, connectDispatchControl, requestControl, endLeftGroup, runHelper, recordMainProcess, outsideLauncher };
