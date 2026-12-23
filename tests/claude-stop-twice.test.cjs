const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value),
  decryptString: value => value.toString(),
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('close during replayHistory rejects cleanly and emits no replay items after stopped', async t => {
  const cwd = tempDir(t), fake = fakeSdk(), events = [];
  const historyGate = Promise.withResolvers(), historyEntered = Promise.withResolvers();
  fake.sdk.getSessionMessages = async () => {
    historyEntered.resolve();
    return historyGate.promise;
  };
  const spec = {
    cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs',
    providerSessionId: fake.sessionId, model: 'm', effort: 'high',
    env: { PATH: '', HOME: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, 'claude') },
  };
  const session = createClaudeSession(spec, event => events.push(event), {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  await session.start();
  const replaying = session.replayHistory();
  await historyEntered.promise;
  await session.close();
  const stopIdx = events.findIndex(e => e.type === 'session.state' && e.payload.state === 'stopped');
  assert.ok(stopIdx >= 0);

  historyGate.resolve([
    { type: 'user', uuid: 'u1', session_id: fake.sessionId, message: { content: 'late replay' } },
  ]);
  await assert.rejects(replaying, /会话已停止/);
  assert.deepEqual(events.slice(stopIdx + 1), []);
});

test('close while prepareResume is reading history never opens a new SDK query or replays after stopped', async t => {
  const cwd = tempDir(t), fake = fakeSdk(), events = [];
  const historyGate = Promise.withResolvers(), historyEntered = Promise.withResolvers();
  const shellRelease = Promise.withResolvers();
  fake.sdk.getSessionMessages = async () => {
    historyEntered.resolve();
    return historyGate.promise;
  };
  const spec = {
    cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs',
    providerSessionId: fake.sessionId, model: 'm', effort: 'high',
    env: { PATH: '', HOME: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, 'claude') },
  };
  const session = createClaudeSession(spec, event => events.push(event), {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    runCommand: () => shellRelease.promise.then(() => ({ exitCode: null, stdout: '', stderr: '', closed: Promise.resolve() })),
  });
  t.after(async () => { shellRelease.resolve(); await session.close(); });
  await session.start();
  const runningShell = session.shell('s1', 'sleep 10');
  void runningShell.catch(() => {});
  const preparing = session.prepareResume();
  await historyEntered.promise;
  // close() enters stopping=true while awaiting stopShells(), before closed becomes true.
  const closing = session.close();
  historyGate.resolve([
    { type: 'user', uuid: 'u1', session_id: fake.sessionId, message: { content: 'should not replay' } },
  ]);
  await assert.rejects(preparing, /会话已停止/);
  shellRelease.resolve();
  await closing;
  assert.equal(fake.calls.length, 0, 'must not open a query after close began');
  const stopIdx = events.findIndex(e => e.type === 'session.state' && e.payload.state === 'stopped');
  assert.deepEqual(events.slice(stopIdx + 1), []);
});

test('concurrent SSH start rejects without leaking a second channel, and close during loadSdk closes channel once', async t => {
  const cwd = tempDir(t), launches = [];
  const loadGate = Promise.withResolvers(), loadEntered = Promise.withResolvers();
  const launchRemote = async () => {
    const conn = { closes: 0, close() { conn.closes++; }, request: async () => ({ root: false, version: '2.1.318', release: true }) };
    launches.push(conn);
    return { connection: conn, cwd };
  };
  const spec = { cwd, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs' };
  const session = createClaudeSession(spec, () => {}, {
    launchRemote,
    loadSdk: () => { loadEntered.resolve(); return loadGate.promise; },
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  const first = session.start();
  await loadEntered.promise;
  await assert.rejects(session.start(), /会话已停止/);
  assert.equal(launches.length, 1, 'second concurrent start must not open another channel');
  await session.close();
  loadGate.resolve({});
  await assert.rejects(first, /会话已停止/);
  assert.equal(launches[0].closes, 1, 'channel closed exactly once');
});

test('start on an already-closed runtime rejects without acquiring the session lease or running refresh', async t => {
  const dir = tempDir(t), fake = fakeSdk();
  let inspectCalls = 0;
  const runtime = createClaudeRuntime({
    directory: path.join(dir, 'data'),
    safeStorage,
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    inspectCli: async () => { inspectCalls++; return { status: 'ok', version: '2.1.318' }; },
  });
  t.after(() => runtime.close());
  const spec = {
    cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't1',
    runtimeSessionId: 'r1', providerSessionId: fake.sessionId, env: { PATH: '', HOME: dir },
  };
  const s1 = runtime.create(spec, () => {});
  const s2 = runtime.create({ ...spec, terminalId: 't2', runtimeSessionId: 'r2' }, () => {});
  await s2.start();
  await s1.close();
  // An already-closed runtime must reject with 会话已停止 rather than attempting to acquire s2's lease.
  await assert.rejects(s1.start(), /会话已停止/);
  assert.equal(inspectCalls, 0);
});

test('a CLI stream failure while close is waiting on stopBackground does not emit failed error', async t => {
  const cwd = tempDir(t), fake = fakeSdk({ auto: false }), events = [], bus = new EventEmitter();
  const emit = event => { events.push(event); bus.emit('event', event); };
  const wait = predicate => {
    const hit = events.find(predicate);
    if (hit) return Promise.resolve(hit);
    return new Promise(resolve => {
      const onEvent = event => { if (predicate(event)) { bus.off('event', onEvent); resolve(event); } };
      bus.on('event', onEvent);
    });
  };
  const stopGate = Promise.withResolvers(), stopEntered = Promise.withResolvers();
  const origQuery = fake.sdk.query;
  fake.sdk.query = input => ({
    ...origQuery(input),
    stopTask: () => { stopEntered.resolve(); return stopGate.promise; },
  });
  const spec = { cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', model: 'm', effort: 'high', env: {} };
  const session = createClaudeSession(spec, emit, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  await session.start();
  const ready = wait(e => e.type === 'routing.updated' && e.payload.observed.model);
  await session.send({ clientMessageId: 'm1', text: 'hi' });
  await ready;
  const done = wait(e => e.type === 'turn.completed');
  fake.emit({ type: 'system', subtype: 'task_started', task_id: 'bg-1', run_id: 1, is_backgrounded: true });
  fake.emit({ type: 'result', uuid: 'r1', user_message_uuid: 'm1', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await done;

  const closing = session.close();
  await stopEntered.promise;
  // CLI dies while stopBackground is waiting; must not emit spurious error/failed state.
  fake.fail(new Error('stream_broken_during_close'));
  stopGate.resolve();
  await closing.catch(() => {});

  assert.equal(events.some(e => e.type === 'error'), false, 'must not publish error during intentional close');
  assert.equal(events.some(e => e.type === 'session.state' && e.payload.state === 'failed'), false, 'must not enter failed state during close');
  assert.equal(events.findLast(e => e.type === 'session.state').payload.state, 'stopped');
});

test('shell() rejects once close() starts without spawning local or SSH commands', async t => {
  const dir = tempDir(t), fake = fakeSdk();
  let localStarted = 0, releaseShell;
  const shellGate = new Promise(resolve => { releaseShell = resolve; });
  const local = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', env: {} }, () => {}, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    runCommand: () => {
      localStarted++;
      return shellGate.then(() => ({ exitCode: 0, stdout: '', stderr: '', combined: '', closed: Promise.resolve() }));
    },
  });
  await local.start();
  const closingLocal = local.close();
  let lateLocal = null;
  assert.throws(() => { lateLocal = local.shell('s-orphan', 'sleep 300'); }, /会话已停止/);
  releaseShell();
  await lateLocal?.catch(() => {});
  await closingLocal;
  assert.equal(localStarted, 0);

  let sshOpened = 0;
  const conn = {
    events: new EventEmitter(),
    request: async name => {
      if (name === 'claude-check') return { root: false, version: '2.1.318', release: true };
      if (name === 'shell-open') sshOpened++;
    },
    close() {},
  };
  const ssh = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs-ssh' }, () => {}, {
    launchRemote: async () => ({ connection: conn, cwd: dir }),
    loadSdk: async () => fake.sdk,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  await ssh.start();
  const closingSsh = ssh.close();
  assert.throws(() => ssh.shell('s-ssh-orphan', 'sleep 60'), /会话已停止/);
  await closingSsh;
  assert.equal(sshOpened, 0);
});

test('concurrent or repeated start() on the same session preserves the first start lease', async t => {
  const dir = tempDir(t), fake = fakeSdk();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let loads = 0;
  const runtime = createClaudeRuntime({
    directory: path.join(dir, 'data'),
    safeStorage,
    loadSdk: () => { loads++; if (loads === 1) { entered.resolve(); return gate.promise; } return Promise.resolve(fake.sdk); },
    resolveExecutable: async () => process.execPath,
    inspectCli: async () => ({ status: 'ok', version: '2.1.318' }),
  });
  t.after(() => runtime.close());
  const spec = { cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't1', runtimeSessionId: 'r1', providerSessionId: fake.sessionId, env: {} };
  const s1 = runtime.create(spec, () => {});
  const s2 = runtime.create({ ...spec, terminalId: 't2', runtimeSessionId: 'r2' }, () => {});
  const first = s1.start();
  await entered.promise;
  await assert.rejects(s1.start(), /会话已停止/);
  await assert.rejects(s2.start(), /该会话正在其他终端运行/);
  gate.resolve(fake.sdk);
  await first;
  await assert.rejects(s1.start(), /会话已停止/);
  await assert.rejects(s2.start(), /该会话正在其他终端运行/);
});

test('SSH start() closes its old connection on failure before a retry opens a new one', async t => {
  const dir = tempDir(t), fake = fakeSdk(), conns = [];
  let attempt = 0;
  const session = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs' }, () => {}, {
    launchRemote: async () => {
      const conn = { closes: 0, close() { conn.closes++; }, request: async () => ({ root: false, version: '2.1.318', release: true }) };
      conns.push(conn);
      return { connection: conn, cwd: dir };
    },
    loadSdk: async () => { attempt++; if (attempt === 1) throw new Error('sdk_load_temp_fail'); return fake.sdk; },
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await assert.rejects(session.start(), /sdk_load_temp_fail/);
  assert.equal(conns.length, 1);
  assert.equal(conns[0].closes, 1);
  await session.start();
  assert.equal(conns.length, 2);
  assert.equal(conns[0].closes, 1);
  await session.close();
  assert.equal(conns[0].closes, 1);
  assert.equal(conns[1].closes, 1);
});

test('slow pump exit after close() emits no context.compacting after stopped', async t => {
  const dir = tempDir(t), fake = fakeSdk({ auto: false }), events = [];
  const origQuery = fake.sdk.query, itEntered = Promise.withResolvers(), itGate = Promise.withResolvers();
  fake.sdk.query = input => ({
    ...origQuery(input),
    close: () => {},
    [Symbol.asyncIterator]: () => ({
      next: () => { itEntered.resolve(); return itGate.promise; },
      return: async () => { await itGate.promise; return { done: true }; },
    }),
  });
  const session = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', env: {} }, e => events.push(e), {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'hi' });
  await itEntered.promise;
  await session.close();
  const stopIdx = events.findIndex(e => e.type === 'session.state' && e.payload.state === 'stopped');
  assert.ok(stopIdx >= 0);
  itGate.resolve({ done: true });
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.deepEqual(events.slice(stopIdx + 1), []);
});

function failingChannel(cwd, message) {
  return async () => ({ connection: { close() { throw new Error(message); }, request: async () => ({ root: false, version: '2.1.318', release: true }) }, cwd });
}

test('an SSH start whose channel fails to close still tells its own masked failure and is failed', async t => {
  const cwd = tempDir(t), secret = 'sk-ant-fake-channel-0123456789', events = [];
  const session = createClaudeSession({ cwd, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs' }, e => events.push(e), {
    launchRemote: failingChannel(cwd, `close ${secret}`),
    loadSdk: async () => { throw new Error(`load ${secret}`); },
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await assert.rejects(session.start(), error => error.message === 'load <secret>' && error.code === 'ssh_start_failed' && !error.stack.includes(secret));
  assert.deepEqual(events.filter(e => e.type === 'error').map(e => e.payload.message), ['load <secret>']);
  assert.equal(session.snapshot().state, 'failed');
});

test('close() stops listening for saved keys even when its channel fails to close', async t => {
  const cwd = tempDir(t), secret = 'sk-ant-fake-unlisten-0123456789', events = [];
  let listening = 0;
  const session = createClaudeSession({ cwd, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs' }, e => events.push(e), {
    launchRemote: failingChannel(cwd, `close ${secret}`),
    loadSdk: async () => ({}),
    credentials: { read: () => secret },
    onSecret: () => { listening++; return () => { listening--; }; },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  await session.start();
  assert.equal(listening, 1);
  await assert.rejects(session.close(), /^Error: close <secret>$/);
  assert.equal(listening, 0);
  assert.equal(events.at(-1).payload.state, 'stopped');
});

test('SSH openRemote keeps the check error when close throws and preserves cancellation error names', async t => {
  const { remoteFailure } = require('../electron/features/claude-sdk/remote.cjs');
  const cwd = tempDir(t), secret = 'sk-ant-fake-remote-0123456789', events = [];
  const session = createClaudeSession({ cwd, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs' }, e => events.push(e), {
    launchRemote: async () => ({
      cwd,
      connection: {
        close() { throw new Error(`close_boom ${secret}`); },
        request: async () => { throw Object.assign(new Error('missing'), { code: 'claude_cli_required' }); },
      },
    }),
    loadSdk: async () => fakeSdk().sdk,
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await assert.rejects(session.start(), error => error.code === 'claude_cli_required' && !error.message.includes(secret) && !error.stack.includes(secret));
  assert.equal(session.snapshot().state, 'failed');
  assert.equal(events.find(e => e.type === 'error')?.payload.code, 'claude_cli_required');

  const aborted = createClaudeSession({ cwd, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs-abort' }, () => {}, {
    launchRemote: async () => { throw new DOMException(`cancelled ${secret}`, 'AbortError'); },
    loadSdk: async () => fakeSdk().sdk,
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => aborted.close());
  const abortError = await aborted.start().catch(error => error);
  assert.deepEqual([abortError.name, abortError.message, abortError.beforeInput], ['AbortError', 'cancelled <secret>', true]);
  assert.equal(abortError.stack.includes(secret), false);
  for (const name of ['CancelError', 'CanceledError', 'CancelledError', 'CancellationError']) {
    const wrapped = remoteFailure(Object.assign(new Error('stopped'), { name }));
    assert.deepEqual([wrapped.name, wrapped.beforeInput], [name, true]);
  }
  assert.equal(remoteFailure(new TypeError('plain')).name, 'Error');
});

test('start() marks the session failed when SSH or local startup throws null or undefined', async t => {
  const cwd = tempDir(t);
  for (const [kind, thrown] of [['ssh', null], ['local', undefined]]) {
    const events = [];
    const session = createClaudeSession({ cwd, owner: 'gui', agent: 'claude', kind, projectId: 'p', terminalId: 't', runtimeSessionId: `rs-${kind}` }, e => events.push(e), {
      launchRemote: async () => { throw thrown; },
      resolveExecutable: async () => { throw thrown; },
      loadSdk: async () => fakeSdk().sdk,
      credentials: { read: () => null },
      usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    });
    t.after(() => session.close());
    const err = await session.start().catch(error => error);
    assert.equal(err instanceof Error, true);
    assert.equal(err.code, kind === 'ssh' ? 'ssh_start_failed' : 'sdk_startup_failed');
    assert.equal(session.snapshot().state, 'failed');
    assert.equal(events.find(e => e.type === 'error')?.payload.code, err.code);
  }
});
