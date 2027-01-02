const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { text, validImages } = require('./validate.cjs');
const { createEventStream } = require('./events.cjs');
const { createItemBundles } = require('./item-bundles.cjs');
const { validModel, EFFORT } = require('../routing/seat-rules.mjs');
const { READ_ONLY_MODE } = require('../claude-runtime/decide.cjs');
const { refusalHint } = require('../cli-adapters/workers.cjs');
const { withoutShims } = require('../../shared/agentrix-shims.cjs');
const { releasesStart, lowerPriority } = require('../resources/role-starts.cjs');
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACP_WORKER = 'agy-acp.run';
// The role brief is the helper's whole startup prompt; its limit is this request's own, not a renderer input default.
const WORKER_PROMPT_LIMIT = 262144;
const MAX_BROKER_IMAGES = 4;
const MAX_BROKER_IMAGE_BYTES = 4 * 1024 * 1024;
const BROKER_IMAGE_EXPIRED = '图片附件已过期或不可用，请重新发送。';
const WORKER_FIELDS = ['prompt', 'systemPrefix', 'model', 'effort', 'fast', 'resume', 'images', 'imageRefs', 'out', 'permission', 'roleResultFolder', 'commands'];
const FIELD_NAME = /^[A-Za-z][\w-]{0,39}$/;
const optional = test => value => value === undefined || test(value);
const validImageRefs = value => value === undefined
  || Array.isArray(value) && value.length <= MAX_BROKER_IMAGES && value.every(ref => typeof ref === 'string' && SESSION_ID.test(ref));
// Each provider's field checks after the prompt, in the order a failure is told.
const sharedChecks = model => ({
  model: optional(model),
  effort: optional(value => typeof value === 'string' && EFFORT.test(value)),
  commands: optional(value => value === false),
  images: validImages,
  imageRefs: value => value === undefined,
  roleResultFolder: optional(value => text(value, 4096) && path.isAbsolute(value)),
  resume: value => value == null || typeof value === 'string' && SESSION_ID.test(value),
  systemPrefix: value => value === undefined,
});
const CLAUDE_CHECKS = { ...sharedChecks(validModel), imageRefs: validImageRefs, fast: optional(value => typeof value === 'boolean'),
  systemPrefix: optional(value => typeof value === 'string' && !value.includes('\0')),
  permission: value => value == null || ['plan', READ_ONLY_MODE, 'acceptEdits'].includes(value) };

function dataUrlBytes(url) {
  const comma = url.indexOf(',');
  if (comma < 0) return Infinity;
  const body = url.slice(comma + 1);
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.floor(body.length * 3 / 4) - padding;
}

async function resolveBrokerImageSet(resolveBrokerImages, run, refs) {
  if (!refs?.length) return { images: undefined, consume: null };
  if (typeof resolveBrokerImages !== 'function') throw Object.assign(new Error(BROKER_IMAGE_EXPIRED), { code: 'image_expired' });
  const resolved = await resolveBrokerImages(run, refs);
  const images = Array.isArray(resolved?.images) ? resolved.images : null;
  const consume = typeof resolved?.consume === 'function' ? resolved.consume : null;
  if (!images?.length || images.length > MAX_BROKER_IMAGES || !validImages(images)
    || images.reduce((sum, url) => sum + dataUrlBytes(url), 0) > MAX_BROKER_IMAGE_BYTES || !consume) {
    throw Object.assign(new Error(BROKER_IMAGE_EXPIRED), { code: 'image_expired' });
  }
  return { images: [...images], consume };
}

// The limit holds for the whole brief: the task prompt with the shared part a Claude role takes as its system prompt's addition.
function promptProblem(prompt, systemPrefix = '') {
  if (typeof prompt !== 'string' || !prompt) return 'the task prompt is missing';
  const length = prompt.length + (typeof systemPrefix === 'string' ? systemPrefix.length : 0);
  if (length > WORKER_PROMPT_LIMIT) return `the task prompt is ${length} characters, over the ${WORKER_PROMPT_LIMIT} limit`;
  return prompt.includes('\0') ? 'the task prompt contains a NUL character' : null;
}
// Names the first item a role start request fails on: the field and the measured size, never the request's own text.
function checkWorkerRequest(payload, checks) {
  const problem = (() => {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return 'the request is not an object';
    const extra = Object.keys(payload).find(key => !WORKER_FIELDS.includes(key));
    if (extra !== undefined) return `unexpected field ${FIELD_NAME.test(extra) ? extra : '(unnamed)'}`;
    const field = Object.keys(checks).find(key => !checks[key](payload[key]));
    return promptProblem(payload.prompt, payload.systemPrefix) ?? (field && `invalid field ${field}`);
  })();
  if (problem) throw Object.assign(new Error(`Invalid role start request: ${problem}.`), { code: 'invalid_worker_request' });
}

// A Claude or Antigravity role runs in main's environment. When this app was started inside another Agentrix's planner, that
// environment carries the planner's shims, whose BASH_ENV hook wraps every Bash command of the role (on Windows a long one
// is then refused). A role starts without them, as an owner's terminal does (withoutShims), then without this app's
// private session variables. In-process roles never had this app's own shims, run identity or depth, so dropping them takes nothing.
function workerEnvironment(env) {
  return Object.fromEntries(Object.entries(withoutShims(env)).filter(([name]) =>
    !/^AGENTRIX_(?:BOOTSTRAP|CONTROL|CAPABILITY|.*SESSION_KEY|ROOM_IMAGES_FILE$|STANDALONE_TEAM_ROOT$)|^CLAUDE_CODE_ENTRYPOINT$/i.test(name)));
}

function registerClaudeWorker({ control, claude, context = () => '', env = () => process.env, roleResultServer, resolveBrokerImages }) {
  return control.onRequest('claude-sdk.run', releasesStart(async (run, payload, stream) => {
    checkWorkerRequest(payload, CLAUDE_CHECKS);
    if (payload.images?.length && payload.imageRefs?.length) {
      throw Object.assign(new Error('Invalid role start request: invalid field imageRefs.'), { code: 'invalid_worker_request' });
    }
    const resolved = payload.imageRefs?.length ? await resolveBrokerImageSet(resolveBrokerImages, run, payload.imageRefs) : null;
    const runtimeEnv = workerEnvironment(env(run));
    // A role of an SSH project (`run.remote`, the channel its request came over, dispatch-registration.cjs): its session runs here
    // and its Claude Code on the server, in the role's folder there, on the server's own sign-in; its result server is the server's.
    const remote = run.remote;
    const spec = { ...(remote && { kind: 'ssh', channel: remote }), agent: 'claude', owner: 'dispatch', runtimeSessionId: randomUUID(), terminalId: run.runId, projectId: run.projectId, runId: run.runId,
      cwd: run.cwd, worktree: run.worktree || run.cwd, allow: run.allow, readOnly: run.readOnly, commands: payload.commands,
      model: payload.model, effort: payload.effort, fast: payload.fast, context: [payload.systemPrefix, context(run)].filter(Boolean).join('\n\n'), env: runtimeEnv,
      providerSessionId: payload.resume || null, permission: run.readOnly ? READ_ONLY_MODE : 'acceptEdits' };
    if (payload.roleResultFolder) {
      const server = roleResultServer?.(run.runId, payload.roleResultFolder);
      spec.roleServer = remote && server ? { ...server, ...remote.roleServer(run.runId, payload.roleResultFolder) } : server;
    }
    if (!remote) {
      await claude.refreshAvailability?.();
      const apiState = claude.apiState(run.projectId, null, 'dispatch');
      if (apiState.status !== 'ready') throw new Error(apiState.reason || 'Claude 当前不可用。');
    }
    // How this role is billed: the saved API key while it can be used, else Claude Code's own sign-in (always, on a server).
    const selected = remote ? 'subscription' : claude.route().billing;
    createEventStream(spec, event => stream.emit(event)).publish('path.changed', { previous: null, selected, reason: null });
    return driveWorker({ spec, payload, stream, leaving: control.leaving, create: onEvent => claude.create(spec, onEvent),
      initialImages: resolved?.images ?? payload.images, initialConsume: resolved?.consume ?? null,
      resolveImageRef: ref => resolveBrokerImageSet(resolveBrokerImages, run, [ref]) });
  }));
}

function registerAgyWorker({ control, adapterOf, adapterOfModel, runtimeOf, geminiDirOf = () => undefined, env = () => process.env, roleResultServer, readRoleResult }) {
  return control.onRequest(ACP_WORKER, releasesStart((run, payload, stream) => {
    const adapter = adapterOf(run.agent);
    if (adapter?.worker?.brokerMethod !== ACP_WORKER || run.local !== true) {
      throw Object.assign(new Error('Invalid role start request: this run cannot start an Antigravity role here.'), { code: 'invalid_worker_request' });
    }
    checkWorkerRequest(payload, sharedChecks(model => validModel(model) && adapterOfModel(model) === adapter));
    const scope = { cwd: run.cwd, allow: run.allow, readOnly: run.readOnly, commands: payload.commands };
    const context = [
      'Follow the role brief and use the Agentrix role tools to report your result.',
      run.readOnly ? 'This role is read-only.' : 'Write only to these project paths: ' + JSON.stringify(run.allow),
    ].join('\n');
    const roleServer = payload.roleResultFolder && roleResultServer?.(run.runId, payload.roleResultFolder);
    const spec = { ...scope, agent: adapter.manifest.id, owner: 'dispatch', kind: 'local', runtimeSessionId: randomUUID(),
      terminalId: run.runId, projectId: run.projectId, runId: run.runId, worktree: run.worktree || run.cwd,
      model: payload.model, effort: payload.effort, providerSessionId: payload.resume || null, geminiDir: geminiDirOf(run),
      env: workerEnvironment(env(run)), decidePermission: () => null,
      ...adapter.notes.startup(context).config, ...(roleServer && adapter.roleTools.config(roleServer)) };
    const events = createEventStream(spec, event => stream.emit(event));
    const publishRefusal = event => {
      const { reason, resolution, action } = event.payload;
      if (resolution !== 'denied' || !reason) return null;
      events.provider(event.providerSessionId);
      events.turn(event.turnId);
      const refusal = { action: action || 'Tool request', reason };
      events.publish('worker.refused', refusal, { itemId: event.itemId });
      return refusal;
    };
    const hasResult = roleServer && readRoleResult && (async () => (await readRoleResult(payload.roleResultFolder, run.runId))?.source === 'finish-role');
    const create = async emit => (await runtimeOf(adapter)).create(spec, emit);
    // This role has no shared runtime shutdown. Its request settles only after driveWorker closes the runtime.
    const worker = driveWorker({ spec, payload, stream, create, approval: { publishRefusal, hasResult } });
    stream.waitOnClose?.(worker);
    return worker;
  }));
}

function deniedTurnMessage({ action, reason }) {
  return `Agentrix denied this operation: ${action} (${reason}). ${refusalHint(reason)}Skip this operation, continue the task, and call finish_role with your result.`;
}

async function deliverWorkerIntervene(controlMessage, { spec, resolveImageRef, ended, send, consumeFor, pendingConsume, markPending, restore }) {
  const hasRef = controlMessage.imageRef !== undefined;
  if (!validImages(controlMessage.images) || hasRef && (!resolveImageRef || typeof controlMessage.imageRef !== 'string'
    || !SESSION_ID.test(controlMessage.imageRef) || controlMessage.images?.length)) {
    return { status: 'rejected', reason: 'invalid_images' };
  }
  if (ended()) return { status: 'rejected', reason: 'worker_ended' };
  let images = controlMessage.images, consume = null;
  if (hasRef) {
    try { ({ images, consume } = await resolveImageRef(controlMessage.imageRef)); }
    catch { return { status: 'rejected', reason: 'image_expired' }; }
    if (ended()) return { status: 'rejected', reason: 'worker_ended' };
  }
  const previous = markPending();
  if (consume) pendingConsume.set(controlMessage.messageId, consume);
  try {
    const internal = spec.kind !== 'ssh' && controlMessage.internal === true;
    const result = await send({ clientMessageId: controlMessage.messageId, text: controlMessage.text, images, ...(internal && { internal }) });
    if (result?.status === 'consumed') consumeFor(controlMessage.messageId);
    if (result.status === 'rejected') { pendingConsume.delete(controlMessage.messageId); restore(previous); }
    return result.status === 'rejected' ? { ...result, reason: result.reason || 'input_rejected' } : result.status;
  } catch (error) { pendingConsume.delete(controlMessage.messageId); restore(previous); throw error; }
}

async function continueDeniedTurn(approval, runtime, { denied, ready, mark }) {
  const saved = await approval.hasResult().catch(() => true);
  if (!ready() || saved) return false;
  mark();
  try {
    const next = await runtime.send({ clientMessageId: randomUUID(), text: deniedTurnMessage(denied) });
    return !!next && next.status !== 'rejected';
  } catch { return false; /* The completed turn remains the result when the continuation cannot be sent. */ }
}

const TURN_NEUTRAL = new Set(['end_turn', 'cancelled', 'missing_stop_reason']);
function eventFailureReason(event) {
  if (event.type === 'error' && !event.replay && typeof event.payload?.code === 'string' && event.payload.code) return event.payload.code;
  if (event.type === 'turn.completed' && event.payload.status !== 'completed') {
    const reason = (typeof event.payload.error === 'string' && event.payload.error)
      || (typeof event.payload.terminalReason === 'string' && event.payload.terminalReason) || null;
    if (reason && !TURN_NEUTRAL.has(reason)) return reason;
  }
  return null;
}
function workerOutcome(status, reason, cancelled) {
  return status === 'completed' || cancelled === 'stop' || !reason ? { status } : { status, reason, detail: reason };
}
function stateFinishReason(state, payloadReason, failureReason) {
  return (typeof payloadReason === 'string' && payloadReason) || failureReason || (state === 'disconnected' ? 'disconnected' : null);
}

// leaving: aborted once the quit ends the runtime's sessions. What the session of a role still at work says from then on is no end of its
// own, so nothing more goes out and the run stays open until its connection closes. One that had ended by then still tells its end.
async function driveWorker({ spec, payload, stream, create, approval, leaving, initialImages = payload.images, initialConsume = null, resolveImageRef = null }) {
  let finish, finishRequested = false, done = false, state = 'starting', outcome = 'failed', failureReason = null;
  let runtime, closing, cancelled, refusal, continued = false, settled = false, cutOff = false;
  const pendingConsume = new Map(), openRequests = new Set(), bundles = createItemBundles(event => stream.emit(event));
  // The stuck check (agents/member-stuck.cjs) leaves a role alone while the owner is asked; its silence counts from the answer.
  const tellAwaiting = ({ type, payload: { requestId } }) => {
    const before = openRequests.size > 0;
    if (type === 'request.opened') openRequests.add(requestId); else openRequests.delete(requestId);
    const awaitingOwner = openRequests.size > 0;
    if (awaitingOwner === before) return;
    createEventStream(spec, bundles.emit).publish('worker.activity', { awaitingOwner, ...(!awaitingOwner && { lastMessageAt: Date.now() }) });
  };
  const consumeFor = id => { const fn = pendingConsume.get(id); if (!fn) return; pendingConsume.delete(id); try { fn(); } catch {} };
  const close = () => runtime && (closing ??= Promise.resolve().then(() => runtime.close()));
  const ended = () => !runtime || cancelled || ['failed', 'stopped', 'stopping', 'disconnected'].includes(state);
  const cancelStatus = () => cancelled === 'stop' ? 'interrupted' : 'failed';
  const resultOf = (status, reason = failureReason) => workerOutcome(status, reason, cancelled);
  const completed = new Promise(resolve => { finish = result => { settled = true; resolve(result); }; });
  const leave = () => { if (!done && !settled && !cancelled) { bundles.flush(); cutOff = true; } };
  const onEvent = event => {
    if (cutOff) return;
    if (event.type === 'worker.activity' && spec.kind !== 'ssh') lowerPriority(event.payload.workerPid);
    if (event.type === 'input.receipt' && event.payload?.status === 'consumed') consumeFor(event.payload.clientMessageId);
    if (event.type === 'turn.started') { done = false; finishRequested = false; refusal = null; failureReason = null; }
    else if (event.type === 'error') failureReason = eventFailureReason(event) || failureReason;
    else if (event.type === 'turn.completed') { done = true; outcome = event.payload.status; failureReason ??= eventFailureReason(event); }
    // Control can be delivered synchronously while emit handles turn.completed.
    bundles.emit(event);
    if (spec.kind !== 'ssh' && !event.replay && ['request.opened', 'request.resolved'].includes(event.type)) tellAwaiting(event);
    if (event.type === 'request.resolved' && !event.replay) refusal ??= approval?.publishRefusal(event);
    if (event.type !== 'session.state') return;
    state = event.payload.state;
    const reason = stateFinishReason(state, event.payload.reason, failureReason);
    if (state === 'idle' && done && (!stream.supportsFinish || finishRequested)) finish(resultOf(outcome));
    else if (state === 'stopped') finish(resultOf(cancelled ? cancelStatus() : done ? outcome : 'failed', reason));
    else if (['failed', 'disconnected'].includes(state)) finish(resultOf('failed', reason));
  };
  const unsubscribe = stream.onControl(async controlMessage => {
    if (controlMessage.type === 'disconnect' || controlMessage.type === 'stop') {
      cancelled ??= controlMessage.type;
      bundles.flush();
      try { await close(); return 'delivered'; }
      finally { finish(resultOf(cancelStatus())); }
    }
    if (controlMessage.type === 'finish') {
      if (!done) return { status: 'queued' };
      if (state === 'idle' && refusal && !continued && !cancelled && approval?.hasResult && controlMessage.allowContinuation !== false) {
        const denied = refusal;
        const ok = await continueDeniedTurn(approval, runtime, {
          denied, ready: () => done && state === 'idle' && !cancelled && !continued && refusal === denied, mark: () => { continued = true; },
        });
        if (ok) return { status: 'queued', continued: true };
        if (!done || state !== 'idle' || cancelled) return { status: 'queued' };
      }
      finishRequested = true;
      if (state !== 'idle' || !done) return { status: 'queued' };
      finish(resultOf(outcome)); return { status: 'delivered' };
    }
    if (controlMessage.type === 'intervene') {
      return deliverWorkerIntervene(controlMessage, { spec, resolveImageRef, ended, send: input => runtime.send(input), consumeFor, pendingConsume,
        markPending: () => { const previous = { done, finishRequested }; finishRequested = false; done = false; return previous; },
        restore: previous => { done = previous.done; finishRequested = previous.finishRequested; if (state === 'idle' && done && finishRequested) finish(resultOf(outcome)); } });
    }
    return 'rejected';
  });
  leaving?.addEventListener('abort', leave);
  if (leaving?.aborted) leave();
  try {
    if (cutOff) return await completed;
    runtime = await create(onEvent);
    if (cancelled) return await completed;
    await runtime[payload.resume ? 'resume' : 'start'](spec);
    if (cancelled) return await completed;
    const startMessageId = randomUUID();
    if (initialConsume) pendingConsume.set(startMessageId, initialConsume);
    const receipt = await runtime.send({ clientMessageId: startMessageId, text: payload.prompt, images: initialImages });
    if (receipt?.status === 'consumed') consumeFor(startMessageId);
    if (receipt?.status === 'rejected') {
      pendingConsume.delete(startMessageId);
      if (initialImages?.length) {
        const code = receipt.reason?.includes('没有提供图片输入') ? 'image_unsupported' : 'image_rejected';
        throw Object.assign(new Error(receipt.reason || '这个角色收不了图片：当前会话拒绝了附件。'), { code });
      }
      if (approval) finish(resultOf('failed', receipt.reason || 'input_rejected'));
    }
    return await completed;
  } catch (error) {
    if (cancelled || cutOff) return await completed;
    settled = true;
    throw error;
  } finally {
    // Unconsumed broker image refs stay stashed so an automatic --resume segment can still resolve them.
    pendingConsume.clear(); unsubscribe?.(); leaving?.removeEventListener('abort', leave);
    try { await close(); } finally { bundles.flush(); }
    if (runtime?.executionExited === true) createEventStream(spec, bundles.emit).publish('worker.activity', { executionExited: true });
  }
}
module.exports = { registerClaudeWorker, registerAgyWorker };
