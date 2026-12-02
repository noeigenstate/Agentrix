const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { roleResultServer } = require('../integration/role-artifacts.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
function setup(t, { auto = true, cli = true, key = true, claudePath = 'api-then-terminal' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-worker-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = fakeSdk({ auto }), events = []; let handler, onControl;
  const claude = createClaudeRuntime({ directory: dir, safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() },
    loadSdk: async () => fake.sdk, resolveExecutable: async () => cli ? process.execPath : null });
  if (key) claude.credentials.save('sk-ant-api03-fake-worker-only-credential');
  t.after(() => claude.close());
  registerClaudeWorker({ control: { onRequest(name, fn) { assert.equal(name, 'claude-sdk.run'); handler = fn; } }, claude,
    roleResultServer: (id, folder) => roleResultServer(path.resolve('integration/dispatch.cjs'), id, folder),
    settings: () => ({ claudePath, monthlyBudgetUsd: 10 }), env: () => ({ PATH: '' }) });
  const run = { runId: randomUUID(), projectId: 'project', cwd: dir, worktree: dir, allow: ['src/**'], readOnly: false };
  const stream = { emit: event => events.push(event), onControl(fn) { onControl = fn; return () => { onControl = null; }; } };
  return { fake, events, claude, run, dir, start: payload => handler(run, { prompt: 'fake task', model: 'fake', effort: 'high', ...payload }, stream), control: value => onControl(value) };
}
async function until(fn) { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('worker fake did not settle'); }
test('SDK worker broker applies trusted run scopes and streams events without credentials', async t => {
  const { start, events, fake, run, dir } = setup(t, { auto: false });
  const folder = path.join(dir, 'agentrix-role-result'), task = start({ roleResultFolder: folder });
  await until(() => fake.inputs.length === 1);
  assert.equal((await fake.calls[0].options.canUseTool('Bash', { command: 'python -m pytest' }, {})).behavior, 'allow');
  fake.emit({ type: 'result', uuid: 'r', user_message_uuid: fake.inputs[0].uuid, total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 0 }); await task;
  assert.equal(fake.calls[0].options.cwd, run.cwd); assert.deepEqual(fake.calls[0].options.settingSources, ['user', 'project', 'local']);
  assert.deepEqual(fake.calls[0].options.mcpServers.agentrix_role.args.slice(1), ['mcp-role', run.runId, folder]);
  assert.ok(events.some(event => event.type === 'turn.completed')); assert.ok(events.every(event => event.runId === run.runId));
  assert.ok(!JSON.stringify(events).includes('fake-worker-only-credential'));
  const audit = JSON.parse(fs.readFileSync(path.join(dir, 'policy-audit.json'), 'utf8'));
  assert.ok(Array.isArray(audit));
});
test('SDK worker broker uses terminal path before input when API is unavailable', async t => {
  const { start, events, fake } = setup(t, { key: false }); await start();
  assert.equal(fake.calls.length, 0); assert.equal(events[0].type, 'path.changed'); assert.equal(events[0].payload.selected, 'terminal');
});
test('SDK worker broker does not fall back for api-only with missing native CLI', async t => {
  const { start, events, fake } = setup(t, { cli: false, claudePath: 'api-only' }); await assert.rejects(start());
  assert.equal(fake.calls.length, 0); assert.ok(!events.some(event => event.type === 'path.changed'));
});
test('SDK worker broker signals terminal fallback for a missing native CLI before task input', async t => {
  const { start, events, fake } = setup(t, { cli: false }); await start();
  assert.equal(fake.calls.length, 0); assert.ok(events.some(event => event.type === 'path.changed' && /未找到原生 Claude Code/.test(event.payload.reason)));
});
test('SDK worker broker cannot accept renderer paths or SDK options', async t => {
  const { start, fake } = setup(t);
  await assert.rejects(start({ cwd: '/untrusted', env: {} }));
  await assert.rejects(start({ roleResultFolder: '../untrusted' }));
  await assert.rejects(start({ roleResultFolder: { command: process.execPath } }));
  assert.equal(fake.calls.length, 0);
});
test('SDK worker controls append during a live turn and drain queued work before closing', async t => {
  const { start, fake, control, events } = setup(t, { auto: false });
  let ended = false; const task = start().then(() => { ended = true; });
  await until(() => fake.inputs.length === 1);
  const id = randomUUID(); assert.equal(await control({ messageId: id, type: 'intervene', text: 'follow-up' }), 'queued');
  await until(() => fake.inputs.length === 2);
  fake.emit({ type: 'result', uuid: 'r1', user_message_uuid: fake.inputs[0].uuid, total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 1 });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(ended, false);
  fake.emit({ type: 'result', uuid: 'r2', user_message_uuid: fake.inputs[1].uuid, total_cost_usd: 0.2, modelUsage: {}, queued_turn_count: 0 });
  await task; assert.equal(events.filter(event => event.type === 'turn.completed').length, 2);
});
test('a role start request names the item it fails on: the prompt size against its own limit, or the field, never the request text', async t => {
  const { start, fake } = setup(t);
  const told = async payload => (await start(payload).then(() => assert.fail('the request must be refused'), error => error)).message;
  const long = 'synthetic brief text '.repeat(15000);
  assert.equal(await told({ prompt: long }), `Invalid role start request: the task prompt is ${long.length} characters, over the 262144 limit.`);
  assert.equal(await told({ prompt: '' }), 'Invalid role start request: the task prompt is missing.');
  assert.equal(await told({ prompt: 'synthetic\0brief' }), 'Invalid role start request: the task prompt contains a NUL character.');
  for (const [field, value] of [['model', '--synthetic-flag'], ['effort', 'synthetic effort'], ['fast', 'synthetic-yes'], ['commands', 'synthetic'],
    ['images', ['synthetic-image']], ['roleResultFolder', 'synthetic/relative'], ['permission', 'synthetic-bypass'], ['resume', 'synthetic-session']]) {
    assert.equal(await told({ [field]: value }), `Invalid role start request: invalid field ${field}.`);
  }
  assert.equal(await told({ cwd: '/untrusted' }), 'Invalid role start request: unexpected field cwd.');
  assert.equal(await told({ 'synthetic secret value': 1 }), 'Invalid role start request: unexpected field (unnamed).');
  assert.equal(fake.calls.length, 0);
});
test('Antigravity role requests share the same named checks and keep its own model rule', async t => {
  const { registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
  const adapter = { worker: { brokerMethod: 'agy-acp.run' } }, other = {};
  let handler;
  registerAgyWorker({ control: { onRequest(_name, fn) { handler = fn; } }, adapterOf: () => adapter,
    adapterOfModel: model => model === 'synthetic-agy' ? adapter : other, runtimeOf: async () => assert.fail('no runtime may start') });
  const run = { runId: randomUUID(), projectId: 'project', cwd: os.tmpdir(), allow: [], readOnly: false, local: true, agent: 'agy' };
  const told = (payload, binding = run) => Promise.resolve().then(() => handler(binding, payload, {})).then(() => assert.fail('refused'), error => error.message);
  const long = 'x'.repeat(262145);
  assert.equal(await told({ prompt: long }), 'Invalid role start request: the task prompt is 262145 characters, over the 262144 limit.');
  assert.equal(await told({ prompt: 'synthetic', model: 'synthetic-claude' }), 'Invalid role start request: invalid field model.');
  assert.equal(await told({ prompt: 'synthetic', resume: ['11111111-1111-4111-8111-111111111111'] }), 'Invalid role start request: invalid field resume.');
  assert.match(await told({ prompt: 'synthetic' }, { ...run, local: false }), /^Invalid role start request: this run cannot start an Antigravity role here\.$/);
});
