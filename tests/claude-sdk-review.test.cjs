const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createUsage } = require('../electron/features/claude-sdk/usage.cjs');
const { createSettings } = require('../electron/features/native-session/settings.cjs');
const { recoveryWarnings } = require('../electron/features/native-session/storage.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const key = 'sk-ant-api03-offline-review-only-not-real';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).reverse(), decryptString: bytes => Buffer.from(bytes).reverse().toString() };
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() >= deadline) assert.fail('offline fixture did not settle'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
function runtime(t, overrides = {}) {
  const dir = temp(t), fake = fakeSdk({ auto: false, closeError: true, sessionId: overrides.providerSessionId || randomUUID() }), events = [];
  const factory = createClaudeRuntime({ directory: dir, safeStorage, resolveExecutable: async () => process.execPath, loadSdk: async () => fake.sdk });
  factory.credentials.save(key);
  const spec = { agent: 'claude', cwd: dir, owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(), monthlyBudgetUsd: 10, env: {}, ...overrides };
  const session = factory.create(spec, event => events.push(event)); t.after(() => factory.close());
  return { dir, fake, events, factory, spec, session };
}
test('B4 stop requests a final result before AbortError and a resumed cumulative total is counted once', async t => {
  const { session, fake, factory, spec } = runtime(t);
  await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'hold' }); await until(() => fake.inputs.length === 1);
  await session.close();
  assert.equal(factory.apiState().status, 'ready');
  assert.equal(factory.usage.summary().monthUsdMicros, 0);
  const resumed = factory.create({ ...spec, providerSessionId: fake.sessionId }, () => {});
  await resumed.resume(); await resumed.send({ clientMessageId: randomUUID(), text: 'resume' }); await until(() => fake.inputs.length === 2);
  fake.emit({ type: 'result', uuid: 'resume', subtype: 'success', total_cost_usd: 1, modelUsage: {}, queued_turn_count: 0 });
  await until(() => resumed.snapshot().state === 'idle');
   assert.equal(factory.usage.summary().monthUsdMicros, 1000000);
});
test('B4 SDK failure does not block a new native query', async t => {
  const { session, fake, factory, events } = runtime(t);
  await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'hold' }); await until(() => fake.inputs.length === 1);
  fake.fail(new Error('synthetic SDK crash')); await until(() => session.snapshot().state === 'failed');
  assert.deepEqual(events.filter(event => event.type === 'turn.completed').map(event => event.payload.status), ['unknown']);
  assert.equal(factory.apiState().status, 'ready');
});
test('B4 missing resume baseline anchors history and records later cumulative evidence', async t => {
  const id = randomUUID(), { session, fake, factory } = runtime(t, { providerSessionId: id });
  // The fixture uses the same provider id as the imported transcript.
  await session.resume(); await session.send({ clientMessageId: randomUUID(), text: 'resume old' }); await until(() => fake.inputs.length === 1);
  fake.emit({ type: 'result', uuid: 'baseline', total_cost_usd: 20, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');
  assert.equal(factory.apiState().status, 'ready');

  await session.send({ clientMessageId: randomUUID(), text: 'next' }); await until(() => fake.inputs.length === 2);
  fake.emit({ type: 'result', uuid: 'next', total_cost_usd: 20.2, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');
});

test('an uncertain retained query records spend in the new UTC month', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 30, 23, 59, 59) });
  const { session, fake, factory } = runtime(t, { providerSessionId: randomUUID() });
  await session.resume(); await session.send({ clientMessageId: 'before-month', text: 'anchor history' }); await until(() => fake.inputs.length === 1);
  fake.emit({ type: 'result', uuid: 'old-anchor', total_cost_usd: 20, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');

  t.mock.timers.tick(2000);

  await session.send({ clientMessageId: 'after-month', text: 'new month input' }); await until(() => fake.inputs.length === 2);

  assert.equal(fake.calls.length, 1);
  fake.emit({ type: 'result', uuid: 'new-month', total_cost_usd: 20.2, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');
});
test('M2 opened idle sessions remain lazy and report observed spend', async t => {
  const { session, factory, fake, spec } = runtime(t);
  const second = factory.create({ ...spec, terminalId: 'other', runtimeSessionId: randomUUID() }, () => {});
  await session.start(); await second.start();  assert.equal(fake.calls.length, 0);
  await session.send({ clientMessageId: randomUUID(), text: 'work' }); await until(() => fake.inputs.length === 1);
  fake.emit({ type: 'result', uuid: 'finished', total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');
  assert.equal(factory.apiState().status, 'ready');
});

test('M2 a result with queued turns retains its query until the final queued result', async t => {
  const { session, factory, fake } = runtime(t);
  await session.start();
  await session.send({ clientMessageId: randomUUID(), text: 'first' });
  await session.send({ clientMessageId: randomUUID(), text: 'queued' });
  await until(() => fake.inputs.length === 2);
  fake.emit({ type: 'result', uuid: 'first', total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 1 });
  await until(() => factory.usage.baseline(fake.sessionId) === 100000);
  assert.equal(fake.calls.length, 1);
  fake.emit({ type: 'result', uuid: 'queued', total_cost_usd: 0.2, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');
   assert.equal(fake.calls.length, 1);
});
test('M3 a smaller resumed cumulative value begins a new epoch and is charged once', t => {
  const usage = createUsage({ file: path.join(temp(t), 'usage.json') });
  usage.record('s', { uuid: 'old', total_cost_usd: 5 });
  const result = { uuid: 'new', total_cost_usd: 0.2 };
  assert.equal(usage.record('s', result, { resume: true }).deltaUsdMicros, 200000);
  assert.equal(usage.record('s', result, { resume: true }).deltaUsdMicros, 0);
  assert.equal(usage.summary().monthUsdMicros, 5200000);
});
test('M1 owner hooks stay silent so normal permission rules decide, and show a card only when canUseTool is called', async t => {
  const { session, fake, events } = runtime(t); await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'read' });
  const options = fake.calls[0].options;
  assert.equal(options.permissionMode, 'bypassPermissions'); assert.equal(options.allowDangerouslySkipPermissions, true);
  for (const name of ['Read', 'Grep', 'Glob', 'TodoWrite', 'Bash']) {
    const result = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: name, tool_input: {} });
    // A hook answering 'defer' makes the real CLI pause the tool and end the turn: tests/claude-sdk-real-cli.test.cjs.
    assert.deepEqual(result, {});
  }
  assert.equal(events.filter(event => event.type === 'request.opened').length, 0);
  const waiting = options.canUseTool('Bash', { command: 'needs confirmation' }, {});
  assert.equal(events.filter(event => event.type === 'request.opened').length, 1);
  await session.close(); assert.equal((await waiting).behavior, 'deny');
});
test('a reply the CLI writes as one record per block keeps every block, and a repeated record adds nothing', () => {
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, itemId: extra?.itemId }));
  const record = (uuid, ...content) => ({ type: 'assistant', uuid, message: { id: 'm1', content } });
  const stream = event => ({ type: 'stream_event', event });
  normalize(stream({ type: 'message_start', message: { id: 'm1' } }));
  normalize(stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }));
  normalize(stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }));
  normalize(record('a', { type: 'thinking', thinking: '' }));
  normalize(stream({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }));
  normalize(stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'par' } }));
  normalize(record('b', { type: 'text', text: 'partial answer' }));
  normalize(record('c', { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'ls' } }));
  normalize(stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' late' } }));
  const seen = events.length;
  normalize(record('b-again', { type: 'text', text: 'partial answer' }));
  normalize(record('whole', { type: 'thinking', thinking: '' }, { type: 'text', text: 'partial answer' }, { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'ls' } }));
  assert.equal(events.length, seen);
  const deltas = events.filter(event => event.type === 'item.delta'), items = events.filter(event => event.type === 'item.upsert');
  assert.deepEqual(deltas.map(event => [event.itemId, event.payload.text]), [['m1:0', 'hmm'], ['m1:1', 'par']], 'a late delta of a finished block is dropped; the live text is not');
  assert.deepEqual(items.map(event => [event.itemId, event.payload.kind]), [['m1:0', 'reasoning-summary'], ['m1:1', 'agent-message'], ['tool', 'command']]);
  assert.equal(items[1].payload.content.text, 'partial answer');
});
test('M4 a finished Claude tool keeps its kind, name and input in live events and replay snapshots', () => {
  const live = [], stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => live.push(event));
  const normalize = createNormalizer(stream.publish);
  normalize({ type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'npm test' } }] } });
  stream.publish('item.delta', { channel: 'output', text: 'partial' }, { itemId: 'tool' });
  assert.equal(stream.snapshot().events[0].payload.content.output, 'partial');
  normalize({ type: 'user', uuid: 'u', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'passed' }] } });
  assert.equal(live.at(-1).payload.kind, 'command');
  const saved = stream.snapshot().events[0]; assert.equal(saved.payload.content.name, 'Bash');
  assert.match(saved.payload.content.input, /npm test/); assert.equal(saved.payload.content.output, 'passed');
  stream.publish('item.upsert', { kind: 'command', status: 'completed', content: { output: 'final' } }, { itemId: 'tool' });
  assert.equal(stream.snapshot().events[0].payload.content.name, 'Bash');
});
for (const file of ['settings.json', 'usage.json', 'policy-audit.json']) test(`N7 corrupt ${file} is quarantined without changing unrelated settings`, t => {
  const dir = temp(t), original = { claudePath: 'api-only', codexView: 'terminal', monthlyBudgetUsd: 7 };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(original));
  fs.writeFileSync(path.join(dir, file), '{broken');
  const factory = createClaudeRuntime({ directory: dir, safeStorage, loadSdk: async () => ({}), resolveExecutable: async () => null });
  const settings = createSettings(path.join(dir, 'settings.json'));
  assert.deepEqual(settings.get(), { codexAutoReset: false }, 'a setting an older version wrote (claudePath) is not read back');
  if (file !== 'settings.json') assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'))), original);
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith(file + '.') && name.endsWith('.corrupt')));
  const warnings = recoveryWarnings(dir, true);
  assert.ok(warnings.some(message => message.includes(file === 'settings.json' ? '已使用默认设置' : '运行方式设置未改变')));
  assert.equal(factory.usage.summary().monthUsdMicros, null);
});
test('B3 SDK spawn forces credential scrubbing and all persisted app metadata omit the fake key', async t => {
  const { session, fake, dir } = runtime(t, { owner: 'dispatch', allow: ['**'] }); await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'work' });
  await until(() => fake.inputs.length === 1);
  assert.equal(fake.calls[0].options.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  fake.emit({ type: 'result', uuid: 'r', user_message_uuid: fake.inputs[0].uuid, total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 0 });
  await until(() => session.snapshot().state === 'idle');
  for (const file of fs.readdirSync(dir, { recursive: true })) {
    const full = path.join(dir, file);
    if (fs.statSync(full).isFile()) assert.ok(!fs.readFileSync(full).includes(Buffer.from(key)), file);
  }
});

test('Claude Code 权限 in a local owner session: the launch mode, what each ask opens, a change read at the next ask and the mode moved before the next message; a role keeps its own', async t => {
  const setting = { value: 'risky' }, fake = fakeSdk({ sessionId: randomUUID() }), events = [];
  const factory = createClaudeRuntime({ directory: temp(t), safeStorage, resolveExecutable: async () => process.execPath, loadSdk: async () => fake.sdk,
    permissions: () => setting.value });
  factory.credentials.save(key); t.after(() => factory.close());
  const session = factory.create({ agent: 'claude', cwd: temp(t), owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(), env: {} }, event => events.push(event));
  await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'one' }); await until(() => fake.inputs.length === 1);
  const options = fake.calls[0].options, cards = () => events.filter(event => event.type === 'request.opened').length;
  assert.equal(options.permissionMode, 'bypassPermissions');
  const ask = async context => {
    const before = cards(), answer = options.canUseTool('Bash', { command: 'cd ../other && rm -f fr/*' }, context);
    const opened = cards() > before;
    if (opened) session.answer(events.filter(event => event.type === 'request.opened').at(-1).payload.requestId, { decision: 'allow' });
    assert.equal((await answer).behavior, 'allow');
    return opened;
  };
  const safety = { decisionReasonType: 'safetyCheck' }, rule = { decisionReasonType: 'rule', matchedAskRule: { source: 'userSettings' } };
  assert.deepEqual([await ask(safety), await ask(rule)], [true, true], '风险操作时询问: what still stops in bypassPermissions is shown, as before');
  setting.value = 'full';
  assert.deepEqual([await ask(safety), await ask(rule)], [false, true], '全部放开 from the next ask: the safety check passes, an ask rule still asks');
  const question = options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] }, { requiresUserInteraction: true });
  const card = events.filter(event => event.type === 'request.opened').at(-1).payload;
  assert.equal(card.kind, 'question'); session.answer(card.requestId, { answers: { 0: 'A' } }); await question;
  setting.value = 'ask';
  await session.send({ clientMessageId: randomUUID(), text: 'two' });
  assert.deepEqual(fake.modes, ['default'], '先询问 moves the CLI to its default mode before the next message');
  assert.equal(await ask({}), true, 'a plain command asks first');
  assert.equal(fake.calls.length, 1, 'the same process');
  const role = factory.create({ agent: 'claude', cwd: temp(t), owner: 'dispatch', allow: ['**'], projectId: 'p', terminalId: 'r', runtimeSessionId: randomUUID(), env: {} }, () => {});
  await role.start(); await role.send({ clientMessageId: randomUUID(), text: 'role' }); await until(() => fake.calls.length === 2);
  assert.equal(fake.calls[1].options.permissionMode, 'bypassPermissions', 'a role keeps its role policy under 先询问');
});
