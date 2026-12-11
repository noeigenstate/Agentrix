require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { run } = require('../integration/dispatch.cjs');
const { roleResultServer, readRoleRoomBinding } = require('../integration/role-artifacts.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { registerClaudeWorker, registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { adapterOf, adapterOfModel } = require('../electron/features/cli-adapters/registry.cjs');
const { projectTeam, callRoomRole } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');

async function until(predicate, label = 'condition') {
  for (let n = 0; n < 500 && !predicate(); n++) await new Promise(resolve => setTimeout(resolve, 10));
  if (!predicate()) throw new Error(`Timed out waiting for ${label}`);
}

async function callRoleTool(mcpConfig, name, args) {
  const { command, args: serverArgs, env } = mcpConfig;
  const child = spawn(command, serverArgs, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  const reply = JSON.parse(stdout);
  return { isError: reply.result?.isError === true, text: reply.result?.content?.[0]?.text ?? '' };
}

async function stopNoResumeFor(id, repo, env) {
  const outEvents = [];
  const code = await run(['stop', id, '--no-resume', '--cwd', repo], {
    env, stdout: null, onEvent: event => outEvents.push(event), launch: () => assert.fail('stop launches no CLI'),
  });
  return { code, events: outEvents };
}

function makeRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-inbox-close-')));
  const main = path.join(root, 'main'), repo = path.join(root, 'worker');
  fs.mkdirSync(main, { mode: 0o700 });
  fs.mkdirSync(path.join(main, 'src'), { mode: 0o700 });
  fs.writeFileSync(path.join(main, 'src/a.js'), 'base', { mode: 0o600 });
  fs.writeFileSync(path.join(main, '.gitignore'), '.dispatch/\n', { mode: 0o600 });
  const git = args => execFileSync('git', args, { cwd: main, windowsHide: true, stdio: 'ignore' });
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'Synthetic fixture']);
  git(['worktree', 'add', '-qb', 'synthetic-worker', repo]);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, main, repo };
}

function sdkFixture() {
  const values = [], inputs = [], calls = [];
  let wake, error, done = false, count = 0;
  const sessionId = randomUUID();
  const put = value => { values.push(value); wake?.(); };
  const sdk = { query(spec) {
    error = undefined; done = false;
    calls.push(spec);
    spec.options.abortController.signal.addEventListener('abort', () => {
      error = Object.assign(new Error('Synthetic abort'), { name: 'AbortError' }); done = true; wake?.();
    }, { once: true });
    void (async () => {
      let initialized = false;
      for await (const input of spec.prompt) {
        inputs.push(input);
        if (!initialized) {
          initialized = true;
          put({ type: 'system', subtype: 'init', session_id: sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'synthetic-model' });
        }
      }
    })().catch(() => {});
    return {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (values.length) yield values.shift();
          else if (error) throw error;
          else if (done) return;
          else await new Promise(resolve => { wake = resolve; });
        }
      },
      async initializationResult() { return { account: { apiKeySource: 'ANTHROPIC_API_KEY' } }; },
      close() { done = true; wake?.(); },
    };
  } };
  return {
    sdk, calls, inputs, sessionId, emit: put, end() { done = true; wake?.(); },
    finish(text = 'Synthetic answer', queuedTurns = 0, selected, consumedInputs) {
      const input = selected || inputs.at(-1);
      const consumed = (consumedInputs || (selected ? [input] : inputs)).map(value => value.uuid);
      put({ type: 'assistant', uuid: randomUUID(), user_message_uuid: input.uuid, message: { id: randomUUID(), content: [{ type: 'text', text }] } });
      put({ type: 'result', uuid: randomUUID(), user_message_uuid: input.uuid, user_message_uuids: consumed, subtype: 'success',
        terminal_reason: 'completed', queued_turn_count: queuedTurns, total_cost_usd: ++count * 0.01,
        modelUsage: { synthetic: { inputTokens: count, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: count } } });
    },
  };
}

async function claudeFixture(t, { seat = 'backend', ownerMessageId } = {}) {
  const lifetime = resources(t);
  const { root, repo } = makeRepo(t);
  const facts = createRunFacts({ projectOf: () => null });
  const team = projectTeam(repo, true), sdk = sdkFixture(), events = [];
  const calls = new AgentCalls({ local: false, terminalId: 'terminal', facts });
  const owner = { terminalId: 'terminal', sessionKey: 'synthetic-owner' };
  const endEvent = Promise.withResolvers();
  const eventServer = await createEventServer(event => {
    events.push(event); acceptDispatch(owner, event, calls);
    if (event.type === 'dispatch-end') endEvent.resolve(event);
  });
  lifetime.defer('close events', () => eventServer.close());
  const control = createDispatchControl({ resolveRun: auth => {
    const entry = team.live().find(value => value.id === auth.runId);
    return auth.sessionKey === owner.sessionKey && auth.capability === 'synthetic-capability' && entry
      ? { runId: entry.id, projectId: owner.terminalId, cwd: repo, worktree: repo, allow: entry.allow, readOnly: false, agent: entry.agent } : null;
  } });
  const { address } = await control.listen();
  lifetime.defer('close control', () => control.close());
  const claude = createClaudeRuntime({ directory: path.join(root, 'data'), loadSdk: async () => sdk.sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  claude.credentials.save('sk-ant-synthetic-worker-only-000000');
  lifetime.defer('close Claude runtime', () => claude.close());
  registerClaudeWorker({ control, claude,
    roleResultServer: (runId, folder) => roleResultServer(require.resolve('../integration/dispatch.cjs'), runId, folder),
    env: () => ({ PATH: '', NODE_ENV: 'test' }) });
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(repo, '.dispatch/answer.md');
  fs.mkdirSync(path.dirname(out), { mode: 0o700 });
  fs.writeFileSync(brief, 'Synthetic task', { mode: 0o600 });
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: eventServer.address, controlAddress: address, controlCapability: 'synthetic-capability',
    ...owner, projectId: owner.terminalId }), { mode: 0o600 });
  let stdout = '', finished = false;
  const started = Promise.withResolvers();
  const env = { PATH: '', HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), CODEX_HOME: path.join(root, 'codex'),
    AGENTRIX_BOOTSTRAP: bootstrap, ...(ownerMessageId && { AGENTRIX_ROOM_OWNER_MESSAGE_ID: ownerMessageId }) };
  const result = run(['claude', '--role', 'exec', '--title', 'Synthetic Claude worker', '--model', 'synthetic-model', '--effort', 'high',
    '--permission', 'acceptEdits', '--cwd', repo, '--brief', brief, '--out', out, '--allow', 'src/**', '--seat', seat], {
    env,
    stdout: { write: text => { stdout += text; if (text.startsWith('[dispatch] started ')) started.resolve(); } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server-env.cjs'), ...args] }),
    launch: () => assert.fail('API-only worker must not spawn a CLI'),
  }).finally(() => { finished = true; });
  lifetime.defer('finish Claude helper', async () => {
    if (!finished) { control.close(); await lifetime.wait(claude.close(), 'stop Claude'); }
    await lifetime.wait(result, `helper result; output=${stdout}`);
  });
  t.after(() => calls.dispose());
  await until(() => sdk.inputs.length === 1, 'initial Claude input');
  const id = team.live()[0].id;
  const target = { terminalId: 'terminal', callId: `dispatch:${id}`, parentSessionId: 'planner', confirmed: true, route: 'dispatch',
    runId: id, title: 'Synthetic Claude worker', cwd: repo, projectPath: repo, local: true };
  const api = createInterventions({ resolve: () => target, pushControl: control.pushControl, facts });
  await started.promise;
  await until(() => Boolean(team.live().find(entry => entry.id === id)?.room), 'room ready');
  const mcp = () => sdk.calls[0].options.mcpServers.agentrix_role;
  const stopNoResume = () => stopNoResumeFor(id, repo, env);
  return { root, repo, sdk, api, id, target, team, control, events, out, env, result, endEvent: endEvent.promise,
    stdout: () => stdout, finished: () => finished, mcp, stopNoResume };
}

async function agyFixture(t, { ownerMessageId, onReadRoleResult } = {}) {
  const lifetime = resources(t);
  const { root, repo } = makeRepo(t);
  const team = projectTeam(repo, true), events = [], inputs = [];
  const owner = { terminalId: 'terminal', sessionKey: 'synthetic-owner' };
  const endEvent = Promise.withResolvers();
  const eventServer = await createEventServer(event => {
    events.push(event);
    if (event.type === 'dispatch-end') endEvent.resolve(event);
  });
  lifetime.defer('close events', () => eventServer.close());
  const control = createDispatchControl({ resolveRun: auth => {
    const entry = team.live().find(value => value.id === auth.runId);
    return auth.sessionKey === owner.sessionKey && auth.capability === 'synthetic-capability' && entry
      ? { runId: entry.id, projectId: owner.terminalId, cwd: repo, worktree: repo, allow: entry.allow, readOnly: false, agent: entry.agent, local: true } : null;
  } });
  const { address } = await control.listen();
  lifetime.defer('close control', () => control.close());
  let emit, turn = 0, closed = false;
  const sessionId = randomUUID();
  registerAgyWorker({
    control, adapterOf, adapterOfModel, geminiDirOf: () => path.join(root, 'gemini'),
    env: () => ({ PATH: '' }),
    roleResultServer: (runId, folder) => roleResultServer(require.resolve('../integration/dispatch.cjs'), runId, folder),
    readRoleResult: async (folder, id) => (onReadRoleResult ? onReadRoleResult(folder, id) : null),
    runtimeOf: async () => ({
      create(_binding, publish) {
        emit = (type, payload, turnId = `turn-${turn}`) => publish({ type, payload, providerSessionId: sessionId, turnId });
        return {
          start() { emit('session.state', { state: 'idle' }, null); },
          send(input) {
            inputs.push(input);
            const id = `turn-${++turn}`;
            emit('turn.started', { origin: 'user', clientMessageId: input.clientMessageId }, id);
            emit('session.state', { state: 'running' }, id);
            return { status: 'queued' };
          },
          close() { if (!closed) { closed = true; emit('session.state', { state: 'stopped' }, null); } },
        };
      },
    }),
  });
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(repo, '.dispatch/answer.md');
  fs.mkdirSync(path.dirname(out), { mode: 0o700 });
  fs.writeFileSync(brief, 'Synthetic agy task', { mode: 0o600 });
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: eventServer.address, controlAddress: address, controlCapability: 'synthetic-capability',
    ...owner, projectId: owner.terminalId }), { mode: 0o600 });
  let stdout = '', finished = false;
  const started = Promise.withResolvers();
  const env = { PATH: '', HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), AGENTRIX_BOOTSTRAP: bootstrap,
    ...(ownerMessageId && { AGENTRIX_ROOM_OWNER_MESSAGE_ID: ownerMessageId }) };
  const result = run(['agy', '--role', 'exec', '--title', 'Synthetic agy worker', '--model', 'gemini-3.8-flash', '--effort', 'high',
    '--cwd', repo, '--brief', brief, '--out', out, '--allow', 'src/**', '--seat', 'backend'], {
    env,
    stdout: { write: text => { stdout += text; if (text.startsWith('[dispatch] started ')) started.resolve(); } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args }),
    launch: () => assert.fail('broker agy worker must not spawn a CLI'),
  }).finally(() => { finished = true; });
  lifetime.defer('finish agy helper', async () => {
    if (!finished) control.close();
    await lifetime.wait(result, `agy helper result; output=${stdout}`);
  });
  await started.promise;
  const id = team.live()[0].id;
  await until(() => Boolean(team.live().find(entry => entry.id === id)?.room), 'agy room ready');
  return {
    root, repo, team, id, env, events, inputs, result, endEvent: endEvent.promise,
    stdout: () => stdout, finished: () => finished, isClosed: () => closed,
    stopNoResume: () => stopNoResumeFor(id, repo, env),
    denial: () => emit('request.resolved', { resolution: 'denied', reason: 'outside_scope', action: 'write_file' }),
    complete: (text = 'Done') => {
      emit('item.upsert', { kind: 'agent-message', status: 'completed', content: { text } });
      emit('turn.completed', { status: 'completed' });
      emit('session.state', { state: 'idle' });
    },
  };
}

test('Blocker 1a: reply_owner is rejected immediately after dispatch stop --no-resume while running', { timeout: 15000 }, async t => {
  const m1 = randomUUID();
  const f = await claudeFixture(t, { ownerMessageId: m1 });

  const stopped = await f.stopNoResume();
  assert.equal(stopped.code, 0);
  assert.ok(stopped.events.some(event => event.type === 'dispatch.notice' && event.code === 'stop_queued'));

  const reply = await callRoleTool(f.mcp(), 'reply_owner', { message_id: m1, text: 'Reply after stop --no-resume' });
  assert.equal(reply.isError, true, `reply_owner must fail after stop --no-resume, got: ${reply.text}`);
  assert.match(reply.text, /room_unavailable/);

  assert.equal(await f.result, 1);
  await f.endEvent;
  assert.equal(f.events.filter(event => event.type === 'room-message' && event.kind === 'owner-reply').length, 0);
});

test('Blocker 1b: reply_owner is rejected during finalization after process exit and inbox.close()', { timeout: 15000 }, async t => {
  const m1 = randomUUID();
  const f = await claudeFixture(t, { ownerMessageId: m1 });
  const close = RunInbox.prototype.close;
  const closed = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  let duringFinalize = null;
  t.mock.method(RunInbox.prototype, 'close', async function () {
    await close.call(this);
    if (this.id === f.id) {
      closed.resolve();
      await release.promise;
    }
  });

  f.sdk.finish('Done', 0);
  await closed.promise;
  // Inbox is closed and worker process has exited; helper is still in finalization before finally releases the board.
  const folder = f.mcp().args[3];
  const binding = await readRoleRoomBinding(folder, f.id);
  duringFinalize = await callRoomRole(binding, 'reply_owner', { message_id: m1, text: 'Late reply during finalization' })
    .then(value => ({ ok: true, value }), error => ({ ok: false, error: error.message }));
  release.resolve();

  assert.equal(duringFinalize.ok, false, `reply_owner must fail after inbox.close(), got: ${JSON.stringify(duringFinalize)}`);
  assert.equal(duringFinalize.error, 'room_unavailable');
  await f.result;
  await f.endEvent;
  assert.equal(f.events.filter(event => event.type === 'room-message' && event.kind === 'owner-reply').length, 0);
});

test('Blocker 2a: local agy broker keeps inbox open during denied-turn continuation check so stop --no-resume actually stops it', { timeout: 15000 }, async t => {
  const m1 = randomUUID();
  const inCheck = Promise.withResolvers(), resumeCheck = Promise.withResolvers();
  t.after(() => resumeCheck.resolve());
  const f = await agyFixture(t, {
    ownerMessageId: m1,
    onReadRoleResult: async () => { inCheck.resolve(); await resumeCheck.promise; return null; },
  });

  f.denial();
  f.complete('Denied first turn');
  await inCheck.promise;

  assert.equal(f.team.live().find(entry => entry.id === f.id)?.closing ?? false, false, 'inbox must stay open during control.finish continuation check');
  const stopped = await f.stopNoResume();
  assert.equal(stopped.code, 0);
  assert.ok(stopped.events.some(event => event.type === 'dispatch.notice' && event.code === 'stop_queued'),
    `stop --no-resume must queue a stop, got: ${JSON.stringify(stopped.events)}`);
  assert.equal(stopped.events.some(event => event.type === 'dispatch.notice' && event.code === 'stop_closed'), false);

  await until(() => f.isClosed(), 'broker closed on stop');
  resumeCheck.resolve();
  assert.equal(await f.result, 1);
  const end = await f.endEvent;
  assert.equal(end.reason, 'killed');
  assert.equal(f.inputs.length, 1, 'stopped worker must not run Turn 2');
});

test('Blocker 2b: Claude queued follow-up turn with consumed input keeps inbox open before Turn 2 assistant arrives and honors stop --no-resume', { timeout: 15000 }, async t => {
  const m1 = randomUUID(), m2 = randomUUID(), m3 = randomUUID();
  const f = await claudeFixture(t, { ownerMessageId: m1 });
  const initial = f.sdk.inputs[0];
  await f.api.interveneRoom('terminal', f.target.callId, 'Second owner question', m2);
  await until(() => f.sdk.inputs.length === 2, 'second Claude input');
  const second = f.sdk.inputs[1];

  const take = RunInbox.prototype.take;
  let takeAfterTurn1 = 0;
  let armed = false;
  t.mock.method(RunInbox.prototype, 'take', async function (finish) {
    const result = await take.call(this, finish);
    if (armed && this.id === f.id) takeAfterTurn1++;
    return result;
  });

  // Turn 1 ends with queued_turn_count: 1 and marks M2 consumed, WITHOUT emitting Turn 2's assistant frame yet.
  armed = true;
  f.sdk.finish('Turn 1 text', 1, initial, [initial, second]);
  await until(() => takeAfterTurn1 >= 1, 'inbox drain after Turn 1 result');

  assert.equal(f.finished(), false);
  assert.equal(f.team.live().find(entry => entry.id === f.id)?.closing ?? false, false,
    'inbox must stay open while Turn 2 is queued and waiting for its first assistant frame');

  // Owner @ during the gap between Turn 1 result and Turn 2 assistant must succeed (not inbox_closed).
  const r3 = await f.api.interveneRoom('terminal', f.target.callId, 'Third owner question', m3);
  assert.ok(['queued', 'delivered'].includes(r3.status), `M3 must be accepted before Turn 2 assistant, got: ${JSON.stringify(r3)}`);
  await until(() => f.sdk.inputs.length === 3, 'third Claude input');

  // stop --no-resume during the same gap must queue a stop (not stop_closed) and actually stop the role.
  const stopped = await f.stopNoResume();
  assert.equal(stopped.code, 0);
  assert.ok(stopped.events.some(event => event.type === 'dispatch.notice' && event.code === 'stop_queued'),
    `stop --no-resume must queue a stop, got: ${JSON.stringify(stopped.events)}`);
  assert.equal(stopped.events.some(event => event.type === 'dispatch.notice' && event.code === 'stop_closed'), false);

  assert.equal(await f.result, 1);
  const end = await f.endEvent;
  assert.equal(end.reason, 'killed');
});

test('Blocker 3a: lock-held final check with fast Turn 2 never reopens closing, and rejected room @ emits explicit rejection receipt', { timeout: 15000 }, async t => {
  const m1 = randomUUID(), m2 = randomUUID(), m3 = randomUUID();
  const f = await claudeFixture(t, { ownerMessageId: m1 });
  const initial = f.sdk.inputs[0];
  await f.api.interveneRoom('terminal', f.target.callId, 'Second owner question', m2);
  await until(() => f.sdk.inputs.length === 2, 'second Claude input');
  const second = f.sdk.inputs[1];

  const take = RunInbox.prototype.take;
  // drained: the run read its inbox without closing it after Turn 1, which is where the fixed code waits for Turn 2.
  const waiting = Promise.withResolvers(), releaseLock = Promise.withResolvers(), drained = Promise.withResolvers();
  t.after(() => releaseLock.resolve());
  let armed = false;
  let intercepted = false, reopenedToFalse = false;
  t.mock.method(RunInbox.prototype, 'take', async function (finish) {
    if (finish && !intercepted && this.id === f.id) {
      intercepted = true;
      const held = Promise.withResolvers();
      const lockTask = this.team.locked(async () => { held.resolve(); await releaseLock.promise; });
      await held.promise;
      const pending = take.call(this, finish);
      waiting.resolve();
      const controls = await pending;
      await lockTask;
      return controls;
    }
    const controls = await take.call(this, finish);
    if (!finish && armed && this.id === f.id) drained.resolve();
    return controls;
  });
  const reopen = RunInbox.prototype.reopen;
  if (reopen) t.mock.method(RunInbox.prototype, 'reopen', async function () {
    const result = await reopen.call(this);
    if (this.id === f.id && result) reopenedToFalse = true;
    return result;
  });

  // Turn 1 ends with queued_turn_count: 1 and M2 consumed. On unfixed code this triggers take(true) prematurely;
  // on fixed code take(true) waits until Turn 2 finishes and goes idle.
  armed = true;
  f.sdk.finish('Turn 1 text', 1, initial, [initial, second]);
  // Emit Turn 2 start+finish once the run has decided after Turn 1: unfixed code enters take(true), fixed code drains and waits.
  await Promise.race([waiting.promise, drained.promise]);
  f.sdk.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: second.uuid,
    message: { id: randomUUID(), content: [{ type: 'text', text: 'Fast Turn 2' }] } });
  f.sdk.finish('Turn 2 done', 0, second, [initial, second]);
  await until(() => fs.readFileSync(f.out + '.log', 'utf8').split('"turn.completed"').length >= 3, 'Turn 2 completed in log');
  releaseLock.resolve();

  assert.equal(await f.result, 0);
  await f.endEvent;
  assert.equal(reopenedToFalse, false, 'stale reopen must never flip closing back to false after Turn 2 already finished');

  // Companion check: an owner room @ accepted before finalization on a run that cannot resume MUST emit a rejected receipt (never silently dropped).
  const f2 = await claudeFixture(t, { ownerMessageId: randomUUID() });
  const initial2 = f2.sdk.inputs[0];
  const late = RunInbox.prototype.take;
  let injected = false;
  t.mock.method(RunInbox.prototype, 'take', async function (finish) {
    if (finish && !injected && this.id === f2.id) {
      injected = true;
      await this.team.queueControl(this.id, { id: randomUUID(), at: Date.now(), text: 'Late room @', room: { ownerMessageId: m3 } });
      await this.team.queueControl(this.id, { id: randomUUID(), type: 'stop', noResume: true, at: Date.now() });
    }
    return late.call(this, finish);
  });
  f2.sdk.finish('First result', 1, initial2, [initial2]);
  f2.sdk.end();
  await f2.result;
  await f2.endEvent;
  const rejected = f2.events.find(event => event.type === 'dispatch-receipt' && event.id === f2.id && event.status === 'rejected');
  assert.ok(rejected, `rejected room @ must emit dispatch-receipt, events=${JSON.stringify(f2.events.filter(e => e.type === 'dispatch-receipt'))}`);
  assert.equal(rejected.reason, 'worker_ended_without_resume');
});

test('Blocker 3b: lock-held final check interrupted by SIGTERM never flips closing back to false', { timeout: 15000 }, async t => {
  const m1 = randomUUID(), m2 = randomUUID();
  const priorTerms = new Set(process.listeners('SIGTERM'));
  const f = await claudeFixture(t, { ownerMessageId: m1 });
  const onTerm = process.listeners('SIGTERM').find(fn => !priorTerms.has(fn));
  assert.ok(onTerm, 'dispatch registers a SIGTERM listener');
  const initial = f.sdk.inputs[0];
  await f.api.interveneRoom('terminal', f.target.callId, 'Second owner question', m2);
  await until(() => f.sdk.inputs.length === 2, 'second Claude input');
  const second = f.sdk.inputs[1];

  const take = RunInbox.prototype.take;
  // drained: the run read its inbox without closing it after Turn 1, which is where the fixed code waits for Turn 2.
  const waiting = Promise.withResolvers(), releaseLock = Promise.withResolvers(), drained = Promise.withResolvers();
  t.after(() => releaseLock.resolve());
  let armed = false;
  let intercepted = false, reopenedAfterStop = false;
  t.mock.method(RunInbox.prototype, 'take', async function (finish) {
    if (finish && !intercepted && this.id === f.id) {
      intercepted = true;
      const held = Promise.withResolvers();
      const lockTask = this.team.locked(async () => { held.resolve(); await releaseLock.promise; });
      await held.promise;
      const pending = take.call(this, finish);
      waiting.resolve();
      const controls = await pending;
      await lockTask;
      return controls;
    }
    const controls = await take.call(this, finish);
    if (!finish && armed && this.id === f.id) drained.resolve();
    return controls;
  });
  const reopen = RunInbox.prototype.reopen;
  if (reopen) t.mock.method(RunInbox.prototype, 'reopen', async function () {
    const result = await reopen.call(this);
    if (this.id === f.id && result) reopenedAfterStop = true;
    return result;
  });

  armed = true;
  f.sdk.finish('Turn 1 text', 1, initial, [initial, second]);
  await Promise.race([waiting.promise, drained.promise]);
  // Turn 2 starts while lock is held, then SIGTERM arrives before the lock releases.
  f.sdk.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: second.uuid,
    message: { id: randomUUID(), content: [{ type: 'text', text: 'Turn 2 before SIGTERM' }] } });
  await until(() => fs.readFileSync(f.out + '.log', 'utf8').split('"turn.started"').length >= 3, 'Turn 2 started in log');
  onTerm();
  releaseLock.resolve();

  assert.equal(await f.result, 1);
  await f.endEvent;
  assert.equal(reopenedAfterStop, false, 'SIGTERM during lock wait must never allow a queued reopen to clear closing');
});
