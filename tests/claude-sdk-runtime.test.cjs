const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { routeSettings } = require('../electron/features/claude-sdk/routing.cjs');
const { runShell, remoteShell, shellExecutable } = require('../electron/features/claude-sdk/shell.cjs');
const { createCredentials, apiEnvironment } = require('../electron/features/claude-sdk/credentials.cjs');
const { createUsage } = require('../electron/features/claude-sdk/usage.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { createRequests } = require('../electron/features/claude-sdk/requests.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const key = 'sk-ant-api03-fake-test-value-never-real';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from([...value].reverse().join('')), decryptString: value => [...value.toString()].reverse().join('') };
function directory(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-sdk-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
async function until(fn) { for (let i = 0; i < 1000; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('fake runtime did not settle'); }
function setup(t, fakeOptions) {
  const dir = directory(t), fake = fakeSdk(fakeOptions), events = [];
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
  runtime.credentials.save(key);
  const spec = { cwd: dir, worktree: dir, agent: 'claude', owner: 'gui', terminalId: 'terminal', projectId: 'project', runtimeSessionId: randomUUID(), env: { PATH: '' }, monthlyBudgetUsd: 10 };
  const session = runtime.create(spec, event => events.push(event)); t.after(() => session.close());
  return { dir, fake, events, runtime, spec, session };
}
test('owner queries remain alive at idle and reuse the same process on the next send', async t => {
  const { session, fake, events, runtime, spec } = setup(t); spec.monthlyBudgetUsd = null; await session.start();
  assert.equal(session.connection().kind, 'none');
  const first = randomUUID(), second = randomUUID();
  session.send({ clientMessageId: first, text: 'one' });
  await until(() => events.some(event => event.type === 'turn.completed'));
  session.send({ clientMessageId: second, text: 'two' });
  await until(() => events.filter(event => event.type === 'turn.completed').length === 2);
  assert.equal(fake.calls.length, 1); assert.equal(fake.closes.length, 0); assert.equal(session.snapshot().state, 'idle');
  assert.equal(session.connection().kind, 'api');
  assert.equal(runtime.connection(session.snapshot().runtimeSessionId).kind, 'api');
  assert.equal(runtime.usage.summary().monthUsdMicros, 200000);
  assert.equal(fake.calls[0].options.pathToClaudeCodeExecutable, process.execPath);
  assert.equal(fake.calls[0].options.env.ANTHROPIC_API_KEY, key);
  assert.equal(Object.hasOwn(fake.calls[0].options, 'agents'), false);
  assert.doesNotMatch(fake.calls[0].options.systemPrompt.append, /delegate.*lookup/i);
  assert.ok(!JSON.stringify(events).includes(key));
  assert.equal((await session.send({ clientMessageId: first, text: 'duplicate' })).status, 'consumed');
  assert.equal(fake.inputs.length, 2);
});
test('a worker loads only the repository’s settings and MCP servers, with Claude Code’s own memory off, while blocking failed policy hooks', async t => {
  const { runtime, spec, fake } = setup(t, { auto: false });
  const session = runtime.create({ ...spec, owner: 'dispatch', readOnly: false, allow: ['**'] }, () => {}); t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'worker', images: ['data:image/png;base64,AQID'] });
  await until(() => fake.inputs.length === 1);
  assert.deepEqual(fake.inputs[0].message.content, [{ type: 'text', text: 'worker' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }]);
  assert.deepEqual(fake.calls[0].options.settingSources, ['project']); assert.equal(fake.calls[0].options.strictMcpConfig, true);
  const { autoMemoryEnabled, autoDreamEnabled } = JSON.parse(fs.readFileSync(fake.calls[0].options.settings, 'utf8'));
  assert.deepEqual([autoMemoryEnabled, autoDreamEnabled], [false, false]);
  assert.equal(fake.calls[0].options.hooks.PreToolUse[0].onFailure, 'block');
  assert.ok(fake.calls[0].options.disallowedTools.includes('EnterPlanMode'));
  assert.equal((await fake.calls[0].options.canUseTool('Bash', { command: 'node --version' }, {})).behavior, 'allow');
});
test("a conductor's own Agent call is refused inside its session without a notice, a reply or a turn end", async t => {
  const { runtime, spec, fake, dir } = setup(t, { auto: false });
  const initialized = Promise.withResolvers(), events = [];
  const bootstrapFile = path.join(dir, 'bootstrap.json');
  updateBootstrapMode(bootstrapFile, true);
  const session = runtime.create({ ...spec, bootstrapFile }, event => {
    events.push(event);
    if (event.type === 'routing.updated') initialized.resolve();
  });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'Review' });
  await initialized.promise;
  const [matcher] = fake.calls[0].options.hooks.PreToolUse;
  const input = { session_id: fake.sessionId, tool_use_id: 'toolu_own', hook_event_name: 'PreToolUse',
    tool_name: 'Agent', tool_input: { description: 'Review', prompt: 'Review' } };
  const { hookSpecificOutput: decision, systemMessage } = await matcher.hooks[0](input);
  assert.equal(systemMessage, undefined);
  assert.equal(decision.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason, /start_role/);
  assert.ok(!events.some(event => event.type === 'error'));
  assert.ok(!events.some(event => event.type === 'item.upsert' && event.payload.kind === 'agent-message'));
  assert.ok(!events.some(event => event.type === 'turn.completed'));
});
test('worker routing publishes effort and speed from its own live SDK replies', async t => {
  const { runtime, spec, fake } = setup(t, { auto: false });
  const observed = Promise.withResolvers(), initialized = Promise.withResolvers();
  const session = runtime.create({ ...spec, owner: 'dispatch', model: 'sonnet', effort: 'high', fast: true }, event => {
    if (event.type !== 'routing.updated') return;
    if (event.payload.observed.effort === null) initialized.resolve(event.payload.observed);
    else observed.resolve(event.payload.observed);
  });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'worker' });
  assert.deepEqual(await initialized.promise, { model: 'fake-model', effort: null, fast: null });
  const reply = { type: 'assistant', uuid: randomUUID(), perTurnEffort: 'medium',
    message: { id: randomUUID(), model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'work' }], usage: { speed: 'standard' } } };
  fake.emit({ ...reply, parent_tool_use_id: 'child' });
  fake.emit({ ...reply, isReplay: true });
  fake.emit(reply);
  assert.deepEqual(await observed.promise, { model: 'claude-sonnet-5-5', effort: 'medium', fast: false });
});
test('billing identity mismatch fails without trusting a subscription init', async t => {
  const { session, events } = setup(t, { source: 'user' }); await session.start(); session.send({ clientMessageId: randomUUID(), text: 'test' });
  await until(() => session.snapshot().state === 'failed');
  assert.ok(events.some(event => event.type === 'error' && event.payload.code === 'billing_identity_mismatch'));
  assert.equal(events.filter(event => event.type === 'usage.updated').length, 0);
});
test('stop rejects queued input and stale permission answers', async t => {
  const { session, fake, events } = setup(t, { auto: false }); await session.start(); session.send({ clientMessageId: randomUUID(), text: 'pending' });
  await until(() => fake.inputs.length === 1);
  const pending = fake.calls[0].options.canUseTool('Bash', { command: 'echo test' }, {});
  const request = events.find(event => event.type === 'request.opened'); assert.ok(request);
  await session.close(); assert.equal((await pending).behavior, 'deny');
  assert.throws(() => session.answer(request.payload.requestId, { decision: 'allow' }));
  assert.ok(events.some(event => event.type === 'input.receipt' && event.payload.status === 'unknown'));
  assert.equal(session.snapshot().state, 'stopped');
  assert.ok(!events.some(event => event.type === 'error'));
});
test('snapshots replay completed items without counting cost twice', async t => {
  const { session, runtime } = setup(t); await session.start(); session.send({ clientMessageId: randomUUID(), text: 'hello' });
  await until(() => session.snapshot().state === 'idle' && session.snapshot().lastSequence > 3);
  const snapshot = session.snapshot(); assert.ok(snapshot.events.every(event => event.replay));
  assert.ok(snapshot.events.some(event => event.type === 'item.upsert' && event.payload.content.text === 'fake answer'));
  assert.equal(runtime.usage.summary().monthUsdMicros, 100000);
});
test('credential status returns only saved and ciphertext never contains the test key', t => {
  const file = path.join(directory(t), 'credentials.json'), credentials = createCredentials({ file, safeStorage });
  assert.deepEqual(credentials.status(), { saved: false }); credentials.save(key);
  assert.deepEqual(credentials.status(), { saved: true }); assert.equal(credentials.read(), key);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(key)); credentials.clear(); assert.equal(credentials.read(), null);
});
test('unsafe storage and admin credentials are refused', t => {
  const file = path.join(directory(t), 'credentials.json');
  assert.throws(() => createCredentials({ file, safeStorage: { isEncryptionAvailable: () => false } }).save(key));
  assert.throws(() => createCredentials({ file, platform: 'linux', safeStorage: { ...safeStorage, getSelectedStorageBackend: () => 'basic_text' } }).save(key));
  assert.throws(() => createCredentials({ file, safeStorage }).save('sk-ant-admin-fake-test-value-never-real'));
  assert.ok(!fs.existsSync(file));
});
test('selected API environment removes conflicting authentication without mutating the parent', () => {
  const env = { PATH: 'fake', ANTHROPIC_BASE_URL: 'https://invalid.test', CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth', AGENTRIX_CONTROL_TOKEN: 'fake-capability' };
  const result = apiEnvironment(env, key); assert.equal(result.PATH, 'fake'); assert.equal(result.ANTHROPIC_API_KEY, key);
  assert.equal(result.ANTHROPIC_BASE_URL, undefined); assert.equal(result.CLAUDE_CODE_OAUTH_TOKEN, undefined); assert.equal(result.AGENTRIX_CONTROL_TOKEN, undefined); assert.equal(env.ANTHROPIC_API_KEY, undefined);
});
test('GUI SDK authentication is marked for descendant helpers without scrubbing the owner', async t => {
  const { workerEnvironment } = require('../electron/features/codex-app-server/index.cjs');
  const { session, fake, spec } = setup(t);
  await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'owner task' });
  const env = fake.calls[0].options.env;
  assert.equal(env.ANTHROPIC_API_KEY, key);
  assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '0');
  const helper = workerEnvironment(env);
  assert.equal(helper.ANTHROPIC_API_KEY, undefined);
  assert.equal(helper.PATH, spec.env.PATH);
  assert.equal(env.ANTHROPIC_API_KEY, key);
});

test('GUI API environments keep the dispatch bootstrap while worker API environments strip it', () => {
  const env = { PATH: 'synthetic', AGENTRIX_BOOTSTRAP: 'synthetic-bootstrap', AGENTRIX_CONTROL_CAPABILITY: 'synthetic-capability' };
  assert.equal(apiEnvironment(env, key, 'gui').AGENTRIX_BOOTSTRAP, env.AGENTRIX_BOOTSTRAP);
  assert.equal(apiEnvironment(env, key, 'dispatch').AGENTRIX_BOOTSTRAP, undefined);
  assert.equal(apiEnvironment(env, key, 'gui').AGENTRIX_CONTROL_CAPABILITY, undefined);
  assert.equal(env.AGENTRIX_BOOTSTRAP, 'synthetic-bootstrap');
});
test('usage deltas persist across resume, deduplicate, and ignore zeroed failures', t => {
  const file = path.join(directory(t), 'usage.json'); let usage = createUsage({ file, now: () => Date.UTC(2026, 10, 3) });
  const result = { uuid: 'first', total_cost_usd: 1, modelUsage: {} };
  assert.equal(usage.record('session', result).deltaUsdMicros, 1000000);
  assert.equal(usage.record('session', result).deltaUsdMicros, 0);
  usage = createUsage({ file, now: () => Date.UTC(2026, 10, 3) });
  assert.equal(usage.record('session', { ...result, uuid: 'second', total_cost_usd: 1.2 }, { resume: true }).deltaUsdMicros, 200000);
  assert.equal(usage.record('session', { uuid: 'error', total_cost_usd: 0, is_error: true }).deltaUsdMicros, null);
  assert.equal(usage.baseline('session'), 1200000); assert.equal(usage.summary().monthUsdMicros, 1200000);
});
test('unknown resume baselines never charge historical totals', t => {
  const usage = createUsage({ file: path.join(directory(t), 'usage.json') });
  assert.equal(usage.record('old', { uuid: 'one', total_cost_usd: 20 }, { resume: true }).deltaUsdMicros, null);
  assert.equal(usage.summary().monthUsdMicros, null);
});
test('today and month roll over at local midnight while UTC is still in the previous month', t => {
  const previous = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  let now = Date.UTC(2026, 10, 30, 15, 59);
  const usage = createUsage({ file: path.join(directory(t), 'usage.json'), now: () => now });
  usage.record('s', { uuid: 'before', total_cost_usd: 1 });
  assert.equal(usage.summary().month, '2026-11');
  now += 60000;
  assert.deepEqual(usage.summary(), { month: '2026-12', apiRecords: true, todayUsdMicros: 0, monthUsdMicros: 0, estimated: true });
  usage.record('s', { uuid: 'after', total_cost_usd: 1.5 });
  assert.equal(usage.summary().todayUsdMicros, 500000);
  assert.equal(usage.summary().monthUsdMicros, 500000);
});

test('a failed SDK load can retry and concurrent callers share the successful load', async () => {
  let tries = 0;
  const sdk = {};
  const load = createSdkLoader({ resourcesPath: __dirname, packaged: true, load: async () => {
    if (++tries === 1) throw new Error('temporary SDK load failure');
    return sdk;
  } });
  await assert.rejects(load(), /temporary SDK load failure/);
  const first = load();
  assert.equal(load(), first);
  assert.equal(await first, sdk);
  assert.equal(tries, 2);
});

function sessionFixture(t, { auto = true, configure, owner = 'gui', ...dependencies } = {}) {
  const cwd = directory(t), fake = fakeSdk({ auto }), spec = { cwd, owner, agent: 'claude', projectId: 'p', terminalId: 't',
    runtimeSessionId: 'sdk-test', model: 'initial', effort: 'high', env: {} };
  const query = fake.sdk.query, events = [];
  if (configure) fake.sdk.query = input => Object.assign(query(input), configure());
  let idle;
  const ready = Promise.withResolvers();
  const session = createClaudeSession(spec, event => {
    events.push(event);
    if (event.type === 'session.state' && event.payload.state === 'idle') idle?.resolve();
    if (event.type === 'routing.updated' && event.payload.observed.model) ready.resolve();
  }, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => key }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) }, ...dependencies });
  t.after(() => session.close());
  return { fake, session, spec, events, ready: ready.promise, idle() { idle = Promise.withResolvers(); return idle.promise; } };
}

test('a busy owner tightens permissions before queued input and never switches to bypass mid-turn', async t => {
  if (process.getuid) t.mock.method(process, 'getuid', () => 1000);
  let permissions = 'full';
  const f = sessionFixture(t, { auto: false, permissions: () => permissions });
  await f.session.start();
  await f.session.send({ clientMessageId: 'first', text: 'first' });
  await f.ready;
  permissions = 'ask';
  await f.session.send({ clientMessageId: 'second', text: 'second' });
  permissions = 'full';
  await f.session.send({ clientMessageId: 'third', text: 'third' });
  await until(() => f.fake.inputs.length === 3);
  assert.deepEqual(f.fake.modes, ['default']);
});

test('unconfirmed permission tightening leaves idle input unsent and the same ID retryable', async t => {
  if (process.getuid) t.mock.method(process, 'getuid', () => 1000);
  let permissions = 'full';
  const replies = [async () => { throw new Error('refused'); }, () => undefined, () => ({ mode: 'bypassPermissions' }), mode => ({ mode })];
  const f = sessionFixture(t, { permissions: () => permissions, configure: () => ({ setPermissionMode: mode => replies.shift()(mode) }) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'first' });
  await idle;
  permissions = 'ask';
  const message = { clientMessageId: 'retry', text: 'keep this' };
  for (let i = 0; i < 3; ++i) await assert.rejects(f.session.send(message), { beforeInput: true, message: /权限.*未发送/ });
  assert.ok(!f.events.some(event => event.payload.clientMessageId === 'retry' || event.itemId === 'retry'));
  const done = f.idle();
  await f.session.send(message);
  await done;
  assert.deepEqual(f.fake.inputs.map(input => input.message.content), ['first', 'keep this']);
});

test('concurrent sends of the same ID enqueue just one SDK input after permission confirmation', async t => {
  if (process.getuid) t.mock.method(process, 'getuid', () => 1000);
  let permissions = 'full';
  const change = Promise.withResolvers(), message = { clientMessageId: 'same', text: 'once' };
  const f = sessionFixture(t, { permissions: () => permissions, configure: () => ({ setPermissionMode: () => change.promise }) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'first' });
  await idle;
  permissions = 'ask';
  const sends = Promise.all([f.session.send(message), f.session.send(message)]);
  assert.ok(!f.events.some(event => event.payload.clientMessageId === 'same'));
  // The confirmed input's turn ends with the session idle; a duplicate would have reached the SDK by then.
  const done = f.idle();
  change.resolve({ mode: 'default' });
  await sends;
  await done;
  assert.deepEqual(f.fake.inputs.map(input => input.uuid), ['first', 'same']);
});

for (const busy of [true, false]) test(`unexpected SDK stream end while ${busy ? 'busy' : 'idle'} disconnects without a stop or an extra turn`, async t => {
  const f = sessionFixture(t, { auto: !busy });
  await f.session.start();
  const ready = busy ? f.ready : f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'first' });
  await ready;
  f.fake.end();
  await until(() => f.fake.closes.length);
  assert.equal(f.session.snapshot().state, 'disconnected');
  assert.match(f.events.find(event => event.type === 'error').payload.message, /断开/);
  const start = f.events.find(event => event.type === 'turn.started');
  assert.deepEqual(f.events.filter(event => event.type === 'turn.completed').map(event => [event.turnId, event.payload.status]), [[start.turnId, busy ? 'unknown' : 'completed']]);
  assert.equal(f.events.findLast(event => event.type === 'input.receipt').payload.status, busy ? 'unknown' : 'consumed');
  await assert.rejects(f.session.send({ clientMessageId: 'other', text: 'other' }), /会话已停止/);
  await f.session.close();
  assert.ok(!f.events.some(event => event.type === 'session.state' && event.payload.state === 'stopped'));
});

for (const cut of [false, true]) test(`a worker stream that ends ${cut ? 'mid-turn disconnects' : 'between turns stops as its normal end'}`, async t => {
  const f = sessionFixture(t, { auto: false, owner: 'dispatch' });
  await f.session.start();
  await f.session.send({ clientMessageId: 'first', text: 'first' });
  await f.ready;
  if (!cut) {
    // A queued turn keeps the query open; the CLI then ends its stream, as a worker awaiting resume sees it.
    f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'first', message: { id: randomUUID(), content: [{ type: 'text', text: 'done' }] } });
    f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'first', user_message_uuids: ['first'], subtype: 'success', terminal_reason: 'completed',
      queued_turn_count: 1, total_cost_usd: 0.1, modelUsage: {} });
  }
  f.fake.end();
  await until(() => f.fake.closes.length);
  assert.equal(f.session.snapshot().state, cut ? 'disconnected' : 'stopped');
  assert.equal(f.events.some(event => event.type === 'error'), cut);
  assert.deepEqual(f.events.filter(event => event.type === 'turn.completed').map(event => event.payload.status), [cut ? 'unknown' : 'completed']);
});

test('SDK input and shell receipt caches evict finished entries and continue to deduplicate recent IDs', async t => {
  let commands = 0;
  const f = sessionFixture(t, { runCommand: async () => {
    ++commands;
    return { exitCode: 0, stdout: 'synthetic output', stderr: '', closed: Promise.resolve() };
  } });
  await f.session.start();
  const firstIdle = f.idle();
  assert.equal((await f.session.send({ clientMessageId: 'first', text: 'test' })).status, 'queued');
  await firstIdle;
  for (let number = 0; number <= 2000; number++) {
    const idle = f.idle();
    assert.deepEqual(await f.session.shell('shell-' + number, 'synthetic command'), { exitCode: 0 });
    await idle;
  }
  assert.deepEqual(await f.session.shell('shell-2000', 'synthetic command'), { exitCode: 0 });
  assert.equal((await f.session.send({ clientMessageId: 'shell-2000', text: '!synthetic command' })).status, 'consumed');
  assert.equal(commands, 2001);
  assert.equal(f.fake.inputs.length, 2002);
});

test('a busy SDK change expires approvals immediately and waits for the interrupted result before applying the last seat', { timeout: 5000 }, async t => {
  const calls = [], interrupted = Promise.withResolvers();
  const f = sessionFixture(t, { auto: false, configure: () => ({
    interrupt: () => interrupted.resolve(), setModel: model => calls.push(model), applyFlagSettings: flags => calls.push(flags),
  }) });
  await f.session.start();
  await f.session.send({ clientMessageId: 'old', text: 'first' });
  await f.ready;
  const { canUseTool, hooks } = f.fake.calls[0].options;
  const question = canUseTool('AskUserQuestion', { questions: [{ question: 'Choose?', options: [{ label: 'one' }] }] });
  const { requestId } = f.events.findLast(event => event.type === 'request.opened').payload;
  const first = f.session.applyRouting({ model: 'middle', effort: 'low', fast: false });
  await interrupted.promise;
  assert.equal((await question).behavior, 'deny');
  assert.throws(() => f.session.answer(requestId, { decision: 'allow' }), /失效/);
  const seat = { model: 'next', effort: 'medium', fast: true };
  const latest = f.session.applyRouting(seat);
  assert.deepEqual(calls, []);
  f.fake.emit({ type: 'result', uuid: 'first-end', user_message_uuid: 'old', terminal_reason: 'completed' });
  await first;
  assert.deepEqual(await latest, seat);
  assert.deepEqual(calls, ['next', { effortLevel: 'medium', fastMode: true }]);
  assert.equal(f.events.findLast(event => event.type === 'turn.completed').payload.status, 'interrupted');
  const idle = f.idle();
  f.fake.emit({ type: 'system', subtype: 'init', session_id: f.fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'initial' });
  f.fake.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await idle;
  await hooks.Stop[0].hooks[0]({ effort: { level: 'low' } });
  assert.deepEqual(f.events.findLast(event => event.type === 'routing.updated').payload.effective, seat);
  assert.deepEqual(await f.session.runOptions({}), seat);
});

test('a late Stop from an interrupted prompt cannot change effort after the next reply begins', { timeout: 5000 }, async t => {
  const f = sessionFixture(t, { auto: false, configure: () => ({ setModel() {}, applyFlagSettings() {} }) });
  await f.session.start();
  await f.session.send({ clientMessageId: 'old', text: 'first' });
  await f.ready;
  const { canUseTool, hooks } = f.fake.calls[0].options;
  const question = canUseTool('AskUserQuestion', { questions: [{ question: 'Choose?', options: [{ label: 'one' }] }] });
  await Promise.all(['low', 'medium'].map(effort => f.session.applyRouting({ model: 'initial', effort, fast: false })));
  assert.equal((await question).behavior, 'deny');
  await f.session.send({ clientMessageId: 'new', text: 'second' });
  assert.equal(f.fake.calls.length, 1);
  await hooks.UserPromptSubmit[0].hooks[0]({ hook_event_name: 'UserPromptSubmit', prompt_id: 'current', prompt: 'second' });
  f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'new',
    message: { id: randomUUID(), model: 'initial', content: [{ type: 'text', text: 'reply' }] } });
  await until(() => f.events.some(event => event.type === 'input.receipt' && event.payload.clientMessageId === 'new' && event.payload.status === 'consumed'));
  const routing = () => f.events.findLast(event => event.type === 'routing.updated').payload;
  await hooks.Stop[0].hooks[0]({ hook_event_name: 'Stop', effort: { level: 'high' } });
  await hooks.Stop[0].hooks[0]({ hook_event_name: 'Stop', prompt_id: 'previous', effort: { level: 'high' } });
  assert.deepEqual([routing().observed.effort, routing().effective.effort], [null, 'medium']);
  await hooks.Stop[0].hooks[0]({ hook_event_name: 'Stop', prompt_id: 'current', effort: { level: 'low' } });
  assert.deepEqual([routing().observed.effort, routing().effective.effort], ['low', 'low']);
});

test('failed SDK routing flags leave the declared seat retryable', async t => {
  const models = [], next = { model: 'next', effort: 'medium', fast: true };
  let updates = 0;
  const f = sessionFixture(t, { configure: () => ({ setModel: async value => models.push(value),
    applyFlagSettings: async () => { if (++updates === 1) throw new Error('flag update failed'); } }) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await idle;
  await assert.rejects(f.session.applyRouting(next), /flag update failed/);
  assert.equal(f.spec.model, 'initial');
  assert.equal((await f.session.runOptions({})).effort, 'high');
  assert.equal((await f.session.applyRouting(next)).effort, 'medium');
  assert.deepEqual(models, ['next', 'initial', 'next']);
});

test('a seat applied to a running session tells the window its model at once, before any reply shows it', async t => {
  const f = sessionFixture(t, { configure: () => ({ setModel: async () => {}, applyFlagSettings: async () => {} }) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await idle;
  const before = f.events.length;
  await f.session.applyRouting({ model: 'next', effort: 'medium', fast: false });
  const told = f.events.slice(before).filter(event => event.type === 'routing.updated').map(event => event.payload);
  assert.deepEqual(told, [{ declared: { model: 'next', effort: 'medium', fast: false }, effective: { model: 'next', effort: 'medium', fast: false },
    observed: { model: null, effort: null, fast: null }, reason: null }]);
});

test('the effort Claude Code applied to a turn is told as observed; before one is seen the session’s own is the one in effect', async t => {
  const f = sessionFixture(t, { configure: () => ({ setModel: async () => {}, applyFlagSettings: async () => {} }) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await idle;
  const routing = () => f.events.findLast(event => event.type === 'routing.updated').payload;
  assert.deepEqual([routing().declared.effort, routing().observed.effort, routing().effective.effort], ['high', null, null]);
  const { Stop, PreToolUse } = f.fake.calls[0].options.hooks;
  await Stop[0].hooks[0]({ hook_event_name: 'Stop', agent_id: 'sub-agent', effort: { level: 'low' } });
  assert.equal(routing().observed.effort, null, 'a sub-agent’s effort is not the session’s');
  await Stop[0].hooks[0]({ hook_event_name: 'Stop', effort: { level: 'xhigh' } });
  assert.deepEqual([routing().observed.effort, routing().effective.effort], ['xhigh', 'xhigh']);
  await PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, effort: { level: 'high' } });
  assert.equal(routing().observed.effort, 'high');
  await f.session.applyRouting({ model: 'next', effort: 'medium', fast: false });
  assert.deepEqual([routing().observed.effort, routing().effective.effort], [null, 'medium'], 'a new seat is not yet observed');
});

test('a credential change waits for background tasks: nothing is stopped, and the query renews once they have finished', async t => {
  let generation = 1;
  const stops = [];
  const f = sessionFixture(t, { auto: false, credentialVersion: () => generation,
    configure: () => ({ stopTask: async id => { stops.push(id); } }) });
  await f.session.start();
  let idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await f.ready;
  f.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'task', run_id: 'job' });
  f.fake.emit({ type: 'result', uuid: 'result', user_message_uuid: 'first', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await idle;
  generation++;
  f.session.policyChanged();
  assert.equal(f.fake.closes.length, 0, 'a query with background tasks is not ended for the new credential');
  idle = f.idle();
  assert.deepEqual(await f.session.send({ clientMessageId: 'next', text: 'test' }), { status: 'queued' });
  assert.deepEqual(stops, [], 'no background task is stopped');
  await until(() => f.fake.inputs.length === 2);
  assert.equal(f.fake.calls.length, 1, 'the message goes on in the old query');
  f.fake.emit({ type: 'system', subtype: 'task_notification', task_id: 'task', run_id: 'job' });
  f.fake.emit({ type: 'result', uuid: 'result-2', user_message_uuid: 'next', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await idle;
  assert.equal(f.fake.closes.length, 1, 'the turn that ends with no background task left ends the old query');
  assert.deepEqual(await f.session.send({ clientMessageId: 'third', text: 'test' }), { status: 'queued' });
  await until(() => f.fake.inputs.length === 3);
  assert.equal(f.fake.calls.length, 2, 'the next message opens a query on the new credential');
  assert.deepEqual(stops, []);
});

test('input gets a rejection when a route change aborts initialization and the route subsequently returns', async t => {
  let reads = 0;
  const f = sessionFixture(t, { canContinue: () => ++reads !== 2 });
  await f.session.start();
  assert.deepEqual(await f.session.send({ clientMessageId: 'first', text: 'test' }), { status: 'rejected', reason: 'Claude Code 没能接收这条消息。请再发送一次。' });
  assert.equal(f.fake.inputs.length, 0);
  const idle = f.idle();
  assert.equal((await f.session.send({ clientMessageId: 'second', text: 'test' })).status, 'queued');
  await idle;
  assert.equal(f.fake.inputs.length, 1);
});

test('a failed policy audit write keeps the decision and the next write saves both entries', async t => {
  const { runtime, spec, fake, dir } = setup(t, { auto: false });
  const file = path.join(dir, 'policy-audit.json'), write = fs.writeFileSync;
  let failed = false;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (!failed && String(target).startsWith(file + '.')) { failed = true; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
    return write(target, ...args);
  });
  const worker = runtime.create({ ...spec, owner: 'dispatch' }, () => {});
  t.after(() => worker.close());
  await worker.start();
  await worker.send({ clientMessageId: 'first', text: 'test' });
  const hook = fake.calls[0].options.hooks.PreToolUse[0].hooks[0];
  assert.equal(await hook({ tool_name: 'Bash', tool_input: { command: 'echo first' } }).then(value => value.hookSpecificOutput?.permissionDecision ?? 'allow'), 'allow');
  await hook({ tool_name: 'Bash', tool_input: { command: 'echo second' } });
  assert.equal(failed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(decision => decision.behavior), ['allow', 'allow']);
});

test('Windows looks for project credential overrides through a case-varied root', { skip: process.platform !== 'win32' }, t => {
  const root = directory(t), cwd = path.join(root, 'subproject'), settings = path.join(root, '.claude');
  fs.mkdirSync(cwd); fs.mkdirSync(settings);
  fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'synthetic-override' } }));
  assert.throws(() => routeSettings({ cwd, worktree: root.toUpperCase(), env: {} }), { code: 'project_api_key_override' });
});

test('a locked shell scratch directory still resolves the close receipt', async t => {
  const remove = fs.rmSync;
  let blocked;
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (path.basename(file).startsWith('agentrix-shell-')) { blocked = file; throw Object.assign(new Error('locked'), { code: 'EBUSY' }); }
    return remove(file, options);
  });
  t.after(() => { if (blocked) remove(blocked, { recursive: true, force: true }); });
  const result = await runShell({ cwd: os.tmpdir(), env: { ...process.env, CLAUDE_CODE_GIT_BASH_PATH: process.execPath },
    command: 'exit 0', signal: new AbortController().signal, output() {} });
  await result.closed;
  assert.ok(blocked);
  assert.equal(typeof result.exitCode, 'number');
});

test('Git Bash lookup bounds the Git probe and falls back to the actual Git installation on PATH', t => {
  const root = directory(t), bin = path.join(root, 'bin'), cmd = path.join(root, 'cmd');
  const bash = path.join(bin, 'bash.exe');
  fs.mkdirSync(bin); fs.mkdirSync(cmd);
  fs.writeFileSync(bash, 'synthetic');
  fs.writeFileSync(path.join(cmd, 'git.exe'), 'synthetic');
  t.mock.method(require('node:child_process'), 'execFileSync', (file, args, options) => {
    assert.equal(file, 'git'); assert.deepEqual(args, ['--exec-path']); assert.equal(options.timeout, 2000);
    throw Object.assign(new Error('synthetic timeout'), { code: 'ETIMEDOUT' });
  });
  assert.equal(shellExecutable({ Path: cmd }, { platform: 'win32' }), bash);
});
test('normalizer merges delta and final snapshots and associates tool results', () => {
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, ...extra }));
  normalize({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } });
  normalize({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } });
  const final = { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'hi there' }, { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'test' } }] } };
  normalize(final); normalize(final); normalize({ type: 'user', uuid: 'u', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } });
  assert.equal(events.filter(event => event.itemId === 'm:0' && event.type === 'item.upsert').length, 1);
  assert.equal(events.at(-1).itemId, 't'); assert.equal(events.at(-1).payload.status, 'completed');
});
test('permission tickets are consumed once and invalid question answers remain correctable', async () => {
  const events = [], requests = createRequests({ publish: (type, payload) => events.push({ type, payload }), state() {} });
  const result = requests.open('AskUserQuestion', { questions: [{ question: 'Choose?', options: [{ label: 'A' }] }] });
  const id = events[0].payload.requestId;
  assert.throws(() => requests.answer(id, { answers: {} }));
  requests.answer(id, { answers: { 0: 'A' } }); assert.equal((await result).updatedInput.answers['Choose?'], 'A');
  assert.throws(() => requests.answer(id, { answers: { 0: 'A' } }));
});
test('worker policy permits general commands, rejects explicit Git and scoped path escapes', t => {
  const dir = directory(t), audit = [], policy = createPolicy({ owner: 'dispatch', cwd: dir, allow: ['src/**'] }, event => audit.push(event));
  assert.equal(policy('Bash', { command: 'python -m pytest' }).behavior, 'allow');
  assert.equal(policy('Bash', { command: 'git -C . reset --hard HEAD' }).behavior, 'deny');
  assert.equal(policy('Write', { file_path: path.join(dir, 'src/file.cjs') }).behavior, 'allow');
  assert.equal(policy('Write', { file_path: path.join(dir, '../outside') }).behavior, 'deny');
  assert.equal(policy('WebFetch', {}).behavior, 'deny'); assert.equal(policy('Agent', {}).behavior, 'deny');
  assert.equal(audit.length, 6);
});
test('read-only workers use the same shell policy and deny edits', t => {
  const dir = directory(t), policy = createPolicy({ owner: 'dispatch', cwd: dir, readOnly: true, allow: ['**'] });
  assert.equal(policy('Read', { file_path: path.join(dir, 'file') }).behavior, 'allow');
  assert.equal(policy('Bash', { command: 'node --test tests/example.test.cjs' }).behavior, 'allow');
  assert.equal(policy('Bash', { command: 'git push' }).reasonCode, 'git_forbidden');
  assert.equal(policy('PowerShell', { command: 'Write-Output test' }).behavior, 'deny');
  assert.equal(policy('Write', { file_path: path.join(dir, 'file') }).behavior, 'deny');
  assert.equal(policy('Edit', { file_path: path.join(dir, 'SKILL.md') }).reasonCode, 'read_only');
});

test('an SDK worker with a result server admits only finish_role among MCP tools', async t => {
  const cwd = directory(t), abort = new AbortController();
  t.after(() => abort.abort());
  const roleServer = { command: process.execPath, args: ['dispatch.cjs', 'mcp-role'], env: { ELECTRON_RUN_AS_NODE: '1' } };
  const spec = { owner: 'dispatch', cwd, readOnly: true, roleServer };
  const policy = createPolicy(spec);
  const options = queryOptions(spec, { key, executable: process.execPath, abort, policy });
  assert.equal(options.permissionMode, 'dontAsk');
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.mcpServers, { agentrix_role: { type: 'stdio', ...roleServer } });
  assert.deepEqual(options.allowedTools, ['mcp__agentrix_role__finish_role']);
  assert.ok(!options.disallowedTools.includes('mcp__*'));
  const hook = options.hooks.PreToolUse[0].hooks[0];
  for (const [tool_name, behavior] of [['mcp__agentrix_role__finish_role', 'allow'], ['mcp__agentrix_role__other', 'deny'], ['mcp__other__finish_role', 'deny']]) {
    assert.equal((await hook({ tool_name, tool_input: {} })).hookSpecificOutput.permissionDecision, behavior);
  }
  assert.equal(createPolicy({ ...spec, roleServer: null })('mcp__agentrix_role__finish_role', {}).behavior, 'deny');
});

test('a read-only SDK role exposes Bash and automatically refuses disallowed requests', async t => {
  const { runtime, spec, fake } = setup(t, { auto: false }), events = [];
  const worker = runtime.create({ ...spec, owner: 'dispatch', readOnly: true }, event => events.push(event));
  t.after(() => worker.close());
  await worker.start();
  worker.send({ clientMessageId: randomUUID(), text: 'Inspect the repository.' });
  await until(() => fake.inputs.length === 1);
  const { options } = fake.calls[0];
  assert.equal(options.permissionMode, 'dontAsk');
  assert.equal(options.allowDangerouslySkipPermissions, undefined);
  assert.deepEqual(options.tools, ['Read', 'Glob', 'Grep', 'LS', 'Bash']);
  assert.deepEqual(options.disallowedTools, ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterPlanMode', 'Agent', 'Task', 'ExitPlanMode', 'AskUserQuestion', 'mcp__*']);
  const policyHook = options.hooks.PreToolUse[0].hooks[0];
  for (const [command, decision] of [['node --test tests/example.test.cjs', 'allow'], ['git push', 'deny']]) {
    const input = { command };
    const { hookSpecificOutput } = await policyHook({ tool_name: 'Bash', tool_input: input });
    assert.equal(hookSpecificOutput.permissionDecision, decision);
    assert.equal((await options.canUseTool('Bash', input, {})).behavior, decision);
  }
  assert.equal((await options.canUseTool('AskUserQuestion', {}, {})).behavior, 'deny');
  assert.equal(events.some(event => event.type === 'request.opened'), false);
  assert.ok(events.some(event => event.type === 'worker.refused' && event.payload.reason === 'git_forbidden'));
});

test('a generic failed turn keeps the same SDK query for the next explicit send', async t => {
  const dir = directory(t), sessionId = randomUUID(), first = fakeSdk({ auto: false, sessionId });
  let loads = 0; const events = [];
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, resolveExecutable: async () => process.execPath, loadSdk: async () => { loads++; return first.sdk; } });
  runtime.credentials.save(key);
  const session = runtime.create({ agent: 'claude', owner: 'gui', cwd: dir, projectId: 'p', terminalId: 't', runtimeSessionId: 'runtime', monthlyBudgetUsd: 10 }, event => events.push(event));
  t.after(() => session.close()); await session.start();
  const id = randomUUID(); session.send({ clientMessageId: id, text: 'first task' }); await until(() => first.inputs.length === 1);
  first.emit({ type: 'result', uuid: 'one', user_message_uuid: id, is_error: true, subtype: 'error_during_execution', total_cost_usd: 5, modelUsage: {} });
  await until(() => events.some(event => event.type === 'turn.completed') && session.snapshot().state === 'idle');
  assert.equal(loads, 1);
  await session.send({ clientMessageId: randomUUID(), text: 'next explicit task' }); await until(() => first.inputs.length === 2);
  assert.equal(first.calls.length, 1); assert.equal(first.inputs[1].message.content, 'next explicit task');
  first.emit({ type: 'result', uuid: 'two', total_cost_usd: 5.1, modelUsage: {}, subtype: 'success' });
  await until(() => runtime.usage.summary().monthUsdMicros === 5100000);
  assert.equal(session.snapshot().runtimeSessionId, 'runtime');
});
test('duplicate SDK results never publish a second completion or cost', async t => {
  const { session, fake, events, runtime } = setup(t, { auto: false }); await session.start(); session.send({ clientMessageId: randomUUID(), text: 'one' });
  await until(() => fake.inputs.length === 1);
  const result = { type: 'result', uuid: 'same-result', subtype: 'success', total_cost_usd: 0.1, modelUsage: {} };
  fake.emit(result); fake.emit(result); await until(() => events.some(event => event.type === 'turn.completed'));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(events.filter(event => event.type === 'turn.completed').length, 1); assert.equal(runtime.usage.summary().monthUsdMicros, 100000);
});
test('G7 rate-limit events carry restrictions without inventing an API credit balance', async t => {
  const { session, fake, events } = setup(t, { auto: false }); await session.start(); session.send({ clientMessageId: randomUUID(), text: 'one' });
  await until(() => fake.inputs.length === 1); fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 123 } });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(events.filter(event => event.type === 'limits.updated').length, 1);
  fake.emit({ type: 'assistant', error: 'rate_limit', uuid: 'error', message: { content: [] } });
  await until(() => events.some(event => event.type === 'limits.updated')); const limits = events.find(event => event.type === 'limits.updated').payload;
  assert.equal(limits.billingRoute, 'api'); assert.deepEqual(limits.limitsById, {}); assert.equal(limits.resetCredits, null);
  assert.equal(limits.ordinaryUsageAllowed, false); assert.equal(limits.notice.resetsAtMs, 123000);
});
// The executable checks run on a fake file system in Windows path rules (tests/helpers/claude-files.cjs): no real CLI
// or profile is touched, on any host. Where each install puts Claude Code is tests/claude-runtime-locator-core.test.cjs.
const W = path.win32, { fakeFiles, NATIVE } = require('./helpers/claude-files.cjs'), cliHome = 'D:\\Users\\u';
test('native executable discovery never searches relative directories or accepts wrappers', async () => {
  const { resolveClaudeExecutable } = require('../electron/features/claude-sdk/executable.cjs');
  const dir = 'D:\\agx', files = fakeFiles({ [W.join(dir, 'claude.cmd')]: { text: 'not executable' }, [W.resolve('relative', 'claude.exe')]: { size: NATIVE } });
  let probes = 0;
  // The probe keeps its own deadline: execFile's would kill a CLI that answered while main was busy.
  const probe = (_file, _args, options, callback) => { probes++; assert.equal(options.shell, false); assert.equal(options.timeout, undefined); callback(null, '2.1.317 (Claude Code)'); };
  const resolve = (answer = probe) => resolveClaudeExecutable({ env: { PATH: `relative;${dir}` }, platform: 'win32', home: cliHome, files, probe: answer, storedPath: async () => null });
  assert.equal(await resolve(), null);
  files.put(W.join(dir, 'claude.exe'), { size: NATIVE });
  for (const version of ['2.1.316', '2.0.999']) await assert.rejects(resolve((_file, _args, _options, callback) => callback(null, version)), /2\.1\.317/);
  assert.equal(await resolve(), W.join(dir, 'claude.exe'));
  assert.equal(probes, 1);
  for (const version of ['2.2.0', '3.0.0']) assert.equal(await resolve((_file, _args, _options, callback) => callback(null, version)), W.join(dir, 'claude.exe'));
});
test('a native executable whose version check fails is reported with the reason and file, never as not found', async t => {
  const { inspectClaudeExecutable } = require('../electron/features/claude-sdk/executable.cjs');
  const dir = 'D:\\agx', other = W.join(dir, 'other'), files = fakeFiles();
  let clock = 0, waiting;
  const pending = [];
  const timers = { now: () => clock, setTimeout(callback, delay) {
    const job = { callback, delay, cancelled: false }; pending.push(job); waiting?.(); return job;
  }, clearTimeout(job) { if (job) job.cancelled = true; } };
  const nextTimer = async () => {
    while (!pending.some(job => !job.cancelled)) await new Promise(resolve => { waiting = resolve; });
    waiting = null;
    while (pending[0]?.cancelled) pending.shift();
    return pending.shift();
  };
  const fire = job => { clock += job.delay; if (!job.cancelled) job.callback(); };
  const inspect = (probe, PATH = dir) => inspectClaudeExecutable({ env: { PATH }, platform: 'win32', home: cliHome, files, probe, storedPath: async () => null, timeoutMs: 20, graceMs: 20, timers });
  const missing = { status: 'missing', version: null, required: '2.1.317', file: null };
  assert.deepEqual(await inspect(() => assert.fail('nothing to run')), { ...missing, reason: 'not_found', pathFolders: 1, searched: ['~\\.local\\bin', '~\\.claude\\local'] });
  const found = W.join(dir, 'claude.exe'), ok = { status: 'ok', version: '2.1.322', required: '2.1.317', file: found, via: 'path', fileShown: found };
  files.put(found, { size: NATIVE });
  // A hung CLI is killed; its close then ends the check as a timeout that says how long it took.
  const child = (fields = {}) => {
    const value = { exitCode: null, signalCode: null, killed: 0, destroyed: 0, stderr: { destroy() {} },
      kill() { this.killed++; this.callback(Object.assign(new Error('killed'), { signal: 'SIGKILL' }), ''); }, ...fields };
    value.stdout = { destroy: () => { value.destroyed++; } };
    return value;
  };
  const run = value => (_file, _args, _options, callback) => { value.callback = callback; return value; };
  const hung = child(), timedOutTask = inspect(run(hung));
  const deadline = await nextTimer(); assert.equal(deadline.delay, 20); fire(deadline);
  assert.deepEqual(await timedOutTask, { ...missing, reason: 'timeout', found, elapsedMs: 20 });
  assert.equal(hung.killed, 1); assert.equal(hung.destroyed, 0);
  const deaf = child({ kill() { this.killed++; } }), deafTask = inspect(run(deaf));
  fire(await nextTimer()); assert.equal(deaf.killed, 1); assert.equal(deaf.destroyed, 0);
  const grace = await nextTimer(); assert.equal(grace.delay, 20); fire(grace);
  assert.equal((await deafTask).reason, 'timeout'); assert.equal(deaf.destroyed, 1);
  const exited = child({ exitCode: 0, kill: () => assert.fail('an exited CLI is not killed') }), exitedTask = inspect(run(exited));
  fire(await nextTimer()); fire(await nextTimer());
  assert.deepEqual(await exitedTask, { ...missing, reason: 'unreadable', found }); assert.equal(exited.destroyed, 1);
  const late = child({ kill() { this.killed++; this.callback(Object.assign(new Error('killed'), { signal: 'SIGKILL' }), '2.1.322 (Claude Code)'); } });
  const lateTask = inspect(run(late)); fire(await nextTimer()); assert.deepEqual(await lateTask, ok); assert.equal(late.killed, 1);
  // The exited child's close is read before the queued grace callback. Its answer wins.
  const slow = child({ exitCode: 0, kill: () => assert.fail('an exited CLI is not killed') });
  const slowTask = inspect(run(slow)); fire(await nextTimer()); const queuedGrace = await nextTimer();
  slow.callback(null, '2.1.322 (Claude Code)'); fire(queuedGrace);
  assert.deepEqual(await slowTask, ok); assert.equal(slow.destroyed, 0);
  // The same file reached through other PATH spellings is checked once.
  let probes = 0;
  await inspect((_file, _args, _options, callback) => { probes++; callback(null, ''); }, [dir, `${dir}\\`, dir.toLowerCase()].join(';')); assert.equal(probes, 1);
  await assert.rejects(require('../electron/features/claude-sdk/executable.cjs').resolveClaudeExecutable({ env: { PATH: dir }, platform: 'win32', home: cliHome, files, storedPath: async () => null, timeoutMs: 20,
    probe: (_file, _args, _options, callback) => callback(null, '') }), error => error.code === 'native_cli_required' && error.unverified === true && /检查没有通过/.test(error.message));
  // A session that cannot start on such a CLI says so in the same words, before any input.
  const state = directory(t), fake = fakeSdk(), events = [], runtime = createClaudeRuntime({ directory: path.join(state, 'state'), safeStorage, loadSdk: async () => fake.sdk,
    resolveExecutable: async () => { throw Object.assign(new Error('x'), { code: 'native_cli_required', unverified: true }); } });
  runtime.credentials.save(key);
  const session = runtime.create({ cwd: state, worktree: state, agent: 'claude', owner: 'gui', terminalId: 't', projectId: 'p', runtimeSessionId: randomUUID(), env: { PATH: '' } }, event => events.push(event));
  t.after(() => session.close());
  await assert.rejects(session.start(), error => error.beforeInput === true && error.message === 'Claude Code 检查没有通过，无法通过 API 运行');
  assert.ok(events.some(event => event.type === 'error' && event.payload.message === 'Claude Code 检查没有通过，无法通过 API 运行'));
  for (const [error, code] of [[Object.assign(new Error(key), { code: 'EPERM' }), 'EPERM'], [Object.assign(new Error('x'), { code: 1 }), 'exit 1'], [new Error(key), undefined]]) {
    const value = await inspect((_file, _args, _options, callback) => callback(error, ''));
    assert.deepEqual(value, { ...missing, reason: 'failed', found, ...(code ? { error: code } : {}) }); assert.ok(!JSON.stringify(value).includes(key));
  }
  assert.deepEqual(await inspect(() => { throw new Error('spawn broke'); }), { ...missing, reason: 'failed', found });
  assert.deepEqual(await inspect((_file, _args, _options, callback) => callback(null, 'no version here')), { ...missing, reason: 'unreadable', found });
  // A failed candidate does not hide a working one later on the path, and an outdated one still reads as too old.
  files.put(W.join(other, 'claude.exe'), { size: NATIVE });
  const byFolder = answers => (file, _args, _options, callback) => callback(null, answers[W.dirname(file) === dir ? 0 : 1]);
  assert.equal((await inspect(byFolder(['', '2.1.317']), [dir, other].join(';'))).status, 'ok');
  assert.deepEqual(await inspect(byFolder(['', '2.1.300']), [dir, other].join(';')), { ...missing, status: 'too_old', version: '2.1.300' });
});
test('GUI and helper cannot resume the same Claude session concurrently', async t => {
  const { session, runtime, fake, spec } = setup(t, { auto: false }); await session.start(); session.send({ clientMessageId: randomUUID(), text: 'hold session' });
  await until(() => fake.inputs.length === 1);
  const worker = runtime.create({ ...spec, owner: 'dispatch', monthlyBudgetUsd: null, providerSessionId: fake.sessionId }, () => {}); t.after(() => worker.close());
  await assert.rejects(worker.start()); assert.equal(fake.calls.length, 1);
  await session.close(); await worker.start(); await worker.send({ clientMessageId: randomUUID(), text: 'resumed worker' }); assert.equal(fake.calls.length, 2);
});
test('worker paths resolve junctions before checking the authorized root', t => {
  const root = directory(t), outside = directory(t), link = path.join(root, 'link');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const decision = createPolicy({ owner: 'dispatch', cwd: root, allow: ['**'] })('Write', { file_path: path.join(link, 'file') });
  assert.equal(decision.behavior, 'deny');
});
// Reads outside the project are allowed; changes outside it stay refused, also through home-relative and parent paths.
test('worker reads may leave the worktree while home-relative and parent edits cannot', t => {
  const root = directory(t), policy = createPolicy({ owner: 'dispatch', cwd: root, allow: ['**'] });
  assert.equal(policy('Glob', { pattern: '../outside/**' }).behavior, 'allow');
  assert.equal(policy('Read', { file_path: '~/.claude/settings.json' }).behavior, 'allow');
  assert.equal(policy('Edit', { file_path: '~/.claude/settings.json' }).reasonCode, 'outside_worktree');
  assert.equal(policy('Write', { file_path: path.join(root, '..', 'outside.txt') }).reasonCode, 'outside_worktree');
  const readOnly = createPolicy({ owner: 'dispatch', cwd: root, allow: ['**'], readOnly: true });
  assert.equal(readOnly('Read', { file_path: '~/.claude/settings.json' }).behavior, 'allow');
  assert.equal(readOnly('Edit', { file_path: path.join(root, 'inside.txt') }).behavior, 'deny');
});
test('writable worker skill files follow the allowed patterns for project files', t => {
  const root = directory(t), policy = createPolicy({ owner: 'dispatch', cwd: root, allow: ['skills/**'] });
  assert.equal(policy('Edit', { file_path: path.join(root, 'skills', 'sample', 'SKILL.md') }).behavior, 'allow');
  assert.equal(policy('Edit', { file_path: path.join(root, 'SKILL.md') }).reasonCode, 'outside_scope');
});
test('SDK replay messages remain history without receipts or turn completion', async t => {
  const { session, fake, events } = setup(t, { auto: false }); await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'current' }); await until(() => fake.inputs.length === 1);
  fake.emit({ type: 'user', uuid: 'historical', isReplay: true, user_message_uuid: 'old-input', message: { content: 'old text' } });
  await until(() => events.some(event => event.itemId === 'historical'));
  const item = events.find(event => event.itemId === 'historical'); assert.equal(item.replay, true);
  assert.equal(events.filter(event => event.type === 'input.receipt' && event.payload.clientMessageId === 'old-input' || event.type === 'turn.completed').length, 0);
});
test('an accounting write failure cannot prevent stopping the SDK child', async t => {
  const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs'), fake = fakeSdk({ auto: false }), dir = directory(t);
  const session = createClaudeSession({ agent: 'claude', owner: 'gui', cwd: dir, projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, {
    loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath, credentials: { read: () => key },
    usage: { record() { throw new Error('offline fake disk failure'); } },
  });
  await session.start(); session.send({ clientMessageId: randomUUID(), text: 'pending' }); await until(() => fake.inputs.length === 1);
  await session.close(); assert.equal(fake.calls[0].options.abortController.signal.aborted, true); assert.equal(session.snapshot().state, 'stopped');
});

test("a lead's step that starts roles with start_roles, every call of it a successful role start, ends the turn; any other step keeps it", async t => {
  const BATCH = 'mcp__agentrix__start_roles', START = 'mcp__agentrix__start_role';
  const spec = { owner: 'gui', cwd: directory(t), env: {}, roleServer: { command: process.execPath, args: ['lead-tools'], env: {} } };
  let ended = 0;
  const options = queryOptions(spec, { key, executable: process.execPath, abort: new AbortController(), version: '2.1.341',
    policy: createPolicy(spec), canUseTool: async () => ({ behavior: 'deny', message: 'unused' }), onTurnEnd: () => { ended++; } });
  const hook = name => options.hooks[name][0].hooks[0];
  const call = (name, id) => ({ tool_name: name, tool_input: {}, tool_use_id: id });
  const step = async (calls, succeeded, extra = {}) => {
    for (const item of calls.filter(item => succeeded.includes(item.tool_use_id))) await hook('PostToolUse')({ hook_event_name: 'PostToolUse', ...item, ...extra });
    return hook('PostToolBatch')({ hook_event_name: 'PostToolBatch', tool_calls: calls, ...extra });
  };
  // A refused batch, a batch beside a read, a batch of a sub-agent and plain start_role calls leave the lead its turn.
  assert.deepEqual(await step([call(BATCH, 'a')], []), {});
  assert.deepEqual(await step([call(BATCH, 'b'), call('Read', 'c')], ['b', 'c']), {});
  assert.deepEqual(await step([call(BATCH, 'd')], ['d'], { agent_id: 'child' }), {});
  assert.deepEqual(await step([call(START, 'e'), call(START, 'f')], ['e', 'f']), {});
  assert.deepEqual(await step([call(BATCH, 'g'), call(START, 'h')], ['g']), {});
  // A batch that could not start one of its roles leaves the lead its turn to answer for it.
  const partial = [{ type: 'text', text: JSON.stringify({ started: [{ id: 'r1' }], failed: [{ index: 1, error: 'busy' }] }, null, 2) }];
  assert.deepEqual(await step([call(BATCH, 'p')], ['p'], { tool_response: partial }), {});
  assert.equal(ended, 0);
  assert.deepEqual(await step([call(BATCH, 'i'), call(START, 'j')], ['i', 'j']), { continue: false });
  assert.deepEqual(await step([call(BATCH, 'k')], ['k'], { tool_response: [{ type: 'text', text: '{\n  "started": [],\n  "failed": []\n}' }] }), { continue: false });
  assert.equal(ended, 2);
});

test('!command output coalesces into 50ms item.delta(output) bursts and ends with one completed upsert', async t => {
  const due = new Set(), delays = [];
  const timers = {
    setTimeout: (run, ms) => { delays.push(ms); const task = { run }; due.add(task); return task; },
    clearTimeout: task => due.delete(task),
    runAll() { for (const task of [...due]) { due.delete(task); task.run(); } },
  };
  let emitChunk, finishCommand;
  const f = sessionFixture(t, {
    timers,
    runCommand: ({ output }) => new Promise(resolve => {
      emitChunk = output;
      finishCommand = result => resolve({ ...result, closed: Promise.resolve() });
    }),
  });
  await f.session.start();
  const task = f.session.shell('burst', 'seq 1 500');
  const firstHalf = Array.from({ length: 250 }, (_, i) => `line-${i}\n`);
  const secondHalf = Array.from({ length: 250 }, (_, i) => `line-${i + 250}\n`);
  let combined = '';
  for (const line of firstHalf) { combined += line; emitChunk({ delta: line, stdout: combined, stderr: '', combined }); }
  const shellEvents = () => f.events.filter(event => event.itemId === 'shell:burst');
  assert.deepEqual(shellEvents().map(event => [event.type, event.payload.status]), [['item.upsert', 'running']]);
  timers.runAll();
  assert.equal(shellEvents().filter(event => event.type === 'item.delta').length, 1);
  assert.equal(shellEvents().at(-1).payload.channel, 'output');
  assert.equal(shellEvents().at(-1).payload.text, firstHalf.join(''));
  for (const line of secondHalf) { combined += line; emitChunk({ delta: line, stdout: combined, stderr: '', combined }); }
  finishCommand({ exitCode: 0, stdout: combined, stderr: '', combined });
  assert.deepEqual(await task, { exitCode: 0 });
  const upserts = shellEvents().filter(event => event.type === 'item.upsert');
  assert.deepEqual(upserts.map(event => event.payload.status), ['running', 'completed']);
  assert.equal(upserts.at(-1).payload.content.output, combined);
  assert.equal(shellEvents().filter(event => event.type === 'item.delta').length, 1);
  assert.deepEqual(delays.filter(ms => ms !== 2000), [50, 50], 'besides the limits of the account reading');
});

test('remoteShell buffers fragmented exit stream chunks before parsing multi-digit and negative codes', async t => {
  const { EventEmitter } = require('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [parts, expected] of [[['12', '7'], 127], [['-', '9'], -9], [['0', '\n'], 0]]) {
    let pid;
    const connection = { events: new EventEmitter(), request: async (name, params) => { if (name === 'shell-open') pid = params.processId; } };
    const running = remoteShell(connection)({ command: 'exit', signal: new AbortController().signal, output() {} });
    await Promise.resolve();
    for (const part of parts) {
      connection.events.emit('shell-process', { processId: pid, stream: 'exit', data: Buffer.from(part).toString('base64') });
      t.mock.timers.tick(50);
    }
    t.mock.timers.tick(50);
    const result = await running;
    assert.equal(result.exitCode, expected, JSON.stringify(parts));
  }
});

test('normalizer caps streaming deltas to head preview, skips empty deltas, and locks [tool_use, text] order on start', () => {
  const events = [], captured = [];
  const normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, ...extra }), value => value, (id, update) => captured.push([id, update]));
  const stream = event => normalize({ type: 'stream_event', event });
  stream({ type: 'message_start', message: { id: 'm-cap' } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '  ' } });
  for (let i = 0; i < 410; i++) stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: i === 1 ? '   ' : String(i % 10).repeat(1000) } });
  const fullBody = '  ' + Array.from({ length: 410 }, (_, i) => i === 1 ? '   ' : String(i % 10).repeat(1000)).join('');
  normalize({ type: 'assistant', uuid: 'a-cap', message: { id: 'm-cap', content: [{ type: 'text', text: fullBody }] } });
  const deltas = events.filter(event => event.type === 'item.delta');
  assert.ok(deltas.every(event => event.payload.text.length > 0), 'no empty deltas');
  assert.equal(deltas[1].payload.text, '   ', 'whitespace delta after emitted=true passes directly');
  assert.equal(deltas.length, 264, 'stops emitting deltas once message head cap is reached');
  const streamedText = deltas.map(event => event.payload.text).join('');
  const finalUpsert = events.findLast(event => event.type === 'item.upsert' && event.itemId === 'm-cap:0');
  assert.equal(streamedText.length, 262144);
  assert.equal(streamedText, finalUpsert.payload.content.text, 'streamed head matches final upsert without snap-back');
  assert.equal(captured.filter(([, u]) => !u.final).map(([, u]) => u.text).join(''), fullBody);

  // [tool_use, text] emits tool_use placeholder first so live order matches replay order.
  const ordered = [], normOrder = createNormalizer((type, payload, extra) => ordered.push({ type, payload, ...extra }));
  const emit = event => normOrder({ type: 'stream_event', event });
  emit({ type: 'message_start', message: { id: 'm-ord' } });
  emit({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} } });
  emit({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  emit({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'after tool' } });
  const assistant = { type: 'assistant', uuid: 'a-ord', message: { id: 'm-ord', content: [
    { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }, { type: 'text', text: 'after tool' },
  ] } };
  normOrder(assistant);
  normOrder({ ...assistant, uuid: 'a-ord-dup' });
  const firstSeen = [];
  for (const event of ordered) if (!firstSeen.includes(event.itemId)) firstSeen.push(event.itemId);
  const replayed = [];
  createNormalizer((type, payload, extra) => replayed.push({ type, payload, ...extra }))({ ...assistant, isReplay: true });
  assert.deepEqual(firstSeen, ['tu1', 'm-ord:1']);
  assert.deepEqual(replayed.map(event => event.itemId), firstSeen, 'live order matches replay order');
  assert.equal(ordered.filter(event => event.itemId === 'tu1').length, 2, 'placeholder + full tool_use upsert, duplicate ignored');
  assert.equal(ordered.findLast(event => event.itemId === 'tu1').payload.content.command, 'ls');

  // An abandoned stream before message_stop discards its placeholder tool_use too.
  emit({ type: 'message_start', message: { id: 'm-retry' } });
  emit({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-drop', name: 'Read', input: {} } });
  emit({ type: 'message_start', message: { id: 'm-next' } });
  const discarded = ordered.findLast(event => event.itemId === 'tu-drop');
  assert.equal(discarded.payload.status, 'interrupted');
  assert.equal(discarded.payload.content.discarded, true);
});

test('Claude session throttles streaming usage.updated bursts and flushes on turn completion', async t => {
  let clock = 1000;
  const due = new Set();
  const timers = {
    setTimeout: (run, ms) => { const task = { run, at: clock + ms }; due.add(task); return task; },
    clearTimeout: task => due.delete(task),
    advance(ms) { clock += ms; for (const task of [...due].filter(item => item.at <= clock)) { due.delete(task); task.run(); } },
  };
  const f = sessionFixture(t, { auto: false, now: () => clock, timers });
  await f.session.start();
  await f.session.send({ clientMessageId: 'rate-1', text: 'stream' });
  await f.ready;
  f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'r1', model: 'claude-sonnet-5-5', usage: { output_tokens: 1 } } } });
  for (let i = 2; i <= 20; i++) {
    clock += 10;
    f.fake.emit({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: i } } });
  }
  await until(() => f.session.tokenRate().outputTokens === 20);
  const usages = () => f.events.filter(event => event.type === 'usage.updated');
  assert.equal(usages().length, 1, 'leading-edge rate emit only during 190ms burst');
  timers.advance(750);
  assert.equal(usages().length, 2, 'trailing timer flushes pending rate update');
  f.fake.emit({ type: 'result', uuid: 'r1-end', user_message_uuid: 'rate-1', subtype: 'success', terminal_reason: 'completed',
    total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 20 } });
  await until(() => f.events.some(event => event.type === 'turn.completed'));
  assert.equal(usages().length, 3);
  assert.equal(due.size, 0, 'turn completion clears pending usage timers');
});

test('Claude runtime releases the old session lease when onSession switches to a new provider ID', async t => {
  const { runtime, fake, spec } = setup(t, { auto: false });
  const firstEvents = [];
  const first = runtime.create({ ...spec, providerSessionId: 'old-session-id' }, event => firstEvents.push(event));
  t.after(() => first.close());
  await first.start();
  await first.send({ clientMessageId: 'm1', text: 'hi' });
  await until(() => fake.inputs.length === 1);
  fake.emit({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY', session_id: 'new-session-id' });
  await until(() => firstEvents.some(event => event.providerSessionId === 'new-session-id'));
  const second = runtime.create({ ...spec, runtimeSessionId: randomUUID(), providerSessionId: 'old-session-id' }, () => {});
  t.after(() => second.close());
  await assert.doesNotReject(second.start(), 'old lease was released on ID switch');
  const conflict = runtime.create({ ...spec, runtimeSessionId: randomUUID(), providerSessionId: 'new-session-id' }, () => {});
  t.after(() => conflict.close());
  await assert.rejects(conflict.start(), /其他终端运行/);
});

test('close flushes pending !command deltas before stopped and emits nothing after shell stop timeout', async t => {
  const due = new Set();
  const timers = {
    setTimeout: run => { const task = { run }; due.add(task); return task; },
    clearTimeout: task => due.delete(task),
    runAll() { for (const task of [...due]) { due.delete(task); task.run(); } },
  };
  let emitChunk, resolveLater;
  const f = sessionFixture(t, {
    timers,
    shellStopTimeoutMs: 10,
    runCommand: ({ output }) => new Promise(resolve => { emitChunk = output; resolveLater = resolve; }),
  });
  await f.session.start();
  const running = f.session.shell('hung', 'sleep 100');
  void running.catch(() => {});
  emitChunk({ delta: 'late-tail', stdout: 'late-tail', stderr: '', combined: 'late-tail' });
  assert.equal(due.size, 1);
  await f.session.close();
  const stoppedIndex = f.events.findIndex(event => event.type === 'session.state' && event.payload.state === 'stopped');
  const deltaIndex = f.events.findIndex(event => event.type === 'item.delta' && event.itemId === 'shell:hung' && event.payload.text === 'late-tail');
  assert.ok(deltaIndex >= 0 && deltaIndex < stoppedIndex, 'pending delta flushes in order before stopped');
  assert.equal(due.size, 0, 'close clears 50ms coalescing timer after stop timeout');
  const countAtClose = f.events.length;
  timers.runAll();
  emitChunk({ delta: 'after-close', stdout: 'late-tailafter-close', stderr: '', combined: 'late-tailafter-close' });
  resolveLater({ exitCode: null, stdout: 'late-tail', stderr: '', combined: 'late-tail', closed: Promise.resolve() });
  await running;
  assert.equal(f.events.length, countAtClose, 'no delta or upsert emits after stopped');
});

test('remoteShell streaming deltas equal final combined output across the (29992, 30000] truncation window', async () => {
  const { EventEmitter } = require('node:events');
  async function runCase(chunks) {
    let pid;
    const deltas = [];
    const connection = { events: new EventEmitter(), request: async (name, params) => { if (name === 'shell-open') pid = params.processId; } };
    const running = remoteShell(connection)({ command: 'cat', signal: new AbortController().signal, output: chunk => deltas.push(chunk.delta) });
    await Promise.resolve();
    for (const part of chunks) {
      connection.events.emit('shell-process', { processId: pid, stream: 'stdout', data: Buffer.from(part).toString('base64') });
    }
    connection.events.emit('shell-process', { processId: pid, type: 'shell-exit', code: 0 });
    const result = await running;
    return { streamed: deltas.join(''), result };
  }
  const over = await runCase(['a'.repeat(29998), 'bb', 'c'.repeat(20)]);
  assert.equal(over.result.combined, 'a'.repeat(29992) + '\n[输出已截断]');
  assert.equal(over.streamed, over.result.combined, 'truncated stream never overshoots final combined');
  const exact = await runCase(['x'.repeat(29996)]);
  assert.equal(exact.result.combined, 'x'.repeat(29996));
  assert.equal(exact.streamed, exact.result.combined, 'untruncated tail in (29992, 30000] flushes on exit');
});

test('normalizer keeps one item with matching head across secret redaction at the message limit and never leaks secret fragments', async t => {
  const secret = 'sk-ant-api03-test-secret-0123456789';
  const clean = value => value.replaceAll(secret, '<secret>');
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, ...extra }), clean);
  const stream = event => normalize({ type: 'stream_event', event });
  stream({ type: 'message_start', message: { id: 'm-sec' } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a'.repeat(262123) } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: secret + 'tail' } });
  normalize({ type: 'assistant', uuid: 'a-sec', message: { id: 'm-sec', content: [{ type: 'text', text: 'a'.repeat(262123) + secret + 'tail' }] } });
  const secDeltas = events.filter(event => event.type === 'item.delta');
  const secUpserts = events.filter(event => event.type === 'item.upsert');
  assert.deepEqual(secUpserts.map(event => event.itemId), ['m-sec:0'], 'slot matches without creating a second item');
  assert.equal(secDeltas.map(event => event.payload.text).join(''), secUpserts[0].payload.content.text);
  assert.ok(!secUpserts[0].payload.content.text.endsWith('<secre'), 'no half-redacted marker at the limit');
  assert.ok(secDeltas.every(event => !event.payload.text.includes('sk-ant')), 'no secret prefix leaks in deltas');

  // Redaction earlier in the message shortens text so cleaned length reaches the limit across chunks.
  const shortEvents = [], normShort = createNormalizer((type, payload, extra) => shortEvents.push({ type, payload, ...extra }), clean);
  const emitShort = event => normShort({ type: 'stream_event', event });
  emitShort({ type: 'message_start', message: { id: 'm-short' } });
  emitShort({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  emitShort({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: secret + 'a'.repeat(262103) } });
  emitShort({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'b'.repeat(40) } });
  normShort({ type: 'assistant', uuid: 'a-short', message: { id: 'm-short', content: [{ type: 'text', text: secret + 'a'.repeat(262103) + 'b'.repeat(40) }] } });
  const shortUpserts = shortEvents.filter(event => event.type === 'item.upsert');
  assert.deepEqual(shortUpserts.map(event => event.itemId), ['m-short:0']);
  assert.equal(shortEvents.filter(event => event.type === 'item.delta').map(event => event.payload.text).join(''), shortUpserts[0].payload.content.text);
  assert.equal(shortUpserts[0].payload.content.text, '<secret>' + 'a'.repeat(262103) + 'b'.repeat(18) + '\n（内容过大，其余部分已省略）');

  // A session key split across streaming chunks must not leak any fragment in item.delta.
  const f = sessionFixture(t, { auto: false });
  await f.session.start();
  await f.session.send({ clientMessageId: 'split-key', text: 'echo' });
  await f.ready;
  f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-split' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'key=' + key.slice(0, 10) } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: key.slice(10) + ' ok' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  f.fake.emit({ type: 'assistant', uuid: 'a-split', user_message_uuid: 'split-key',
    message: { id: 'm-split', model: 'fake-model', content: [{ type: 'text', text: 'key=' + key + ' ok' }] } });
  f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-edge' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a'.repeat(262123) + key.slice(0, 10) } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: key.slice(10) + 'tail' } } });
  f.fake.emit({ type: 'assistant', uuid: 'a-edge', user_message_uuid: 'split-key',
    message: { id: 'm-edge', model: 'fake-model', content: [{ type: 'text', text: 'a'.repeat(262123) + key + 'tail' }] } });
  f.fake.emit({ type: 'result', uuid: 'r-split', user_message_uuid: 'split-key', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0.01 });
  await until(() => f.events.some(event => event.type === 'turn.completed'));
  const splitDeltas = f.events.filter(event => event.type === 'item.delta' && event.itemId === 'm-split:0');
  const splitUpserts = f.events.filter(event => event.type === 'item.upsert' && event.itemId?.startsWith('m-split:'));
  assert.deepEqual(splitUpserts.map(event => event.itemId), ['m-split:0']);
  assert.equal(splitDeltas.map(event => event.payload.text).join(''), 'key=<secret> ok');
  assert.equal(splitUpserts[0].payload.content.text, 'key=<secret> ok');
  const edgeDeltas = f.events.filter(event => event.type === 'item.delta' && event.itemId === 'm-edge:0');
  const edgeUpserts = f.events.filter(event => event.type === 'item.upsert' && event.itemId?.startsWith('m-edge:'));
  assert.deepEqual(edgeUpserts.map(event => event.itemId), ['m-edge:0']);
  assert.equal(edgeDeltas.map(event => event.payload.text).join(''), 'a'.repeat(262123) + '\n（内容过大，其余部分已省略）');
  assert.equal(edgeUpserts[0].payload.content.text, 'a'.repeat(262123) + '\n（内容过大，其余部分已省略）');
  assert.ok([...splitDeltas, ...edgeDeltas].every(event => !event.payload.text.includes('sk-ant') && !event.payload.text.includes('fake-test-value')));
});
