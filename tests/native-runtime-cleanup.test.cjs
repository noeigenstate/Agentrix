require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost, launchRemote, sendSwitchHandoff } = require('../electron/features/native-session/host.cjs');
const { writeJson } = require('../electron/features/native-session/storage.cjs');

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-native-cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// An in-process Codex app-server: `hold` keeps its initialize answer back, `refuseInterrupt` fails a turn's stop.
function peer(root, { hold, refuseInterrupt = false } = {}) {
  const child = new EventEmitter(), write = value => child.stdout.write(JSON.stringify(value) + '\n');
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, killed: false });
  child.kill = () => { child.killed = true; child.exitCode = 0; queueMicrotask(() => { child.emit('exit', 0); child.emit('close', 0); }); };
  let buffer = '';
  child.stdin.on('data', async chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const { id, method, params: p = {} } = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (id === undefined) continue;
      if (method === 'initialize' && hold) await hold;
      if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !p.threadId) { write({ id, error: { code: -32602 } }); continue; }
      if (method === 'turn/interrupt' && refuseInterrupt) { write({ id, error: { code: -32603, message: 'stop refused' } }); continue; }
      const result = method === 'initialize' ? { userAgent: 'codex/0.174.0' }
        : method === 'thread/start' ? { thread: { id: 'thread-1', status: { type: 'idle' } }, cwd: root, model: 'm', reasoningEffort: 'high',
          serviceTier: null, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' }
          : method === 'turn/start' ? { turn: { id: 'turn-1', status: 'inProgress', items: [] } }
            : method === 'thread/turns/list' ? { data: [], nextCursor: null } : {};
      write({ id, result });
      if (method === 'turn/start') write({ method: 'turn/started', params: { threadId: p.threadId, turn: { id: 'turn-1' } } });
    }
  });
  return child;
}

function codexRouter(t, root, peers, options = {}) {
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => peers.shift()(root) });
  const router = createRouter({ codex: factory, claude: { facts: () => [] }, settings: { get: () => ({}) }, emit() {}, terminal() {},
    resolveSpec: () => ({ owner: 'gui', projectId: 'p', terminalId: 't', cwd: root, env: { CODEX_HOME: root, PATH: '' } }), ...options });
  t.after(() => router.close());
  return router;
}
const refTimers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
async function until(predicate) {
  for (let n = 0; n < 400 && !predicate(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), 'condition reached');
}

test('a mode switch whose stop fails leaves no timer holding the app; the wait for the turn ends with it', async t => {
  const root = folder(t);
  const router = codexRouter(t, root, [dir => peer(dir, { refuseInterrupt: true })]);
  const { runtimeSessionId } = await router.start('t', { agent: 'codex' });
  await router.send('t', runtimeSessionId, { clientMessageId: 'task', text: 'a long task' }, 'owner');
  await until(() => router.snapshot('t').state === 'running');
  const before = refTimers();
  await assert.rejects(router.applyMode('t'));
  assert.equal(refTimers(), before, 'the 30 s wait for the turn is cleared, not left running');
});

test('closing the router while /new starts its conversation closes the new CLI too, and the old session goes through its close', async t => {
  const root = folder(t), held = Promise.withResolvers(), second = [];
  t.after(() => held.resolve());
  const router = codexRouter(t, root, [dir => peer(dir), dir => { second.push(peer(dir, { hold: held.promise })); return second[0]; }]);
  const first = await router.start('t', { agent: 'codex' });
  const fresh = router.newConversation('t', first.runtimeSessionId);
  await until(() => second.length === 1);
  await router.close();
  assert.equal(second[0].killed, true, 'the CLI /new started is stopped with the router, not left running');
  await assert.rejects(fresh);
});

for (const failure of ['disconnected', 'ENOSPC', 'bind_failed']) test(`/new keeps the old session and closes the replacement on ${failure}`, async t => {
  const streams = [], closed = [], finished = [];
  let saved;
  const codex = { create(spec, emit) {
    const stream = createEventStream(spec, emit);
    streams.push(stream);
    return {
      start() { stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: spec.runtimeSessionId }; },
      bindHost() { if (streams.length === 2 && failure === 'bind_failed') throw new Error(failure); },
      snapshot: () => stream.snapshot(), send: () => ({ status: 'delivered' }), close: () => closed.push(stream),
    };
  } };
  const router = createRouter({ codex, claude: {}, emit() {}, settings: { get: () => ({}) }, resolveSpec: () => ({ projectId: 'p' }),
    prepareConversation: () => committed => finished.push(committed),
    activateNative() { if (failure === 'disconnected') streams[1].publish('session.state', { state: failure, reason: null }); },
    saveSession(id, { providerSessionId }) {
      if (streams.length === 2 && failure === 'ENOSPC') throw Object.assign(new Error(failure), { code: failure });
      saved = providerSessionId;
    },
  });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'codex' });
  const expected = failure === 'ENOSPC' ? { code: failure } : { message: failure === 'disconnected' ? 'switch_target_exited' : failure };
  await assert.rejects(router.newConversation('t', runtimeSessionId), expected);
  assert.partialDeepStrictEqual(router.snapshot('t'), { runtimeSessionId, state: 'idle' });
  assert.equal((await router.send('t', runtimeSessionId, { clientMessageId: 'again', text: 'continue' })).status, 'delivered');
  assert.deepEqual([saved, finished, closed], [runtimeSessionId, [false], [streams[1]]]);
  await router.close();
  assert.deepEqual(closed, [streams[1], streams[0]]);
});

test('a Codex runtime closed before its bind watches no account, and its close lets the watch go once', async t => {
  let watches = 0, disposed = 0, release;
  const runtimes = [];
  const fakeCodex = () => ({ create: () => {
    const runtime = { start: () => new Promise(resolve => { release = resolve; }), resume: async () => ({}), close: async () => {}, readAccount: async () => null };
    runtimes.push(runtime);
    return runtime;
  }, usage: { summary: () => ({}) } });
  let options;
  const deps = {
    adapterOf: () => ({ native: { load: () => fakeCodex } }),
    loadDispatchControl: async () => ({ createDispatchControl: () => ({ onRequest() {}, listen: async () => ({ address: 'fake' }) }) }),
    loadTeamLocator: () => ({ locateTeam: async () => null }), loadDispatchRegistration: () => ({ resolveRegistration: async () => ({}) }),
    createControlTunnels: () => ({}), store: { findTerminal: () => null, settings: {} }, roomHost: {},
    app: { getPath: () => os.tmpdir(), isPackaged: false, getVersion: () => '0.0.0' },
    path, safeStorage: {}, createSdkLoader: () => async () => ({}), netRequest: () => () => {}, electronNet: null,
    inspectClaude: async () => ({}), resolveClaudeExecutable: async () => null, checkClaude: async () => {},
    generatedImages: { render: () => {}, settle: () => {} }, t: text => text, codexExecutable: async () => null,
    codexAccounts: { watch: () => { watches++; return { dispose() { disposed++; } }; }, resetAtLimit: async () => {} },
    createNativeSessions: value => { options = value; return {}; }, registerClaudeWorker() {},
    claudeBackgroundEnvironment: env => env, withoutAppImage: env => env, roleResultServer: () => null,
    sessions: new Map(), nativeSpecs: new Map(), seatModelRuntimes: { codex: new Set(), claude: new Set() }, report: error => { throw error; },
  };
  await createNativeHost(deps).initializeNativeSessions();
  const spec = { terminalId: 'pane', projectId: 'p', cwd: os.tmpdir(), env: {} };
  // A start that returns after the close, and a bind after it, as a commit's bind follows an await.
  const late = options.codex.create(spec, () => {});
  const starting = late.start();
  await late.close();
  release({});
  await starting;
  late.bindHost();
  assert.deepEqual([watches, disposed], [0, 0], 'a closed runtime registers no account watch');
  const live = options.codex.create(spec, () => {});
  const started = live.start(); release({}); await started;
  assert.equal(watches, 1);
  await live.close();
  live.bindHost();
  await live.close();
  assert.deepEqual([watches, disposed], [1, 1], 'the watch is let go once and never taken again');
});

test('an SSH takeover channel takes a second handoff after a put-off commit and is let go once it closes', async t => {
  const file = path.join(folder(t), 'lead.md');
  fs.writeFileSync(file, 'handoff');
  const opened = [];
  class Connection {
    constructor(project, options) {
      Object.assign(this, { project, options, closed: false, requests: [] });
      this.ready = Promise.resolve({ cwd: '/srv/app', nativeAgent: 'codex' });
      opened.push(this);
    }
    request(op, data) { this.requests.push([op, data]); return Promise.resolve(); }
    close() { this.closed = true; }
  }
  const project = { id: 'p', kind: 'ssh', path: '/srv/app', ssh: { host: 'server' } };
  const deps = { findProject: () => project, adapterOf: () => ({ nativePolicy: {} }), RemoteConnection: Connection,
    routing: { launch: () => ({ guide: null, agentSeats: {} }), seatsInfo: () => ({ conductor: false }), dispatchSeats: () => ({}) },
    sessions: new Map(), integrationDir: '/app/integration', sshAuth: {}, prepareAskpass: () => null, path, READING_NOTE: 'Note.',
    startupNote: () => '', createRemoteCodexProcess: remote => ({ remote }) };
  const spec = { agent: 'codex', kind: 'ssh', terminalId: 'pane', sessionKey: 'k', cwd: '/srv/app', runtimeSessionId: 'staged-cleanup',
    takeover: { fromAgent: 'claude' } };
  await launchRemote(deps, spec, {});
  await sendSwitchHandoff(spec, file);
  assert.equal(opened[0].closed, false);
  // The source lead turned busy during the first commit: the retried commit sends again through the same warm channel.
  await sendSwitchHandoff(spec, file);
  assert.equal(opened[0].requests.length, 2);
  opened[0].close();
  await assert.rejects(sendSwitchHandoff(spec, file), /switch_target_exited/, 'a closed channel is no longer held');
  assert.equal(opened[0].requests.length, 2);
});

test('writeJson removes its temporary file only when the write fails', async t => {
  const root = folder(t), file = path.join(root, 'state.json'), removed = [];
  const rmSync = fs.rmSync;
  fs.rmSync = (...args) => { removed.push(args[0]); return rmSync(...args); };
  try {
    writeJson(file, { a: 1 });
    assert.deepEqual([JSON.parse(fs.readFileSync(file, 'utf8')), removed], [{ a: 1 }, []], 'a write that worked removes nothing');
    const blocked = path.join(root, 'blocked');
    fs.mkdirSync(path.join(blocked, 'inside'), { recursive: true });
    assert.throws(() => writeJson(blocked, { b: 2 }));
    assert.equal(removed.length, 1);
  } finally { fs.rmSync = rmSync; }
  assert.deepEqual(fs.readdirSync(root).sort(), ['blocked', 'state.json'], 'no temporary file is left');
});
