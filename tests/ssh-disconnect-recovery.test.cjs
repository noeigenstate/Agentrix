// SSH disconnect and recovery: verifies that losing the SSH connection marks both the
// orchestrator and idle roles offline, auto-reconnects idle sessions with backoff and retry limit,
// resumes the same conversation and refreshes pending room mail, shows a clear reason on failure,
// never silently drops owner input, and never auto-reruns an interrupted in-flight turn.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createRemoteClaudeProcess } = require('../electron/features/ssh/codex-process.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createMemberAvailability, withMemberPresence } = require('../electron/features/native-session/member-availability.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { adapterOf, adapters, support, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
const { fixtureProcesses } = require('./fixtures/claude-sdk-processes.cjs');
const { claudeHost } = require('./helpers/ssh-fixture.cjs');

let sdkModule;
try { sdkModule = require.resolve('@anthropic-ai/claude-agent-sdk'); } catch { }
const skipSdk = !sdkModule && 'SDK dependency is not installed';
const integrationDir = path.resolve(__dirname, '..', 'integration');
const CONV_ID = '670f1895-da18-4940-b596-4e80e0c3c387';

function createSshClaudeHarness(t, { reconnectOptions, allowConnect, now = Date.now } = {}) {
  const scope = fixtureProcesses(t, 'agx-ssh-reconn-');
  // The real path: the stand-in names its records after its working folder, which macOS reports under /private/var.
  const server = path.join(fs.realpathSync.native(scope.directory), 'server');
  const folder = path.join(server, 'project');
  const config = path.join(server, 'claude');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  const serverEnv = {
    PATH: path.dirname(process.execPath),
    HOME: server,
    USERPROFILE: server,
    CLAUDE_CONFIG_DIR: config,
    AGENTRIX_FAKE_OUTPUT: server,
    AGENTRIX_FAKE_API_SOURCE: 'none',
    AGENTRIX_FAKE_TOKEN_SOURCE: 'claude.ai',
    AGENTRIX_FAKE_ROOT: '0',
    AGENTRIX_FAKE_NO_BWRAP: '1',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  };
  const sshHost = claudeHost({
    spawn: scope.spawn.bind(scope),
    folder,
    serverEnv,
    check: () => ({ version: '2.1.317', root: false }),
    info: { root: '/srv/project', cwd: '/srv/project', context: 'Server startup note.' },
  });

  const project = { id: 'p-ssh', kind: 'ssh', path: '/srv/project', ssh: { host: 'example-host' } };
  const restore = { terminal: true, codex: true, agent: 'claude', threadId: null };
  const sessions = new Map();
  const nativeSpecs = new Map();
  const remotes = [];
  const emitted = [];
  const waiters = [];
  const roomRefreshes = [];
  let leadPresence = '';

  const availability = createMemberAvailability({
    now: () => 1,
    getInstallState: () => null,
    getModelCatalog: () => null,
    getAccountState: () => null,
    getQuotaState: () => null,
    onAvailabilityChange() {},
  });
  const roles = [{ id: 'orchestrator' }, { id: 'backend' }];
  const seats = { orchestrator: { model: 'claude-opus-4-6' }, backend: { model: 'claude-sonnet-4-6' } };
  const teamInfo = { lead: 'orchestrator', roles, currentRoles: roles, effective: seats, current: seats, conductor: true };
  const readPresence = () => withMemberPresence(teamInfo, project, 'p-ssh', sessions, availability.presence).roles
    .map(role => [role.id, role.presence]);

  const broadcast = () => {
    const leadStates = JSON.stringify([...sessions].map(([id, session]) => {
      const remote = session.remoteConnection || session.terminal;
      return [id, session.agent, session.cliActive, session.status === 'exited', !!session.bootstrapFile, remote?.connected === true && !remote.closed];
    }));
    if (leadStates !== leadPresence) {
      leadPresence = leadStates;
      for (const [id, session] of sessions) {
        const remote = session.remoteConnection || session.terminal;
        if (session.cliActive && session.status !== 'exited' && remote?.connected === true && !remote.closed) {
          roomRefreshes.push({ projectId: session.projectId, terminalId: id });
        }
      }
    }
  };

  class FixtureRemoteConnection extends RemoteConnection {
    constructor(proj, options) {
      const attempt = remotes.length + 1;
      const decision = allowConnect?.(attempt);
      let conn;
      const connect = decision instanceof Error
        ? () => {
            queueMicrotask(() => conn.fail(decision));
            return { attach: () => 1, detach() {}, send() {}, hold: () => () => {} };
          }
        : sshHost.connect;
      super(proj, options, connect);
      conn = this;
      remotes.push(this);
    }
  }

  const shell = createShellEvents({
    createNativeUsage,
    quitting: false,
    nativeSpecs,
    sessions,
    scheduleState: broadcast,
    t: value => value,
    nativeSessions: { tokenRate: () => null },
    store: {
      findTerminal: () => ({ project, record: { restore } }),
      expectCompletion() {},
      setRestore: (_id, patch) => Object.assign(restore, patch),
    },
    applyActivity() {},
    bindDispatchInbox() {},
    PromptQueue: class { enqueue() {} deliver() {} start() {} cancel() {} list() { return []; } },
    CompletionWork: class { begin() {} notifications = new Set(); },
    ActionLog: class {},
    ConversationLog: class {},
  });

  const deps = {
    app: { isPackaged: false, getPath: () => scope.directory },
    path,
    fs,
    sessions,
    nativeSpecs,
    store: {
      projects: [project],
      settings: { claudePermissions: 'risky' },
      findTerminal: () => ({ project, record: { restore } }),
      setRestore: (_id, patch) => Object.assign(restore, patch),
    },
    findProject: () => project,
    routing: {
      launch: () => ({ conductor: true, agentSeats: {}, guide: null }),
      seatsInfo: () => teamInfo,
      dispatchSeats: () => ({}),
    },
    RemoteConnection: FixtureRemoteConnection,
    integrationDir,
    sshAuth: { hasPending: () => false },
    prepareAskpass: () => '',
    READING_NOTE: '',
    startupNote: () => '',
    onEvent() {},
    createRemoteClaudeProcess,
    createSdkLoader: () => createSdkLoader(),
    safeStorage: { isEncryptionAvailable: () => false },
    netRequest: () => () => {},
    inspectClaude: () => { throw new Error('local claude check must not run for ssh'); },
    resolveClaudeExecutable: () => { throw new Error('local claude lookup must not run for ssh'); },
    connectionSpec: () => ({}),
    adapterOf,
    adapters,
    support,
    legacyRestoreAgent,
    randomUUID,
    now,
    t: value => value,
    send: (_ch, event) => {
      if (!event?.type) return;
      emitted.push(event);
      for (const waiter of [...waiters]) {
        if (waiter.match(event)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(event);
        }
      }
    },
    broadcast,
    scheduleState: broadcast,
    report() {},
    structuredEvent: shell.structuredEvent,
    disposeTerminal(id) { sessions.delete(id); nativeSpecs.delete(id); },
    startupErrors: new Map(),
    nativeSpec: (id, agent, resume) => {
      const spec = {
        owner: 'gui',
        kind: 'ssh',
        projectId: project.id,
        terminalId: id,
        cwd: '/srv/project',
        agent,
        sessionId: randomUUID(),
        sessionKey: randomUUID(),
        env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', AGENTRIX_SEATS: '{}' },
        providerSessionId: resume && restore.agent === agent ? restore.threadId : null,
      };
      nativeSpecs.set(id, spec);
      return spec;
    },
  };

  const nativeHost = createNativeHost(deps);
  deps.claudeRuntime = nativeHost.createClaudeProvider(path.join(scope.directory, 'desktop'), createClaudeRuntime);
  scope.defer(() => deps.claudeRuntime.close());

  const router = createRouter({
    ...nativeHost.nativeRouterOptions(null, {}, {}, {}),
    now,
    settings: { get: () => ({}) },
    ...(reconnectOptions && { reconnectOptions }),
  });
  deps.nativeSessions = router;
  scope.defer(() => router.close());

  const handles = new Map();
  registerIpc({ handle: (name, fn) => handles.set(name, fn), router, settings: { get: () => ({}) }, claude: deps.claudeRuntime });

  const nextEvent = (match, label) => scope.wait(new Promise(resolve => {
    const found = emitted.find(match);
    if (found) resolve(found); else waiters.push({ match, resolve });
  }), label, 15000);

  return { scope, sshHost, router, handles, sessions, remotes, emitted, restore, roomRefreshes, readPresence, nextEvent };
}

test('idle SSH Claude disconnect (no query) marks lead & roles offline, blocks silent input loss, auto-reconnects and refreshes mail', { skip: skipSdk, timeout: 40000 }, async t => {
  let connectAllowed = false;
  const f = createSshClaudeHarness(t, {
    reconnectOptions: { delays: [30, 50, 70] },
    allowConnect: attempt => attempt === 1 || connectAllowed ? null : new Error('Connection refused'),
  });

  const started = await f.router.start('p-ssh', { agent: 'claude', resume: false });
  assert.equal(f.router.snapshot('p-ssh').state, 'idle');
  assert.deepEqual(f.readPresence(), [
    ['orchestrator', { state: 'online' }],
    ['backend', { state: 'online' }],
  ]);

  const refreshesBefore = f.roomRefreshes.length;
  f.remotes[0].fail(new Error('SSH 已断开（255），可重新连接。'));

  assert.equal(f.router.snapshot('p-ssh').state, 'disconnected');
  assert.deepEqual(f.readPresence(), [
    ['orchestrator', { state: 'offline', reason: 'ssh' }],
    ['backend', { state: 'offline', reason: 'ssh' }],
  ]);

  await assert.rejects(
    f.router.send('p-ssh', started.runtimeSessionId, { clientMessageId: randomUUID(), text: 'hello during drop' }, 'owner'),
    /SSH 连接已断开/,
  );

  connectAllowed = true;
  await f.router.settled();

  const after = f.router.snapshot('p-ssh');
  assert.equal(after.state, 'idle');
  assert.notEqual(after.runtimeSessionId, started.runtimeSessionId);
  assert.ok(f.remotes.length >= 2);
  assert.deepEqual(f.readPresence(), [
    ['orchestrator', { state: 'online' }],
    ['backend', { state: 'online' }],
  ]);
  assert.ok(f.roomRefreshes.length > refreshesBefore);
});

test('idle SSH Claude disconnect after a turn emits disconnected (not sdk_failed), resumes the exact conversation, and continues working', { skip: skipSdk, timeout: 40000 }, async t => {
  const f = createSshClaudeHarness(t, { reconnectOptions: { delays: [20, 40] } });
  const started = await f.router.start('p-ssh', { agent: 'claude', resume: false });

  await f.router.send('p-ssh', started.runtimeSessionId, { clientMessageId: randomUUID(), text: 'first message' }, 'owner');
  const firstTurn = await f.nextEvent(e => e.type === 'turn.completed' && e.runtimeSessionId === started.runtimeSessionId, 'first turn');
  assert.equal(firstTurn.payload.status, 'completed');
  await f.nextEvent(e => e.type === 'session.state' && e.payload.state === 'idle' && e.sequence > firstTurn.sequence, 'idle after first turn');
  const conversationId = firstTurn.providerSessionId;
  assert.ok(conversationId);
  assert.equal(f.restore.threadId, conversationId);

  const refreshesBefore = f.roomRefreshes.length;
  f.remotes[0].fail(new Error('SSH 已断开（255），可重新连接。'));
  assert.equal(f.router.snapshot('p-ssh').state, 'disconnected');
  assert.ok(!f.emitted.some(e => e.runtimeSessionId === started.runtimeSessionId && e.type === 'session.state' && e.payload.state === 'failed'),
    'must not emit failed/sdk_failed on SSH disconnect');

  await f.router.settled();
  const snap = f.router.snapshot('p-ssh');
  assert.equal(snap.state, 'idle');
  assert.notEqual(snap.runtimeSessionId, started.runtimeSessionId);
  assert.equal(f.router.providerSessionId('p-ssh'), conversationId, 'resumes the exact same conversation');
  assert.ok(snap.events.some(e => e.type === 'item.upsert' && e.payload.content?.text === 'first message'), 'earlier messages are replayed');
  assert.ok(f.roomRefreshes.length > refreshesBefore);

  // Follow-up turn on the resumed session succeeds on the same conversation.
  await f.router.send('p-ssh', snap.runtimeSessionId, { clientMessageId: randomUUID(), text: 'after reconnect' }, 'owner');
  const secondTurn = await f.nextEvent(e => e.type === 'turn.completed' && e.runtimeSessionId === snap.runtimeSessionId, 'second turn');
  assert.equal(secondTurn.payload.status, 'completed');
  assert.equal(secondTurn.providerSessionId, conversationId);
});

test('exhausted SSH retries show Chinese reason, reject sends and allow manual resume; mid-backoff resume cancels sleep', { skip: skipSdk, timeout: 40000 }, async t => {
  // Case 1: retries exhausted while server stays down, then manual native:resume succeeds.
  let serverUp = true;
  const f = createSshClaudeHarness(t, {
    reconnectOptions: { delays: [15, 20, 25] },
    allowConnect: () => serverUp ? null : new Error('Connection refused'),
  });
  const started = await f.router.start('p-ssh', { agent: 'claude', resume: false });
  serverUp = false;
  f.remotes[0].fail(new Error('SSH 已断开（255），可重新连接。'));
  await f.router.settled();

  assert.equal(f.remotes.length, 4, '1 initial connection + 3 backoff retries');
  const failedSnap = f.router.snapshot('p-ssh');
  assert.equal(failedSnap.state, 'disconnected');
  const lastState = failedSnap.events.findLast(e => e.type === 'session.state');
  assert.match(lastState.payload.reason, /SSH 自动重连失败（已重试 3 次）/);
  assert.deepEqual(f.readPresence(), [
    ['orchestrator', { state: 'offline', reason: 'ssh' }],
    ['backend', { state: 'offline', reason: 'ssh' }],
  ]);

  await assert.rejects(
    f.router.send('p-ssh', started.runtimeSessionId, { clientMessageId: randomUUID(), text: 'cannot send' }, 'owner'),
    /SSH 连接已断开，消息尚未发送/,
  );

  // Server comes back; owner clicks "重新连接此对话" (native:resume).
  serverUp = true;
  const refreshesBefore = f.roomRefreshes.length;
  const resumed = await f.handles.get('native:resume')('p-ssh', { agent: 'claude' });
  assert.ok(resumed.runtimeSessionId);
  assert.equal(f.router.snapshot('p-ssh').state, 'idle');
  assert.deepEqual(f.readPresence(), [
    ['orchestrator', { state: 'online' }],
    ['backend', { state: 'online' }],
  ]);
  assert.ok(f.roomRefreshes.length > refreshesBefore);

  // Case 2: manual native:resume during a long backoff sleep cancels the timer immediately. The sleep outlasts the test's own
  // timeout, so the resume returns only by cancelling it, and the connection it makes is its own, not a backoff retry's.
  const f2 = createSshClaudeHarness(t, { reconnectOptions: { delays: [10 * 60 * 1000] } });
  await f2.router.start('p-ssh', { agent: 'claude', resume: false });
  f2.remotes[0].fail(new Error('SSH 已断开（255），可重新连接。'));
  const manual = await f2.handles.get('native:resume')('p-ssh', { agent: 'claude' });
  assert.ok(manual.runtimeSessionId);
  assert.equal(f2.router.snapshot('p-ssh').state, 'idle');
  await f2.router.settled();
  assert.equal(f2.remotes.length, 2, 'the initial connection and the manual one; the cancelled backoff never connects');
});

test('mid-turn SSH Claude disconnect marks the turn interrupted/unknown and never auto-reconnects or reruns it', { skip: skipSdk, timeout: 40000 }, async t => {
  const f = createSshClaudeHarness(t, { reconnectOptions: { delays: [10, 20] } });
  const started = await f.router.start('p-ssh', { agent: 'claude', resume: false });

  // First complete a turn so conversationId is saved.
  await f.router.send('p-ssh', started.runtimeSessionId, { clientMessageId: randomUUID(), text: 'seed' }, 'owner');
  const seeded = await f.nextEvent(e => e.type === 'turn.completed' && e.runtimeSessionId === started.runtimeSessionId, 'seed turn');
  await f.nextEvent(e => e.type === 'session.state' && e.payload.state === 'idle' && e.sequence > seeded.sequence, 'idle after seed');

  // Start a second turn that pauses on ASK (in-flight turn).
  await f.router.send('p-ssh', started.runtimeSessionId, { clientMessageId: randomUUID(), text: 'ASK' }, 'owner');
  await f.nextEvent(e => e.type === 'request.opened' && e.runtimeSessionId === started.runtimeSessionId, 'question opened');

  // Drop SSH mid-turn.
  f.remotes[0].fail(new Error('SSH 已断开（255），可重新连接。'));
  await f.router.settled();

  assert.equal(f.remotes.length, 1, 'mid-turn disconnect must not auto-reconnect');
  const snap = f.router.snapshot('p-ssh');
  assert.equal(snap.state, 'disconnected');
  const lastTurn = snap.events.findLast(e => e.type === 'turn.completed');
  assert.equal(lastTurn.payload.status, 'unknown');
  assert.equal(f.restore.threadId, seeded.providerSessionId);
  assert.deepEqual(f.readPresence(), [
    ['orchestrator', { state: 'offline', reason: 'ssh' }],
    ['backend', { state: 'offline', reason: 'ssh' }],
  ]);
});

test('SSH auth cancellation stops auto-reconnect immediately; rapid re-disconnect stops looping while stable SSH reconnects again; SSH Codex also auto-reconnects', async t => {
  let clock = 10_000;
  function createFakeSshProvider(agent, { failAttempt } = {}) {
    const created = [];
    const provider = {
      create(spec, emit) {
        const attempt = created.length + 1;
        const stream = createEventStream(spec, emit, () => clock);
        let state = 'starting', closed = false;
        const open = async mode => {
          stream.publish('session.state', { state: 'starting', reason: null });
          const err = failAttempt?.(attempt, mode, spec);
          if (err) {
            state = 'failed';
            stream.publish('session.state', { state, reason: err.code || err.message });
            throw err;
          }
          const id = spec.providerSessionId || CONV_ID;
          stream.provider(id);
          state = 'idle';
          stream.publish('session.state', { state, reason: null });
          return { providerSessionId: id };
        };
        const runtime = {
          spec, mode: null,
          start: () => { runtime.mode = 'start'; return open('start'); },
          resume: () => { runtime.mode = 'resume'; return open('resume'); },
          disconnect(reason = 'disconnected') { state = 'disconnected'; stream.publish('session.state', { state, reason }); },
          snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
          async close() {
            if (closed) return;
            closed = true; state = 'stopped';
            stream.publish('session.state', { state: 'stopping', reason: null });
            stream.publish('session.state', { state: 'stopped', reason: null });
          },
        };
        created.push(runtime);
        return runtime;
      },
    };
    return { provider, created };
  }

  // 1. Auth cancel stops retries after the first attempt.
  const cancelled = createFakeSshProvider('codex', {
    failAttempt: attempt => attempt >= 2 ? Object.assign(new Error('已取消 SSH 连接。'), { code: 'ssh_auth_cancelled' }) : null,
  });
  const r1 = createRouter({
    codex: cancelled.provider, claude: { usage: { summary: () => ({}) } },
    settings: { get: () => ({}) }, now: () => clock,
    reconnectOptions: { delays: [5, 5, 5, 5] },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'ssh', projectId: 'p', terminalId: id, cwd: '/srv/p', agent, providerSessionId: CONV_ID }),
    emit() {},
  });
  t.after(() => r1.close());
  await r1.start('t1', { agent: 'codex', resume: true });
  cancelled.created[0].disconnect('disconnected');
  await r1.settled();
  assert.equal(cancelled.created.length, 2, 'stops after first auth-cancelled attempt instead of retrying 4 times');
  assert.match(r1.snapshot('t1').events.findLast(e => e.type === 'session.state').payload.reason, /已取消 SSH 连接/);

  // 2. SSH Codex auto-reconnects with backoff, prevents rapid re-disconnect loop, and allows reconnect again after stableMs.
  const codex = createFakeSshProvider('codex', {
    failAttempt: attempt => attempt === 2 ? new Error('Connection refused') : null,
  });
  const r2 = createRouter({
    codex: codex.provider, claude: { usage: { summary: () => ({}) } },
    settings: { get: () => ({}) }, now: () => clock,
    reconnectOptions: { delays: [5, 10, 15], stableMs: 60_000 },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'ssh', projectId: 'p', terminalId: id, cwd: '/srv/p', agent, providerSessionId: CONV_ID }),
    emit() {},
  });
  t.after(() => r2.close());
  await r2.start('t2', { agent: 'codex', resume: true });
  codex.created[0].disconnect('disconnected');
  await r2.settled();
  assert.equal(codex.created.length, 3, 'attempt 2 failed, attempt 3 succeeded');
  assert.equal(r2.snapshot('t2').state, 'idle');

  // Rapid disconnect 5s later (< 60s stableMs) must NOT loop.
  clock += 5_000;
  codex.created[2].disconnect('disconnected');
  await r2.settled();
  assert.equal(codex.created.length, 3, 'rapid re-disconnect does not loop');
  assert.equal(r2.snapshot('t2').state, 'disconnected');

  // Manual resume, then disconnect after > 60s stable uptime -> auto-reconnects again.
  await r2.start('t2', { agent: 'codex', resume: true });
  codex.created[3].disconnect('disconnected');
  await r2.settled();
  assert.equal(codex.created.length, 5);
  clock += 65_000;
  codex.created[4].disconnect('disconnected');
  await r2.settled();
  assert.equal(codex.created.length, 6, 'after stableMs, a later idle SSH disconnect auto-reconnects again');
  assert.equal(r2.snapshot('t2').state, 'idle');
});

test('SSH Codex empty (0-turn) idle disconnect reconnects fresh while keeping room segment; persisted missing rollout invalidates and stops immediately', async t => {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'ssh-codex-empty-'));
  const userData = path.join(root, 'profile');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let clock = 20_000;
  const project = { id: 'p-codex', kind: 'ssh', path: '/srv/codex', ssh: { host: 'example-host' } };
  const restore = { agent: 'codex', threadId: null };
  const persistedThreads = new Set();
  const created = [];
  const invalidated = [];

  const history = createRoomHistory({
    userData,
    memory: { openProjectMemory: async () => ({ available: true, rows: [], matches: [] }) },
    findTerminal: id => id === 't-codex' ? { project, record: { id, restore } } : null,
    getSession: () => null,
    report: assert.fail,
  });

  const codexProvider = {
    create(spec, emit) {
      const attempt = created.length + 1;
      const stream = createEventStream(spec, emit, () => clock);
      let state = 'starting', closed = false, threadId = null;
      const runtime = {
        spec, mode: null,
        async start() {
          runtime.mode = 'start';
          stream.publish('session.state', { state: 'starting', reason: null });
          threadId = `00000000-0000-4000-8000-${String(attempt).padStart(12, '0')}`;
          stream.provider(threadId);
          state = 'idle';
          stream.publish('session.state', { state, reason: null });
          return { providerSessionId: threadId };
        },
        async resume() {
          runtime.mode = 'resume';
          stream.publish('session.state', { state: 'starting', reason: null });
          if (!persistedThreads.has(spec.providerSessionId)) {
            state = 'failed';
            stream.publish('session.state', { state, reason: 'missing_thread' });
            throw Object.assign(new Error(`no rollout found for thread id ${spec.providerSessionId}`), {
              code: -32600, missingThread: true, stage: 'thread_resume',
            });
          }
          threadId = spec.providerSessionId;
          stream.provider(threadId);
          state = 'idle';
          stream.publish('session.state', { state, reason: null });
          return { providerSessionId: threadId };
        },
        completeTurn() {
          persistedThreads.add(threadId);
          stream.provider(threadId);
          stream.turn(`turn-${++clock}`);
          stream.publish('turn.started', { clientMessageId: randomUUID(), origin: 'user' });
          stream.publish('turn.completed', { status: 'completed' });
          stream.turn(null);
          stream.publish('session.state', { state: 'idle', reason: null });
        },
        disconnect(reason = 'disconnected') {
          state = 'disconnected';
          stream.publish('session.state', { state, reason });
        },
        snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        async close() {
          if (closed) return;
          closed = true; state = 'stopped';
          stream.publish('session.state', { state: 'stopping', reason: null });
          stream.publish('session.state', { state: 'stopped', reason: null });
        },
      };
      created.push(runtime);
      return runtime;
    },
  };

  const router = createRouter({
    codex: codexProvider, claude: { usage: { summary: () => ({}) } },
    settings: { get: () => ({}) }, now: () => clock,
    rooms: history, roomError: assert.fail,
    reconnectOptions: { delays: [5, 5, 5, 5, 5], stableMs: 60_000 },
    resolveSpec: (id, agent, resume) => ({
      owner: 'gui', kind: 'ssh', projectId: project.id, terminalId: id, cwd: project.path,
      agent, providerSessionId: resume && restore.agent === agent ? restore.threadId : null,
    }),
    saveSession: (_id, saved) => { Object.assign(restore, { agent: saved.agent, threadId: saved.providerSessionId }); },
    invalidateSession: (id, threadId, agent) => {
      invalidated.push({ id, threadId, agent });
      if (restore.threadId === threadId) restore.threadId = null;
    },
    emit() {},
  });
  t.after(async () => { await router.close(); await history.flush(); });

  // 1. 0-turn SSH Codex idle disconnect: unpersisted thread must reconnect fresh via start() in 1 attempt, keeping the room segment.
  await router.start('t-codex', { agent: 'codex', resume: false });
  assert.equal(restore.threadId, null, '0-turn SSH Codex does not persist threadId before first turn');
  created[0].disconnect('disconnected');
  await router.settled();

  assert.equal(created.length, 2, '0-turn SSH Codex reconnects in a single fresh attempt instead of failing 5 resume retries');
  assert.equal(created[1].mode, 'start', 'unpersisted empty SSH Codex reconnects via start()');
  assert.equal(router.snapshot('t-codex').state, 'idle');
  const pageAfterEmptyReconnect = await history.history(project.id, 't-codex');
  assert.equal(pageAfterEmptyReconnect.segments.length, 0, 'fresh reconnect of 0-turn SSH Codex preserves original room segment');

  // 2. After a turn persists the thread, a missing remote rollout invalidates saved thread and stops after 1 attempt with clear reason.
  created[1].completeTurn();
  assert.ok(restore.threadId, 'completed turn persists threadId');
  const lostThread = restore.threadId;
  persistedThreads.delete(lostThread);
  created[1].disconnect('disconnected');
  await router.settled();

  assert.equal(created.length, 3, 'missing persisted rollout stops after 1 resume attempt instead of retrying 5 times');
  assert.equal(created[2].mode, 'resume');
  assert.equal(invalidated.length, 1);
  assert.equal(invalidated[0].threadId, lostThread);
  assert.equal(restore.threadId, null, 'stale threadId invalidated');
  const finalSnap = router.snapshot('t-codex');
  assert.equal(finalSnap.state, 'disconnected');
  assert.match(finalSnap.events.findLast(e => e.type === 'session.state').payload.reason, /没有找到可恢复的 Codex 会话/);
});

test('concurrent start() and forget() serialize with slow cancelReconnect() without duplicate connections, occupied collisions, or reviving a closed pane', async t => {
  function makeSlowCancelRouter(savedProviderId) {
    let clock = 30_000;
    const created = [];
    const attempt2Entered = Promise.withResolvers();
    const closeGate = Promise.withResolvers();
    const provider = {
      create(spec, emit) {
        const attempt = created.length + 1;
        const stream = createEventStream(spec, emit, () => clock);
        let state = 'starting', closed = false;
        let abortOpen = null;
        const open = async mode => {
          runtime.mode = mode;
          stream.publish('session.state', { state: 'starting', reason: null });
          if (attempt === 2) {
            attempt2Entered.resolve();
            await new Promise((_resolve, reject) => { abortOpen = () => reject(new Error('cancelled')); });
          }
          if (spec.providerSessionId) stream.provider(spec.providerSessionId);
          state = 'idle';
          stream.publish('session.state', { state, reason: null });
          return { providerSessionId: spec.providerSessionId ?? null };
        };
        const runtime = {
          spec, mode: null,
          start: () => open('start'),
          resume: () => open('resume'),
          disconnect(reason = 'disconnected') { state = 'disconnected'; stream.publish('session.state', { state, reason }); },
          snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
          async close() {
            if (closed) return;
            closed = true;
            if (attempt === 2) {
              abortOpen?.();
              await closeGate.promise;
            }
            state = 'stopped';
            stream.publish('session.state', { state: 'stopping', reason: null });
            stream.publish('session.state', { state: 'stopped', reason: null });
          },
        };
        created.push(runtime);
        return runtime;
      },
    };
    const router = createRouter({
      codex: provider, claude: { usage: { summary: () => ({}) } },
      settings: { get: () => ({}) }, now: () => clock,
      reconnectOptions: { delays: [0, 5] },
      resolveSpec: (id, agent, resume) => ({
        owner: 'gui', kind: 'ssh', projectId: 'p', terminalId: id, cwd: '/srv/p',
        agent, providerSessionId: resume ? savedProviderId : null,
      }),
      emit() {},
    });
    t.after(() => { closeGate.resolve(); return router.close(); });
    return { router, created, attempt2Entered, closeGate };
  }

  // Case 1: persisted sessionId -> concurrent start() during slow cancelReconnect must reject as busy, never collide with occupied lock.
  const f1 = makeSlowCancelRouter(CONV_ID);
  await f1.router.start('t1', { agent: 'codex', resume: true });
  f1.created[0].disconnect();
  await f1.attempt2Entered.promise;
  const manual1 = f1.router.start('t1', { agent: 'codex', resume: true });
  await Promise.resolve();
  await assert.rejects(f1.router.start('t1', { agent: 'codex', resume: true }), /会话正在启动/);
  assert.equal(f1.created.length, 2, 'no duplicate connection opened while reconnect attempt is still closing');
  f1.closeGate.resolve();
  await manual1;
  assert.equal(f1.created.length, 3);
  assert.equal(f1.router.snapshot('t1').state, 'idle');

  // Case 2: empty session (no occupied lock) -> concurrent start() must still reject as busy and never open two SSH connections.
  const f2 = makeSlowCancelRouter(null);
  await f2.router.start('t2', { agent: 'codex', resume: false });
  f2.created[0].disconnect();
  await f2.attempt2Entered.promise;
  const manualEmpty = f2.router.start('t2', { agent: 'codex', resume: true });
  await Promise.resolve();
  await assert.rejects(f2.router.start('t2', { agent: 'codex', resume: true }), /会话正在启动/);
  assert.equal(f2.created.length, 2, 'empty session must not open a second concurrent SSH connection');
  f2.closeGate.resolve();
  await manualEmpty;
  assert.equal(f2.created.length, 3);

  // Case 3: forget() during slow cancelReconnect + pending start() must wait for cleanup and prevent start() from reviving the pane.
  const f3 = makeSlowCancelRouter(CONV_ID);
  await f3.router.start('t3', { agent: 'codex', resume: true });
  f3.created[0].disconnect();
  await f3.attempt2Entered.promise;
  const pendingStart = f3.router.start('t3', { agent: 'codex', resume: true });
  await Promise.resolve();
  let forgetDone = false;
  const forgetting = f3.router.forget('t3').then(() => { forgetDone = true; });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(forgetDone, false, 'forget() must wait for slow reconnect teardown instead of returning early');
  f3.closeGate.resolve();
  await assert.rejects(pendingStart, /session_closed/);
  await forgetting;
  assert.equal(forgetDone, true);
  assert.equal(f3.router.has('t3'), false, 'forgotten pane must not have a revived session');
  assert.equal(f3.created.length, 2, 'no new session started after forget()');
});

test('slow SSH reconnect handshake measures stableMs from activation and rebinds onSubagent; router.send restores room note on throw', async t => {
  let clock = 10_000;
  const created = [];
  const reboundSpecs = [];
  let shouldThrowSend = true;
  const provider = {
    create(spec, emit) {
      const attempt = created.length + 1;
      const stream = createEventStream(spec, emit, () => clock);
      let state = 'starting', closed = false;
      const open = async () => {
        stream.publish('session.state', { state: 'starting', reason: null });
        if (attempt === 2) clock += 59_500;
        stream.provider(CONV_ID);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: CONV_ID };
      };
      const runtime = {
        spec,
        start: open,
        resume: open,
        prepareResume: async () => ({ providerSessionId: CONV_ID }),
        replayHistory: async () => ({ providerSessionId: CONV_ID }),
        async send(input) {
          if (shouldThrowSend) throw new Error('SSH channel closed mid-send');
          return { clientMessageId: input.clientMessageId, status: 'delivered' };
        },
        disconnect(reason = 'disconnected') { state = 'disconnected'; stream.publish('session.state', { state, reason }); },
        snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        async close() {
          if (closed) return;
          closed = true; state = 'stopped';
          stream.publish('session.state', { state: 'stopping', reason: null });
          stream.publish('session.state', { state: 'stopped', reason: null });
        },
      };
      created.push(runtime);
      return runtime;
    },
  };

  let restoredNotes = 0;
  const router = createRouter({
    claude: { ...provider, usage: { summary: () => ({}) }, credentials: { status: () => ({}) } },
    settings: { get: () => ({}) }, now: () => clock,
    reconnectOptions: { delays: [0, 5], stableMs: 60_000 },
    observeSubagents: (spec, policy) => {
      policy.observeSubagents?.(spec, (boundSpec, signal) => reboundSpecs.push({ boundSpec, signal }));
    },
    claimRoomNote: () => ({ text: '你不在场时的对话\n主人 对 开发：请检查', restore() { restoredNotes++; } }),
    resolveSpec: (id, agent) => {
      const spec = { owner: 'gui', kind: 'ssh', projectId: 'p', terminalId: id, cwd: '/srv/p', agent, providerSessionId: CONV_ID };
      adapterOf('claude').nativePolicy.observeSubagents(spec, (boundSpec, signal) => reboundSpecs.push({ boundSpec, signal }));
      return spec;
    },
    emit() {},
  });
  t.after(() => router.close());

  const first = await router.start('t-slow', { agent: 'claude', resume: true });
  // 1. router.send throwing restores the claimed room note; a succeeding send does not restore it.
  await assert.rejects(
    router.send('t-slow', first.runtimeSessionId, { clientMessageId: randomUUID(), text: 'hello' }, 'owner'),
    /SSH channel closed mid-send/,
  );
  assert.equal(restoredNotes, 1, 'claimed room note restored when runtime.send throws');
  shouldThrowSend = false;
  await router.send('t-slow', first.runtimeSessionId, { clientMessageId: randomUUID(), text: 'retry' }, 'owner');
  assert.equal(restoredNotes, 1, 'successful send does not restore claimed room note');

  // 2. Slow reconnect handshake (59.5s) activates at clock=69_500; disconnect 1s later must NOT bypass 60s stableMs.
  created[0].disconnect('disconnected');
  await router.settled();
  assert.equal(created.length, 2);
  assert.equal(router.snapshot('t-slow').state, 'idle');

  // 3. Reconnected spec's onSubagent closure binds to the new spec, not the stale pre-reconnect spec.
  assert.notEqual(created[1].spec.onSubagent, created[0].spec.onSubagent);
  created[1].spec.onSubagent({ terminalId: 't-slow' }, { runtimeSessionId: created[1].spec.runtimeSessionId, providerSessionId: CONV_ID });
  assert.equal(reboundSpecs.length, 1);
  assert.equal(reboundSpecs[0].boundSpec, created[1].spec, 'reconnected onSubagent passes the new spec object');

  // 4. Disconnect 1s after activation (< 60s stableMs even though handshake started 60.5s ago) must NOT auto-reconnect.
  clock += 1_000;
  created[1].disconnect('disconnected');
  await router.settled();
  assert.equal(created.length, 2, 'slow handshake cannot bypass 60s stable window');
  assert.equal(router.snapshot('t-slow').state, 'disconnected');
});
