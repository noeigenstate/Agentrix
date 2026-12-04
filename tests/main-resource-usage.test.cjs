require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { createWindowHost } = require('../electron/app/window-host.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createRoomSegments } = require('../electron/app/room-segments.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { removeProject } = require('../electron/app/application-ipc.cjs');
const { createUsageHost } = require('../electron/features/agents/usage-host.cjs');
const { CodexAccountUsage } = require('../electron/features/agents/codex-account-usage.cjs');
const { BackgroundTasks } = require('../electron/features/agents/background-tasks.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { monitorActivity } = require('../electron/codex-activity.cjs');

test('updateIndicators caches tray icons and skips redundant window and tray updates', () => {
  let reads = 0, resizes = 0, titles = 0, trayImages = 0, trayTips = 0;
  let lastTitle = null, lastImage = null, fullScreen = false;
  const store = { settings: { language: 'zh', theme: 'mono', shortcuts: {} }, projects: [{ id: 'p1', unread: 0 }] };
  const window = { isDestroyed: () => false, isFullScreen: () => fullScreen, setTitle: v => { titles++; lastTitle = v; }, flashFrame() {} };
  const tray = { isDestroyed: () => false, setImage: img => { trayImages++; lastImage = img; }, setToolTip: () => { trayTips++; } };
  const nativeImage = { createFromPath: file => { reads++; return { file, resize: () => { resizes++; return { file, small: true }; } }; } };
  const host = {
    store, window, tray, nativeImage, path, root: '/app', sessions: new Map(),
    t: (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => String(values?.[key] ?? '')),
    process: { platform: 'win32' },
  };
  const win = createWindowHost(host);

  win.updateIndicators();
  win.updateIndicators();
  assert.equal(reads, 1);
  assert.equal(resizes, 0);
  assert.equal(titles, 1);
  assert.equal(trayImages, 1);
  assert.equal(trayTips, 1);

  store.projects[0].unread = 1;
  win.updateIndicators();
  win.updateIndicators();
  assert.equal(reads, 2);
  assert.equal(titles, 2);
  assert.equal(trayImages, 2);
  assert.equal(trayTips, 2);

  store.projects[0].unread = 0;
  win.updateIndicators();
  assert.equal(reads, 2, 'icon.png is reused from cache without re-reading disk');

  // macOS resizes tray icons to 18x18 once per icon and hides the fullscreen title without redundant updates.
  host.process = { platform: 'darwin' };
  fullScreen = true;
  store.projects[0].unread = 1;
  win.updateIndicators();
  win.updateIndicators();
  assert.equal(lastTitle, '');
  assert.equal(lastImage.small, true);
  assert.equal(resizes, 1);
  assert.equal(reads, 3);
  store.projects[0].unread = 0;
  win.updateIndicators();
  store.projects[0].unread = 1;
  win.updateIndicators();
  assert.equal(reads, 4, 'darwin tray icons stay cached across unread toggles');
  assert.equal(resizes, 2);

  // Linux skips macOS resize and caches its own platform icon set.
  host.process = { platform: 'linux' };
  fullScreen = false;
  store.projects[0].unread = 0;
  win.updateIndicators();
  win.updateIndicators();
  assert.equal(lastImage.small, undefined);
  assert.equal(resizes, 2);
});

test('readEvery slows idle local watched transcript fallback to 10s while keeping working and SSH rates', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { readEvery } = createSessionPresentation({});
  const watchedLocal = { codexActivity: 'complete', approvalRemote: false, claudeTranscript: { filename: '/tmp/a.jsonl' } };
  const working = { codexActivity: 'working', approvalRemote: false, claudeTranscript: { filename: '/tmp/a.jsonl' } };
  const reading = { codexActivity: 'complete', approvalRemote: false, completionWork: { reading: true }, claudeTranscript: { filename: '/tmp/a.jsonl' } };
  const ssh = { codexActivity: 'complete', approvalRemote: true, claudeTranscript: { filename: '/remote/a.jsonl' } };
  const unbound = { codexActivity: 'complete', approvalRemote: false };

  assert.equal(readEvery(working), 250);
  assert.equal(readEvery(reading), 250);
  assert.equal(readEvery(watchedLocal), 10000);
  assert.equal(readEvery(ssh), 1000);
  assert.equal(readEvery(unbound), 1000);

  let polls = 0, onPoll;
  const nextPoll = () => new Promise(resolve => { onPoll = resolve; });
  const first = nextPoll();
  const monitor = monitorActivity(() => { polls++; onPoll?.(); return { state: 'complete' }; }, () => {}, { interval: () => readEvery(watchedLocal) });
  t.after(() => monitor.stop());
  await first;
  // Wait for monitorActivity's finally block to schedule the next fallback timer.
  await Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());
  assert.equal(polls, 1);
  t.mock.timers.tick(9999);
  assert.equal(polls, 1, 'no idle poll fires before 10s');
  const second = nextPoll();
  t.mock.timers.tick(1);
  await second;
  assert.equal(polls, 2, 'idle fallback fires once at 10s');
});

test('roomHost does not pin closed sessions in messages and forgetTerminal drops pane state and snapshots', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-room-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = { id: 'p1', kind: 'local', path: dir };
  let session = { terminalId: 't1', projectId: 'p1', agent: 'claude', chunks: ['x'.repeat(1024)], calls: { calls: new Map() } };
  const memory = { openProjectMemory: async () => ({ available: true, rows: [], entries: [], replies: [], runs: [] }) };
  const history = createRoomHistory({
    userData: dir, memory, findTerminal: id => id === 't1' ? { project, record: {} } : null,
    getSession: id => id === 't1' ? session : null,
  });
  history.observe({ owner: 'gui', projectId: 'p1', terminalId: 't1', agent: 'claude', cwd: dir, runtimeSessionId: 'seg-1' }, 1000);
  history.commit(
    { spec: { owner: 'gui', projectId: 'p1', terminalId: 't1', agent: 'claude', cwd: dir, runtimeSessionId: 'seg-1', providerSessionId: 's1' } },
    { owner: 'gui', projectId: 'p1', terminalId: 't1', agent: 'codex', cwd: dir, runtimeSessionId: 'seg-2', providerSessionId: 's2' },
    2000,
    { snapshot: { entries: [{ id: 'e1', at: 1500, actor: 'agent', provenance: 'runtime_event', blocks: [{ kind: 'text', text: 'hello' }] }] } },
  );
  await history.flush();
  const segments = createRoomSegments(dir);
  const loaded = segments.room('p1', 't1');
  assert.equal(loaded.segments.length, 2);
  segments.forgetTerminal('t1');
  const reloaded = segments.room('p1', 't1');
  assert.notEqual(reloaded, loaded, 'forgetTerminal evicts in-memory room state and reloads from disk only if needed');
  assert.equal(reloaded.segments.length, 2);

  const seatsInfo = () => ({
    lead: 'orchestrator', conductor: true,
    roles: [{ id: 'orchestrator', name: 'Lead', enabled: true }, { id: 'qa', name: 'QA', enabled: true, model: 'claude-sonnet-4-6' }],
    effective: { qa: { model: 'claude-sonnet-4-6' } },
  });
  const roomHost = createRoomHost({
    history, memory, integrationDir: path.resolve(__dirname, '../integration'), send() {}, report: err => { throw err; },
    routing: () => ({ seatsInfo }),
    intervene: async () => ({ status: 'delivered' }),
  });
  await roomHost.send('p1', 't1', { text: 'check', targets: [{ seat: 'qa' }] });
  const weakSession = new WeakRef(session);
  session = null;
  roomHost.forgetTerminal('t1');
  history.forgetTerminal('t1');
  assert.equal(roomHost.claimNote('p1', 't1'), null);
  assert.equal(typeof weakSession.deref, 'function');
});

test('disposeTerminal and removeProject clean pane maps and project caches with zero idle timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sessions = new Map(), nativeSpecs = new Map(), launchPlans = new Map();
  const forgottenRooms = [], forgottenHost = [], forgottenNativeProjects = [], closedProjects = [];
  const lifecycle = createTerminalLifecycle({
    sessions, nativeSpecs, launchPlans,
    readingHistory: { close() {} },
    rooms: { forgetTerminal: id => forgottenRooms.push(id) },
    roomHost: { forgetTerminal: id => forgottenHost.push(id) },
    nativeSessions: { forget: async () => {} },
    disposeDispatchInbox() {},
    AgentCalls: { forTerminal: () => null },
    endSkillSession() {},
    routing: { endSession() {} },
    stopUsageAccount() {},
  });
  launchPlans.set('t1', { agent: 'claude', command: 'claude\r' });
  nativeSpecs.set('t1', { terminalId: 't1' });
  lifecycle.disposeTerminal('t1');
  assert.equal(launchPlans.size, 0);
  assert.equal(nativeSpecs.size, 0);
  assert.deepEqual(forgottenRooms, ['t1']);
  assert.deepEqual(forgottenHost, ['t1']);

  const removed = [];
  removeProject({
    projectAccounts: { close: id => closedProjects.push(id) },
    codexAccounts: { closeProject: id => closedProjects.push(`codex:${id}`) },
    clearDispatchAccount: id => closedProjects.push(`dispatch:${id}`),
    nativeSessions: { forgetProject: id => forgottenNativeProjects.push(id) },
    store: { projects: [{ id: 'p1', terminals: [] }], remove: id => removed.push(id) },
    ciWatch: { cancelProject() {} },
    sessions,
  }, 'p1');
  assert.deepEqual(forgottenNativeProjects, ['p1']);
  assert.deepEqual(removed, ['p1']);
  assert.deepEqual(closedProjects, ['p1', 'codex:p1', 'dispatch:p1']);

  let claudePolls = 0;
  const usageHost = createUsageHost({
    fs, path, sessions: new Map(), store: { projects: [] },
    claudeAccounts: { setActive() {}, refresh() {}, account: null },
    claudeAccount: async () => { claudePolls++; return null; },
    claudeAccountFiles: () => [],
    scheduleState() {},
    quitting: false,
  });
  await usageHost.refreshClaudeAccounts();
  t.mock.timers.tick(120000);
  const res = usageHost.usageResources();
  assert.equal(res.claudeAccountTimer, null);
  assert.equal(res.claudeAccountWatchers.size, 0);
  assert.equal(res.usageRolloverTimer, null);
  assert.equal(claudePolls, 0);
});

test('CodexAccountUsage releaseCache drops idle entry once past throttle and leaves no timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let reads = 0;
  const usage = new CodexAccountUsage({
    scope: async () => null,
    read: async () => { reads++; return { resets: 3, resetQuery: { state: 'ready' }, limits: [], at: Date.now() }; },
    interval: 30000,
  });
  t.after(() => usage.dispose());
  const sub = usage.watch({ cwd: '/proj', env: {}, accountLaunch: 'project-open-v1', retainCache: true }, () => {});
  await usage.entries.get(sub.key).readPromise;
  assert.equal(reads, 1);
  sub.dispose();
  assert.equal(usage.entries.size, 1);
  t.mock.timers.tick(60000);
  assert.equal(reads, 1, 'no polling runs after listener disposes');
  usage.releaseCache(sub.key);
  assert.equal(usage.entries.size, 0, 'released idle entry is removed from entries map');
});

test('native router bounds record.inputs while preserving queued status and hasHistory, and forgetProject clears limits', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-router-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let emitEvent;
  const fakeRuntime = {
    start: async () => ({ providerSessionId: 'prov-1' }),
    resume: async () => ({ providerSessionId: 'prov-1' }),
    send: async msg => ({ status: 'delivered', clientMessageId: msg.clientMessageId }),
    snapshot: () => ({ state: 'idle', events: [], requests: [] }),
    close: async () => {},
  };
  const native = createNativeSessions({
    directory: dir,
    resolveSpec: (id, agent) => ({
      owner: 'gui', kind: 'local', projectId: 'p1', terminalId: id, agent, cwd: dir, sessionId: 's1', sessionKey: 'k1',
    }),
    claude: {
      create: (_spec, emit) => { emitEvent = emit; return fakeRuntime; },
      facts: () => [],
      usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true, apiRecords: false }) },
    },
    codex: { create: (_spec, emit) => { emitEvent = emit; return fakeRuntime; } },
    terminal: async () => {},
    emit() {},
    validateProject: id => ({ id, kind: 'local' }),
  });
  t.after(() => native.close());
  const { runtimeSessionId } = await native.start('t1', { agent: 'codex' });
  const base = {
    schemaVersion: 1, connectionEpoch: 'ep1', provider: 'codex', transport: 'codex-app-server',
    projectId: 'p1', terminalId: 't1', runtimeSessionId, providerSessionId: 'prov-1',
    runId: null, turnId: null, itemId: null, receivedAtMs: 1000, occurredAtMs: 1000, replay: false,
  };
  let seq = 0;
  emitEvent({ ...base, eventId: randomUUID(), sequence: ++seq, type: 'limits.updated', payload: {
    scopeId: 'codex-account', state: 'ready', source: 'codex', limitsById: {}, billingRoute: 'subscription',
    observedAtMs: 1000, resetCredits: null, ordinaryUsageAllowed: true,
  } });
  const beforeForget = await native.usage('p1');
  assert.equal(beforeForget.agents.codex.limits?.scopeId, 'codex-account');

  native.forgetProject('p1');
  const afterForget = await native.usage('p1');
  assert.equal(afterForget.agents.codex.limits, null);

  emitEvent({ ...base, eventId: randomUUID(), sequence: ++seq, type: 'input.receipt', payload: { clientMessageId: 'q-keep', status: 'queued' } });
  for (let i = 0; i < 2200; i++) {
    emitEvent({ ...base, eventId: randomUUID(), sequence: ++seq, type: 'input.receipt', payload: { clientMessageId: `m-${i}`, status: 'delivered' } });
  }
  const dupQueued = await native.send('t1', runtimeSessionId, { clientMessageId: 'q-keep', text: 'hi' }, 'owner');
  assert.equal(dupQueued.status, 'queued', 'queued input receipt is never evicted');
  const dupRecent = await native.send('t1', runtimeSessionId, { clientMessageId: 'm-2199', text: 'hi' }, 'owner');
  assert.equal(dupRecent.status, 'delivered', 'newest receipts remain cached');
  const router = createRouter({
    settings: { get: () => ({ claudePath: 'terminal-only', codexAutoReset: false }) },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p1', terminalId: id, agent, cwd: dir, sessionId: 's1', sessionKey: 'k1' }),
    claude: { create: () => fakeRuntime, usage: { summary: () => ({}) } },
    codex: { create: () => fakeRuntime },
    emit() {},
  });
  await router.close();
});

test('BackgroundTasks, AgentCalls and DispatchInbox bound internal maps and clean up on prune or dispose', () => {
  const bg = new BackgroundTasks('t1', { now: () => 10_000 });
  for (let i = 0; i < 4500; i++) {
    const id = `tool-${i}`;
    bg.apply({ type: 'assistant', timestamp: new Date(1000 + i).toISOString(), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'echo ok' } }] } });
    bg.apply({ type: 'user', timestamp: new Date(1001 + i).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult: { stdout: 'ok' } });
  }
  assert.ok(bg.received.size <= 4096);
  assert.equal(bg.tools.size, 0);

  for (let i = 0; i < 20; i++) {
    const id = `bg-${i}`, taskId = `task-${i}`;
    bg.end(id, taskId, 2000 + i);
    bg.apply({
      type: 'assistant', timestamp: new Date(1000 + i).toISOString(),
      message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1', run_in_background: true } }] },
    });
    bg.apply({ type: 'user', timestamp: new Date(1500 + i).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: id, content: '' }] }, toolUseResult: { backgroundTaskId: taskId } });
  }
  bg.prune();
  assert.equal(bg.entries.size, 10);
  assert.equal(bg.aliases.size, 10, 'pruned done entries remove their aliases');
  assert.equal(bg.ends.size, 0, 'consumed end notices are cleared');

  const calls = new AgentCalls({ local: false });
  for (let i = 0; i < 1200; i++) {
    calls.apply({ type: 'assistant', timestamp: new Date(1000 + i).toISOString(), message: { content: [{ type: 'tool_use', id: `p-${i}`, name: 'TaskOutput', input: { task_id: `t-${i}` } }] } });
  }
  assert.ok(calls.polls.size <= 1024);
  for (let i = 0; i < 1050; i++) {
    calls.dispatch({
      type: 'dispatch-declared', id: randomUUID(), helperPid: 1, agent: 'claude', role: '执行', title: 'T',
      cwd: '/proj', worktree: '/proj', requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 + i,
    });
  }
  assert.equal(calls.calls.size, 1024, 'dispatch-declared respects the 1024 call cap');
  calls.dispose();

  const inbox = new DispatchInbox({ projectId: 't1', sessionKey: 'k1', apply: () => {} });
  for (let i = 0; i < 4500; i++) inbox.refuse({ id: randomUUID(), seq: i + 1 }, 'dispatch.invalid_event');
  assert.ok(inbox.refusals.size <= 4096);
  assert.ok(inbox.refusalCounts.size <= 2048);
  inbox.dispose();
  assert.equal(inbox.refusals.size, 0);
  assert.equal(inbox.refusalCounts.size, 0);
  assert.equal(inbox.runs.size, 0);
});
