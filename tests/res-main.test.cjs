'use strict';
// Counting tests for main-process resource scaling across 1, 4 and 8 sessions:
// per-event O(1) work, shared timers, zero-role local turn disk cost, workspace delta broadcasts,
// preload O(1) terminal fan-out, and full closed-session reclamation.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createModeChanges } = require('../electron/features/native-session/mode-change.cjs');
const { createRoleBatches } = require('../electron/features/native-session/role-batches.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createStateBroadcaster } = require('../electron/app/public-state.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomPending } = require('../electron/app/room-pending.cjs');
const { bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

const USAGE_TICK = {
  input: 100, cachedInput: 0, cacheWrite: 0, output: 40, reasoning: 0,
  contextWindow: 200000, contextTokens: 140, costUsdMicros: null, costEstimated: false,
  round: { input: 100, cachedInput: 0, cacheWrite: 0, output: 40, reasoning: 0 },
};

function makePreloadBridge(getState = () => ({ ok: true, value: null })) {
  const listeners = new Map();
  let api, stateInvokes = 0;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: {
      on: (ch, fn) => listeners.set(ch, [...(listeners.get(ch) || []), fn]),
      removeListener: (ch, fn) => {
        const left = (listeners.get(ch) || []).filter(each => each !== fn);
        if (left.length) listeners.set(ch, left); else listeners.delete(ch);
      },
      invoke: async ch => {
        if (ch === 'workspace:state') { stateInvokes++; return getState(); }
        return { ok: true, value: null };
      },
    },
  });
  const emit = (ch, ...args) => { for (const fn of [...(listeners.get(ch) || [])]) fn({}, ...args); return true; };
  return { api, listeners, emit, stateInvokes: () => stateInvokes };
}

function makeWorkspace(count, unread0 = 0, extra = {}) {
  const image = 'data:image/png;base64,' + 'A'.repeat(24000);
  const avatar = 'data:image/webp;base64,' + 'B'.repeat(20000);
  const projects = Array.from({ length: count }, (_, i) => ({
    id: `p-${i}`, name: `Project ${i}`, path: `/repo/${i}`, unread: i === 0 ? unread0 : 0,
    lastCompletedAt: null, awaitingDecision: null, kind: 'local', ssh: null,
    image, imageMode: 'custom', branch: 'main',
    terminals: [{
      id: `p-${i}`, title: '终端 1', shell: 'powershell', sessionId: null, status: 'codex',
      cliActive: true, agent: 'claude', savedConversation: false, agentStarting: false,
      nativeMode: 'conductor', nativeRuntimeSessionId: `rt-${i}`, nativePathReason: null,
      switchState: null, agentSettings: { model: 'sonnet' },
      agentUsage: { output: i === 0 ? unread0 * 10 : 0 }, codexActivity: 'working',
      needsInput: null, awaitingDecision: null, shellReady: true, codexAvailable: true,
      mainTurn: null, lastCompletedAt: null, error: null, action: null, task: '', taskTitle: '', prompts: [],
    }],
    sessionId: null, status: 'codex', cliActive: true, codexActivity: 'working',
    agent: 'claude', shellReady: true, codexAvailable: true, error: null, action: null,
  }));
  return {
    projects, settings: { language: 'en', userAvatar: avatar, guideVersion: '1.7.2' },
    uiZoom: 100, warning: null, platform: 'win32', nativeTitlebar: false,
    localShell: null, autoHideTitlebar: false, version: '1.7.2', guide: false,
    rolePermissionsNotice: null, ...extra,
  };
}

async function createRouterCluster(t, count) {
  let factsCalls = 0, statusCalls = 0;
  const runtimes = new Map(), emitted = [];
  const claude = {
    facts() { factsCalls++; return []; },
    usage: { summary: () => ({}) },
    onAvailabilityChange: () => () => {},
    create(spec, emit) {
      let state = 'idle';
      const stream = createEventStream(spec, emit, () => 1000);
      const rt = {
        async start() {
          stream.provider(`thread-${spec.terminalId}`);
          stream.publish('session.state', { state: 'idle', reason: null });
          return { providerSessionId: `thread-${spec.terminalId}` };
        },
        status() { statusCalls++; return { state, requests: [] }; },
        snapshot() { statusCalls++; return { ...stream.snapshot(), state, requests: [] }; },
        async send({ clientMessageId }) { return { clientMessageId, status: 'consumed' }; },
        async close() { state = 'stopped'; },
        stream,
      };
      runtimes.set(spec.terminalId, rt);
      return rt;
    },
  };
  const router = createRouter({
    claude, codex: {}, settings: { get: () => ({}) }, now: () => 1000,
    emit: event => emitted.push(event),
    resolveSpec: (id, agent) => ({
      owner: 'gui', kind: 'local', projectId: id, terminalId: id, agent,
      cwd: `/repo/${id}`, sessionId: `s-${id}`, sessionKey: `k-${id}`,
    }),
  });
  t.after(() => router.close());
  for (let i = 0; i < count; i++) await router.start(`p-${i}`, { agent: 'claude' });
  factsCalls = 0; statusCalls = 0; emitted.length = 0;
  return { router, runtimes, emitted, counts: () => ({ factsCalls, statusCalls }) };
}

test('usage.updated does zero O(N) reconcile scans and streaming sessions share one delta timer across 1, 4 and 8 panes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const origSetTimeout = globalThis.setTimeout;
  for (const count of [1, 4, 8]) {
    const cluster = await createRouterCluster(t, count);
    // 1 session emits 10 usage ticks while N-1 others sit open: zero facts/status scans.
    const rt0 = cluster.runtimes.get('p-0');
    for (let k = 0; k < 10; k++) rt0.stream.publish('usage.updated', USAGE_TICK);
    await Promise.resolve();
    assert.deepEqual(cluster.counts(), { factsCalls: 0, statusCalls: 0 }, `N=${count}: usage.updated skips reconcile`);

    // All N sessions stream deltas concurrently inside one 20ms window: exactly 1 shared coalesce timer.
    let timersCreated = 0;
    const wrapped = (...args) => { timersCreated++; return origSetTimeout(...args); };
    globalThis.setTimeout = wrapped;
    try {
      for (let i = 0; i < count; i++) {
        cluster.runtimes.get(`p-${i}`).stream.publish('item.delta', { channel: 'text', text: `hi-${i}` }, { itemId: 'm1' });
      }
      assert.equal(timersCreated, 1, `N=${count}: shared delta coalescer creates 1 timer`);
      t.mock.timers.tick(20);
      assert.equal(cluster.emitted.filter(e => e.type === 'item.delta').length, count, `N=${count}: all deltas delivered`);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
    await cluster.router.close();
  }
});

test('mode-change and role-batches share one active interval across 1, 4 and 8 waiting sessions and stop when idle', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const origSetInterval = globalThis.setInterval, origClearInterval = globalThis.clearInterval;
  let activeIntervals = 0;
  globalThis.setInterval = (...args) => { activeIntervals++; return origSetInterval(...args); };
  globalThis.clearInterval = h => { activeIntervals = Math.max(0, activeIntervals - 1); return origClearInterval(h); };
  t.after(() => { globalThis.setInterval = origSetInterval; globalThis.clearInterval = origClearInterval; });

  for (const count of [1, 4, 8]) {
    const modeChanges = createModeChanges({
      live: () => true, switchPhase: () => 'stable', stopTurn: async () => {}, publish() {}, pollMs: 1000,
    });
    const records = Array.from({ length: count }, () => ({
      turnActive: true,
      runtime: { activity: () => ({ known: true, count: 1 }), applyMode: async () => {} },
    }));
    for (const rec of records) void modeChanges.apply(rec);
    assert.equal(activeIntervals, 1, `N=${count}: mode-change uses 1 shared interval`);
    modeChanges.close();
    assert.equal(activeIntervals, 0, `N=${count}: mode-change clears interval on close`);

    let everyCreated = 0, everyActive = 0;
    const roleBatches = createRoleBatches({
      readBatch: async (_b, id) => ({ id: `b-${id}`, members: [{ id, cwd: '/w' }, { id: `${id}-2`, cwd: '/w' }] }),
      told: () => false, bootstrapOf: () => 'boot', now: () => 1000, readReceipt: async () => null,
      every: () => { everyCreated++; everyActive++; return () => { everyActive--; }; },
    }, () => {});
    for (let i = 0; i < count; i++) {
      await roleBatches.hold({ terminalId: `p-${i}`, bootstrapFile: 'boot' }, { project: { id: `p-${i}`, kind: 'local' }, event: { id: `r-${i}`, reason: 'exit' } });
    }
    assert.deepEqual([everyCreated, everyActive], [1, 1], `N=${count}: role-batches shares 1 timer across same cadence`);
    for (let i = 0; i < count; i++) roleBatches.discard(`p-${i}`);
    assert.equal(everyActive, 0, `N=${count}: role-batches stops timer once all panes discard`);
  }
});

test('local turns with zero roles do zero lock writes, zero risk-checks writes and zero readdirSync calls', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-disk-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, 'runtime-res1');
  const projectDir = fs.mkdtempSync(path.join(root, 'proj-'));
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const bootstrapFile = path.join(runtimeDir, 'p0.json');
  const sessionKey = randomUUID();
  fs.writeFileSync(bootstrapFile, JSON.stringify({
    format: 'agentrix.bootstrap', version: 1, projectId: 'p0', projectPath: projectDir, sessionKey, pipeName: 'fix',
  }), { mode: 0o600 });
  const channel = bindRoleConversation(bootstrapFile, 'claude', 'thread-1');

  const project = { id: 'p0', kind: 'local', path: projectDir };
  const s = {
    terminalId: 'p0', projectId: 'p0', agent: 'claude', sessionKey, bootstrapFile,
    roleDeliveryId: channel.id, nativeStructured: true, cliActive: true,
    nativeSpec: { owner: 'gui', kind: 'local', projectId: 'p0', terminalId: 'p0', agent: 'claude', cwd: projectDir, sessionKey, bootstrapFile },
  };
  const deps = {
    directory: root, sessions: new Map([['p0', s]]), nativeSpecs: new Map([['p0', s.nativeSpec]]), adapterOf,
    store: { findTerminal: id => id === 'p0' ? { project, record: project } : null, setRestore() {} },
    routing: { seatsInfo: () => ({ conductor: true, fresh: ['inspect'], roles: [] }) },
    randomUUID, report: assert.ifError, now: () => 1000,
    hasRoleNotice: () => false, markRoleNotice: () => true, readRoleReceipt: async () => null,
    send() {}, scheduleState() {}, broadcast() {}, structuredEvent() {},
    nativeSessions: { send: async () => ({ status: 'consumed' }), switchState: () => ({ phase: 'stable' }) },
  };
  Object.assign(deps, createNativeHost(deps));
  let stream;
  const claude = {
    facts: () => [], usage: { summary: () => ({}) }, onAvailabilityChange: () => () => {},
    create(spec, emit) {
      stream = createEventStream(spec, emit, () => 1000);
      return {
        async start() { stream.provider('thread-1'); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'thread-1' }; },
        snapshot: () => ({ ...stream.snapshot(), state: 'idle' }),
        async send({ clientMessageId }) { return { clientMessageId, status: 'consumed' }; },
        async close() {},
      };
    },
  };
  const router = createRouter({
    ...deps.nativeRouterOptions(null, {}, {}, {}), claude, settings: { get: () => ({}) }, now: () => 1000,
    resolveSpec: () => ({ ...s.nativeSpec }),
  });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('p0', { agent: 'claude' });
  s.nativeRuntimeSessionId = runtimeSessionId;

  let lockOps = 0, riskWrites = 0, readdirs = 0;
  const origWrite = fs.writeFileSync, origMkdir = fs.mkdirSync, origReaddir = fs.readdirSync;
  t.mock.method(fs, 'mkdirSync', function (p, ...rest) { if (String(p).includes('.lock')) lockOps++; return origMkdir.call(this, p, ...rest); });
  t.mock.method(fs, 'writeFileSync', function (p, ...rest) { if (String(p).includes('risk-checks')) riskWrites++; return origWrite.call(this, p, ...rest); });
  t.mock.method(fs, 'readdirSync', function (p, ...rest) { readdirs++; return origReaddir.call(this, p, ...rest); });

  const msgId = randomUUID();
  await router.send('p0', runtimeSessionId, { clientMessageId: msgId, text: 'hello' }, 'owner');
  stream.turn('t-1');
  stream.publish('turn.started', { origin: 'user', clientMessageId: msgId });
  deps.roleInputEvent(s, { type: 'turn.started', payload: { origin: 'user', clientMessageId: msgId } });
  stream.publish('turn.completed', { status: 'completed', error: null });
  await deps.leadTurnEnded({ ...s.nativeSpec, runtimeSessionId }, 't-1');
  await deps.resumeRoleBatches(s, project);
  assert.deepEqual({ lockOps, riskWrites, readdirs }, { lockOps: 0, riskWrites: 0, readdirs: 0 });
  assert.equal(fs.existsSync(path.join(channel.root, 'risk-checks.json')), false);
});

test('workspace delta broadcasts keep IPC bytes O(1) across 1, 4 and 8 projects and reconstruct identical state in preload', async t => {
  const bytesByN = [];
  for (const count of [1, 4, 8]) {
    let current = makeWorkspace(count, 0);
    const received = [], rawBytes = [];
    const bridge = makePreloadBridge(() => ({ ok: true, value: current }));
    const unsub = bridge.api.onState(state => received.push(state));
    const broadcaster = createStateBroadcaster({
      delta: true, coalesceMs: 0, scheduleDelayMs: 0,
      publicState: () => current,
      send: (ch, payload, ...rest) => {
        rawBytes.push(Buffer.byteLength(JSON.stringify(payload)));
        return bridge.emit(ch, payload, ...rest);
      },
    });
    t.after(() => { unsub(); broadcaster.dispose(); });

    // Initial full snapshot.
    broadcaster.flush();
    assert.deepEqual(received.at(-1), current, `N=${count}: initial snapshot matches`);

    // Single project usage/unread change must send O(1) patch without project images or user avatar.
    const origStringify = JSON.stringify;
    let stringifyCalls = 0;
    const mockStr = t.mock.method(JSON, 'stringify', (...args) => { stringifyCalls++; return origStringify(...args); });
    current = makeWorkspace(count, 3);
    broadcaster.flush();
    assert.equal(stringifyCalls, 1, `N=${count}: only test byte measurement calls JSON.stringify`);
    mockStr.mock.restore();
    assert.deepEqual(received.at(-1), current, `N=${count}: delta patch reconstructs exact state`);
    bytesByN.push(rawBytes.at(-1));
    assert.ok(rawBytes.at(-1) < 1024, `N=${count}: patch stayed small (${rawBytes.at(-1)} B)`);
  }
  assert.equal(bytesByN[0], bytesByN[1], 'patch bytes for N=1 and N=4 are identical');
  assert.equal(bytesByN[1], bytesByN[2], 'patch bytes for N=4 and N=8 are identical');

  // Verify structural mutations: delete field, reorder/add/remove projects & terminals, full-object passthrough, and resync on gap.
  let state = makeWorkspace(2, 0);
  const received = [];
  const bridge = makePreloadBridge(() => ({ ok: true, value: state }));
  const unsub = bridge.api.onState(next => received.push(next));
  const broadcaster = createStateBroadcaster({
    delta: true, coalesceMs: 0, scheduleDelayMs: 0,
    publicState: () => state,
    send: (ch, payload, ...rest) => bridge.emit(ch, payload, ...rest),
  });
  t.after(() => { unsub(); broadcaster.dispose(); });
  broadcaster.flush();

  state = makeWorkspace(2, 1, { warning: 'low disk' });
  delete state.projects[0].image;
  state.projects[0].terminals.push({ ...state.projects[0].terminals[0], id: 'p-0-split', title: '终端 2' });
  state.projects.reverse();
  broadcaster.flush();
  assert.deepEqual(received.at(-1), state, 'reordered projects, added split terminal and deleted image field match');

  // Non-patch full workspace passthrough (as used by ui-acceptance / screenshot fixtures) works transparently.
  const injected = makeWorkspace(1, 9);
  bridge.emit('workspace:changed', injected);
  assert.deepEqual(received.at(-1), injected);

  // Gap in patch base sequence triggers workspace:state resync without corrupting cached state.
  state = makeWorkspace(3, 5);
  bridge.emit('workspace:changed', { __workspacePatch: 1, base: 999, seq: 1000, fields: { uiZoom: 125 } }, 1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(bridge.stateInvokes(), 1, 'mismatched base invokes workspace:state resync');
  assert.deepEqual(received.at(-1), state, 'resync delivers authoritative full workspace');

  unsub();
  assert.equal(bridge.listeners.has('workspace:changed'), false, 'last unsubscribe removes IPC listener');
});

test('preload terminal:data dispatches in O(1) without scanning other panes and preserves mixed subscription order', () => {
  for (const count of [1, 4, 8]) {
    const bridge = makePreloadBridge();
    let checks = 0, delivered = 0;
    const unsubs = [];
    for (let i = 0; i < count; i++) {
      const only = { sessionId: `s-${i}` };
      Object.defineProperty(only, 'id', { enumerable: true, get() { checks++; return `p-${i}`; } });
      unsubs.push(bridge.api.onTerminalData(() => { delivered++; }, only));
    }
    checks = 0;
    for (let k = 0; k < 50; k++) bridge.emit('terminal:data', { id: 'p-0', sessionId: 's-0', data: 'x' });
    assert.deepEqual([delivered, checks], [50, 0], `N=${count}: targeted packets do not scan other panes`);
    for (const u of unsubs) u();
    assert.equal(bridge.listeners.size, 0, `N=${count}: unsubscribing all clears IPC listener`);
  }

  // Subscription order holds when wildcard and targeted listeners are interleaved.
  const bridge = makePreloadBridge(), order = [];
  const u1 = bridge.api.onTerminalData(() => order.push('target-1'), { id: 'p-0', sessionId: 's-0' });
  const u2 = bridge.api.onTerminalData(() => order.push('wild-2'));
  const u3 = bridge.api.onTerminalData(() => order.push('target-3'), { id: 'p-0', sessionId: 's-0' });
  bridge.emit('terminal:data', { id: 'p-0', sessionId: 's-0', data: 'ok' });
  assert.deepEqual(order, ['target-1', 'wild-2', 'target-3']);
  u1(); u2(); u3();
});

test('host settleRoleInput skips settled history on item.delta and closing sessions releases retained records and listeners', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-res-close-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'p0', kind: 'local', path: root, terminals: [] };
  const s = {
    terminalId: 'p0', projectId: 'p0', agent: 'claude', sessionKey: randomUUID(),
    nativeStructured: true, nativeRuntimeSessionId: 'rt-0',
    nativeSpec: { owner: 'gui', kind: 'local', projectId: 'p0', terminalId: 'p0', agent: 'claude', cwd: root, sessionKey: 'k0' },
  };
  const sessions = new Map([['p0', s]]);
  const deps = {
    directory: root, sessions, nativeSpecs: new Map([['p0', s.nativeSpec]]),
    store: { findTerminal: id => id === 'p0' ? { project, record: project } : null, setRestore() {} },
    routing: { seatsInfo: () => ({ conductor: true, roles: [] }), sessionSnapshot: () => ({ roles: [] }), endSession() {} },
    randomUUID, report: assert.ifError, now: () => 1000,
    hasRoleNotice: () => false, markRoleNotice: () => true,
    nativeSessions: { send: async () => ({ status: 'consumed' }), switchState: () => ({ phase: 'stable' }) },
  };
  Object.assign(deps, createNativeHost(deps));

  // Populate 200 settled system inputs, then verify live item.delta does not trip or stall while active one still fires.
  for (let i = 0; i < 200; i++) deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: `old-${i}`, status: 'consumed' } });
  let sendCount = 0;
  deps.nativeSessions.send = async () => ({ status: ++sendCount === 1 ? 'queued' : 'consumed' });
  const runId = randomUUID();
  await deps.roleEnded(s, project, { type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0 });
  deps.roleInputEvent(s, { type: 'turn.started', turnId: 'turn-role', transport: 'agy-acp', payload: { clientMessageId: runId } });
  deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: runId, status: 'delivered' } });
  deps.roleInputEvent(s, { type: 'item.delta', turnId: 'turn-role', replay: false, payload: { channel: 'text', text: 'Ack' } });
  deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: runId, status: 'consumed' } });
  assert.equal(deps.isRoleInput(s, runId), true);

  // Closing/forgetting cleans up room pending, room host, router and host without leaks or errors.
  const memory = { openProjectMemory: async () => ({ available: true, rows: [], entries: [], runs: [] }) };
  const rooms = createRoomHistory({ userData: root, memory, findTerminal: deps.store.findTerminal, getSession: id => sessions.get(id), report: assert.ifError, publish() {} });
  const roomHost = createRoomHost({
    history: rooms, memory,
    routing: () => ({ seatsInfo: () => ({ lead: 'orchestrator', conductor: true, roles: [{ id: 'orchestrator', enabled: true }], effective: {} }) }),
    send() {}, report: assert.ifError, translate: x => x,
  });
  let scopeCalls = 0;
  const pending = createRoomPending({ directory: null, scope: async () => { scopeCalls++; return {}; }, retry: async () => {}, publish: async () => {}, validate() {} });
  await pending.refreshRoom('p0', 'p0');
  await pending.forgetTerminal('p0');
  assert.equal(scopeCalls, 0, 'empty room-pending refresh/forget skips scanning');
  pending.dispose();

  const cluster = await createRouterCluster(t, 4);
  for (let i = 0; i < 4; i++) {
    await cluster.router.forget(`p-${i}`);
    deps.discardRoleEnds(`p-${i}`);
    await roomHost.forgetTerminal(`p-${i}`);
    rooms.forgetTerminal(`p-${i}`);
  }
  await roomHost.dispose();
  await rooms.flush();
  for (let i = 0; i < 4; i++) assert.equal(cluster.router.has(`p-${i}`), false);
});

test('main.cjs wires delta workspace broadcasts, workspace:state reset and per-session SSH refresh gating', () => {
  const tree = syntax('electron/main.cjs');
  const [bcCall] = nodes(tree, n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'createStateBroadcaster');
  const props = Object.fromEntries(bcCall.arguments[0].properties.map(p => [p.name.text, p.getText(tree)]));
  assert.match(props.delta, /\btrue\b/, 'main enables delta mode on stateBroadcaster');
  const resets = nodes(tree, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
    && n.expression.expression.getText(tree) === 'stateBroadcaster' && n.expression.name.text === 'reset');
  assert.ok(resets.length >= 3, 'resets broadcaster on renderer reset, did-finish-load and workspace:state');
  const [checkLead] = nodes(tree, n => ts.isFunctionDeclaration(n) && n.name?.text === 'checkLeadPresence');
  assert.match(checkLead.getText(tree), /previous\?\.get\(id\)/, 'checkLeadPresence gates refreshRoom on per-session state transitions');
  const guarded = nodes(tree, n => ts.isTryStatement(n) && n.tryBlock.getText(tree).includes('.startRoleSweep({ app, sessions,'));
  assert.equal(guarded.length, 1, 'main starts the role folder clean-up once, and its failure cannot stop the start');
});
