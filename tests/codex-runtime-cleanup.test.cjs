const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime, stopProcess } = require('../electron/features/codex-app-server/index.cjs');

// An in-memory app-server: answers what `reply` answers.
function memoryServer(reply) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    const { id, method, params } = JSON.parse(chunk.toString());
    if (id != null) queueMicrotask(() => reply({ id, method, params }, send));
    callback();
  } });
  return child;
}
// The capability probe asks without a thread and must be refused; the session's own calls name its thread.
const thread = ({ id, method, params }, send) => {
  if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.166.0' } });
  else if (method === 'account/rateLimits/read') send({ id, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } } });
  else if (method !== 'thread/start' && !params?.threadId) send({ id, error: { code: -32602, message: 'Required threadId' } });
  else if (method === 'thread/start' || method === 'thread/resume') send({ id, result: { thread: { id: 'cleanup-thread' }, sandbox: { type: 'workspaceWrite' } } });
  else send({ id, error: { code: -32601, message: 'unsupported' } });
};
const fakeChild = () => Object.assign(new EventEmitter(), {
  pid: undefined, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
});

test('a child that never started stops without a tree-stop failure, and a stop past its deadline lets go of our pipe ends', async t => {
  const failures = [], unstarted = fakeChild();
  const stopped = stopProcess(unstarted, { onTreeStopFailure: error => failures.push(error) });
  unstarted.emit('close', -4058);
  await stopped;
  assert.deepEqual(failures, [], 'no pid is nothing to stop, not a failure');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stuck = fakeChild(), late = stopProcess(stuck);
  t.mock.timers.tick(3000);
  await assert.rejects(late, /process_stop_timeout/);
  assert.ok([stuck.stdin, stuck.stdout, stuck.stderr].every(pipe => pipe.destroyed));
});

test('a session without an account scope forgets its limits on close; one with a scope keeps them, up to the newest 64', async () => {
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => memoryServer(thread), stopChild: async () => {} });
  const open = async spec => {
    const read = Promise.withResolvers();
    const session = factory.create({ cwd: os.tmpdir(), env: {}, ...spec }, event => { if (event.type === 'limits.updated') read.resolve(); });
    await session.start(); await read.promise; await session.close();
  };
  await open({ runtimeSessionId: 'unscoped' });
  assert.equal(factory.limits('unscoped'), null);
  for (let n = 0; n < 65; n++) await open({ runtimeSessionId: `scoped-${n}`, scopeId: `account-${n}` });
  assert.equal(factory.limits('account-0'), null, 'the oldest scope goes past the cap');
  assert.ok(factory.limits('account-1') && factory.limits('account-64'));
});

test('a mode switch whose old server does not stop says the connection is lost and opens no second server', async () => {
  let mode = 'native', launches = 0, stopping = false;
  const states = [];
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => { launches++; return memoryServer(thread); },
    stopChild: async () => { if (stopping) throw new Error('process_stop_timeout'); } });
  const session = factory.create({ cwd: os.tmpdir(), env: {}, owner: 'gui', permissions: 'config', sessionMode: () => mode },
    event => { if (event.type === 'session.state') states.push(event.payload.state); });
  await session.start();
  mode = 'conductor'; stopping = true;
  await assert.rejects(session.applyMode(), /process_stop_timeout/);
  assert.deepEqual([launches, session.snapshot().state, states.at(-1)], [1, 'disconnected', 'disconnected']);
  for (const read of [() => session.readLimits(), () => session.readUsage(), () => session.history(null)]) await assert.rejects(read(), /session_unavailable/);
  stopping = false; await session.close();
});

test('a session closed while it starts ends stopped, with no failure after it', async () => {
  const states = [], asked = Promise.withResolvers();
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', stopChild: async () => {},
    spawnProcess: () => memoryServer((request, send) => { if (request.method === 'thread/start') asked.resolve(); else thread(request, send); }) });
  const session = factory.create({ cwd: os.tmpdir(), env: {} }, event => { if (event.type === 'session.state') states.push(event.payload.state); });
  const starting = session.start();
  await asked.promise;
  await session.close();
  await assert.rejects(starting);
  assert.equal(states.at(-1), 'stopped');
  assert.ok(!states.includes('failed'), states.join());
});
