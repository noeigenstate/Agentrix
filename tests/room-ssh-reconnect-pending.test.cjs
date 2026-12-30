const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createMemberAvailability, withMemberPresence } = require('../electron/features/native-session/member-availability.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomSegments } = require('../electron/app/room-segments.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { translate, en } = require('../electron/i18n.cjs');

const PROJECT_PATH = '/srv/project';

function makeSignedRoleFrames(terminalId, sessionKey, runId, seat, {
  replyTo, replyText = '收到等待中的留言，已处理完成。', answer = '交回摘要',
  startedAt = 2000, repliedAt = 2100, endedAt = 2200,
}) {
  let seq = 0;
  const sign = body => dispatchFrame(body, { projectId: terminalId, sessionKey, seq: ++seq });
  return [
    sign({
      type: 'dispatch-declared', id: runId, agent: 'claude', role: '执行', seat, title: '开发 · 回答主人',
      cwd: PROJECT_PATH, worktree: PROJECT_PATH, helperPid: 4242, source: 'dispatch',
      requested: { model: 'claude-sonnet-4-6', effort: 'high', fast: false }, at: startedAt,
    }),
    sign({
      type: 'dispatch-start', id: runId, agent: 'claude', role: '执行', seat, title: '开发 · 回答主人',
      cwd: PROJECT_PATH, brief: '/tmp/brief.md', out: '/tmp/answer.md',
      model: 'claude-sonnet-4-6', effort: 'high', fast: false, sessionId: `dev-${runId}`, startedAt,
    }),
    sign({
      type: 'room-message', id: randomUUID(), runId, at: repliedAt, kind: 'owner-reply',
      from: { runId, seat }, to: { kind: 'owner' }, replyTo, text: replyText,
    }),
    sign({
      type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0,
      model: 'claude-sonnet-4-6', effort: 'high', fast: false, endedAt,
      outputTokens: 80, activeMs: 500, filesChangedCount: 0, answer,
    }),
  ];
}

function createSshRoomHarness(t, { language = 'zh', reconnectDelays = [15, 25], failAttempt = () => null, beforeConnect = null, userData: existingUserData = null } = {}) {
  const root = existingUserData ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'room-ssh-reconnect-'));
  const userData = existingUserData || path.join(root, 'profile');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });

  const project = { id: 'p-ssh', kind: 'ssh', path: PROJECT_PATH, ssh: { host: 'example-host' } };
  const terminalId = 'pane-ssh';
  const restore = { terminal: true, codex: true, agent: 'claude', threadId: null };
  const sessions = new Map();
  const nativeSpecs = new Map();
  const runtimes = [];
  const launches = [];
  const pushed = [];
  const observed = [];
  const refreshTasks = [];
  let clock = 10_000;
  let leadPresence = '';

  const tFn = (text, values) => translate(language, text, values);
  const memory = createMainMemory({ userData });
  const store = {
    projects: [project],
    findTerminal: id => id === terminalId ? { project, record: { id, restore } } : null,
    expectCompletion() {},
    setRestore: (_id, patch) => Object.assign(restore, patch),
  };
  const roles = [
    { id: 'orchestrator', name: '总指挥', enabled: true },
    { id: 'dev', name: '开发', enabled: true, definition: { access: 'read' } },
  ];
  const seats = { orchestrator: { model: 'claude-opus-4-6' }, dev: { model: 'claude-sonnet-4-6' } };
  const routing = { seatsInfo: () => ({ lead: 'orchestrator', roles, currentRoles: roles, effective: seats, current: seats, conductor: true }) };
  const availability = createMemberAvailability({
    now: () => clock, getInstallState: () => null, getModelCatalog: () => null,
    getAccountState: () => null, getQuotaState: () => null, onAvailabilityChange() {},
  });
  const memberPresence = (info, projectId, id) => withMemberPresence(info, project, id, sessions, availability.presence);

  const cleared = [];
  const history = createRoomHistory({
    userData, memory, findTerminal: store.findTerminal, getSession: id => sessions.get(id),
    readRoomRecords: (proj, filter, cwd) => memory.openProjectMemory(proj, 'room-records', filter, cwd),
    report: assert.fail, publish: packet => cleared.push(packet),
  });

  let roomHost = null;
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
          if (roomHost) refreshTasks.push(roomHost.refreshRoom(session.projectId, id));
        }
      }
    }
  };

  const intakeDeps = {
    AgentCalls, sessions, store, routing, os: require('node:os'), claudeConfigDir: () => '',
    scheduleState: broadcast, broadcast, send() {}, rememberClaudeSource() {}, report: assert.fail,
    sameDirectory: (a, b) => a === b, roleEnded() {}, roomHost: null,
  };
  const intake = createDispatchIntake(intakeDeps);
  Object.assign(intakeDeps, intake);

  const shell = createShellEvents({
    createNativeUsage, quitting: false, nativeSpecs, sessions, scheduleState: broadcast, t: tFn,
    nativeSessions: { tokenRate: () => null }, store, applyActivity() {},
    bindDispatchInbox: intake.bindDispatchInbox,
    PromptQueue: class { enqueue() {} deliver() {} start() {} cancel() {} list() { return []; } },
    CompletionWork: class { begin() {} notifications = new Set(); },
    ActionLog: class {}, ConversationLog: class {},
  });

  roomHost = createRoomHost({
    history, memory, routing: () => routing, memberPresence, translate: tFn,
    send: (channel, packet) => { if (channel === 'room:entries') pushed.push(...packet.entries); },
    remoteLaunch: (room, payload) => intake.launchRemoteRun(room.terminalId, payload),
    remoteWriters: (room, cwd) => intake.readRemoteWriters(room.terminalId, cwd),
    remoteReceipt: (room, cwd, runId) => intake.readRemoteReceipt(room.terminalId, cwd, runId),
    report: assert.fail,
  });
  const rawObserve = roomHost.observe.bind(roomHost);
  roomHost.observe = (...args) => {
    const res = rawObserve(...args);
    if (res?.then) observed.push(res.catch(() => {}));
    return res;
  };
  intakeDeps.roomHost = roomHost;

  const claudeProvider = {
    usage: { summary: () => ({}) },
    credentials: { status: () => ({}) },
    create(spec, emit) {
      const attempt = runtimes.length + 1;
      const stream = createEventStream(spec, emit, () => clock);
      let state = 'starting', closed = false;
      const remote = {
        connected: false, closed: false, exited: false,
        info: { root: PROJECT_PATH, cwd: PROJECT_PATH },
        onExit() { return { dispose() {} }; },
        async request(op, data) {
          if (op === 'dispatch-launch') {
            launches.push(data);
            return { status: 'started', runId: data.runId };
          }
          if (op === 'dispatch-writers') return { git: true, writers: [] };
          throw new Error(`unexpected remote op: ${op}`);
        },
      };
      const open = async () => {
        stream.publish('session.state', { state: 'starting', reason: null });
        if (beforeConnect) await beforeConnect(attempt, spec);
        const err = failAttempt(attempt, spec);
        if (err) {
          state = 'failed';
          stream.publish('session.state', { state, reason: err.code || err.message });
          throw err;
        }
        remote.connected = true;
        if (spec.providerSessionId) stream.provider(spec.providerSessionId);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: spec.providerSessionId ?? null };
      };
      const runtime = {
        spec, remote,
        start: () => open(),
        resume: () => open(),
        prepareResume: async () => ({ providerSessionId: spec.providerSessionId ?? null }),
        bindHost() {
          const host = sessions.get(spec.terminalId);
          if (remote.closed || !host) return;
          if (host.nativeRuntimeSessionId === spec.runtimeSessionId) {
            host.remoteConnection = remote;
            host.nativeSpec = spec;
            nativeSpecs.set(spec.terminalId, spec);
          }
        },
        disconnect(reason = 'SSH 连接已断开，请重新连接。') {
          remote.connected = false;
          remote.closed = true;
          state = 'disconnected';
          stream.publish('session.state', { state, reason });
        },
        completeTurn(providerSessionId, text = 'hello') {
          const turnId = `turn-${++clock}`;
          stream.provider(providerSessionId);
          stream.turn(turnId);
          stream.publish('turn.started', { clientMessageId: randomUUID(), origin: 'user' });
          stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text } }, { itemId: `u-${clock}` });
          stream.publish('turn.completed', { status: 'completed' });
          stream.turn(null);
          stream.publish('session.state', { state: 'idle', reason: null });
        },
        snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        async close() {
          if (closed) return;
          closed = true;
          remote.connected = false;
          remote.closed = true;
          state = 'stopped';
          stream.publish('session.state', { state: 'stopping', reason: null });
          stream.publish('session.state', { state: 'stopped', reason: null });
        },
      };
      runtimes.push(runtime);
      return runtime;
    },
  };

  const router = createRouter({
    claude: claudeProvider,
    settings: { get: () => ({}) },
    now: () => clock,
    rooms: history,
    roomRoles: () => roles,
    roomError: assert.fail,
    reconnectOptions: { delays: reconnectDelays },
    resolveSpec: (id, agent, resume) => {
      const spec = {
        owner: 'gui', kind: 'ssh', projectId: project.id, terminalId: id, cwd: PROJECT_PATH,
        agent, sessionId: randomUUID(), sessionKey: randomUUID(), env: {},
        providerSessionId: resume && restore.agent === agent ? restore.threadId : null,
      };
      nativeSpecs.set(id, spec);
      return spec;
    },
    saveSession: (_id, saved) => { Object.assign(restore, { agent: saved.agent, threadId: saved.providerSessionId }); },
    invalidateSession: (_id, threadId) => { if (restore.threadId === threadId) restore.threadId = null; },
    emit() {},
    changed: (id, event) => {
      if (!event) { broadcast(); return; }
      shell.structuredEvent(id, event);
      if (event.type === 'session.state' && event.payload.state === 'disconnected') broadcast();
    },
  });

  const shutdown = async () => {
    await router.close();
    intake.disposeDispatchInbox(terminalId);
    for (const session of sessions.values()) session.calls?.dispose?.();
    roomHost.forgetTerminal(terminalId);
    await history.flush();
    await memory.flush();
  };
  t.after(async () => {
    await shutdown();
    if (root) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const drainRefreshes = async () => {
    while (refreshTasks.length) await Promise.all(refreshTasks.splice(0, refreshTasks.length));
  };
  const deliverFrames = async frames => {
    const session = sessions.get(terminalId);
    const inbox = intake.bindDispatchInbox(session, project);
    for (const frame of frames) {
      const res = await inbox.accept(frame, () => {});
      assert.equal(res.accepted, true, `frame ${frame.type} accepted`);
    }
    while (observed.length) await Promise.all(observed.splice(0, observed.length));
  };

  const savedSeams = async () => {
    await history.flush();
    return createRoomSegments(userData).room(project.id, terminalId).segments.filter(segment => segment.reason === 'new-conversation').length;
  };

  const savedEntry = async key => (await memory.openProjectMemory(project, 'room-records', { terminalId, key }, PROJECT_PATH)).entries[0];
  return { project, terminalId, userData, router, history, roomHost, sessions, runtimes, launches, pushed, cleared, savedSeams, savedEntry,
    drainRefreshes, deliverFrames, shutdown };
}

async function assertCleanNewConversation(f) {
  const page = await f.history.history(f.project.id, f.terminalId);
  assert.deepEqual([page.segments, page.nextCursor], [[], null], 'a new conversation shows none of the old one');
  assert.equal(await f.savedSeams(), 1, 'the saved segments hold exactly one new-conversation seam');
  const { conversation } = await f.roomHost.entries(f.project.id, f.terminalId);
  assert.deepEqual(f.cleared, [{ projectId: f.project.id, terminalId: f.terminalId, conversation, entries: [], replace: true }]);
}

test('empty SSH Claude session: waiting mail delivers after auto-reconnect with no new-conversation seam and reply lands after message', async t => {
  const gate = Promise.withResolvers();
  const f = createSshRoomHarness(t, {
    reconnectDelays: [5, 10],
    beforeConnect: attempt => attempt >= 2 ? gate.promise : null,
  });

  // 1. Start empty SSH Claude lead (no turns yet -> providerSessionId is null).
  const started = await f.router.start(f.terminalId, { agent: 'claude', resume: false });
  assert.equal(f.router.snapshot(f.terminalId).state, 'idle');

  // 2. Server kills SSH -> lead and roles go offline.
  f.runtimes[0].disconnect();
  assert.equal(f.router.snapshot(f.terminalId).state, 'disconnected');

  // 3. Owner @dev sends a message while offline -> waiting.
  const sent = await f.roomHost.send(f.project.id, f.terminalId, { text: '重连后请回答我', targets: [{ seat: 'dev' }] });
  assert.equal(sent.deliveries[0].status, 'waiting');

  // 4. Server comes back -> auto-reconnect succeeds.
  gate.resolve();
  await f.router.settled();
  await f.drainRefreshes();
  const after = f.router.snapshot(f.terminalId);
  assert.equal(after.state, 'idle');
  assert.notEqual(after.runtimeSessionId, started.runtimeSessionId);

  // 5. No new-conversation seam inserted, and waiting message was delivered (NOT failed!).
  assert.deepEqual((await f.history.history(f.project.id, f.terminalId)).segments, []);
  assert.equal(await f.savedSeams(), 0, 'empty SSH reconnect must not insert a new-conversation seam');
  assert.equal(f.launches.length, 1, 'waiting mail must be launched on the server after reconnect');
  const updatedOwner = f.pushed.findLast(entry => entry.id === sent.messageId);
  assert.equal(updatedOwner?.deliveries?.[0]?.status, 'started');

  // 6. Role sends reply and handback on the reconnected channel -> appears right after owner message.
  const runId = f.launches[0].runId;
  const session = f.sessions.get(f.terminalId);
  await f.deliverFrames(makeSignedRoleFrames(f.terminalId, session.sessionKey, runId, 'dev', {
    replyTo: sent.messageId, replyText: '自动重连后正常收到并回答。', answer: '处理完毕',
  }));

  const { conversation, entries } = await f.roomHost.entries(f.project.id, f.terminalId);
  assert.equal(conversation, f.pushed.find(entry => entry.id === sent.messageId).conversation);
  assert.ok(entries.every(entry => entry.conversation === conversation));
  const ownerIdx = entries.findIndex(entry => entry.id === sent.messageId);
  const replyIdx = entries.findIndex(entry => entry.replyTo?.entryId === sent.messageId);
  assert.ok(ownerIdx >= 0 && replyIdx > ownerIdx, 'role reply must appear right after the owner message');
  assert.equal(entries[replyIdx].blocks[0].text, '自动重连后正常收到并回答。');
  assert.equal(entries.some(entry => entry.blocks[0]?.kind === 'handback' && entry.blocks[0].runId === runId), true);
});

test('empty SSH Claude session: manual reconnect ("重新连接此对话") after retries fail also delivers waiting mail without a new-conversation seam', async t => {
  let serverUp = true;
  const f = createSshRoomHarness(t, {
    reconnectDelays: [10, 15],
    failAttempt: () => serverUp ? null : new Error('Connection refused'),
  });

  await f.router.start(f.terminalId, { agent: 'claude', resume: false });
  serverUp = false;
  f.runtimes[0].disconnect();

  const sent = await f.roomHost.send(f.project.id, f.terminalId, { text: '手动重连后请回答', targets: [{ seat: 'dev' }] });
  assert.equal(sent.deliveries[0].status, 'waiting');

  // Auto-reconnect retries exhaust while server is down.
  await f.router.settled();
  await f.drainRefreshes();
  assert.equal(f.router.snapshot(f.terminalId).state, 'disconnected');
  assert.equal(f.launches.length, 0);

  // Server returns; owner clicks "重新连接此对话" (router.start with resume: true).
  // Even if the first manual attempt fails before server comes up, the next manual reconnect still keeps the segment.
  await assert.rejects(f.router.start(f.terminalId, { agent: 'claude', resume: true }));
  serverUp = true;
  await f.router.start(f.terminalId, { agent: 'claude', resume: true });
  await f.drainRefreshes();

  assert.deepEqual((await f.history.history(f.project.id, f.terminalId)).segments, []);
  assert.equal(await f.savedSeams(), 0, 'manual reconnect of empty session must not insert a new-conversation seam');
  assert.equal(f.launches.length, 1, 'waiting mail must auto-deliver after manual reconnect');
  const runId = f.launches[0].runId;
  await f.deliverFrames(makeSignedRoleFrames(f.terminalId, f.sessions.get(f.terminalId).sessionKey, runId, 'dev', {
    replyTo: sent.messageId, replyText: '手动重连后已答复。',
  }));
  const { entries } = await f.roomHost.entries(f.project.id, f.terminalId);
  const ownerIdx = entries.findIndex(entry => entry.id === sent.messageId);
  const replyIdx = entries.findIndex(entry => entry.replyTo?.entryId === sent.messageId);
  assert.ok(ownerIdx >= 0 && replyIdx > ownerIdx);
});

test('SSH Claude session with history resumes exact conversation on auto-reconnect and delivers waiting mail', async t => {
  const gate = Promise.withResolvers();
  const f = createSshRoomHarness(t, {
    reconnectDelays: [5, 10],
    beforeConnect: attempt => attempt >= 2 ? gate.promise : null,
  });
  await f.router.start(f.terminalId, { agent: 'claude', resume: false });
  f.runtimes[0].completeTurn('conv-existing-1', '先聊一句');

  f.runtimes[0].disconnect();
  const sent = await f.roomHost.send(f.project.id, f.terminalId, { text: '有历史时断线留言', targets: [{ seat: 'dev' }] });
  assert.equal(sent.deliveries[0].status, 'waiting');

  gate.resolve();
  await f.router.settled();
  await f.drainRefreshes();

  assert.equal(f.router.providerSessionId(f.terminalId), 'conv-existing-1');
  assert.deepEqual((await f.history.history(f.project.id, f.terminalId)).segments, []);
  assert.equal(await f.savedSeams(), 0, 'resumed conversation must not insert a new-conversation seam');
  assert.equal(f.launches.length, 1);
  assert.equal(f.pushed.findLast(entry => entry.id === sent.messageId)?.deliveries?.[0]?.status, 'started');
});

test('owner starting a new conversation still fails old waiting mail with translated reason in English', async t => {
  let serverUp = true;
  const f = createSshRoomHarness(t, {
    language: 'en',
    reconnectDelays: [10],
    failAttempt: () => serverUp ? null : new Error('Connection refused'),
  });

  const started = await f.router.start(f.terminalId, { agent: 'claude', resume: false });
  // Disconnect so dev goes offline, queue waiting mail, then reconnect cleanly.
  serverUp = false;
  f.runtimes[0].disconnect();
  await f.router.settled();
  const sent = await f.roomHost.send(f.project.id, f.terminalId, { text: '旧对话的留言', targets: [{ seat: 'dev' }] });
  assert.equal(sent.deliveries[0].status, 'waiting');
  assert.equal(sent.deliveries[0].reason, 'the remote computer cannot be reached');

  // Reconnect into the same conversation while dev stays offline? Actually start a brand new conversation explicitly.
  serverUp = true;
  const reconnected = await f.router.start(f.terminalId, { agent: 'claude', resume: false });
  assert.notEqual(reconnected.runtimeSessionId, started.runtimeSessionId);
  await f.drainRefreshes();

  assert.equal(f.launches.length, 0, 'waiting mail from old conversation must not be delivered into a new conversation');
  assert.equal(f.pushed.findLast(entry => entry.id === sent.messageId).deliveries[0].status, 'waiting');
  const updated = await f.savedEntry(sent.messageId);
  assert.equal(updated?.deliveries?.[0]?.status, 'failed');
  assert.equal(updated?.deliveries?.[0]?.reason, en['这里已经换成新的对话，消息没有发出。']);
  assert.doesNotMatch(updated?.deliveries?.[0]?.reason, /[\u4e00-\u9fff]/);

  // Live /new after an empty reconnect must retire the single original segment cleanly (one seam, not two).
  const gate = Promise.withResolvers();
  const f2 = createSshRoomHarness(t, {
    language: 'en',
    reconnectDelays: [5],
    beforeConnect: attempt => attempt === 2 ? gate.promise : null,
  });
  await f2.router.start(f2.terminalId, { agent: 'claude', resume: false });
  f2.runtimes[0].disconnect();
  const pendingBeforeNew = await f2.roomHost.send(f2.project.id, f2.terminalId, { text: '切换前留言', targets: [{ seat: 'dev' }] });
  assert.equal(pendingBeforeNew.deliveries[0].status, 'waiting');
  gate.resolve();
  await f2.router.settled();
  await f2.drainRefreshes();
  assert.equal(f2.launches.length, 1, 'auto-reconnect delivered waiting mail before /new');
  const afterReconnectId = f2.router.snapshot(f2.terminalId).runtimeSessionId;
  assert.equal(await f2.savedSeams(), 0);
  await f2.router.newConversation(f2.terminalId, afterReconnectId);
  await assertCleanNewConversation(f2);
});

test('all owner-visible failure reasons in room-pending and room-send translate cleanly in English mode', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-i18n-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const enTranslate = (text, values) => translate('en', text, values);
  let now = 1000;
  const roles = [
    { id: 'lead', name: 'Orchestrator', agent: 'claude', model: 'claude-opus-4-6' },
    { id: 'dev', name: 'Dev', agent: 'claude', model: 'claude-sonnet-4-6', presence: { state: 'offline', reason: 'ssh' } },
    { id: 'noimg', name: 'Plain', agent: 'unregistered', model: 'x' },
  ];
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 'seg-1', segmentIds: ['seg-1'], roles, leadSeat: 'lead', runs: [], conductor: true };
  const changes = [];
  const makeSender = (overrides = {}) => createRoomSend({
    scope: async () => room,
    record: async () => true,
    intervene: async () => ({ status: 'rejected' }),
    launch: async () => ({ reason: '' }),
    now: () => now,
    pendingDirectory: directory,
    scheduleTimer: () => ({}),
    translate: enTranslate,
    completeTargets: (_room, entry, deliveries) => changes.push({ id: entry.id, deliveries }),
    ...overrides,
  });

  // 1. room-send failure reasons translate to English.
  const sender = makeSender();
  const missingSeat = await sender.send('p', 't', { text: 'hi', targets: [{ seat: 'ghost' }] });
  assert.equal(missingSeat.deliveries[0].reason, en['这个角色已停用或不在团队里了。请先在团队里启用它，再发一次。']);
  const noImages = await sender.send('p', 't', { text: 'hi', images: ['data:image/png;base64,AQID'], targets: [{ seat: 'noimg' }] });
  assert.equal(noImages.deliveries[0].reason, en['这个角色收不了图片：当前使用的工具没有图片输入。']);
  const launchFailed = await sender.send('p', 't', { text: 'hi', targets: [{ seat: 'noimg' }] });
  assert.equal(launchFailed.deliveries[0].reason, en['角色启动失败。']);

  // 2. room-pending failure reasons: 24h expiry, interrupted inFlight, segment switch.
  const waitingExpiry = await sender.send('p', 't', { text: 'expire me', targets: [{ seat: 'dev' }] });
  now += 24 * 60 * 60 * 1000;
  await sender.refreshRoom('p', 't');
  const expired = changes.findLast(item => item.id === waitingExpiry.messageId).deliveries[0];
  assert.equal(expired.status, 'failed');
  assert.equal(expired.reason, en['等了 24 小时仍未上线']);
  assert.doesNotMatch(expired.reason, /[\u4e00-\u9fff]/);

  const waitingSwitch = await sender.send('p', 't', { text: 'switch me', targets: [{ seat: 'dev' }] });
  room.segmentId = 'seg-2';
  room.segmentIds = ['seg-2'];
  await sender.refreshRoom('p', 't');
  const switched = changes.findLast(item => item.id === waitingSwitch.messageId).deliveries[0];
  assert.equal(switched.status, 'failed');
  assert.equal(switched.reason, en['这里已经换成新的对话，消息没有发出。']);
  assert.doesNotMatch(switched.reason, /[\u4e00-\u9fff]/);

  const waitingInterrupted = await sender.send('p', 't', { text: 'interrupt me', targets: [{ seat: 'dev' }] });
  const file = path.join(directory, `${waitingInterrupted.messageId}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), inFlight: 0 }));
  const reopened = makeSender();
  await reopened.refreshRoom('p', 't');
  const interrupted = changes.findLast(item => item.id === waitingInterrupted.messageId).deliveries[0];
  assert.equal(interrupted.status, 'unknown');
  assert.equal(interrupted.reason, en['上次投递中断，无法确认是否送达。']);
  assert.doesNotMatch(interrupted.reason, /[\u4e00-\u9fff]/);

  // 3. Every static Chinese failure phrase in room-pending, room-send, and room-launch has an English entry.
  for (const phrase of [
    '上次投递中断，无法确认是否送达。',
    '等了 24 小时仍未上线',
    '这里已经换成新的对话，消息没有发出。',
    '这个角色已停用或不在团队里了。请先在团队里启用它，再发一次。',
    '这个角色现在是总指挥。直接发消息给它就行，不用 @。',
    '接收这条消息的任务已经结束，消息没有送到，请再发一次。',
    '找不到接收这条消息的任务，它可能已经结束。请重新 @ 角色再发。',
    '总指挥没在运行，消息没有发出。请先启动总指挥，再发一次。',
    '这里还没有开始对话。请先启动总指挥，再发消息。',
    '这个对话已经关闭，消息没有发出。',
    '暂时读不到团队信息，消息没有发出，请稍后再发。',
    '角色离线',
    '发给运行中角色的附件合计不得超过 2 MB。',
    '项目记录暂时无法保存投递凭据。',
    '角色未能确认启动。',
    '角色结束前未收到消息。',
    '角色启动失败。',
    '角色未能收到消息。',
    '总指挥没在运行，消息没有发出。请先启动总指挥，再发一次。',
    '这个角色使用的工具暂不支持远程启动。',
    '找不到这个角色需要的 CLI，请先安装。',
    '角色未能启动。',
  ]) {
    assert.equal(typeof en[phrase], 'string', `missing en.json translation for: ${phrase}`);
    assert.doesNotMatch(translate('en', phrase), /[\u4e00-\u9fff]/, `untranslated phrase: ${phrase}`);
  }
});

test('empty SSH session restarted while waiting mail is pending reuses its empty segment and delivers mail; explicit new conversation still cuts a new segment', async t => {
  // 1. Restart with resume: true (what ssh/view.cjs does on startup) must reuse the persisted unbound empty segment.
  const app1 = createSshRoomHarness(t, { reconnectDelays: [10], failAttempt: attempt => attempt >= 2 ? new Error('down') : null });
  await app1.router.start(app1.terminalId, { agent: 'claude', resume: false });
  app1.runtimes[0].disconnect();
  await app1.router.settled();
  const waiting = await app1.roomHost.send(app1.project.id, app1.terminalId, { text: '重启后请回答我', targets: [{ seat: 'dev' }] });
  assert.equal(waiting.deliveries[0].status, 'waiting');
  await app1.shutdown();

  // App 2 starts fresh (in-memory emptySegments is empty); router.start({ resume: true }) runs observeRoom before broadcast->refreshRoom.
  const app2 = createSshRoomHarness(t, { userData: app1.userData });
  await app2.router.start(app2.terminalId, { agent: 'claude', resume: true });
  await app2.drainRefreshes();

  assert.deepEqual((await app2.history.history(app2.project.id, app2.terminalId)).segments, []);
  assert.equal(await app2.savedSeams(), 0, 'restarting an empty SSH session must not insert a new-conversation seam');
  assert.equal(app2.launches.length, 1, 'waiting mail must be delivered after restart instead of failing');
  const updated = app2.pushed.findLast(entry => entry.id === waiting.messageId);
  assert.equal(updated?.deliveries?.[0]?.status, 'started');

  // Role reply lands after the owner message on the reused segment, and a subsequent first lead turn binds providerSessionId without a seam.
  const runId = app2.launches[0].runId;
  await app2.deliverFrames(makeSignedRoleFrames(app2.terminalId, app2.sessions.get(app2.terminalId).sessionKey, runId, 'dev', {
    replyTo: waiting.messageId, replyText: '重启恢复后已回答。', answer: '完成',
  }));
  app2.runtimes[0].completeTurn('conv-first-after-restart', '总指挥第一句');
  assert.deepEqual((await app2.history.history(app2.project.id, app2.terminalId)).segments, []);
  assert.equal(await app2.savedSeams(), 0, 'binding providerSessionId after empty-segment reuse must not create a seam');
  const { entries } = await app2.roomHost.entries(app2.project.id, app2.terminalId);
  const ownerIdx = entries.findIndex(entry => entry.id === waiting.messageId);
  const replyIdx = entries.findIndex(entry => entry.replyTo?.entryId === waiting.messageId);
  assert.ok(ownerIdx >= 0 && replyIdx > ownerIdx);
  await app2.shutdown();

  // 2. Restart where owner explicitly starts a NEW conversation (resume: false) must still cut a new segment and fail old waiting mail.
  const app3 = createSshRoomHarness(t, { reconnectDelays: [10], failAttempt: attempt => attempt >= 2 ? new Error('down') : null });
  await app3.router.start(app3.terminalId, { agent: 'claude', resume: false });
  app3.runtimes[0].disconnect();
  await app3.router.settled();
  const oldWaiting = await app3.roomHost.send(app3.project.id, app3.terminalId, { text: '旧空对话留言', targets: [{ seat: 'dev' }] });
  assert.equal(oldWaiting.deliveries[0].status, 'waiting');
  await app3.shutdown();

  const app4 = createSshRoomHarness(t, { userData: app3.userData });
  await app4.router.start(app4.terminalId, { agent: 'claude', resume: false });
  await app4.drainRefreshes();

  assert.equal(app4.launches.length, 0, 'explicit new conversation after restart must not deliver old waiting mail');
  assert.equal(app4.pushed.some(entry => entry.id === oldWaiting.messageId), false);
  const failedOwner = await app4.savedEntry(oldWaiting.messageId);
  assert.equal(failedOwner?.deliveries?.[0]?.status, 'failed');
  assert.equal(failedOwner?.deliveries?.[0]?.reason, '这里已经换成新的对话，消息没有发出。');
  await assertCleanNewConversation(app4);
  await app4.shutdown();
});
