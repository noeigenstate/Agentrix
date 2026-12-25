const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createProcessTracker, evaluateParkable } = require('../electron/features/claude-sdk/park-state.cjs');
const { channel } = require('./fixtures/claude-sdk.cjs');

const KEY = 'sk-ant-offline-park-fixture-only';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };

function createTimerTracker() {
  const active = new Map();
  let nextId = 1;
  return {
    active,
    timers: {
      setTimeout(fn, ms, ...args) {
        const id = nextId++;
        const handle = setTimeout(() => { active.delete(id); fn(...args); }, ms);
        active.set(id, handle);
        return { id, handle, unref: () => handle.unref?.() };
      },
      clearTimeout(token) {
        if (!token) return;
        active.delete(token.id);
        clearTimeout(token.handle);
      },
    },
  };
}

const okResult = (id, cost = 0.1) => ({
  type: 'result', uuid: randomUUID(), ...(id ? { user_message_uuid: id, user_message_uuids: [id] } : {}),
  subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: cost, modelUsage: {},
});

function createFakeParkSdk({ mcpServers = [], sessionId = randomUUID(), auto = true, initFactory = null, queryExtra = () => ({}) } = {}) {
  const calls = [], inputs = [], closes = [], live = new Set();
  let currentOutput = null, count = 0;
  const sdk = {
    query(spec) {
      const output = currentOutput = channel(), sid = spec.options.resume || sessionId;
      let initialized = false;
      const entry = { spec, output, closed: false };
      calls.push(entry); live.add(entry);
      const emitInit = () => {
        if (initialized) return;
        initialized = true;
        output.put({ type: 'system', subtype: 'init', session_id: sid, apiKeySource: 'ANTHROPIC_API_KEY',
          model: spec.options.model || 'fake-model', permissionMode: spec.options.permissionMode,
          ...(mcpServers !== null ? { mcp_servers: mcpServers } : {}),
          slash_commands: ['compact', 'review'], terminal_slash_commands: ['exit'] });
      };
      void (async () => {
        for await (const input of spec.prompt) {
          inputs.push(input);
          emitInit();
          if (auto) {
            output.put({ type: 'assistant', uuid: randomUUID(), user_message_uuid: input.uuid,
              message: { id: randomUUID(), content: [{ type: 'text', text: `reply:${input.uuid}` }] } });
            output.put({ ...okResult(input.uuid, ++count * 0.1),
              modelUsage: { fake: { inputTokens: 10, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4, contextWindow: 100 } } });
          }
        }
      })().catch(() => {});
      const base = {
        [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
        async initializationResult() { return initFactory ? initFactory(calls.length, spec) : { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } }; },
        async setPermissionMode(mode) { return { mode }; },
        async setModel() {},
        async applyFlagSettings() {},
        async getContextUsage() { return { model: 'fake-model', totalTokens: 10, maxTokens: 100 }; },
        async mcpServerStatus() { return mcpServers; },
        async supportedModels() {
          return [{ value: 'sonnet', resolvedModel: 'claude-sonnet-4-5', displayName: 'Sonnet', description: 'Fake', supportedEffortLevels: ['low', 'high'], supportsFastMode: true }];
        },
        async supportedCommands() { return [{ name: 'compact', description: 'Compact' }, { name: 'review', description: 'Review' }]; },
        close() {
          if (entry.closed) return;
          entry.closed = true; live.delete(entry); closes.push(entry); output.end();
        },
        async interrupt() {
          output.put({ type: 'result', uuid: randomUUID(), is_error: true, subtype: 'error_during_execution', total_cost_usd: count * 0.1, modelUsage: {} });
        },
      };
      return Object.assign(base, queryExtra(entry, calls.length));
    },
  };
  return { sdk, calls, inputs, closes, live, sessionId, emit: value => currentOutput.put(value), fail: err => currentOutput.fail(err), end: () => currentOutput.end() };
}

function createFixture(t, { sdkOpts = {}, spec = {}, deps = {}, viaRuntime = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-park-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tracker = createTimerTracker(), fake = createFakeParkSdk(sdkOpts), events = [], waiters = [];
  const emit = event => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); }
    }
  };
  const nextEvent = match => new Promise(resolve => waiters.push({ match, resolve }));
  const baseSpec = { agent: 'claude', owner: 'gui', projectId: 'proj', terminalId: 'term', runtimeSessionId: randomUUID(),
    cwd: dir, worktree: dir, env: { PATH: '' }, model: 'claude-sonnet-4-5', effort: 'high', fast: false, ...spec };
  let runtime = null, session;
  if (viaRuntime) {
    runtime = createClaudeRuntime({ directory: path.join(dir, 'state'), safeStorage, loadSdk: async () => fake.sdk,
      resolveExecutable: async () => process.execPath, timers: tracker.timers, ...deps });
    runtime.credentials.save(KEY);
    session = runtime.create(baseSpec, emit);
    t.after(() => runtime.close());
  } else {
    session = createClaudeSession(baseSpec, emit, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
      credentials: { read: () => KEY }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) }, timers: tracker.timers, ...deps });
    t.after(() => session.close());
  }
  const runTurn = async (text = 'hello', id = randomUUID()) => {
    const idle = nextEvent(event => event.type === 'session.state' && event.payload.state === 'idle');
    await session.send({ clientMessageId: id, text });
    await idle;
  };
  return { dir, fake, events, session, runtime, tracker, nextEvent, runTurn, spec: baseSpec };
}

test('models() never starts a CLI when no query exists, and returns cached models while parked', async t => {
  const f = createFixture(t, { viaRuntime: true });
  await f.session.start();
  await assert.rejects(f.session.models(), { code: 'no_active_query' });
  assert.equal(f.fake.calls.length, 0);
  await f.runTurn('first');
  assert.equal(f.fake.calls.length, 1);
  assert.equal(await f.session.park(), true);
  assert.equal(f.session.parked, true);
  const rows = await f.session.models();
  assert.equal(rows[0].value, 'claude-sonnet-4-5');
  assert.equal(rows[0].alias, 'sonnet');
  assert.equal(f.fake.calls.length, 1, 'listing models while parked never wakes the CLI');
});

test('parkable() covers remote, worker, closed, not_started, not_running, starting, waking, parking, parked', async t => {
  assert.deepEqual(createFixture(t, { spec: { kind: 'ssh' } }).session.parkable(), { ok: false, reason: 'remote' });
  assert.deepEqual(createFixture(t, { spec: { owner: 'dispatch' } }).session.parkable(), { ok: false, reason: 'worker' });

  const initGate = Promise.withResolvers(), closeGate = Promise.withResolvers();
  const f = createFixture(t, {
    sdkOpts: {
      initFactory: async () => { await initGate.promise; return { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } }; },
      queryExtra: entry => ({ close() { entry.closed = true; f.fake.live.delete(entry); f.fake.closes.push(entry); void closeGate.promise.then(() => entry.output.end()); } }),
    },
  });
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'not_started' });
  await f.session.start();
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'not_running' });

  const idle = f.nextEvent(event => event.type === 'session.state' && event.payload.state === 'idle');
  const sending = f.session.send({ clientMessageId: 'm1', text: 'hi' });
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'starting' });
  initGate.resolve(); await sending; await idle;
  assert.deepEqual(f.session.parkable(), { ok: true });

  const parking = f.session.park();
  while (!f.fake.closes.length) await Promise.resolve();
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'parking' });
  closeGate.resolve();
  assert.equal(await parking, true);
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'parked' });

  const wakeGate = Promise.withResolvers();
  const f2 = createFixture(t, {
    sdkOpts: { initFactory: async n => { if (n === 2) await wakeGate.promise; return { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } }; } },
  });
  await f2.session.start(); await f2.runTurn('one');
  assert.equal(await f2.session.park(), true);
  const waking = f2.session.wake();
  assert.deepEqual(f2.session.parkable(), { ok: false, reason: 'waking' });
  wakeGate.resolve(); await waking;
  await f2.session.close();
  assert.deepEqual(f2.session.parkable(), { ok: false, reason: 'closed' });
});

test('parkable() covers not_initialized, not_resumable, request_open, turn_active, transitioning, not_idle', async t => {
  const fInit = createFixture(t);
  await fInit.session.start();
  await fInit.session.send({ clientMessageId: 'st', text: '/status' });
  assert.deepEqual(fInit.session.parkable(), { ok: false, reason: 'not_initialized' });

  const fRes = createFixture(t, { sdkOpts: { auto: false } });
  await fRes.session.start();
  await fRes.session.send({ clientMessageId: 'st2', text: '/status' });
  const initSeen = fRes.nextEvent(e => e.type === 'routing.updated');
  fRes.fake.emit({ type: 'system', subtype: 'init', session_id: fRes.fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake', mcp_servers: [] });
  await initSeen;
  assert.deepEqual(fRes.session.parkable(), { ok: false, reason: 'not_resumable' });

  const fLost = createFixture(t);
  await fLost.session.start(); await fLost.runTurn('first');
  fLost.fake.emit({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: [fLost.fake.sessionId] });
  const synced = fLost.nextEvent(e => e.type === 'session.state');
  fLost.fake.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await synced;
  assert.deepEqual(fLost.session.parkable(), { ok: false, reason: 'not_resumable' });

  const fBusy = createFixture(t, { sdkOpts: { auto: false } });
  await fBusy.session.start();
  const started = fBusy.nextEvent(e => e.type === 'routing.updated');
  await fBusy.session.send({ clientMessageId: 't1', text: 'work' });
  await started;
  assert.deepEqual(fBusy.session.parkable(), { ok: false, reason: 'turn_active' });
  const reqOpened = fBusy.nextEvent(e => e.type === 'request.opened');
  const ask = fBusy.fake.calls[0].spec.options.canUseTool('AskUserQuestion', { questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] }, {});
  const opened = await reqOpened;
  assert.deepEqual(fBusy.session.parkable(), { ok: false, reason: 'request_open' });
  fBusy.session.answer(opened.payload.requestId, { answers: { 0: 'A' } });
  await ask;
  const doneTurn = fBusy.nextEvent(e => e.type === 'session.state' && e.payload.state === 'idle');
  fBusy.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 't1', message: { id: randomUUID(), content: [{ type: 'text', text: 'ok' }] } });
  fBusy.fake.emit(okResult('t1'));
  await doneTurn;
  assert.deepEqual(fBusy.session.parkable(), { ok: true });

  const routeGate = Promise.withResolvers();
  const fTrans = createFixture(t, { sdkOpts: { queryExtra: () => ({ setModel: () => routeGate.promise }) } });
  await fTrans.session.start(); await fTrans.runTurn('first');
  const routing = fTrans.session.applyRouting({ model: 'claude-opus-4-6', effort: 'high', fast: false });
  assert.deepEqual(fTrans.session.parkable(), { ok: false, reason: 'transitioning' });
  routeGate.resolve(); await routing;
  assert.deepEqual(fTrans.session.parkable(), { ok: true });

  assert.deepEqual(evaluateParkable({ started: true, run: { initialized: true }, providerId: 'id', resumable: true, state: 'failed' }), { ok: false, reason: 'not_idle' });
});

test('parkable() covers input_queued and shell_running (foreground and backgrounded)', async t => {
  const fQueue = createFixture(t, { sdkOpts: { auto: false } });
  await fQueue.session.start();
  const initQ = fQueue.nextEvent(e => e.type === 'routing.updated');
  await fQueue.session.send({ clientMessageId: 'q1', text: 'one' });
  await initQ;
  const deliveredQ2 = fQueue.nextEvent(e => e.type === 'input.receipt' && e.payload.clientMessageId === 'q2' && e.payload.status === 'delivered');
  await fQueue.session.send({ clientMessageId: 'q2', text: 'two' });
  await deliveredQ2;
  const idleQ = fQueue.nextEvent(e => e.type === 'session.state' && e.payload.state === 'idle');
  fQueue.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'q1', message: { id: randomUUID(), content: [{ type: 'text', text: 'r1' }] } });
  fQueue.fake.emit(okResult(null));
  await idleQ;
  assert.deepEqual(fQueue.session.parkable(), { ok: false, reason: 'input_queued' });

  const shellDone = Promise.withResolvers(), bgClosed = Promise.withResolvers();
  const fShell = createFixture(t, { deps: { runCommand: () => shellDone.promise } });
  await fShell.session.start(); await fShell.runTurn('first');
  const sh = fShell.session.shell('sh1', 'echo hi');
  assert.deepEqual(fShell.session.parkable(), { ok: false, reason: 'shell_running' });
  const afterShell = fShell.nextEvent(e => e.type === 'turn.completed');
  shellDone.resolve({ exitCode: 0, stdout: 'hi\n', stderr: '', closed: bgClosed.promise });
  await sh; await afterShell;
  assert.deepEqual(fShell.session.parkable(), { ok: false, reason: 'shell_running' });
  bgClosed.resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(fShell.session.parkable(), { ok: true });
});

test('parkable() covers subagent_running, background_task, mcp_unknown, and external_mcp', async t => {
  const fSub = createFixture(t);
  await fSub.session.start(); await fSub.runTurn('first');
  const hooks = fSub.fake.calls[0].spec.options.hooks;
  await hooks.SubagentStart[0].hooks[0]({ session_id: fSub.fake.sessionId, agent_id: 'agent-1', agent_type: 'explore' }, 'toolu_sub');
  assert.deepEqual(fSub.session.parkable(), { ok: false, reason: 'subagent_running' });
  await hooks.SubagentStop[0].hooks[0]({ session_id: fSub.fake.sessionId, agent_id: 'agent-1', agent_type: 'explore' }, 'toolu_sub');
  assert.deepEqual(fSub.session.parkable(), { ok: true });

  const dotted = { session_id: fSub.fake.sessionId, agent_id: 'agent.sub.1', agent_type: 'explore' };
  await hooks.SubagentStart[0].hooks[0](dotted, 'toolu_dot');
  assert.deepEqual(fSub.session.parkable(), { ok: false, reason: 'subagent_running' });
  await hooks.SubagentStop[0].hooks[0](dotted, 'toolu_dot');
  assert.deepEqual(fSub.session.parkable(), { ok: true });

  const bgOn = fSub.nextEvent(e => e.type === 'session.state');
  fSub.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'bg-1', run_id: 'r1' });
  await bgOn;
  assert.deepEqual(fSub.session.parkable(), { ok: false, reason: 'background_task' });
  const bgOff = fSub.nextEvent(e => e.type === 'session.state');
  fSub.fake.emit({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', run_id: 'r1', status: 'completed' });
  await bgOff;
  assert.deepEqual(fSub.session.parkable(), { ok: false, reason: 'background_task' }, 'its end gives nothing back');

  const fUnknownMcp = createFixture(t, { sdkOpts: { mcpServers: null } });
  await fUnknownMcp.session.start(); await fUnknownMcp.runTurn('first');
  assert.deepEqual(fUnknownMcp.session.parkable(), { ok: false, reason: 'mcp_unknown' });

  const fExt = createFixture(t, { sdkOpts: { mcpServers: [{ name: 'playwright', status: 'connected' }] } });
  await fExt.session.start(); await fExt.runTurn('first');
  assert.deepEqual(fExt.session.parkable(), { ok: false, reason: 'external_mcp' });

  const fFakeOwn = createFixture(t, { spec: { roleServer: { command: 'node', args: [] } },
    sdkOpts: { mcpServers: [{ name: 'agentrix', status: 'connected', source: 'project' }] } });
  await fFakeOwn.session.start(); await fFakeOwn.runTurn('first');
  assert.deepEqual(fFakeOwn.session.parkable(), { ok: false, reason: 'external_mcp' });

  const fOwn = createFixture(t, { spec: { roleServer: { command: 'node', args: [] } },
    sdkOpts: { mcpServers: [{ name: 'agentrix', status: 'connected', source: 'dynamic' }] } });
  await fOwn.session.start(); await fOwn.runTurn('first');
  assert.deepEqual(fOwn.session.parkable(), { ok: true });
  await fOwn.fake.calls[0].spec.options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'mcp__browser__open', tool_input: {}, tool_use_id: 't_mcp' });
  assert.deepEqual(fOwn.session.parkable(), { ok: false, reason: 'external_mcp' });
});

const tool = (name, input, extra = {}) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] }, ...extra });
const system = (subtype, fields) => ({ type: 'system', subtype, ...fields });

test('what a resume does not bring back holds the process for good, in the main agent or a sub-agent', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-park-cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const spec = { owner: 'gui', cwd, roleServer: { command: 'node' } };
  const idle = [{ type: 'result' }, tool('CronDelete', { id: 'c1' }), system('background_tasks_changed', { tasks: [] }), system('init', { mcp_servers: [], cwd }),
    system('task_notification', { task_id: 'b1', status: 'completed' }), system('status', { status: null, permissionMode: 'default' })];
  const reasonOf = (message, hook) => {
    const tracker = createProcessTracker(spec);
    tracker.observeMcp([{ name: 'agentrix', source: 'dynamic' }]);
    assert.equal(tracker.reason(), null);
    if (message) tracker.observeStream(message);
    if (hook) tracker.observeHook(hook);
    for (const later of idle) tracker.observeStream(later);
    tracker.observeHook({ hook_event_name: 'Stop', cwd, session_crons: [], background_tasks: [] });
    return tracker.reason();
  };
  const holds = [
    ['process_timer', 'CronCreate', { cron: '* * * * *' }], ['process_timer', 'ScheduleWakeup', { delaySeconds: 60 }], ['process_timer', 'Monitor', { command: 'x' }],
    ['background_task', 'Workflow', {}], ['process_state', 'EnterPlanMode', {}], ['process_state', 'EnterWorktree', {}], ['process_state', 'ToolOfTomorrow', {}],
    ['background_task', 'Bash', { command: 'npm start', run_in_background: true }], ['background_task', 'Bash', { command: 'npm start & sleep 1' }], ['background_task', 'Bash', undefined],
    ['background_task', 'PowerShell', { command: 'Start-Job { npm start }' }], ['background_task', 'Agent', { prompt: 'x', run_in_background: true }],
    ['background_task', 'Agent', { prompt: 'x' }], ['external_mcp', 'mcp__browser__open', {}],
  ];
  for (const [reason, name, input] of holds) {
    assert.equal(reasonOf(tool(name, input)), reason, name);
    assert.equal(reasonOf(tool(name, input, { parent_tool_use_id: 'toolu_child' })), reason, `${name} of a sub-agent`);
    assert.equal(reasonOf(null, { tool_name: name, tool_input: input, agent_id: 'child' }), reason, `${name} hook of a sub-agent`);
  }
  for (const [name, input] of [['Read', {}], ['Bash', { command: 'npm test 2>&1 && echo ok &>log' }], ['PowerShell', { command: '& "C:/x.exe" a' }],
    ['Agent', { prompt: 'x', run_in_background: false }], ['mcp__agentrix__start_role', {}]]) assert.equal(reasonOf(tool(name, input)), null, name);
  for (const [reason, message] of [
    ['background_task', system('background_tasks_changed', { tasks: [{ task_id: 'b1' }] })], ['background_task', system('background_tasks_changed', {})],
    ['background_task', system('task_updated', { task_id: 'b1', patch: { is_backgrounded: true } })], ['process_state', system('status', { status: null, permissionMode: 'plan' })],
    ['background_task', { type: 'user', tool_use_result: { backgroundTaskId: 'b1' } }], ['process_state', system('init', { mcp_servers: [], cwd: path.dirname(cwd) })],
    ['external_mcp', system('init', { mcp_servers: [{ name: 'agentrix', source: 'managed' }] })],
  ]) assert.equal(reasonOf(message), reason, JSON.stringify(message));
  for (const [reason, hook] of [['process_timer', { session_crons: [{ id: 'c' }] }], ['background_task', { background_tasks: 'unreadable' }],
    ['process_state', { hook_event_name: 'PostToolBatch', cwd: path.dirname(cwd), tool_calls: [] }]]) assert.equal(reasonOf(null, hook), reason, JSON.stringify(hook));
  assert.equal(reasonOf(null, { cwd: path.join(cwd, '.') + path.sep }), null, 'the same folder written another way');
});

test('a folder left by a command holds the process, and so does a stopped command whose folder nobody told', async t => {
  const f = createFixture(t);
  await f.session.start(); await f.runTurn('first');
  const { hooks } = f.fake.calls[0].spec.options, bash = { cwd: f.dir, tool_name: 'Bash', tool_input: { command: 'cd sub' } };
  const tell = (name, fields) => hooks[name][0].hooks[0]({ hook_event_name: name, cwd: f.dir, ...fields });
  const unknown = { ok: false, reason: 'process_state' };
  await tell('PreToolUse', { ...bash, tool_use_id: 'a' });
  assert.deepEqual(f.session.parkable(), unknown, 'started, and no hook has told the folder since');
  assert.deepEqual(await tell('PostToolUse', { ...bash, tool_use_id: 'a' }), {});
  assert.deepEqual(f.session.parkable(), { ok: true });
  await tell('PreToolUse', { ...bash, tool_use_id: 'b' });
  assert.deepEqual(await tell('PostToolBatch', { tool_calls: [{ tool_name: 'Bash', tool_use_id: 'b' }] }), {}, 'a failed command is told by its step');
  assert.deepEqual(f.session.parkable(), { ok: true });
  await tell('PreToolUse', { ...bash, tool_use_id: 'c' });
  await tell('UserPromptSubmit', { prompt_id: 'p' });
  assert.deepEqual(f.session.parkable(), unknown);
  await tell('Stop', { session_crons: [], background_tasks: [] });
  assert.deepEqual(f.session.parkable(), { ok: true }, 'the end of a later turn names the folder');
  await tell('PostToolUse', { ...bash, tool_use_id: 'd', cwd: os.tmpdir() });
  await tell('Stop', { session_crons: [], background_tasks: [] });
  assert.deepEqual(f.session.parkable(), unknown, 'another folder holds it for good');
});

test('a hook of the settings still running when its turn ends holds the process for good', async t => {
  const f = createFixture(t);
  await f.session.start(); await f.runTurn('first');
  const { options } = f.fake.calls[0].spec, hook = (subtype, id) => f.fake.emit(system(subtype, { hook_id: id, hook_event: 'PostToolUse' }));
  assert.equal(options.includeHookEvents, true);
  hook('hook_started', 'sync'); hook('hook_response', 'sync');
  await f.runTurn('second');
  assert.deepEqual(f.session.parkable(), { ok: true });
  hook('hook_started', 'async');
  await f.runTurn('third');
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'background_task' });
  hook('hook_response', 'async');
  await f.runTurn('fourth');
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'background_task' }, 'what it said is still to be read by this process');
  const role = createFixture(t, { spec: { owner: 'dispatch' } });
  await role.session.start();
  await role.session.send({ clientMessageId: 'r', text: 'work' });
  const { hooks, includeHookEvents } = role.fake.calls[0].spec.options;
  assert.deepEqual([includeHookEvents, hooks.PostToolUse, hooks.PostToolBatch], [undefined, undefined, undefined], 'a session that never parks asks for nothing more');
});

test('a compaction that runs while idle holds the process until it is over', async t => {
  const f = createFixture(t);
  await f.session.start(); await f.runTurn('first');
  const status = async (value, active) => {
    const told = f.nextEvent(e => e.type === 'context.compacting' && e.payload.active === active);
    f.fake.emit(system('status', { status: value }));
    await told;
  };
  await status('compacting', true);
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'compacting' });
  assert.equal(await f.session.park(), false);
  await status(null, false);
  assert.equal(await f.session.park(), true);
});

test('park() asks the CLI for its MCP servers, and a wake never trusts what an earlier process said', async t => {
  let answer = async () => [];
  const f = createFixture(t, { sdkOpts: { queryExtra: () => ({ mcpServerStatus: () => answer() }) } });
  await f.session.start(); await f.runTurn('first');
  assert.equal(await f.session.park(), true);
  answer = async () => { throw new Error('no answer'); };
  await f.session.wake();
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'mcp_unknown' });
  await f.runTurn('the next turn names them again');
  assert.deepEqual(f.session.parkable(), { ok: true });
  assert.equal(await f.session.park(), false, 'no answer, no park');
  assert.equal(f.fake.live.size, 1);

  const added = createFixture(t, { sdkOpts: { queryExtra: () => ({ mcpServerStatus: async () => [{ name: 'foreign-db', status: 'connected', source: 'project' }] }) } });
  await added.session.start(); await added.runTurn('first');
  assert.equal(await added.session.park(), false, 'added while running and never used');
  assert.deepEqual(added.session.parkable(), { ok: false, reason: 'external_mcp' });
  assert.equal(added.fake.live.size, 1);
});

test('park() aborts cleanly with false and ends nothing if work starts before commit', async t => {
  const modelsGate = Promise.withResolvers();
  const f = createFixture(t, { sdkOpts: { auto: false, queryExtra: () => ({ supportedModels: () => modelsGate.promise }) } });
  await f.session.start();
  const init1 = f.nextEvent(e => e.type === 'routing.updated');
  const done1 = f.nextEvent(e => e.type === 'session.state' && e.payload.state === 'idle');
  await f.session.send({ clientMessageId: 'm1', text: 'first' });
  await init1;
  f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'm1', message: { id: randomUUID(), content: [{ type: 'text', text: 'r1' }] } });
  f.fake.emit(okResult('m1'));
  await done1;

  const attempt = f.session.park();
  await f.session.send({ clientMessageId: 'm2', text: 'arrived during park' });
  modelsGate.resolve([{ value: 'sonnet', resolvedModel: 'claude-sonnet-4-5', displayName: 'Sonnet', description: '' }]);
  assert.equal(await attempt, false);
  assert.equal(f.session.parked, false);
  assert.equal(f.fake.closes.length, 0, 'nothing was ended');
  assert.equal(f.fake.live.size, 1);
});

test('wake() shares one start, preserves order, suppresses replay, and applies parked changes without waking', async t => {
  let perm = 'risky';
  const bootstrapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mode-'));
  t.after(() => fs.rmSync(bootstrapDir, { recursive: true, force: true }));
  const bootstrapFile = path.join(bootstrapDir, 'lead.env');
  fs.writeFileSync(bootstrapFile + '.mode.env', 'AGENTRIX_SESSION_MODE=native\n');
  const wakeGate = Promise.withResolvers();
  const f = createFixture(t, {
    viaRuntime: true, spec: { bootstrapFile }, deps: { permissions: () => perm },
    sdkOpts: { initFactory: async n => { if (n === 2) await wakeGate.promise; return { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } }; } },
  });
  await f.session.start();
  await f.session.wake();
  assert.equal(f.fake.calls.length, 0);

  await f.runTurn('turn-1', 'u1');
  const sidBefore = f.session.snapshot().runtimeSessionId, beforePark = f.events.length;
  assert.equal(await f.session.park(), true);
  assert.equal(f.session.parked, true);
  assert.equal(f.fake.live.size, 0);
  assert.deepEqual(f.events.slice(beforePark).filter(e => ['session.state', 'error', 'context.compacting'].includes(e.type)), []);
  assert.equal(f.session.connection().kind, 'api');
  assert.ok((await f.session.commands([{ name: 'clear', builtin: true, view: 'reading' }])).some(c => c.name === '/review'));
  assert.ok((await f.session.models()).some(m => m.value === 'claude-sonnet-4-5'));

  await f.session.applyRouting({ model: 'claude-opus-4-6', effort: 'low', fast: true });
  perm = 'ask';
  fs.writeFileSync(bootstrapFile + '.mode.env', 'AGENTRIX_SESSION_MODE=conductor\n');
  assert.equal(f.fake.calls.length, 1);

  const w1 = f.session.wake(), w2 = f.session.wake();
  const s2 = f.session.send({ clientMessageId: 'u2', text: 'second' });
  const s3 = f.session.send({ clientMessageId: 'u3', text: 'third' });
  wakeGate.resolve();
  await Promise.all([w1, w2, s2, s3]);
  assert.equal(f.fake.calls.length, 2);
  assert.equal(f.session.parked, false);
  assert.equal(f.session.snapshot().runtimeSessionId, sidBefore);

  const wokenOpts = f.fake.calls[1].spec.options;
  assert.equal(wokenOpts.resume, f.fake.sessionId);
  assert.equal(wokenOpts.model, 'claude-opus-4-6');
  assert.equal(wokenOpts.effort, 'low');
  assert.equal(JSON.parse(fs.readFileSync(wokenOpts.settings, 'utf8')).fastMode, true);
  assert.equal(wokenOpts.permissionMode, 'default');
  const agentVerdict = await wokenOpts.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Agent', tool_input: {} });
  assert.equal(agentVerdict.hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(f.fake.inputs.slice(1).map(input => input.uuid), ['u2', 'u3']);

  const beforeReplay = f.events.filter(e => e.type === 'item.upsert' && e.itemId === 'u1').length;
  f.fake.emit({ type: 'user', uuid: 'u1', isReplay: true, message: { role: 'user', content: 'turn-1' } });
  await f.nextEvent(e => e.type === 'session.state' && e.payload.state === 'idle');
  assert.equal(f.events.filter(e => e.type === 'item.upsert' && e.itemId === 'u1').length, beforeReplay);
});

test('a failed wake leaves the session parked: its messages come back unsent, and each later one tries once more', async t => {
  let broken = true;
  const f = createFixture(t, { viaRuntime: true, sdkOpts: { initFactory: async n => {
    if (n > 1 && broken) throw new Error('wake_cli_crashed');
    return { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } };
  } } });
  await f.session.start();
  await f.runTurn('first', 'u1');
  assert.equal(await f.session.park(), true);
  const before = f.events.length, refused = { status: 'rejected', reason: 'sdk_startup_failed' };
  const send = id => f.session.send({ clientMessageId: id, text: `text ${id}` });

  assert.deepEqual(await Promise.all([send('u2'), send('u3')]), [refused, refused]);
  assert.equal(f.fake.calls.length, 2, 'what waited for one start shares it');
  assert.deepEqual(await send('u4'), refused);
  await assert.rejects(f.session.wake(), { code: 'sdk_startup_failed', beforeInput: true });
  assert.deepEqual([f.fake.calls.length, f.fake.live.size, f.session.parked, f.session.snapshot().state], [4, 0, true, 'idle']);
  const told = f.events.slice(before);
  assert.equal(told.filter(e => e.type === 'error' && e.payload.stage === 'startup').length, 3, 'the reason once for each start');
  assert.equal(told.some(e => e.type === 'session.state' || e.type.startsWith('turn.')), false);
  for (const id of ['u2', 'u3', 'u4']) {
    const card = f.events.findLast(e => e.type === 'item.upsert' && e.itemId === id);
    assert.deepEqual([card.payload.status, card.payload.content], ['interrupted', { text: `text ${id}`, clientMessageId: id, unsent: true }]);
    assert.ok(f.events.some(e => e.type === 'input.receipt' && e.payload.clientMessageId === id && e.payload.status === 'rejected'));
  }

  broken = false;
  await f.runTurn('fifth', 'u5');
  assert.deepEqual(f.fake.inputs.map(input => input.uuid), ['u1', 'u5']);
  assert.deepEqual(f.fake.calls.slice(1).map(call => call.spec.options.resume), Array(4).fill(f.fake.sessionId), 'the same conversation every time');
  assert.equal(await f.session.park(), true);
});

test('a wake looks up the CLI again: one updated meanwhile is used, one that cannot run is refused with its reason', async t => {
  let find = async () => 'claude-v1';
  const f = createFixture(t, { deps: { resolveExecutable: () => find(), executableVersion: file => ({ version: file === 'claude-v1' ? '2.1.317' : '2.1.358', release: true }) },
    spec: { roleServer: { command: 'node', args: [] } } });
  await f.session.start(); await f.runTurn('first');
  const send = text => f.session.send({ clientMessageId: randomUUID(), text });
  assert.equal(await f.session.park(), true);
  for (const [answer, code] of [[async () => { throw Object.assign(new Error(), { code: 'native_cli_required', outdated: true }); }, 'native_cli_outdated'],
    [async () => null, 'native_cli_required']]) {
    find = answer;
    assert.deepEqual(await send('no'), { status: 'rejected', reason: code });
    assert.equal(f.events.findLast(e => e.type === 'error').payload.code, code);
  }
  assert.deepEqual([f.session.parked, f.fake.calls.length], [true, 1]);
  const lookup = Promise.withResolvers(), asked = Promise.withResolvers();
  find = () => { asked.resolve(); return lookup.promise; };
  const waiting = send('stopped');
  await asked.promise;
  await f.session.interrupt();
  lookup.resolve('claude-v2');
  assert.deepEqual(await waiting, { status: 'rejected', reason: 'interrupted' });
  assert.equal(f.fake.calls.length, 1, 'a stop during the lookup starts nothing');
  await f.runTurn('second');
  assert.deepEqual(f.fake.calls.map(call => call.spec.options.pathToClaudeCodeExecutable), ['claude-v1', 'claude-v2']);
});

const account = { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } };
const heldWake = () => {
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  return { gate, reached: reached.promise, initFactory: async n => { if (n === 2) { reached.resolve(); await gate.promise; } return account; } };
};
const unsentCard = (f, id) => f.events.some(e => e.type === 'item.upsert' && e.itemId === id && e.payload.content.unsent === true);

test('a stop while resuming takes back every waiting message, and the next one goes as usual', async t => {
  const held = heldWake(), f = createFixture(t, { sdkOpts: { initFactory: held.initFactory } });
  await f.session.start(); await f.runTurn('first', 'u1');
  assert.equal(await f.session.park(), true);
  const waiting = ['u2', 'u3'].map(id => f.session.send({ clientMessageId: id, text: id }));
  await held.reached;
  const stopping = f.session.interrupt({ keepQueue: false }), idle = f.nextEvent(e => e.type === 'turn.completed');
  const after = f.session.send({ clientMessageId: 'u4', text: 'after the stop' });
  await stopping;
  assert.deepEqual(await Promise.all(waiting), Array(2).fill({ status: 'rejected', reason: 'interrupted' }));
  assert.equal((await after).status, 'queued');
  await idle;
  held.gate.resolve();
  assert.deepEqual(f.fake.inputs.map(input => input.uuid), ['u1', 'u4']);
  assert.deepEqual(['u2', 'u3', 'u4'].map(id => unsentCard(f, id)), [true, true, false]);
  assert.deepEqual([f.fake.calls.length, f.fake.live.size], [3, 1]);

  const closeGate = Promise.withResolvers();
  const early = createFixture(t, { sdkOpts: { queryExtra: entry => ({ close() {
    entry.closed = true; early.fake.live.delete(entry); early.fake.closes.push(entry); void closeGate.promise.then(() => entry.output.end());
  } }) } });
  await early.session.start(); await early.runTurn('first', 'e1');
  const closing = Promise.withResolvers(), closeList = early.fake.closes, push = closeList.push.bind(closeList);
  closeList.push = entry => { closing.resolve(); return push(entry); };
  const parking = early.session.park();
  await closing.promise;
  const sent = early.session.send({ clientMessageId: 'e2', text: 'while parking' });
  await early.session.interrupt();
  closeGate.resolve();
  assert.equal((await sent).reason, 'interrupted');
  assert.equal(await parking, true);
  assert.equal(early.fake.calls.length, 1, 'a stopped wake starts no CLI');
});

test('a !command on a parked session whose wake fails says that its output was not sent', async t => {
  const f = createFixture(t, { deps: { runCommand: async () => ({ exitCode: 0, stdout: 'hi', stderr: '', closed: Promise.resolve() }) },
    sdkOpts: { initFactory: async n => { if (n === 2) throw new Error('wake_cli_crashed'); return account; } } });
  await f.session.start(); await f.runTurn('first');
  assert.equal(await f.session.park(), true);
  await assert.rejects(f.session.shell('sh', 'echo hi'), /输出未发送给模型/);
  const card = f.events.findLast(e => e.type === 'item.upsert' && e.itemId === 'shell:sh').payload;
  assert.deepEqual([card.status, card.content.exitCode, card.content.modelDelivery], ['completed', 0, 'rejected']);
  assert.equal(f.events.filter(e => e.type === 'error' && e.payload.code === 'shell_context_rejected').length, 1);
});

test('a !command whose output a stop took back during the wake says it was stopped, not to check the API', async t => {
  const held = heldWake(), f = createFixture(t, { sdkOpts: { initFactory: held.initFactory },
    deps: { runCommand: async () => ({ exitCode: 0, stdout: 'hi', stderr: '', closed: Promise.resolve() }) } });
  await f.session.start(); await f.runTurn('first');
  assert.equal(await f.session.park(), true);
  const command = f.session.shell('sh', 'echo hi');
  command.catch(() => {});
  await held.reached;
  await f.session.interrupt();
  await assert.rejects(command, { message: '本轮已中断。' });
  assert.equal(f.events.findLast(e => e.type === 'error').payload.message, '本轮已中断。');
  const card = f.events.findLast(e => e.type === 'item.upsert' && e.itemId === 'shell:sh').payload;
  assert.deepEqual([card.status, card.content.modelDelivery, f.fake.inputs.length], ['completed', 'rejected', 1]);
});

test('a !command during a wake waits for it, and a stop or a failed start takes it back before it runs', async t => {
  const open = async initFactory => {
    const ran = [], f = createFixture(t, { sdkOpts: { initFactory },
      deps: { runCommand: async ({ command }) => { ran.push(command); return { exitCode: 0, stdout: 'hi', stderr: '', closed: Promise.resolve() }; } } });
    await f.session.start(); await f.runTurn('first');
    assert.equal(await f.session.park(), true);
    return { f, ran };
  };
  const held = heldWake(), { f, ran } = await open(held.initFactory);
  const waking = f.session.wake();
  await held.reached;
  const command = f.session.shell('sh', 'echo hi'), idle = f.nextEvent(e => e.type === 'turn.completed');
  assert.equal(f.session.shell('sh', 'echo hi'), command, 'the same command is not run twice');
  assert.throws(() => f.session.shell('other', 'echo no'), /当前正在工作/);
  await assert.rejects(f.session.send({ clientMessageId: 'm', text: 'behind it' }), /命令仍在运行/);
  assert.deepEqual([ran, f.session.snapshot().state], [[], 'idle']);
  held.gate.resolve(); await waking;
  assert.deepEqual(await command, { exitCode: 0 });
  await idle;
  assert.deepEqual([ran, f.fake.calls.length, f.fake.inputs.at(-1).uuid, f.session.parkable()], [['echo hi'], 2, 'sh', { ok: true }]);

  const stopped = heldWake(), other = await open(stopped.initFactory), start = other.f.session.wake().catch(() => {});
  await stopped.reached;
  const taken = other.f.session.shell('sh', 'echo hi');
  taken.catch(() => {});
  await other.f.session.interrupt(); await start;
  await assert.rejects(taken, { code: 'interrupted' });
  assert.deepEqual([other.ran, other.f.session.parked], [[], true]);
  assert.deepEqual(await other.f.session.shell('sh', 'echo hi'), { exitCode: 0 }, 'and it can be sent again');

  const failing = await open(async n => { if (n === 2) throw new Error('wake_cli_crashed'); return account; });
  const lost = failing.f.session.wake().catch(() => {});
  await assert.rejects(failing.f.session.shell('sh', 'echo hi'), { code: 'sdk_startup_failed' });
  await lost;
  assert.deepEqual(failing.ran, []);
});

test('/context and /status on a parked session go through the one wake', async t => {
  for (const text of ['/context', '/status']) {
    let asked = 0;
    const held = heldWake(), f = createFixture(t, { sdkOpts: { initFactory: held.initFactory, queryExtra: () => ({ mcpServerStatus: async () => { asked++; return []; } }) } });
    await f.session.start(); await f.runTurn('first', 'u1');
    assert.equal(await f.session.park(), true);
    asked = 0;
    const question = f.session.send({ clientMessageId: 'q', text });
    await held.reached;
    assert.deepEqual(f.session.parkable(), { ok: false, reason: 'waking' });
    const waking = f.session.wake();
    held.gate.resolve();
    assert.equal((await question).local.context.tokens, 10);
    await waking;
    assert.deepEqual([f.fake.calls.length, asked, f.session.parkable()], [2, 1, { ok: true }]);
    f.fake.emit({ type: 'user', uuid: 'old', isReplay: true, message: { role: 'user', content: 'an old message' } });
    await f.runTurn('next');
    assert.equal(f.events.some(e => e.itemId === 'old'), false, 'nothing old is played live again');
  }
});

test('a question whose wake fails leaves the session parked, and the next message wakes it', async t => {
  const f = createFixture(t, { sdkOpts: { initFactory: async n => { if (n === 2) throw new Error('wake_cli_crashed'); return account; } } });
  await f.session.start(); await f.runTurn('first');
  assert.equal(await f.session.park(), true);
  await assert.rejects(f.session.send({ clientMessageId: 'q', text: '/context' }), /无法读取上下文用量/);
  assert.deepEqual([f.session.parked, f.events.some(e => e.type === 'error')], [true, false]);
  await f.runTurn('second', 'u2');
  assert.deepEqual([f.fake.calls.length, f.fake.inputs.at(-1).uuid], [3, 'u2']);
});

test('a CLI that ends right after the wake hands the waiting messages back as unsent', async t => {
  for (const die of [output => output.end(), output => output.fail(new Error('crashed'))]) {
    const f = createFixture(t, { sdkOpts: { queryExtra: (entry, n) => n === 2 ? { mcpServerStatus: async () => { die(entry.output); return []; } } : {} }, deps: { permissions: () => 'ask' } });
    await f.session.start(); await f.runTurn('first', 'u1');
    assert.equal(await f.session.park(), true);
    const receipts = await Promise.all(['u2', 'u3'].map(id => f.session.send({ clientMessageId: id, text: id })));
    assert.deepEqual(receipts, Array(2).fill({ status: 'rejected', reason: 'sdk_failed' }));
    assert.deepEqual(['u2', 'u3'].map(id => unsentCard(f, id)), [true, true]);
    assert.deepEqual([f.fake.calls.length, f.fake.live.size, f.fake.inputs.length], [2, 0, 1]);
  }
});

test('close() while parked or waking leaves no process and emits idle-equivalent lifecycle', async t => {
  const f1 = createFixture(t);
  await f1.session.start(); await f1.runTurn('first');
  assert.equal(await f1.session.park(), true);
  await f1.session.close();
  assert.equal(f1.session.parked, false);
  assert.equal(f1.session.snapshot().state, 'stopped');
  assert.equal(f1.fake.live.size, 0);
  assert.equal(f1.events.some(e => e.type === 'error'), false);

  const wakeGate = Promise.withResolvers();
  const f2 = createFixture(t, {
    sdkOpts: { initFactory: async n => { if (n === 2) await wakeGate.promise; return { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } }; } },
  });
  await f2.session.start(); await f2.runTurn('first');
  assert.equal(await f2.session.park(), true);
  const waking = f2.session.wake().catch(err => err);
  await f2.session.close();
  wakeGate.resolve();
  await waking;
  assert.equal(f2.session.parked, false);
  assert.equal(f2.session.snapshot().state, 'stopped');
  assert.equal(f2.fake.live.size, 0);
  assert.equal(f2.events.some(e => e.type === 'error'), false);
});

test('close() while the CLI has not answered what its MCP servers are leaves no process and no timer', async t => {
  for (const step of ['park', 'wake']) {
    const asked = Promise.withResolvers();
    const f = createFixture(t, { sdkOpts: { queryExtra: (entry, n) => step === 'park' || n === 2
      ? { mcpServerStatus: () => { asked.resolve(); return new Promise(() => {}); } } : {} } });
    await f.session.start(); await f.runTurn('first');
    if (step === 'wake') assert.equal(await f.session.park(), true);
    const task = f.session[step]().catch(() => false);
    await asked.promise;
    await f.session.close();
    assert.notEqual(await task, true);
    assert.deepEqual([f.fake.live.size, f.tracker.active.size, f.session.parked], [0, 0, false], step);
  }
});

test('100 rounds of park and wake leave no process, listener, temp settings file, or timer', async t => {
  const f = createFixture(t, { viaRuntime: true });
  await f.session.start();
  await f.runTurn('seed', 'seed-1');
  f.runtime.usage.flush();
  assert.equal(f.tracker.active.size, 0, 'seed flush clears usage debounce timer before rounds');
  const exitBefore = process.listenerCount('exit'), sigintBefore = process.listenerCount('SIGINT');
  const settingsFiles = [], origQuery = f.fake.sdk.query;
  f.fake.sdk.query = spec => {
    if (typeof spec.options.settings === 'string') settingsFiles.push(spec.options.settings);
    return origQuery(spec);
  };
  const beforeEvents = f.events.length;
  for (let round = 0; round < 100; round++) {
    assert.equal(await f.session.park(), true, `park round ${round}`);
    assert.equal(f.session.parked, true);
    assert.equal(f.fake.live.size, 0, `no live process after park round ${round}`);
    assert.equal(f.tracker.active.size, 0, `no leaked timer after park round ${round}`);
    await f.session.wake();
    assert.equal(f.session.parked, false);
    assert.equal(f.fake.live.size, 1, `one live process after wake round ${round}`);
    assert.equal(f.tracker.active.size, 0, `no leaked timer after wake round ${round}`);
  }
  assert.equal(await f.session.park(), true);
  assert.equal(f.fake.live.size, 0);
  assert.equal(f.tracker.active.size, 0);
  assert.equal(f.fake.closes.length, f.fake.calls.length);
  assert.equal(process.listenerCount('exit'), exitBefore);
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(settingsFiles.some(file => fs.existsSync(file)), false, 'all private settings files removed');
  assert.deepEqual(f.events.slice(beforeEvents).filter(e => ['session.state', 'error', 'context.compacting'].includes(e.type)), []);
});

const realCli = process.env.AGENTRIX_REAL_CLAUDE;
test('real Claude CLI: resumed request body sends the identical tools, system prompt, and messages prefix as a continuous session', { skip: !realCli, timeout: 60000 }, async t => {
  const { harness, opening, textBlock, finish } = require('./fixtures/claude-real.cjs');
  const { inputQueue } = require('../electron/features/claude-sdk/query.cjs');
  const captured = [];
  const f = await harness(t, data => {
    captured.push({ system: data.system, tools: data.tools, messages: data.messages });
    return [opening(data), ...textBlock(0, `R_${captured.length}`), ...finish('end_turn')];
  });
  const runTurns = async (turns, resumeId = null) => {
    const abort = new AbortController(), queue = inputQueue();
    const opts = f.options({ ...(resumeId ? { resume: resumeId } : {}) }, abort);
    const query = f.sdk.query({ prompt: queue, options: opts });
    let sid = resumeId, idx = 0;
    try {
      await query.initializationResult();
      const sendNext = () => queue.push({ type: 'user', uuid: randomUUID(), session_id: sid || '', parent_tool_use_id: null, message: { role: 'user', content: turns[idx++] } });
      sendNext();
      for await (const msg of query) {
        if (msg.type === 'system' && msg.subtype === 'init') sid = msg.session_id;
        if (msg.type === 'result') { if (idx < turns.length) sendNext(); else break; }
      }
      return sid;
    } finally { queue.close(); abort.abort(); try { query.close(); } catch {} }
  };
  await runTurns(['ONE', 'TWO']);
  const continuous = captured[1];
  captured.length = 0;
  const sid = await runTurns(['ONE']);
  await runTurns(['TWO'], sid);
  const resumed = captured[1];
  assert.deepEqual(resumed.tools, continuous.tools);
  assert.deepEqual(resumed.system, continuous.system);
  assert.deepEqual(resumed.messages, continuous.messages);
});
