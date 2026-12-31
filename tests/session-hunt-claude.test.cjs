const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { wrapRemoteClaudeRuntime } = require('../electron/features/native-session/ssh-disconnect.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const KEY = 'sk-ant-api03-offline-hunt-not-real';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value),
  decryptString: value => value.toString(),
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hunt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const until = (check, label = 'condition') => waitFor(check, label);

function makeClaudeRuntime(t, dir, fake, extra = {}) {
  const runtime = createClaudeRuntime({
    directory: path.join(dir, 'data'),
    safeStorage,
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    ...extra,
  });
  runtime.credentials.save(KEY);
  t.after(() => runtime.close());
  return runtime;
}

test('reopened Claude conversation reports its model before the next reply (from history and from seat)', async t => {
  for (const [label, seatModel, historyModel, expectedEffective, expectedObserved] of [
    ['default seat uses transcript model', null, 'claude-opus-4-6', 'claude-opus-4-6', 'claude-opus-4-6'],
    ['matching seat keeps observed transcript model', 'claude-opus-4-6', 'claude-opus-4-6', 'claude-opus-4-6', 'claude-opus-4-6'],
    ['a seat that names the family keeps the release that answered', 'opus', 'claude-opus-4-6', 'opus', 'claude-opus-4-6'],
    ['another family is another model', 'sonnet', 'claude-opus-4-6', 'sonnet', null],
    ['changed seat prefers declared seat model over old transcript', 'claude-sonnet-4-6', 'claude-opus-4-6', 'claude-sonnet-4-6', null],
  ]) {
    const dir = tempDir(t), fake = fakeSdk({ auto: false }), id = fake.sessionId;
    fake.sdk.getSessionMessages = async () => [
      { type: 'user', uuid: 'u1', session_id: id, message: { content: 'hi' } },
      { type: 'assistant', uuid: 'a1', session_id: id, message: { id: 'm1', model: historyModel, content: [{ type: 'text', text: 'hello' }] } },
    ];
    const claude = makeClaudeRuntime(t, dir, fake);
    const events = [];
    const terminal = { nativeStructured: true, nativeRuntimeSessionId: null, nativeMessages: new Map(),
      promptQueue: { enqueue() {}, start() {} }, completionWork: { begin() {} } };
    const ctx = { createNativeUsage, quitting: false, nativeSpecs: new Map([['t', { agent: 'claude' }]]),
      sessions: new Map([['t', terminal]]), scheduleState() {}, t: text => text,
      nativeSessions: { tokenRate: () => null },
      store: { findTerminal: () => ({ project: { id: 'p' } }), expectCompletion() {}, setRestore() {} },
      applyActivity() {} };
    const { structuredEvent } = createShellEvents(ctx);
    const router = createRouter({
      claude,
      settings: { get: () => ({}) },
      resolveSpec: terminalId => ({
        agent: 'claude', owner: 'gui', projectId: 'p', terminalId, cwd: dir,
        model: seatModel, effort: 'high', fast: false, providerSessionId: id,
        env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, '.claude') },
      }),
      emit: event => {
        events.push(event);
        terminal.nativeRuntimeSessionId = event.runtimeSessionId;
        structuredEvent('t', event);
      },
    });
    t.after(() => router.close());

    await router.start('t', { agent: 'claude', resume: true });
    assert.equal(fake.calls.length, 0, `${label}: reopen stays lazy without spawning CLI`);
    const routing = events.findLast(event => event.type === 'routing.updated' && !event.replay);
    assert.ok(routing, `${label}: reopen must publish live routing.updated before next reply`);
    assert.equal(routing.payload.effective.model, expectedEffective, label);
    assert.equal(routing.payload.observed.model, expectedObserved, label);
    const shown = expectedObserved ?? expectedEffective;
    assert.equal(terminal.nativeObservedModel, shown, label);
    assert.equal(terminal.agentSettings?.model, shown, label);
    assert.equal(terminal.nativeUsage?.snapshot().model, shown, label);
    const snapRouting = router.snapshot('t').events.findLast(event => event.type === 'routing.updated');
    assert.equal(snapRouting?.payload.effective.model, expectedEffective, label);
  }
});

test('mid-turn owner follow-up survives result with queued_turn_count 0 and credential change without dropping or premature idle', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false });
  let credVersion = 1;
  const events = [];
  const session = createClaudeSession(
    { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: dir, env: {} },
    event => events.push(event),
    {
      loadSdk: async () => fake.sdk,
      resolveExecutable: async () => process.execPath,
      credentials: { read: () => KEY },
      credentialVersion: () => credVersion,
      usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    },
  );
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'first' });
  await until(() => fake.inputs.length === 1, 'm1 delivered');
  // Mid-turn follow-up + credential change during m1 before m1's result arrives with queued_turn_count: 0.
  await session.send({ clientMessageId: 'm2', text: 'follow-up' });
  credVersion++;
  fake.emit({
    type: 'result', uuid: 'r1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0.1, modelUsage: {},
  });
  await until(() => events.some(event => event.type === 'turn.completed'), 'm1 completed');
  assert.equal(fake.closes.length, 0, 'query must stay open while m2 is unread');
  assert.equal(session.snapshot().state, 'running', 'session must not flash idle while m2 is unread');
  await until(() => fake.inputs.length === 2, 'm2 delivered to CLI');
  fake.emit({ type: 'assistant', uuid: 'a2', user_message_uuid: 'm2', message: { id: 'a2', model: 'fake-model', content: [{ type: 'text', text: 'done 2' }] } });
  fake.emit({
    type: 'result', uuid: 'r2', user_message_uuid: 'm2', user_message_uuids: ['m2'],
    subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0.2, modelUsage: {},
  });
  await until(() => session.snapshot().state === 'idle' && fake.closes.length === 1, 'm2 finished and old query retired');
  const m2Consumed = events.some(event => event.type === 'input.receipt' && event.payload.clientMessageId === 'm2' && event.payload.status === 'consumed');
  assert.equal(m2Consumed, true, 'm2 must be delivered and consumed');
});

test('interrupt during lazy Claude query initialization cancels startup and never sends the stopped message', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false });
  const gate = Promise.withResolvers();
  const baseQuery = fake.sdk.query;
  fake.sdk.query = spec => ({ ...baseQuery(spec), initializationResult: () => gate.promise });
  const events = [];
  const session = createClaudeSession(
    { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: dir, env: {} },
    event => events.push(event),
    {
      loadSdk: async () => fake.sdk,
      resolveExecutable: async () => process.execPath,
      credentials: { read: () => KEY },
      usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    },
  );
  t.after(() => { gate.resolve({ account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } }); return session.close(); });
  await session.start();
  const sending = session.send({ clientMessageId: 'cold-1', text: 'stop before init' });
  await until(() => fake.calls.length === 1, 'query opened');
  await session.interrupt();
  const receipt = await sending;
  assert.equal(receipt.status, 'rejected', 'stopped cold-start send must be rejected as unsent');
  assert.equal(fake.inputs.length, 0, 'stopped message must never reach CLI');
  assert.equal(fake.closes.length, 1, 'aborted initialization query must close');
  assert.equal(session.snapshot().state, 'idle', 'session stays idle and reusable after interrupting cold start');
  assert.equal(events.some(event => event.type === 'error'), false, 'interrupting cold start emits no startup error');
});

test('switching Claude model during a running turn waits for interrupt and applies in-place without killing the CLI', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false, interruptResult: false });
  const setModels = [], flagPatches = [];
  const baseQuery = fake.sdk.query;
  fake.sdk.query = spec => ({
    ...baseQuery(spec),
    async interrupt() {
      fake.interrupts.push(spec);
      // Real SDK resolves interrupt RPC before the CLI emits the interrupted result frame on the stream.
      void Promise.resolve().then(() => Promise.resolve()).then(() => {
        fake.emit({
          type: 'result', uuid: randomUUID(), user_message_uuid: fake.inputs[0]?.uuid,
          is_error: true, subtype: 'error_during_execution', terminal_reason: 'aborted_streaming',
          total_cost_usd: 0, modelUsage: {}, queued_turn_count: 0,
        });
      });
    },
    async setModel(model) { setModels.push(model); },
    async applyFlagSettings(patch) { flagPatches.push(patch); },
  });
  const claude = makeClaudeRuntime(t, dir, fake);
  const events = [];
  const router = createRouter({
    claude,
    settings: { get: () => ({}) },
    resolveSpec: terminalId => ({
      agent: 'claude', owner: 'gui', projectId: 'p', terminalId, cwd: dir,
      model: 'claude-sonnet-4-6', effort: 'high', fast: false, env: { PATH: '' },
    }),
    emit: event => events.push(event),
  });
  t.after(() => router.close());

  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  await router.send('t', runtimeSessionId, { clientMessageId: 'm1', text: 'working' }, 'owner');
  await until(() => fake.inputs.length === 1 && events.some(e => e.type === 'routing.updated' && e.payload.observed.model), 'turn running');

  await router.applyRouting('t', { model: 'claude-opus-4-6', effort: 'medium', fast: true });
  assert.equal(fake.calls.length, 1, 'model switch on running turn must keep the same CLI process');
  assert.equal(fake.closes.length, 0, 'model switch on running turn must not kill the CLI process');
  assert.deepEqual(setModels, ['claude-opus-4-6']);
  assert.deepEqual(flagPatches, [{ effortLevel: 'medium', fastMode: true }]);
  assert.equal(router.snapshot('t').runtimeSessionId, runtimeSessionId, 'pane keeps same runtime session');
  assert.equal(router.snapshot('t').state, 'idle');
});

test('in-progress tool calls settle instead of sticking or leaking when a turn aborts or disconnects without a result frame', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false, interruptResult: false });
  const events = [];
  const session = createClaudeSession(
    { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: dir, env: {} },
    event => events.push(event),
    {
      loadSdk: async () => fake.sdk,
      resolveExecutable: async () => process.execPath,
      credentials: { read: () => KEY },
      usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    },
  );
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'run tool' });
  await until(() => fake.inputs.length === 1, 'm1 delivered');
  fake.emit({
    type: 'assistant', uuid: 'a1', user_message_uuid: 'm1',
    message: { id: 'msg1', model: 'fake-model', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'sleep 10' } }] },
  });
  await until(() => events.some(event => event.itemId === 'tool-1' && event.payload.status === 'in-progress'), 'tool started');

  // Interrupt followed by stream error without a result frame returns session to idle.
  await session.interrupt();
  fake.fail(new Error('stream aborted'));
  await until(() => session.snapshot().state === 'idle', 'returned idle');

  const toolAfterAbort = session.snapshot().events.findLast(event => event.itemId === 'tool-1');
  assert.equal(toolAfterAbort?.payload.status, 'interrupted', 'aborted tool must not stay in-progress while idle');

  // Next turn's result must not retroactively touch tool-1.
  const countBefore = events.filter(event => event.itemId === 'tool-1').length;
  await session.send({ clientMessageId: 'm2', text: 'next turn' });
  await until(() => fake.inputs.length === 2, 'm2 delivered');
  fake.emit({
    type: 'result', uuid: 'r2', user_message_uuid: 'm2', user_message_uuids: ['m2'],
    subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0.1, modelUsage: {},
  });
  await until(() => session.snapshot().state === 'idle' && events.filter(e => e.type === 'turn.completed').length === 2, 'm2 idle');
  assert.equal(events.filter(event => event.itemId === 'tool-1').length, countBefore, 'later turn must not re-emit old tool');
});

test('SSH Claude disconnect settles open approvals/inputs, preserves spec identity, forgets missing conversation and closes dead background tasks cleanly', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false });
  const baseQuery = fake.sdk.query;
  fake.sdk.query = spec => ({
    ...baseQuery(spec),
    async stopTask() { throw new Error('ssh channel closed'); },
  });
  let exitHandler = null;
  const fakeChannel = {
    closed: false,
    error: 'connection reset',
    onExit(fn) { exitHandler = fn; return { dispose() { exitHandler = null; } }; },
    async request(method) {
      if (method === 'claude-check') return { root: false, version: '2.1.340', release: true };
      if (method === 'claude-transcript') throw Object.assign(new Error('missing'), { code: 'claude_transcript_missing' });
      throw new Error('unexpected ' + method);
    },
    close() { fakeChannel.closed = true; },
  };
  let seenSpec = null;
  const runtime = createClaudeRuntime({
    directory: path.join(dir, 'data'),
    safeStorage,
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    launchRemote: async spec => {
      seenSpec = spec;
      spec.onRemoteChannel?.(fakeChannel);
      return { cwd: '/srv/app', context: '', connection: fakeChannel, spawn: () => ({ stderr: { on() {} }, on() {} }), bindHost() {} };
    },
  });
  t.after(() => runtime.close());

  const events = [];
  const spec = {
    kind: 'ssh', agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't',
    runtimeSessionId: 'r-ssh', cwd: '/srv/app', providerSessionId: 'deleted-id', env: {},
  };
  const session = wrapRemoteClaudeRuntime(spec, event => events.push(event), runtime.create.bind(runtime));
  await session.resume();
  assert.equal(seenSpec, spec, 'wrapper must preserve spec identity so nativeSpecs and leadScope stay aligned');

  // Missing remote transcript clears providerSessionId to null.
  await session.replayHistory();
  assert.equal(events.find(e => e.type === 'session.notice')?.payload.code, 'conversation_missing');

  // Drop SSH before any new message: cleared providerSessionId must stay null, not resurrect 'deleted-id'.
  fakeChannel.closed = true;
  exitHandler();
  const earlyDisconnect = events.findLast(event => event.type === 'session.state' && event.payload.state === 'disconnected');
  assert.equal(earlyDisconnect?.providerSessionId, null, 'cleared conversation id must stay null on disconnect');
  await assert.doesNotReject(() => session.close());
});

test('SSH Claude disconnect mid-turn settles open approvals/inputs and closes dead background tasks without bricking reconnect', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false });
  const baseQuery = fake.sdk.query;
  fake.sdk.query = spec => ({
    ...baseQuery(spec),
    async stopTask() { throw new Error('ssh channel closed'); },
  });
  let exitHandler = null;
  const fakeChannel = {
    closed: false,
    error: 'connection reset',
    onExit(fn) { exitHandler = fn; return { dispose() { exitHandler = null; } }; },
    async request(method) {
      if (method === 'claude-check') return { root: false, version: '2.1.340', release: true };
      throw new Error('unexpected ' + method);
    },
    close() { fakeChannel.closed = true; },
  };
  const runtime = createClaudeRuntime({
    directory: path.join(dir, 'data'),
    safeStorage,
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    launchRemote: async spec => {
      spec.onRemoteChannel?.(fakeChannel);
      return { cwd: '/srv/app', context: '', connection: fakeChannel, spawn: () => ({ stderr: { on() {} }, on() {} }), bindHost() {} };
    },
  });
  t.after(() => runtime.close());

  const events = [];
  const spec = {
    kind: 'ssh', agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't',
    runtimeSessionId: 'r-ssh-2', cwd: '/srv/app', env: {},
  };
  const session = wrapRemoteClaudeRuntime(spec, event => events.push(event), runtime.create.bind(runtime));
  await session.start();

  // Start a turn, open an approval card and a background task, then drop SSH channel.
  await session.send({ clientMessageId: 'ssh-m1', text: 'do work' });
  await until(() => fake.inputs.length === 1, 'ssh input sent');
  fake.emit({ type: 'system', subtype: 'task_started', task_id: 'bg-1', run_id: '1', is_backgrounded: true });
  await until(() => session.activity().count === 1, 'bg task tracked');
  const pendingAsk = fake.calls[0].options.canUseTool('AskUserQuestion', {
    questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
  }, { toolUseID: 'tu-1' });
  await until(() => events.some(event => event.type === 'request.opened'), 'request opened');
  const reqId = events.find(event => event.type === 'request.opened').payload.requestId;

  fakeChannel.closed = true;
  exitHandler();

  const resolved = events.find(event => event.type === 'request.resolved' && event.payload.requestId === reqId);
  assert.equal(resolved?.payload.resolution, 'cancelled', 'open approval must be cancelled on SSH disconnect');
  const receipt = events.findLast(event => event.type === 'input.receipt' && event.payload.clientMessageId === 'ssh-m1');
  assert.equal(receipt?.payload.status, 'unknown', 'in-flight input must settle as unknown on SSH disconnect');
  const disconnected = events.findLast(event => event.type === 'session.state' && event.payload.state === 'disconnected');
  assert.ok(disconnected, 'disconnected state must be published');
  // close() must resolve cleanly instead of throwing stopTask failure over a dead SSH channel (which would brick reconnect).
  await assert.doesNotReject(() => session.close());
  assert.equal((await pendingAsk).behavior, 'deny');
});

test('shell command delivery failing at query startup keeps session in failed state instead of flipping back to idle', async t => {
  const dir = tempDir(t), fake = fakeSdk({ preflightSource: '/login managed key' });
  const events = [];
  const session = createClaudeSession(
    { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: dir, env: {} },
    event => events.push(event),
    {
      loadSdk: async () => fake.sdk,
      resolveExecutable: async () => process.execPath,
      credentials: { read: () => KEY },
      usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
      runCommand: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '', closed: Promise.resolve() }),
    },
  );
  t.after(() => session.close());
  await session.start();
  await assert.rejects(() => session.shell('sh-1', 'echo ok'), /输出未发送给模型/);
  assert.equal(session.snapshot().state, 'failed', 'shell finally must not overwrite startup failed state back to idle');
});
