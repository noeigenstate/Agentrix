const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCredentials } = require('../electron/features/claude-sdk/credentials.cjs');
const { createUsage, batchedWrite } = require('../electron/features/claude-sdk/usage.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
const key = 'sk-ant-api03-fake-disk-writes-only';
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-disk-writes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// Timers that run only when the test says so.
function manualTimers() {
  const due = new Set();
  return { due, setTimeout: run => { const task = { run }; due.add(task); return task; }, clearTimeout: task => due.delete(task),
    runAll() { for (const task of [...due]) { due.delete(task); task.run(); } } };
}
function countWrites(t, file) {
  const write = fs.writeFileSync, writes = [];
  t.mock.method(fs, 'writeFileSync', (target, ...args) => { if (String(target).startsWith(`${file}.`)) writes.push(target); return write(target, ...args); });
  return writes;
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('a role’s tool decisions are written at most once per delay and all of them on close, keeping the newest 1000', async t => {
  const dir = directory(t), file = path.join(dir, 'policy-audit.json'), timers = manualTimers(), fake = fakeSdk({ auto: false });
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 1000 }, (_, index) => ({ seed: index }))));
  const runtime = createClaudeRuntime({ directory: dir, safeStorage, timers, loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath });
  runtime.credentials.save(key);
  const writes = countWrites(t, file);
  const worker = runtime.create({ cwd: dir, worktree: dir, agent: 'claude', owner: 'dispatch', terminalId: 'terminal', projectId: 'project',
    runtimeSessionId: randomUUID(), env: { PATH: '' } }, () => {});
  await worker.start(); await worker.send({ clientMessageId: 'first', text: 'test' });
  const hook = fake.calls[0].options.hooks.PreToolUse[0].hooks[0];
  for (const command of ['echo one', 'echo two', 'echo three']) await hook({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(writes.length, 1);
  timers.runAll();
  assert.equal(writes.length, 2);
  await hook({ tool_name: 'Bash', tool_input: { command: 'echo four' } });
  await runtime.close();
  const saved = read(file);
  assert.equal(saved.length, 1000); assert.equal(saved[0].seed, 4);
  assert.deepEqual(saved.slice(-4).map(entry => entry.toolName), ['Bash', 'Bash', 'Bash', 'Bash']);
});

test('credential status reads the file again only when it changed, and save, clear and outside edits show at once', t => {
  const file = path.join(directory(t), 'credentials.json'), credentials = createCredentials({ file, safeStorage });
  assert.equal(credentials.status().saved, false);
  credentials.save(key); assert.equal(credentials.status().saved, true);
  const reads = [], open = fs.openSync;
  t.mock.method(fs, 'openSync', (target, ...args) => { if (path.resolve(String(target)) === file) reads.push(target); return open(target, ...args); });
  for (let index = 0; index < 5; index++) assert.equal(credentials.status().saved, true);
  assert.equal(reads.length, 0);
  credentials.clear(); assert.equal(credentials.status().saved, false);
  fs.writeFileSync(file, JSON.stringify({ version: 1, encrypted: Buffer.from(key).toString('base64') }));
  assert.equal(credentials.status().saved, true);
  fs.rmSync(file); assert.equal(credentials.status().saved, false);
});

test('the usage ledger keeps today’s totals per turn, batches its writes, flushes them and trims only past 5000 sessions', t => {
  const file = path.join(directory(t), 'usage.json'), timers = manualTimers(), at = Date.UTC(2026, 10, 3);
  const sessions = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`old-${index}`, { cost: 1, epoch: 0, seen: [], at: at - 5000 + index }]));
  fs.writeFileSync(file, JSON.stringify({ version: 1, days: {}, sessions, unknownDays: [] }));
  const writes = countWrites(t, file), usage = createUsage({ file, now: () => at, timers });
  assert.equal(usage.record('new', { uuid: 'a', total_cost_usd: 1 }).deltaUsdMicros, 1000000);
  assert.equal(usage.record('new', { uuid: 'b', total_cost_usd: 1.5 }).deltaUsdMicros, 500000);
  assert.equal(writes.length, 1); assert.equal(usage.summary().todayUsdMicros, 1500000);
  usage.flush();
  const saved = read(file);
  assert.equal(writes.length, 2); assert.equal(timers.due.size, 0);
  assert.equal(Object.keys(saved.sessions).length, 5000); assert.equal(saved.sessions['old-0'], undefined);
  assert.equal(saved.sessions.new.cost, 1500000); assert.equal(Object.values(saved.days)[0], 1500000);
  assert.equal(createUsage({ file, now: () => at }).summary().todayUsdMicros, 1500000);
});

test('batchedWrite keeps failed timer and initial saves registered for exit retry until a write succeeds', () => {
  const timers = manualTimers(), pending = new Set();
  let calls = 0, fail = false;
  const writer = batchedWrite(() => { calls++; if (fail) throw new Error('disk busy'); }, { timers, pending });
  writer.change();
  assert.equal(calls, 1); assert.equal(pending.size, 1);
  writer.change();
  fail = true;
  timers.runAll();
  assert.equal(calls, 2);
  assert.equal(pending.size, 1, 'failed timer save keeps exit retry registered');
  fail = false;
  for (const fn of [...pending]) fn();
  assert.equal(calls, 3);
  assert.equal(pending.size, 0, 'successful exit flush clears registration');

  const initialPending = new Set();
  let initialCalls = 0, initialFail = true;
  const initialWriter = batchedWrite(() => { initialCalls++; if (initialFail) throw new Error('disk busy'); }, { timers, pending: initialPending });
  initialWriter.change();
  assert.equal(initialCalls, 1);
  assert.equal(initialPending.size, 1, 'failed initial save registers exit retry');
  initialFail = false;
  for (const fn of [...initialPending]) fn();
  assert.equal(initialCalls, 2);
  assert.equal(initialPending.size, 0);

  initialFail = true;
  initialWriter.change();
  initialWriter.flush();
  assert.equal(initialPending.size, 1, 'failed explicit flush keeps exit retry registered');
  initialFail = false;
  initialWriter.flush();
  assert.equal(initialPending.size, 0);
});
