// A member that hangs is told to its lead once, whichever program it runs in: from the evidence each program's own code gives of a
// stand-in, through the receipt and the pane's stuck check, to the notice.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { isNoticeText, leadRunRegistry, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { memberStuck, SILENCE_MS, BACKGROUND_SILENCE_MS } = require('../electron/features/agents/member-stuck.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { createRoleWaits } = require('../electron/features/role-waits/index.cjs');

const MINUTE = 60_000, T0 = Date.parse('2026-01-01T00:00:00Z');
const project = { id: 'project', kind: 'local', path: os.tmpdir() };
// Lets the promise callbacks already queued run, without waiting on any clock.
const settle = async () => { for (let step = 0; step < 100; step++) await null; };
async function until(ready) {
  for (let step = 0; step < 500; step++) { if (ready()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('the stand-in did not answer');
}
function folder(t) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-stuck-')));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return directory;
}

// Each program: what its turn says while it thinks, a command that begins and ends, and its process going away unheard.
async function claude(t, keep) {
  const sdk = fakeSdk({ auto: false, cli: 'stays' });
  const runtime = createClaudeRuntime({ directory: folder(t), loadSdk: async () => sdk.sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  runtime.credentials.save('sk-ant-synthetic-stuck-only-000000');
  let handler, control;
  registerClaudeWorker({ control: { onRequest: (_name, run) => { handler = run; } }, claude: runtime });
  const running = handler({ runId: randomUUID(), projectId: 'project', cwd: project.path, allow: [], readOnly: false, agent: 'claude' },
    { prompt: 'Work', model: 'sonnet', effort: 'high' }, { supportsFinish: true, onControl(listen) { control = listen; },
      emit: event => { if (event.type === 'worker.activity') keep(event.payload); } });
  t.after(async () => { await Promise.all([control({ type: 'stop' }), sdk.kill()]); await running; await runtime.close(); });
  await until(() => sdk.inputs.length);
  const say = (type, content) => sdk.emit({ type, uuid: randomUUID(), message: { id: randomUUID(), content: [content] } });
  const system = fields => sdk.emit({ type: 'system', uuid: randomUUID(), ...fields });
  return {
    think: () => sdk.emit({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 9, estimated_tokens_delta: 1 }),
    heartbeat: () => sdk.emit({ type: 'tool_progress', tool_use_id: 'tool', tool_name: 'WebFetch', parent_tool_use_id: null, elapsed_time_seconds: 30 }),
    commandStarts: () => say('assistant', { type: 'tool_use', id: 'command', name: 'Bash', input: { command: 'npm test' } }),
    commandEnds: () => say('user', { type: 'tool_result', tool_use_id: 'command', content: 'ok' }),
    ask() {
      const answered = new AbortController();
      void sdk.calls[0].options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] },
        { signal: answered.signal, toolUseID: 'question' });
      return () => answered.abort();
    },
    exit: () => sdk.kill(),
    stream: () => sdk.emit({ type: 'stream_event', uuid: randomUUID(), parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Hm' } } }),
    // The turn ends while the CLI holds another one queued, so its process stays.
    turnEnds: () => sdk.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed', queued_turn_count: 1,
      user_message_uuid: sdk.inputs[0].uuid, user_message_uuids: [sdk.inputs[0].uuid], total_cost_usd: 0, modelUsage: {}, usage: {} }),
    backgroundStarts() {
      say('assistant', { type: 'tool_use', id: 'server', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } });
      system({ subtype: 'task_started', task_id: 'task', tool_use_id: 'server', task_type: 'local_bash' });
      say('user', { type: 'tool_result', tool_use_id: 'server', content: 'running in background' });
    },
    backgroundEnds: () => system({ subtype: 'task_notification', task_id: 'task', status: 'completed' }),
  };
}

async function codex(t, keep) {
  let spec, emit, running;
  // Before the folder goes: the helper keeps its log open there, and its end waits on the real clock.
  t.after(async () => { t.mock.timers.reset(); emit({ type: 'session.state', payload: { state: 'failed', reason: 'test_over' } }); await running; });
  const cwd = folder(t), brief = path.join(cwd, 'brief.md'), child = Object.assign(new EventEmitter(), { pid: process.pid }), ready = Promise.withResolvers();
  fs.writeFileSync(brief, 'Work');
  const helper = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => !/codex-app-server[\\/]index\.cjs$/.test(name) ? load(name)
    : { createCodexRuntime: ({ spawnProcess }) => ({ create(given, listen) {
      spec = given; emit = listen;
      return { pid: child.pid, async start() { spawnProcess('codex', [], {}); }, async send() { ready.resolve(); return { status: 'delivered' }; },
        readLimits: async () => null, async interrupt() {}, async close() {} };
    } }) });
  running = helper.run(['codex', '--role', 'review', '--title', 'Work', '--model', 'gpt-test', '--effort', 'high', '--cwd', cwd, '--brief', brief,
    '--out', path.join(cwd, 'answer.md')], { env: { ...dispatchEnvironment(), CODEX_HOME: cwd }, stdout: null, onEvent() {}, launch: () => child,
    detached: { id: randomUUID(), admitted() {}, activity: keep }, resolveExecutable: (_agent, args) => ({ file: 'codex', args }) });
  await Promise.race([ready.promise, running.then(code => { throw new Error('the Codex helper ended: ' + code); })]);
  const hear = (method, params) => spec.observeProtocol({ method, params: { turnId: 'turn', ...params } });
  emit({ type: 'turn.started', turnId: 'turn', payload: {} });
  hear('turn/started', { turn: { id: 'turn' } });
  const item = { id: 'command', type: 'commandExecution' };
  return { think: () => hear('item/reasoning/textDelta', { delta: 'Hm' }), exit: () => child.emit('exit', 1),
    commandStarts: () => hear('item/started', { item: { ...item, status: 'inProgress' } }), commandEnds: () => hear('item/completed', { item: { ...item, status: 'completed' } }) };
}

async function agy(t, keep) {
  const dataDir = folder(t), sessionId = randomUUID(), child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new EventEmitter(), stderr: new PassThrough(), pid: process.pid });
  const say = message => child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'));
  const prompted = Promise.withResolvers();
  child.stdin.on('data', chunk => {
    for (const { id, method } of String(chunk).split('\n').filter(Boolean).map(line => JSON.parse(line))) {
      if (method === 'initialize') say({ id, result: { protocolVersion: 1 } });
      if (method === 'session/new') say({ id, result: { sessionId, configOptions: [{ id: 'mode', currentValue: 'default', options: [{ value: 'default' }] }] } });
      if (method === 'session/prompt') prompted.resolve();
    }
  });
  const runtime = createAgyRuntime({ dataDir, resolveExecutable: () => 'agy', spawnProcess: () => child, stopChild: async () => {} })
    .create({ owner: 'dispatch', cwd: dataDir, geminiDir: dataDir, runtimeSessionId: randomUUID(), projectId: 'project', terminalId: 'pane' },
      event => { if (event.type === 'worker.activity') keep(event.payload); });
  t.after(() => runtime.close());
  await runtime.start();
  await runtime.send({ text: 'Work', clientMessageId: randomUUID() });
  await prompted.promise;
  const update = value => say({ method: 'session/update', params: { sessionId, update: value } });
  const tool = { toolCallId: 'command', kind: 'execute', title: 'npm test' };
  return { think: () => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Hm' } }), exit: () => child.emit('exit', 1),
    commandStarts: () => update({ sessionUpdate: 'tool_call', ...tool, status: 'in_progress' }),
    commandEnds: () => update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', status: 'completed' }) };
}

// The pane beside one member: its receipt as the helper keeps it, the stuck check each second and the role waits.
function pane(t, { journal = new Set(), id = randomUUID(), activity = {} } = {}) {
  const receipt = { id, createdAt: Date.now(), started: {}, confirmedAt: Date.now(), activity, roleArtifacts: { folder: 'role' } };
  const timers = new Set(), notices = [], waits = [], state = { waiting: null };
  const calls = new AgentCalls({ local: true, now: Date.now, readDispatchReceipt: async () => receipt, dispatchAlive: () => true, readDispatchWaiting: async () => state.waiting });
  calls.feeds.readDispatch = async () => {};
  const roleWaits = createRoleWaits({ now: Date.now, setTimeout(run, ms) { const timer = { run, at: Date.now() + ms }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer), teamOf: () => ({ conductor: true, roles: [{ id: 'builder', enabled: true }] }), processAlive: () => true,
    readRoleReceipt: async () => receipt, readRoleWaits: () => waits, remindRole: () => ({ status: 'queued' }), report: assert.ifError,
    wakeLead: (_terminal, _project, notice) => { if (!notice.expired()) { journal.add(notice.key); notices.push(notice); } },
    hasRoleNotice: (_terminal, key) => journal.has(key.id), markRoleNotice: (_terminal, key) => journal.add(key.id) });
  t.after(() => { roleWaits.dispose(); calls.dispose(); });
  calls.dispatch({ type: 'dispatch-start', id, agent: 'codex', model: 'gpt-test', effort: null, fast: null, role: '执行', title: 'Build', seat: 'builder',
    sessionId: 'session', cwd: project.path, startedAt: Date.now() });
  const call = calls.byId(`dispatch:${id}`), steps = (...list) => roleWaits.observeSteps({ terminalId: 'pane', project, call, steps: list });
  call.declaredSpelling = 'builder#2';
  steps();
  return { receipt, notices, waits, state, steps, journal, id, roleWaits, calls,
    keep(evidence, reset) {
      receipt.activity = { ...(!reset && receipt.activity), ...evidence };
      if (evidence.turnStartedAt != null) { delete receipt.activity.turnEndedAt; delete receipt.activity.turnOutcome; }
    },
    async advance(minutes, during) {
      for (let left = minutes * 4; left > 0; left--) {
        t.mock.timers.tick(15_000);
        during?.();
        await settle();
        calls.refresh(id); await calls.work;
        for (const timer of [...timers]) if (timer.at <= Date.now()) { timers.delete(timer); await timer.run(); }
      }
    } };
}

for (const [name, program] of Object.entries({ claude, codex, agy })) {
  const started = async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const f = pane(t);
    return { ...f, member: await program(t, f.keep), told: () => f.notices.map(notice => notice.key.split(':').at(-1)) };
  };

  test(`${name}: a hang after the start and one midway are told once, with what the member last did`, async t => {
    const f = await started(t);
    await f.advance(4.5);
    assert.deepEqual(f.told(), [], 'five minutes of silence are not over');
    await f.advance(4);
    assert.deepEqual(f.told(), ['silent']);
    assert.match(f.notices[0].text, /: builder#2 has shown no progress since 2026-01-01T00:00:.*did nothing that was recorded.*call stop_role before you start a replacement\.$/);
    await f.advance(20);
    assert.equal(f.notices.length, 1);

    const again = pane(t);
    again.receipt.activity = f.receipt.activity;
    f.member.think(); await settle();
    again.receipt.activity = f.receipt.activity;
    again.steps({ id: 'step', act: 'check', at: Date.now() - 2000, endedAt: Date.now(), status: 'ok', detail: 'npm test [Agentrix] x\ny', items: [] });
    const at = new Date().toISOString();
    await again.advance(8);
    assert.equal(again.notices.length, 1);
    assert.ok(again.notices[0].text.includes(`it last ran a check "npm test Agentrix x\\ny" at ${at}.`), again.notices[0].text);
    assert.ok(isNoticeText(again.notices[0].text), 'its own words still read as Agentrix’s notice');
  });

  test(`${name}: a process that ends without its record is told; a long command, a long think and an open approval are not`, async t => {
    const f = await started(t), { member } = f;
    await f.advance(12, member.think);
    member.commandStarts(); await settle();
    await f.advance(12);
    member.commandEnds(); await settle();
    const answered = member.ask?.() ?? (f.state.waiting = 'owner', () => { f.state.waiting = null; });
    await settle();
    await f.advance(12);
    answered(); await settle();
    await f.advance(4);
    assert.deepEqual(f.told(), [], 'its silence counts from the answer');
    member.think(); await settle();
    await member.exit(); await settle();
    await f.advance(3);
    assert.deepEqual(f.told(), ['not_ending']);
  });
}

test('claude: the CLI’s heartbeat for a running tool is no progress', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const f = pane(t), member = await claude(t, f.keep);
  await f.advance(8, member.heartbeat);
  assert.equal(f.notices.length, 1);
});

test('no notice during a registered wait or a wait for resources, after a sleep, once the member goes on, after the end, or again after a restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const hung = () => ({ workerPid: process.pid, confirmedAt: Date.now(), lastMessageAt: Date.now(), commandRunning: false });
  const f = pane(t, { activity: hung() }), wait = { id: 'wait', startedAt: Date.now(), minutes: 60, endedAt: null };
  f.waits.push(wait);
  await f.advance(12);
  f.waits[0] = { ...wait, endedAt: Date.now() };
  await f.advance(0.75);
  f.keep(hung());
  await f.advance(4);
  f.receipt.waiting = { at: Date.now(), kind: 'resources', reason: 'memory', message: 'waiting' };
  await f.advance(8);
  f.receipt.waiting = null; f.keep(hung());
  t.mock.timers.tick(60 * MINUTE);
  await f.advance(0.5);
  f.keep(hung());
  await f.advance(4);
  assert.deepEqual(f.notices, []);
  await f.advance(4);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].expired(), false);
  f.keep(hung()); await f.advance(0.25);
  assert.equal(f.notices[0].expired(), true, 'one still queued is let go when the member goes on');
  f.roleWaits.dispose();

  const next = pane(t, { journal: f.journal, id: f.id, activity: hung() });
  await next.advance(12);
  assert.deepEqual(next.notices, []);
  const over = pane(t, { activity: { ...hung(), processExitedAt: Date.now() } });
  over.receipt.ended = { reason: 'exit' };
  await over.advance(12);
  assert.deepEqual(over.notices, []);
});

test('a command or a question that outlasts its turn holds the missing end back while its process is there', () => {
  const base = { startedAt: 1, confirmedAt: 1, lastMessageAt: 1, turnEndedAt: 1, workerAlive: true }, later = SILENCE_MS * 2;
  assert.equal(memberStuck('run', { ...base, commandRunning: true }, later), undefined);
  assert.equal(memberStuck('run', { ...base, awaitingOwner: true }, later), undefined);
  assert.equal(memberStuck('run', { ...base, commandRunning: true, processExitedAt: 1 }, later).reason, 'not_ending');
});

async function claudeMember(t) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const f = pane(t), member = await claude(t, f.keep);
  return { ...f, member, told: () => f.notices.map(notice => notice.key.split(':').at(-1)) };
}

test('claude: a queued turn starts with its first streamed event, and a hang in it is silence', async t => {
  const f = await claudeMember(t), { member } = f;
  member.turnEnds(); await settle();
  assert.ok(f.receipt.activity.turnEndedAt);
  await f.advance(8, member.stream);
  assert.deepEqual([f.told(), f.receipt.activity.turnEndedAt], [[], undefined]);
  await f.advance(8);
  assert.deepEqual(f.told(), ['silent']);
});

test('claude: a queued turn that never starts is still told as not ending', async t => {
  const f = await claudeMember(t);
  f.member.turnEnds(); await settle();
  await f.advance(3);
  assert.deepEqual(f.told(), ['not_ending']);
});

for (const streamed of [false, true]) test(`claude: the command that opens a queued turn is no silence (streamed first=${streamed})`, async t => {
  const f = await claudeMember(t), { member } = f;
  member.turnEnds(); await settle();
  if (streamed) { member.stream(); await settle(); }
  member.commandStarts(); await settle();
  assert.equal(f.receipt.activity.commandRunning, true);
  await f.advance(40);
  assert.deepEqual(f.told(), []);
  member.commandEnds(); await settle();
  await f.advance(8);
  assert.deepEqual(f.told(), ['silent']);
});

for (const ended of [false, true]) test(`claude: background work alone holds silence back for 30 minutes (turn ended=${ended})`, async t => {
  const f = await claudeMember(t), { member } = f;
  member.backgroundStarts(); await settle();
  if (ended) { member.turnEnds(); await settle(); }
  await f.advance(29.5);
  assert.deepEqual(f.told(), []);
  await f.advance(3);
  assert.deepEqual(f.told(), ['background']);
  assert.match(f.notices[0].text, /has shown no progress since .*, and only a background command still runs; it did nothing/);
  assert.ok(isNoticeText(f.notices[0].text));
  await f.advance(40);
  assert.equal(f.notices.length, 1);
  member.backgroundEnds(); member.stream(); await settle();
  await f.advance(8);
  assert.deepEqual(f.told(), ['background', 'silent'], 'a later hang of the model is told as its own');
});

test('claude: a foreground command beside background work holds silence back as before', async t => {
  const f = await claudeMember(t), { member } = f;
  member.backgroundStarts(); member.commandStarts(); await settle();
  await f.advance(60);
  assert.deepEqual(f.told(), []);
});

test('the limit of background silence, and what outranks it', () => {
  const base = { startedAt: 1, confirmedAt: 1, lastMessageAt: 1, commandRunning: false, backgroundRunning: true, workerAlive: true }, limit = 1 + BACKGROUND_SILENCE_MS;
  assert.equal(memberStuck('run', base, limit - 1), undefined);
  assert.deepEqual(memberStuck('run', base, limit), { runId: 'run', reason: 'silent', since: 1, background: true });
  for (const held of [{ commandRunning: true }, { awaitingOwner: true }]) assert.equal(memberStuck('run', { ...base, ...held }, limit), undefined);
  assert.equal(memberStuck('run', { ...base, processExitedAt: 1 }, limit).reason, 'not_ending');
});

// The real native host beside the pane: one member of the batch has ended and its end waits for the Claude member's.
async function batchOf(t, f) {
  const directory = folder(t), projectPath = path.join(directory, 'project'), looks = new Set(), sent = [], ended = randomUUID();
  fs.mkdirSync(projectPath);
  const s = { agent: 'claude', terminalId: 'pane', nativeRuntimeSessionId: 'runtime', nativeStructured: true, sessionKey: randomUUID(),
    bootstrapFile: path.join(directory, 'pane.json'), calls: f.calls };
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath, sessionKey: s.sessionKey }), { mode: 0o600 });
  const deps = { sessions: new Map([['pane', s]]), randomUUID, report: assert.ifError, now: Date.now, roleWaits: f.roleWaits, roleBatchCoalesceMs: 24 * 60 * MINUTE,
    routing: { seatsInfo: () => ({ conductor: true }) }, hasRoleNotice: () => false, markRoleNotice: () => true, readRoleReceipt: async () => ({ admitted: true, started: {} }),
    everyRoleBatch: look => { looks.add(look); return () => looks.delete(look); },
    nativeSessions: { switchState: () => ({ phase: 'stable', fromAgent: null }), async send(_id, _runtime, message) { sent.push(message.text); return { status: 'consumed' }; } } };
  Object.assign(deps, createNativeHost(deps));
  t.after(() => deps.discardRoleEnds('pane'));
  const turn = randomUUID(), record = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
  writeLeadTurn(s.bootstrapFile, record);
  await leadRunRegistry(s.bootstrapFile, directory, new Map(), Date.now).save([ended, f.id].map(id => ({ id, cwd: projectPath, calledAt: 1, batch: { id: turn } })));
  writeLeadTurn(s.bootstrapFile, { ...record, leadTurn: null });
  await deps.leadTurnEnded({ terminalId: 'pane', bootstrapFile: s.bootstrapFile, kind: 'local' }, turn);
  await deps.roleEnded(s, { ...project, path: projectPath }, { type: 'dispatch-end', id: ended, reason: 'exit', exitCode: 0 });
  return async () => { for (const look of [...looks]) await look(); return sent; };
}

test('a batch notice calls a member stuck only once the role waits have confirmed it', async t => {
  const f = await claudeMember(t), { member } = f, look = await batchOf(t, f), raw = () => f.calls.byId(`dispatch:${f.id}`).stuck?.reason;
  member.turnEnds(); await settle();
  await f.advance(0.5);
  assert.deepEqual([raw(), await look()], ['not_ending', []], 'the next turn has a minute to show itself');
  member.stream(); await settle();
  t.mock.timers.tick(60 * MINUTE);
  await f.advance(0.5);
  assert.deepEqual([raw(), await look()], ['silent', []], 'after a sleep the member has a minute to show itself');
  member.stream(); await settle();
  await f.advance(5);
  f.waits.push({ id: 'wait', startedAt: Date.now(), minutes: 60, endedAt: null });
  await f.advance(3);
  assert.deepEqual([raw(), await look()], ['silent', []], 'a registered wait accounts for the silence');
  f.waits[0] = { ...f.waits[0], endedAt: Date.now() };
  await f.advance(1.5);
  assert.deepEqual(f.told(), ['silent']);
  const [text, ...others] = await look();
  assert.match(text, new RegExp(`Still running in this batch: ${f.id} \\(stuck: silent\\)\\.`));
  assert.deepEqual(others, []);
});

test('a sleep just after the silence was seen gives the member a new minute, in both notices', async t => {
  const f = await claudeMember(t), look = await batchOf(t, f);
  await f.advance(5.25);
  t.mock.timers.tick(60 * MINUTE);
  assert.deepEqual(await look(), []);
  await f.advance(0.5);
  assert.deepEqual([f.told(), await look()], [[], []]);
  await f.advance(1);
  assert.deepEqual(f.told(), ['silent']);
});

test('a batch notice says that only a background command still runs', async t => {
  const f = await claudeMember(t), look = await batchOf(t, f);
  f.member.backgroundStarts(); await settle();
  await f.advance(29.5);
  assert.deepEqual(await look(), []);
  await f.advance(2);
  const [text] = await look();
  assert.match(text, /\(stuck: silent, only a background command still runs\)/);
  assert.ok(isNoticeText(text));
});
