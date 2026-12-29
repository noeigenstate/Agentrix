require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

// A conversation whose last turn was cut off, reopened through the real router and each assistant's real runtime. The peers are made up and in process.
const { fromSnapshot } = rendererLoader({}, /^\.(?!.*\.(?:json|css|mjs)$)/)('src/features/native-session/native-model.ts');
const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
async function until(ready) {
  for (let step = 0; step < 400; step++) { if (ready()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('offline peer timeout');
}
function peer(answer) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
  child.kill = () => { if (child.exitCode === null) { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); } return true; };
  const say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  child.stdin.on('data', chunk => { for (const line of String(chunk).split('\n').filter(Boolean)) { const row = JSON.parse(line); if (row.id != null && row.method) queueMicrotask(() => answer(row, say)); } });
  return child;
}

const record = (uuid, type, content) => ({ type, uuid, session_id: SESSION, message: { id: uuid, content } });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input }), result = (id, content, extra) => ({ type: 'tool_result', tool_use_id: id, content, ...extra });
const said = [record('u1', 'user', 'Count the lines'), record('a1', 'assistant', [{ type: 'text', text: 'Counting.' }])];
function claude(dir, history = [...said, record('a2', 'assistant', [use('k', 'Bash', { command: 'wc -l a.txt' })])]) {
  const fake = fakeSdk({ auto: false, sessionId: SESSION });
  fake.sdk.getSessionMessages = async () => history;
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
  runtime.credentials.save('sk-ant-api03-fake-test-value-never-real');
  return { runtime, inputs: () => fake.inputs.length, end: () => fake.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed',
    user_message_uuids: fake.inputs.map(input => input.uuid), queued_turn_count: 0, total_cost_usd: 0, modelUsage: {} }) };
}
function codex(dir) {
  let say, inputs = 0;
  const turns = [{ id: 'cut', status: 'inProgress', items: [{ id: 'k', type: 'commandExecution', command: 'wc -l a.txt', status: 'inProgress' }] }];
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => peer(({ id, method, params }, send) => {
    say = send;
    // The capability probe asks without a thread and expects a refusal.
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params.threadId) return send({ id, error: { code: -32602, message: 'missing threadId' } });
    if (method === 'turn/start') inputs++;
    send({ id, result: method === 'initialize' ? { userAgent: 'codex/0.166.0' } : method === 'thread/turns/list' ? { data: turns, nextCursor: null }
      : method === 'turn/start' ? { turn: { id: 'live', status: 'inProgress', items: [] } }
        : method === 'thread/resume' ? { thread: { id: params.threadId, turns: [], cwd: dir, status: { type: 'idle' } }, cwd: dir, model: 'gpt-6.1-sol', reasoningEffort: 'high',
          serviceTier: 'default', sandbox: { type: params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : params.sandbox === 'workspace-write' ? 'workspaceWrite' : 'readOnly' } } : {} });
  }) });
  return { runtime, inputs: () => inputs, end: () => say({ method: 'turn/completed', params: { threadId: SESSION, turn: { id: 'live', status: 'completed', items: [] } } }) };
}
const chunk = (sessionUpdate, text) => ({ sessionUpdate, content: { type: 'text', text } });
const step = (status, id = 'k') => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'run', kind: 'execute', status, rawInput: { CommandLine: 'wc -l a.txt' } });
function agy(dir, updates = [step('in_progress')]) {
  let say, prompts = [];
  fs.mkdirSync(path.join(dir, 'antigravity-cli', 'brain', SESSION), { recursive: true });
  const runtime = createAgyRuntime({ resolveExecutable: () => 'fake-only', stopChild: child => child.kill(), spawnProcess: () => peer(({ id, method }, send) => {
    say = send;
    if (method === 'session/prompt') { prompts.push(id); return; }
    if (method === 'session/load') for (const update of [chunk('user_message_chunk', 'Count the lines'), chunk('agent_message_chunk', 'Counting.'), ...updates])
      send({ method: 'session/update', params: { sessionId: SESSION, update } });
    send({ id, result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { loadSession: true } } : { sessionId: SESSION } });
  }) });
  return { runtime, inputs: () => prompts.length, end: () => say({ id: prompts.at(-1), result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } }) };
}

function pane(t, agent, make) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-cut-off-')), made = make(dir), emitted = [], rounds = [], leadEnds = [], heard = [];
  const memory = createShellEvents({ store: { projects: [{ id: 'p' }] }, recordMemoryRound: async (_project, _cwd, round) => { rounds.push(round); } });
  const router = createRouter({ claude: { facts: () => [], usage: { summary: () => ({}) } }, [agent]: made.runtime, settings: { get: () => ({ claudePath: 'api-then-terminal' }) },
    emit: event => emitted.push(event), leadTurnEnded: (...args) => leadEnds.push(args),
    observeNativeMemory(spec, event) { heard.push(event); memory.observeNativeMemory(spec, event); }, rememberNativeInput: memory.rememberNativeInput,
    resolveSpec: terminalId => ({ projectId: 'p', terminalId, agent, owner: 'gui', cwd: dir, geminiDir: dir, bootstrapFile: path.join(dir, 'bootstrap.json'), providerSessionId: SESSION,
      env: { PATH: '', HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'c'), CODEX_HOME: dir } }) });
  t.after(async () => { await router.close(); await made.runtime.close?.(); await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return { ...made, router, emitted, rounds, leadEnds, heard, open: () => router.start('t', { agent, resume: true }),
    ends: () => router.snapshot('t').events.filter(event => event.type === 'turn.completed').map(event => event.payload.status),
    // What a window reads that opens or reloads now.
    turn: () => fromSnapshot(router.snapshot('t')).turn };
}

for (const [agent, make] of Object.entries({ claude, codex, agy })) {
  test(`${agent}: a reopened conversation is told its cut-off end once, as history alone, and a running turn never is`, { timeout: 20000 }, async t => {
    const f = pane(t, agent, dir => make(dir));
    const first = await f.open();
    assert.deepEqual([f.ends(), f.turn().status, f.turn().running], [['interrupted'], 'interrupted', false]);
    await f.router.stop('t', first.runtimeSessionId);
    const { runtimeSessionId } = await f.open();
    assert.deepEqual([f.ends(), f.turn().status], [['interrupted'], 'interrupted'], 'a second resume tells it once again');
    assert.equal(f.emitted.some(event => event.replay || event.type.startsWith('turn.')), false, 'nothing live: no alert, unread mark, wake or usage can follow');
    assert.deepEqual([f.rounds, f.leadEnds, f.inputs()], [[], [], 0], 'no round in the project record, no end of a lead turn');

    await f.router.send('t', runtimeSessionId, { clientMessageId: randomUUID(), text: 'Go on' }, 'owner');
    await until(() => f.inputs() && f.emitted.some(event => event.type === 'turn.started'));
    assert.deepEqual([f.turn().running, f.turn().status], [true, null], 'a window reloaded during the turn sees it run');
    f.end();
    await until(() => f.emitted.some(event => event.type === 'turn.completed'));
    assert.deepEqual([f.ends(), f.emitted.filter(event => event.type === 'turn.completed').length], [['completed'], 1]);
  });

  test(`${agent}: an owner message sent while the conversation reopens goes out once and its turn runs`, { timeout: 20000 }, async t => {
    const f = pane(t, agent, dir => make(dir)), id = randomUUID(), opening = f.open();
    await until(() => f.router.snapshot('t')?.runtimeSessionId);
    const sending = f.router.send('t', f.router.snapshot('t').runtimeSessionId, { clientMessageId: id, text: 'Go on' }, 'owner');
    await opening;
    assert.notEqual((await sending).status, 'rejected');
    await until(() => f.inputs() && f.emitted.some(event => event.type === 'turn.started'));
    assert.deepEqual([f.inputs(), f.turn().running], [1, true]);
    assert.equal(f.emitted.some(event => event.type === 'turn.completed'), false);
    assert.equal(f.emitted.some(event => event.type === 'input.receipt' && event.payload.status === 'rejected'), false);
  });
}

test('Claude: a turn that a call ended reopens as a normal end, by the rule the running session ends it by', async t => {
  const START = 'mcp__agentrix__start_role', BATCH = 'mcp__agentrix__start_roles', FINISH = 'mcp__agentrix_role__finish_role', pass = { seat: 'backend', toOwner: true };
  const ok = [{ type: 'text', text: '{"id":"run"}' }], ending = (...calls) => [...said, ...calls.map(([name, input], index) => record('step', 'assistant', [use(`k${index}`, name, input)])).map((entry, index) => ({ ...entry, uuid: `s${index}` })),
    ...calls.map(([, , content = ok, extra], index) => record(`r${index}`, 'user', [result(`k${index}`, content, extra)]))];
  const earlier = [record('b1', 'assistant', [use('e', START, { seat: 'qa' })]), record('b2', 'user', [result('e', ok)])];
  for (const [name, history, ends] of [
    ['a handback', ending([FINISH, {}]), []], ['a handback beside a read', ending(['Read', {}], [FINISH, {}]), []],
    ['a pass-through', ending([START, pass]), []], ['a batch start', ending([BATCH, {}], [START, {}]), []],
    ['a pass-through after a turn that started a role', [...said, ...earlier, record('b3', 'user', 'Next'), ...ending([START, pass]).slice(2)], []],
    ['a refused handback', ending([FINISH, {}, 'refused', { is_error: true }]), ['interrupted']],
    ['a handback beside a call with no result', ending([FINISH, {}], ['Read', {}]).slice(0, -1), ['interrupted']],
    ['a start that is no pass-through', ending([START, { seat: 'qa' }]), ['interrupted']],
    ['a pass-through beside a read', ending([START, pass], ['Read', {}]), ['interrupted']],
    ['a pass-through after a start in the turn', [...said, ...earlier, ...ending([START, pass]).slice(2)], ['interrupted']],
    ['a batch start with a role it could not start', ending([BATCH, {}, [{ type: 'text', text: '{"failed": [{"seat":"qa"}]}' }]]), ['interrupted']],
    ['a handback, then the owner stopped the next turn', [...ending([FINISH, {}]), record('n1', 'user', 'Next'), record('n2', 'user', '[Request interrupted by user]')], ['interrupted']],
  ]) {
    const f = pane(t, 'claude', dir => claude(dir, history));
    await f.open();
    assert.deepEqual(f.ends(), ends, name);
  }
});

test('Claude: an unfinished list of steps is passed on as history alone and stays out of a later turn', async t => {
  const todos = [{ content: 'Count', status: 'completed' }, { content: 'Report', status: 'in_progress' }];
  const f = pane(t, 'claude', dir => claude(dir, [...said, record('a2', 'assistant', [use('k', 'TodoWrite', { todos })]), record('r', 'user', [result('k', 'ok')])]));
  const { runtimeSessionId } = await f.open(), plans = events => events.filter(event => event.type === 'plan.updated').map(event => [event.payload.steps.length, event.replay]);
  assert.deepEqual([plans(f.heard), plans(f.emitted), f.rounds], [[[2, true]], [], []]);
  await f.router.send('t', runtimeSessionId, { clientMessageId: randomUUID(), text: 'Go on' }, 'owner');
  await until(() => f.emitted.some(event => event.type === 'turn.started'));
  assert.deepEqual(plans(f.router.snapshot('t').events), [], 'the window keeps a list for a running turn alone, and this turn has none');
});

test('Antigravity: only a step that still runs, or failed, after the last words says the turn was cut off', async t => {
  const thought = chunk('agent_thought_chunk', 'hm'), words = chunk('agent_message_chunk', 'Done.');
  for (const [name, updates, ends] of [['completed last', [step('completed')], []], ['completed, then a thought', [step('completed'), thought], []],
    ['running, then a thought', [step('in_progress'), thought], ['interrupted']], ['one of two still running', [step('in_progress'), step('completed', 'k2')], ['interrupted']],
    ['running, then words', [step('in_progress'), words], []], ['failed last', [step('failed')], ['interrupted']]]) {
    const f = pane(t, 'agy', dir => agy(dir, updates));
    await f.open();
    assert.deepEqual(f.ends(), ends, name);
  }
});
