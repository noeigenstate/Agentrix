const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { runShell, remoteShell } = require('../electron/features/claude-sdk/shell.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const key = 'sk-ant-api03-fake-test-value-never-real';

function fixture(t, { configure, read = () => key, cleanup = session => session.close(), ...dependencies } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hot-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const fake = fakeSdk(), events = [], query = fake.sdk.query;
  if (configure) fake.sdk.query = input => Object.assign(query(input), configure());
  const spec = { cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'hot', model: 'initial', effort: 'high', env: {} };
  let waiter;
  const session = createClaudeSession(spec, event => {
    events.push(event);
    if (event.type === 'session.state' && event.payload.state === 'idle') waiter?.resolve();
  }, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    credentials: { read }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) }, ...dependencies });
  t.after(() => cleanup(session));
  return { fake, events, session, idle() { waiter = Promise.withResolvers(); return waiter.promise; } };
}

test('close goes on to the query when a stopped command never says it ended', { timeout: 5000 }, async t => {
  const runCommand = ({ signal }) => new Promise(resolve => signal.addEventListener('abort',
    () => resolve({ exitCode: null, stdout: '', stderr: '', closed: new Promise(() => {}) })));
  const f = fixture(t, { runCommand, shellStopTimeoutMs: 20 });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await idle;
  const command = f.session.shell('s1', 'sleep 100');
  await f.session.close();
  assert.deepEqual(await command, { exitCode: null });
  assert.equal(f.fake.closes.length, 1);
});

test('a command that failed to start is not stopped again at close', async t => {
  let started;
  const f = fixture(t, { runCommand: ({ signal }) => { started = signal; return Promise.reject(new Error('spawn failed')); } });
  await f.session.start();
  await assert.rejects(f.session.shell('s1', 'echo'), /spawn failed/);
  await f.session.close();
  assert.equal(started.aborted, false);
});

test('a remote command whose close the server did not take still ends', { timeout: 5000 }, async () => {
  const opened = Promise.withResolvers();
  const connection = { events: new EventEmitter(), request: async name => {
    if (name === 'shell-close') throw new Error('channel lost');
    opened.resolve();
  } };
  const abort = new AbortController();
  const running = remoteShell(connection)({ command: 'sleep 100', signal: abort.signal, output() {} });
  await opened.promise;
  abort.abort();
  const result = await running;
  await result.closed;
  assert.equal(result.exitCode, null);
});

test('a local command finds Bash once per PATH and reads its exit receipt without blocking', { timeout: 20000 }, async t => {
  const execFile = childProcess.execFile, readFileSync = fs.readFileSync;
  let probes = 0, syncReads = 0;
  t.mock.method(childProcess, 'execFileSync', () => assert.fail('the Git probe blocked the main process'));
  t.mock.method(childProcess, 'execFile', function (file, ...rest) { if (file === 'git') probes++; return execFile.call(this, file, ...rest); });
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { if (String(file).includes('agentrix-shell-')) syncReads++; return readFileSync.call(this, file, ...rest); });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-path-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const name = Object.keys(process.env).find(entry => entry.toUpperCase() === 'PATH') || 'PATH';
  const env = { ...process.env, [name]: `${process.env[name]}${path.delimiter}${scratch}` };
  delete env.CLAUDE_CODE_GIT_BASH_PATH;
  for (let round = 0; round < 2; round++) {
    const result = await runShell({ cwd: scratch, env, command: '(exit 3)', signal: new AbortController().signal, output() {} });
    await result.closed;
    assert.equal(result.exitCode, 3);
  }
  assert.equal(probes, process.platform === 'win32' ? 1 : 0);
  assert.equal(syncReads, 0);
});

test('a send during consecutive SDK changes waits for the latest flags', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), flags = [];
  const f = fixture(t, { configure: () => ({ setModel() {}, async applyFlagSettings(value) {
    flags.push(value);
    started.resolve();
    await release.promise;
  } }) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'one' });
  await idle;
  const before = f.events.length, first = f.session.applyRouting({ model: 'next', effort: 'low', fast: false });
  await started.promise;
  const sent = f.session.send({ clientMessageId: 'second', text: 'two' });
  const latest = f.session.applyRouting({ model: 'next', effort: 'high', fast: true });
  release.resolve();
  const ended = f.idle();
  await Promise.all([first, latest, sent, ended]);
  assert.deepEqual(flags.at(-1), { effortLevel: 'high', fastMode: true });
  assert.deepEqual(f.events.slice(before).filter(event => ['routing.updated', 'turn.started'].includes(event.type)).map(event => event.type),
    ['routing.updated', 'turn.started']);
});

test('a background stop failure reaches the SDK closer after retiring the query', async t => {
  const f = fixture(t, { configure: () => ({ stopTask() { throw new Error('stop refused'); } }),
    cleanup: session => assert.rejects(session.close(), /stop refused/) });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await idle;
  const registered = f.idle();
  f.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'job', run_id: 'run' });
  await registered;
  await assert.rejects(f.session.close(), /stop refused/);
  assert.equal(f.fake.closes.length, 1);
});

test('a seat applied while the query is prepared, or before its first reply, reaches that query', async t => {
  const gate = Promise.withResolvers(), models = [], flags = [];
  const f = fixture(t, { configure: () => ({ initializationResult: async () => { await gate.promise; return { account: { apiKeySource: 'ANTHROPIC_API_KEY' } }; },
    getContextUsage: async () => ({}), setModel: async model => models.push(model), applyFlagSettings: async value => flags.push(value) }) });
  await f.session.start();
  const listed = f.session.send({ clientMessageId: 's1', text: '/status' });
  const applied = f.session.applyRouting({ model: 'next', effort: 'medium', fast: false });
  gate.resolve();
  await Promise.all([listed, applied]);
  await f.session.applyRouting({ model: 'third', effort: 'low', fast: false });
  assert.deepEqual(models, ['next', 'third']);
  assert.deepEqual(flags, [{ effortLevel: 'medium', fastMode: false }, { effortLevel: 'low', fastMode: false }]);
});

async function askedOptions(t, read, label) {
  const f = fixture(t, { read });
  await f.session.start();
  const idle = f.idle();
  await f.session.send({ clientMessageId: 'first', text: 'test' });
  await idle;
  const options = [{ label }];
  void f.fake.calls[0].options.canUseTool('AskUserQuestion', { questions: [{ question: 'Choose?', options }] }, {});
  return { options, told: f.events.find(event => event.type === 'request.opened').payload.questions[0].options };
}

test('a session with no secret publishes its payloads as they are; one with a key still masks it', async t => {
  const plain = await askedOptions(t, () => null, 'plain');
  assert.equal(plain.told, plain.options);
  const masked = await askedOptions(t, () => key, `use ${key}`);
  assert.deepEqual(masked.told, [{ label: 'use <secret>' }]);
});

test('a finished reply keeps neither its text nor its record text, and repeats are still told once', () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc'), upserts = [];
  const normalize = createNormalizer((type, payload, extra) => { if (type === 'item.upsert') upserts.push(extra.itemId); });
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let index = 0; index < 300; index++) {
    const id = `m${index}`, text = String(index).padEnd(60000, 'x');
    normalize({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
    normalize({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    normalize({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
    normalize({ type: 'stream_event', event: { type: 'message_stop' } });
    const final = { type: 'assistant', message: { id, content: [{ type: 'text', text }] } };
    normalize(final); normalize(final); normalize({ ...final, uuid: `again-${index}` });
  }
  gc();
  const retained = process.memoryUsage().heapUsed - before;
  assert.equal(upserts.length, 300);
  assert.ok(retained < 8e6, `retained ${retained} bytes`);
});
