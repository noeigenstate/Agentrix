const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { text, validImages } = require('./validate.cjs');
const { choosePath } = require('./routing.cjs');
const { createEventStream } = require('./events.cjs');
const { validModel, EFFORT } = require('../routing/seat-rules.mjs');
const { READ_ONLY_MODE } = require('../claude-runtime/decide.cjs');
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACP_WORKER = 'agy-acp.run';
// The role brief is the helper's whole startup prompt; its limit is this request's own, not a renderer input default.
const WORKER_PROMPT_LIMIT = 262144;
const WORKER_FIELDS = ['prompt', 'model', 'effort', 'fast', 'resume', 'images', 'out', 'permission', 'roleResultFolder', 'commands'];
const FIELD_NAME = /^[A-Za-z][\w-]{0,39}$/;
const optional = test => value => value === undefined || test(value);
// Each provider's field checks after the prompt, in the order a failure is told.
const sharedChecks = model => ({
  model: optional(model),
  effort: optional(value => typeof value === 'string' && EFFORT.test(value)),
  commands: optional(value => value === false),
  images: validImages,
  roleResultFolder: optional(value => text(value, 4096) && path.isAbsolute(value)),
  resume: value => value == null || typeof value === 'string' && SESSION_ID.test(value),
});
const CLAUDE_CHECKS = { ...sharedChecks(validModel), fast: optional(value => typeof value === 'boolean'),
  permission: value => value == null || ['plan', READ_ONLY_MODE, 'acceptEdits'].includes(value) };

function promptProblem(prompt) {
  if (typeof prompt !== 'string' || !prompt) return 'the task prompt is missing';
  if (prompt.length > WORKER_PROMPT_LIMIT) return `the task prompt is ${prompt.length} characters, over the ${WORKER_PROMPT_LIMIT} limit`;
  return prompt.includes('\0') ? 'the task prompt contains a NUL character' : null;
}
// Names the first item a role start request fails on: the field and the measured size, never the request's own text.
function checkWorkerRequest(payload, checks) {
  const problem = (() => {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return 'the request is not an object';
    const extra = Object.keys(payload).find(key => !WORKER_FIELDS.includes(key));
    if (extra !== undefined) return `unexpected field ${FIELD_NAME.test(extra) ? extra : '(unnamed)'}`;
    const field = Object.keys(checks).find(key => !checks[key](payload[key]));
    return promptProblem(payload.prompt) ?? (field && `invalid field ${field}`);
  })();
  if (problem) throw Object.assign(new Error(`Invalid role start request: ${problem}.`), { code: 'invalid_worker_request' });
}

function workerEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^AGENTRIX_(?:BOOTSTRAP|CONTROL|CAPABILITY|.*SESSION_KEY)|^CLAUDE_CODE_ENTRYPOINT$/i.test(name)));
}

// terminals: main's worker terminals (worker-terminals/BOUNDARY.md); a local terminal lead's worker runs in one of them.
function registerClaudeWorker({ control, claude, settings, terminals = null, context = () => '', env = () => process.env, roleResultServer }) {
  return control.onRequest('claude-sdk.run', async (run, payload, stream) => {
    checkWorkerRequest(payload, CLAUDE_CHECKS);
    const runtimeSessionId = randomUUID();
    const runtimeEnv = workerEnvironment(env(run));
    const spec = { agent: 'claude', owner: 'dispatch', runtimeSessionId, terminalId: run.runId, projectId: run.projectId, runId: run.runId,
      cwd: run.cwd, worktree: run.worktree || run.cwd, allow: run.allow, readOnly: run.readOnly, commands: payload.commands,
      model: payload.model, effort: payload.effort, fast: payload.fast, context: context(run), env: runtimeEnv,
      providerSessionId: payload.resume || null, permission: run.readOnly ? READ_ONLY_MODE : 'acceptEdits' };
    const pathEvent = reason => createEventStream(spec, event => stream.emit(event)).publish('path.changed', { previous: null, selected: 'terminal', reason });
    // Only a local terminal lead's worker is billed like its terminal; an SSH one keeps the CLI path.
    const terminal = run.leadMode === 'terminal' && run.local === true && terminals;
    if (run.leadMode === 'terminal' && !terminal) { pathEvent('terminal lead (subscription)'); return; }
    if (payload.roleResultFolder) spec.roleServer = roleResultServer?.(run.runId, payload.roleResultFolder);
    let claudePath = null;
    if (!terminal) {
      await claude.refreshAvailability?.();
      claudePath = run.leadMode === 'native' ? 'api-only' : settings().claudePath;
      const apiState = claude.apiState(run.projectId, null, 'dispatch');
      const selection = choosePath({ agent: 'claude', claudePath, apiState });
      if (selection.path === 'terminal') { pathEvent(selection.reason); return; }
      if (!selection.path) throw new Error(apiState.reason || 'Claude API 路径当前不可用。');
      // Descendant helpers may remove only authentication supplied by this SDK parent.
      runtimeEnv.AGENTRIX_SDK_PARENT = '1';
    }
    const create = onEvent => terminal ? terminal.create(run, spec, createEventStream(spec, onEvent)) : claude.create(spec, onEvent);
    const startupFallback = error => terminal && error.beforeInput === true ? error.code || error.message
      : claudePath === 'api-then-terminal' && (error.code === 'native_cli_required' || error.beforeInput === true)
        ? error.beforeInput ? error.message : error.code : null;
    return driveWorker({ spec, payload, stream, create, startupFallback, pathEvent });
  });
}

function registerAgyWorker({ control, adapterOf, adapterOfModel, runtimeOf, geminiDir, env = () => process.env, roleResultServer, readRoleResult }) {
  return control.onRequest(ACP_WORKER, (run, payload, stream) => {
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
      model: payload.model, effort: payload.effort, providerSessionId: payload.resume || null, geminiDir,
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
    return driveWorker({ spec, payload, stream, create, approval: { publishRefusal, hasResult } });
  });
}

function deniedTurnMessage({ action, reason }) {
  return `Agentrix denied this operation: ${action} (${reason}). Skip this operation, continue the task, and call finish_role with your result.`;
}

async function driveWorker({ spec, payload, stream, create, startupFallback, pathEvent, approval }) {
  let finish, finishRequested = false, done = false, state = 'starting', outcome = 'failed';
  let runtime, closing, cancelled, refusal, continued = false;
  const close = () => runtime && (closing ??= Promise.resolve().then(() => runtime.close()));
  const cancelStatus = () => cancelled === 'stop' ? 'interrupted' : 'failed';
  const identityFailure = [];
  // The fallback decision is made only while the task is being handed over; later startup errors are the run's own.
  let deciding = !!startupFallback;
  const completed = new Promise(resolve => { finish = resolve; });
  const onEvent = event => {
    // Do not end the helper before the safe startup fallback decision reaches it; what follows a held error keeps its order.
    if (deciding && (event.type === 'error' && event.payload.stage === 'startup' || identityFailure.length)) {
      identityFailure.push(event); return;
    }
    if (event.type === 'turn.started') { done = false; finishRequested = false; refusal = null; }
    if (event.type === 'turn.completed') { done = true; outcome = event.payload.status; }
    // Control can be delivered synchronously while emit handles turn.completed.
    stream.emit(event);
    if (event.type === 'request.resolved' && !event.replay) {
      const denied = approval?.publishRefusal(event);
      refusal ??= denied;
    }
    if (event.type === 'session.state') {
      state = event.payload.state;
      if (state === 'idle' && done && (!stream.supportsFinish || finishRequested)) finish({ status: outcome });
      if (state === 'stopped') finish({ status: cancelled ? cancelStatus() : done ? outcome : 'failed' });
      if (['failed', 'disconnected'].includes(state)) finish({ status: 'failed' });
    }
  };
  const unsubscribe = stream.onControl(async controlMessage => {
    if (controlMessage.type === 'answer-role') return runtime?.answerRole?.(controlMessage) ?? { status: 'rejected', reason: 'not_waiting' };
    if (controlMessage.type === 'disconnect' || controlMessage.type === 'stop') {
      cancelled ??= controlMessage.type;
      try { await close(); return 'delivered'; }
      finally { finish({ status: cancelStatus() }); }
    }
    if (controlMessage.type === 'finish') {
      if (!done) return { status: 'queued' };
      if (state === 'idle' && refusal && !continued && !cancelled && approval?.hasResult && controlMessage.allowContinuation !== false) {
        const denied = refusal;
        const saved = await approval.hasResult().catch(() => true);
        if (!done || state !== 'idle' || cancelled) return { status: 'queued' };
        if (!saved && !continued && refusal === denied) {
          continued = true;
          try {
            const next = await runtime.send({ clientMessageId: randomUUID(), text: deniedTurnMessage(denied) });
            if (next && next.status !== 'rejected') return { status: 'queued', continued: true };
          } catch { /* The completed turn remains the result when the continuation cannot be sent. */ }
        }
      }
      finishRequested = true;
      if (state !== 'idle' || !done) return { status: 'queued' };
      finish({ status: outcome }); return { status: 'delivered' };
    }
    if (controlMessage.type === 'intervene') {
      if (!validImages(controlMessage.images)) return { status: 'rejected', reason: 'invalid_images' };
      if (!runtime || cancelled || ['failed', 'stopped', 'stopping', 'disconnected'].includes(state)) return { status: 'rejected', reason: 'worker_ended' };
      const previous = { done, finishRequested };
      const restore = () => {
        done = previous.done; finishRequested = previous.finishRequested;
        if (state === 'idle' && done && finishRequested) finish({ status: outcome });
      };
      finishRequested = false; done = false;
      try {
        const result = await runtime.send({ clientMessageId: controlMessage.messageId, text: controlMessage.text, images: controlMessage.images });
        if (result.status === 'rejected') restore();
        return result.status === 'rejected' && result.reason ? result : result.status;
      } catch (error) { restore(); throw error; }
    }
    return 'rejected';
  });
  try {
    try {
      runtime = await create(onEvent);
      if (cancelled) return await completed;
      await runtime[payload.resume ? 'resume' : 'start'](spec);
      if (cancelled) return await completed;
      const receipt = await runtime.send({ clientMessageId: randomUUID(), text: payload.prompt, images: payload.images });
      deciding = false;
      for (const event of identityFailure.splice(0)) onEvent(event);
      if (receipt?.status === 'rejected') {
        if (payload.images?.length) throw new Error(receipt.reason || '这个角色收不了图片：当前会话拒绝了附件。');
        if (approval) finish({ status: 'failed' });
      }
    }
    catch (error) {
      if (cancelled) return await completed;
      const fallback = startupFallback?.(error);
      if (fallback) { pathEvent(fallback); return; }
      for (const event of identityFailure) stream.emit(event);
      throw error;
    }
    return await completed;
  } finally {
    unsubscribe?.();
    await close();
    if (runtime?.executionExited === true) {
      createEventStream(spec, event => stream.emit(event)).publish('worker.activity', { executionExited: true });
    }
  }
}
module.exports = { registerClaudeWorker, registerAgyWorker };
