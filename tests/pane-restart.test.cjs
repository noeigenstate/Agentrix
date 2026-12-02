const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { createTerminalLifecycle, launchAfterPrompt } = require('../electron/app/terminal-lifecycle.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { settleNativeStart } = require('../electron/features/native-session/host.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { launchCommand } = require('../electron/features/agents/launch.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { ConversationLog } = require('../electron/conversation.cjs');

const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);

function createFakeProvider(agent, { onStart, onClose, failNext } = {}) {
  const created = [];
  let nextFailure = failNext || null;
  const provider = {
    facts: () => [],
    usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }), status: () => ({ saved: true }) },
    failWith(error) { nextFailure = error; },
    created,
    create(spec, emit) {
      let state = 'starting', closed = false;
      const stream = createEventStream(spec, event => emit(event), () => 100);
      const open = async mode => {
        const entry = { mode, agent, spec, closed: false };
        created.push(entry);
        stream.provider(spec.providerSessionId || null);
        stream.publish('session.state', { state: 'starting', reason: null });
        if (nextFailure) {
          const error = nextFailure;
          nextFailure = null;
          throw error;
        }
        if (onStart) await onStart(entry, stream);
        const id = spec.providerSessionId || randomUUID();
        entry.openedSessionId = id;
        stream.provider(id);
        // Replay a finished historical turn to prove replay never triggers completion notifications.
        if (mode === 'resume') {
          stream.turn('hist-turn-1');
          stream.publish('turn.started', { origin: 'user', clientMessageId: null }, { replay: true });
          stream.publish('turn.completed', { status: 'completed' }, { replay: true });
          stream.turn(null);
        }
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: id };
      };
      const runtime = {
        start: () => open('start'),
        resume: () => open('resume'),
        snapshot: () => ({ ...stream.snapshot(), state }),
        async close() {
          if (closed) return;
          if (onClose) await onClose({ agent, spec, runtime });
          closed = true;
          state = 'stopped';
        },
        send: async () => ({ status: 'delivered' }),
        interrupt: async () => {},
        answer: async () => ({}),
      };
      return runtime;
    },
  };
  return provider;
}

function createHarness(t, { claudePath = 'api-only', onStart, onClose, providers = {}, spec: specPatch = spec => spec, legacyRestoreAgent,
  confirm = async () => true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-pane-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(projectDir);
  const store = new WorkspaceStore(path.join(root, 'workspace.json'));
  const project = store.add(projectDir).project;
  const sessions = new Map(), nativeSpecs = new Map(), restorePlans = new Map(), launchPlans = new Map(), startupErrors = new Map();
  const startedTerminals = [], broadcasts = [], notifications = [];
  const claude = createFakeProvider('claude', { onStart, onClose });
  const codex = createFakeProvider('codex', { onStart, onClose });
  const agy = createFakeProvider('agy', { onStart, onClose });

  const host = {
    store, sessions, nativeSpecs, restorePlans, launchPlans, startupErrors, legacyRestoreAgent,
    adapterOf, launchCommand, t: translate, report() {},
    findProject: id => {
      const found = store.findTerminal(id);
      if (!found) throw new Error('项目不存在。');
      return found.project;
    },
    broadcast() { broadcasts.push(publicState()); },
    scheduleState() {},
    send() {},
    readingHistory: { close() {}, summary: () => null },
    PromptQueue, CompletionWork, ActionLog, ConversationLog,
    createNativeUsage: () => ({ apply() {}, snapshot: () => null }),
    bindDispatchInbox() {},
    disposeDispatchInbox() {},
    endSkillSession() {},
    stopUsageAccount() {},
    routing: { endSession() {} },
    dashboard: { run() {} },
    AgentCalls: { forTerminal: () => null },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    confirmTerminalClose: (...args) => confirm(...args),
    window: null,
    app: { getVersion: () => '1.6.10', once() {} },
    getBranch: () => 'main',
    localShell: () => ({ kind: 'powershell', zsh: false }),
    dispatchedOnly: () => null,
    applyActivity: (_project, _s, snapshot) => {
      if (snapshot.state === 'complete') notifications.push(snapshot);
    },
    registerTerminalIpc,
    fs,
    handoffFile: id => path.join(root, `${id}-handoff.md`),
    removeBootstrap() {},
    followClaudeSession: async () => {},
  };

  const { publicState } = createPublicState(host);
  const shellEvents = createShellEvents(host);
  host.structuredEvent = shellEvents.structuredEvent;

  const router = createRouter({
    claude, codex, agy, ...providers,
    settings:{ get: () => ({ claudePath, codexView: 'native', monthlyBudgetUsd: null }) },
    resolveSpec(id, agent, resume, validateOnly, launch) {
      const found = store.findTerminal(id);
      if (!found) throw new Error('项目不存在。');
      if (validateOnly) return;
      const saved = found.record.restore;
      const savedThread = resume && (saved?.agent || legacyRestoreAgent || 'codex') === agent ? saved?.threadId || null : null;
      const providerSessionId = launch?.providerSessionId || savedThread || null;
      const spec = {
        owner: 'gui', kind: found.project.kind, projectId: found.project.id, terminalId: id,
        agent, cwd: launch?.cwd || saved?.cwd || found.project.path,
        sessionId: randomUUID(), sessionKey: randomUUID(), controlCapability: randomUUID(),
        providerSessionId,
      };
      nativeSpecs.set(id, specPatch(spec));
      return spec;
    },
    saveSession: (id, saved) => store.setRestore(id, {
      terminal: true, codex: true, agent: saved.agent, threadId: saved.providerSessionId,
      nativeTransport: adapterOf(saved.agent).nativePolicy.transport, ...(saved.cwd && { cwd: saved.cwd }),
    }),
    emit() {},
    changed: (id, event) => { if (event) host.structuredEvent(id, event); },
    settleStart: (spec, reason) => settleNativeStart(host, spec, reason),
    terminal: async spec => {
      const history = spec.providerSessionId ? { id: spec.providerSessionId } : null;
      launchPlans.set(spec.terminalId, { agent: spec.agent, command: launchCommand(spec.agent, history), threadId: history?.id || null });
      host.startTerminal(spec.terminalId, true);
    },
  });
  t.after(() => router.close());
  host.nativeSessions = router;

  const lifecycle = createTerminalLifecycle(host);
  host.disposeTerminal = lifecycle.disposeTerminal;
  host.startTerminal = (id, agentStarting = false) => {
    const plan = launchPlans.get(id) ? { ...launchPlans.get(id) } : null;
    const p = host.findProject(id);
    const exitListeners = [];
    const terminal = {
      killed: false,
      writes: [],
      kill() { this.killed = true; },
      resize() {},
      onExit(cb) {
        exitListeners.push(cb);
        return { dispose() { const i = exitListeners.indexOf(cb); if (i >= 0) exitListeners.splice(i, 1); } };
      },
      emitExit(exitCode = 0) { for (const cb of [...exitListeners]) cb({ exitCode }); },
    };
    const session = {
      terminalId: id, projectId: p.id, sessionId: randomUUID(), sessionKey: randomUUID(),
      status: 'shell', ready: false, inputDirty: false, cliActive: false, agentStarting,
      claudeAvailable: true, nativeStructured: false, terminal, shellKind: 'powershell',
      gate: { input(cmd) { terminal.writes.push(cmd); }, afterPrompt(cmd) { terminal.writes.push(cmd); }, dispose() {} },
      promptQueue: new PromptQueue(() => {}), completionWork: new CompletionWork(),
      actions: new ActionLog(() => {}), conversation: new ConversationLog(() => {}),
      error: null,
    };
    sessions.set(id, session);
    startupErrors.delete(id);
    startedTerminals.push({ id, agentStarting, plan, session, terminal });
    host.broadcast();
    return session;
  };
  host.launchAfterPrompt = lifecycle.launchAfterPrompt;

  const handlers = new Map();
  registerAppTerminal(host, { handle: (name, fn) => handlers.set(name, fn), listen() {} });

  return {
    root, store, project, sessions, nativeSpecs, restorePlans, launchPlans, startupErrors,
    claude, codex, agy, router, host, publicState, startedTerminals, broadcasts, notifications, restore: id => lifecycle.restoreTerminal(id),
    restart: id => handlers.get('terminal:restart')(id),
    restartProject: id => handlers.get('terminal:restartProject')(id),
  };
}

test('restarting native Claude, Codex and Antigravity panes waits for old close to finish and reopens the exact same conversation', async t => {
  const order = [];
  const closeGates = new Map();
  const f = createHarness(t, {
    onStart(entry) { order.push(`open:${entry.agent}:${entry.mode}:${entry.spec.providerSessionId || 'fresh'}`); },
    async onClose({ agent, spec }) {
      order.push(`close-start:${agent}:${spec.providerSessionId}`);
      const gate = closeGates.get(agent);
      if (gate) await gate.promise;
      order.push(`close-end:${agent}:${spec.providerSessionId}`);
    },
  });

  const ids = {
    claude: f.project.id,
    codex: f.store.addTerminal(f.project.id),
    agy: f.store.addTerminal(f.project.id),
  };
  const convIds = {
    claude: '11111111-1111-4111-8111-111111111111',
    codex: '22222222-2222-4222-8222-222222222222',
    agy: '33333333-3333-4333-8333-333333333333',
  };

  for (const agent of ['claude', 'codex', 'agy']) {
    f.store.setRestore(ids[agent], { agent, threadId: convIds[agent], cwd: f.project.path });
    await f.router.start(ids[agent], { agent, resume: true });
    assert.equal(f.sessions.get(ids[agent]).nativeStructured, true);
  }
  order.length = 0;

  for (const agent of ['claude', 'codex', 'agy']) {
    const gate = Promise.withResolvers();
    closeGates.set(agent, gate);
    const pending = f.restart(ids[agent]);
    // Flush microtasks until close has begun, then verify reopen has NOT happened yet.
    for (let i = 0; i < 10 && !order.includes(`close-start:${agent}:${convIds[agent]}`); i++) await Promise.resolve();
    assert.ok(order.includes(`close-start:${agent}:${convIds[agent]}`), `${agent}: close must start`);
    assert.ok(!order.some(entry => entry.startsWith(`open:${agent}:`)), `${agent}: must not reopen before old close resolves`);
    gate.resolve();
    assert.equal(await pending, true);
    const openedIndex = order.indexOf(`open:${agent}:resume:${convIds[agent]}`);
    const closedIndex = order.indexOf(`close-end:${agent}:${convIds[agent]}`);
    assert.ok(closedIndex >= 0 && openedIndex > closedIndex, `${agent}: reopen (${openedIndex}) must happen strictly after close finishes (${closedIndex})`);
    assert.equal(f.sessions.get(ids[agent]).nativeStructured, true, `${agent}: remains a native conversation pane, not an empty shell`);
  }

  assert.equal(f.startedTerminals.length, 0, 'none of the native panes turned into a plain terminal');
  assert.deepEqual(f.notifications, [], 'history replay during restart never triggers completion notifications');
  assert.equal(f.project.unread, 0, 'history replay never triggers unread breathing glow');
});

test('restarting a Claude terminal conversation waits for the old PTY to exit and resumes the same conversation id', async t => {
  const f = createHarness(t);
  const convId = '44444444-4444-4444-8444-444444444444';
  const oldSession = f.host.startTerminal(f.project.id, false);
  oldSession.cliActive = true;
  oldSession.status = 'codex';
  oldSession.agent = 'claude';
  oldSession.claudeSessionId = convId;
  oldSession.agentCwd = f.project.path;
  f.startedTerminals.length = 0;

  const pending = f.restart(f.project.id);
  for (let i = 0; i < 10 && !oldSession.terminal.killed; i++) await Promise.resolve();
  assert.equal(oldSession.terminal.killed, true, 'old PTY receives kill');
  assert.equal(f.startedTerminals.length, 0, 'new terminal waits for old PTY exit');

  oldSession.terminal.emitExit(0);
  assert.equal(await pending, true);
  assert.equal(f.startedTerminals.length, 1);
  const next = f.startedTerminals[0];
  assert.equal(next.agentStarting, true);
  assert.equal(next.plan.agent, 'claude');
  assert.equal(next.plan.threadId, convId);
  assert.equal(next.plan.command, `claude --resume ${convId}\r`);

  next.session.ready = true;
  next.session.claudeAvailable = true;
  f.host.launchAfterPrompt(f.project, next.session);
  assert.deepEqual(next.terminal.writes, [`claude --resume ${convId}\r`]);
  assert.equal(f.project.completionArmed, false, 'manual restart never arms completion');
});

test('restarting an owner plain terminal keeps it a plain terminal and never launches an agent', async t => {
  const f = createHarness(t);
  const ownerId = f.store.addTerminal(f.project.id, { ownerShell: true });
  const oldSession = f.host.startTerminal(ownerId, false);
  const origKill = oldSession.terminal.kill.bind(oldSession.terminal);
  oldSession.terminal.kill = () => { origKill(); oldSession.terminal.emitExit(0); };
  f.startedTerminals.length = 0;

  assert.equal(await f.restart(ownerId), true);
  assert.equal(f.startedTerminals.length, 1);
  assert.equal(f.startedTerminals[0].id, ownerId);
  assert.equal(f.startedTerminals[0].agentStarting, false);
  assert.equal(f.startedTerminals[0].plan, null);
  assert.equal(f.sessions.get(ownerId).nativeStructured, false);
  assert.equal(f.claude.created.length + f.codex.created.length + f.agy.created.length, 0);
});

test('restarting the whole project includes Antigravity and preserves pane count and order', async t => {
  const f = createHarness(t);
  const agyId = f.store.addTerminal(f.project.id);
  const ownerId = f.store.addTerminal(f.project.id, { ownerShell: true });
  const unstartedId = f.store.addTerminal(f.project.id);
  const agyConv = '55555555-5555-4555-8555-555555555555';
  const codexConv = '66666666-6666-4666-8666-666666666666';

  f.store.setRestore(f.project.id, { agent: 'codex', threadId: codexConv, cwd: f.project.path });
  await f.router.start(f.project.id, { agent: 'codex', resume: true });
  f.store.setRestore(agyId, { agent: 'agy', threadId: agyConv, cwd: f.project.path });
  await f.router.start(agyId, { agent: 'agy', resume: true });
  const ownerSession = f.host.startTerminal(ownerId, false);
  ownerSession.terminal.kill = () => ownerSession.terminal.emitExit(0);
  f.startedTerminals.length = 0;

  const beforeOrder = f.publicState().projects[0].terminals.map(item => item.id);
  assert.equal(await f.restartProject(agyId), true);
  const afterOrder = f.publicState().projects[0].terminals.map(item => item.id);

  assert.deepEqual(afterOrder, beforeOrder, 'pane count and order stay unchanged');
  assert.equal(f.agy.created.at(-1).mode, 'resume');
  assert.equal(f.agy.created.at(-1).spec.providerSessionId, agyConv);
  assert.equal(f.codex.created.at(-1).mode, 'resume');
  assert.equal(f.codex.created.at(-1).spec.providerSessionId, codexConv);
  assert.deepEqual(f.startedTerminals.map(item => item.id), [ownerId]);
  assert.equal(f.sessions.has(unstartedId), false, 'unstarted pane stays unstarted');
});

test('failed native restart leaves no session in main or router and exposes a single-sentence error on the pane', async t => {
  const f = createHarness(t);
  const agyConv = '77777777-7777-4777-8777-777777777777';
  f.store.setRestore(f.project.id, { agent: 'agy', threadId: agyConv, cwd: f.project.path });
  await f.router.start(f.project.id, { agent: 'agy', resume: true });

  f.agy.failWith(Object.assign(new Error('missing'), { code: 'agy_cli_required' }));
  assert.equal(await f.restart(f.project.id), true);

  assert.equal(f.sessions.has(f.project.id), false, 'no leftover host session');
  assert.equal(f.nativeSpecs.has(f.project.id), false, 'no leftover native spec');
  assert.equal(f.router.has(f.project.id), false, 'no failed native session left in router');
  assert.equal(f.router.snapshot(f.project.id), null, 'router snapshot is null');
  assert.equal(f.startedTerminals.length, 0, 'no empty terminal opened on failure');
  const pane = f.publicState().projects[0].terminals[0];
  assert.equal(pane.status, 'stopped');
  assert.equal(pane.sessionId, null);
  assert.equal(pane.nativeMode, null);
  assert.equal(pane.error, '未找到 Google Antigravity CLI（agy）。');
  assert.equal(f.agy.created.length, 2, 'no automatic retry after failure');
});

// After the app closed unexpectedly, reopening a pane whose CLI does not answer in time once left the failed session on it: the code
// rpc_timeout in red, a shut message box and only a separate button. Each native CLI now gets the pane back as the conversation, ready to type.
test('a pane whose resume times out at startup comes back without a session, with one sentence and no code, and is tried once', async t => {
  const f = createHarness(t, { legacyRestoreAgent: 'codex' });
  const ids = { agy: f.project.id, codex: f.store.addTerminal(f.project.id), claude: f.store.addTerminal(f.project.id) };
  const words = { agy: '无法续接 Google Antigravity CLI（agy）会话，请重试或开始新的对话。' };
  for (const [agent, id] of Object.entries(ids)) {
    f.store.setRestore(id, { agent, threadId: '88888888-8888-4888-8888-888888888888', cwd: f.project.path, nativeTransport: adapterOf(agent).nativePolicy.transport });
    f[agent].failWith(Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout' }));
    assert.equal(await f.restore(id), undefined);
    assert.equal(f.sessions.has(id), false, `${agent}: no failed session holds the pane`);
    assert.equal(f.router.snapshot(id), null, `${agent}: the router keeps nothing`);
    const pane = f.publicState().projects[0].terminals.find(item => item.id === id);
    assert.equal(pane.nativeRuntimeSessionId, null, `${agent}: the window shows the conversation and its message box`);
    assert.doesNotMatch(pane.error, /rpc_timeout/, `${agent}: no code`);
    if (words[agent]) assert.equal(pane.error, words[agent]);
    assert.equal(f[agent].created.length, 1, `${agent}: no second attempt`);
  }
  assert.equal(f.startedTerminals.length, 0);
  assert.deepEqual(f.notifications, []);
  f.store.setRestore(ids.agy, { threadId: '99999999-9999-4999-8999-999999999999' });
  await f.router.start(ids.agy, { agent: 'agy', resume: true });
  assert.equal(f.publicState().projects[0].terminals.find(item => item.id === ids.agy).error, null, 'a start that works clears the sentence');
});

test('failed terminal-mode agent restart (missing CLI at prompt) leaves no empty terminal and reports the startup error', async t => {
  const f = createHarness(t);
  const convId = '88888888-8888-4888-8888-888888888888';
  const oldSession = f.host.startTerminal(f.project.id, false);
  oldSession.cliActive = true;
  oldSession.status = 'codex';
  oldSession.agent = 'claude';
  oldSession.claudeSessionId = convId;
  oldSession.terminal.kill = () => oldSession.terminal.emitExit(0);
  f.startedTerminals.length = 0;

  assert.equal(await f.restart(f.project.id), true);
  assert.equal(f.startedTerminals.length, 1);
  const next = f.startedTerminals[0];
  next.session.ready = true;
  next.session.claudeAvailable = false;
  f.host.launchAfterPrompt(f.project, next.session);

  assert.equal(f.sessions.has(f.project.id), false, 'empty shell was disposed on restart failure');
  assert.equal(next.terminal.killed, true);
  const pane = f.publicState().projects[0].terminals[0];
  assert.equal(pane.status, 'stopped');
  assert.equal(pane.sessionId, null);
  assert.equal(pane.error, '没有找到 Claude Code，请在设置 › 编码助手中安装。');
});

test('terminal-mode restart falls back after the exit timeout when the old PTY hangs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = createHarness(t);
  const convId = '99999999-9999-4999-8999-999999999999';
  const oldSession = f.host.startTerminal(f.project.id, false);
  oldSession.cliActive = true;
  oldSession.status = 'codex';
  oldSession.agent = 'claude';
  oldSession.claudeSessionId = convId;
  let forgetDone = false;
  const origForget = f.router.forget.bind(f.router);
  f.host.nativeSessions = { ...f.router, forget: async id => { await origForget(id); forgetDone = true; } };
  f.startedTerminals.length = 0;

  const pending = f.restart(f.project.id);
  for (let i = 0; i < 20 && !forgetDone; i++) await Promise.resolve();
  await Promise.resolve();
  assert.equal(oldSession.terminal.killed, true);
  assert.equal(f.startedTerminals.length, 0, 'still waiting before timeout elapses');

  t.mock.timers.tick(5000);
  assert.equal(await pending, true);
  assert.equal(f.startedTerminals.length, 1);
  assert.equal(f.startedTerminals[0].plan.command, `claude --resume ${convId}\r`);
});

test('failed terminal-mode restart when the CLI drops straight back to the shell prompt cleans up the empty shell', async t => {
  const f = createHarness(t);
  const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const oldSession = f.host.startTerminal(f.project.id, false);
  oldSession.cliActive = true;
  oldSession.status = 'codex';
  oldSession.agent = 'claude';
  oldSession.claudeSessionId = convId;
  oldSession.terminal.kill = () => oldSession.terminal.emitExit(0);
  f.startedTerminals.length = 0;

  assert.equal(await f.restart(f.project.id), true);
  const next = f.startedTerminals[0];
  next.session.ready = true;
  next.session.claudeAvailable = true;
  f.host.launchAfterPrompt(f.project, next.session);
  assert.equal(f.sessions.has(f.project.id), true);

  // Command exits immediately back to shell prompt without ever starting the CLI (no activitySince).
  next.session.ready = true;
  next.session.cliActive = false;
  f.host.launchAfterPrompt(f.project, next.session);

  assert.equal(f.sessions.has(f.project.id), false, 'empty shell is removed after failed CLI start');
  assert.equal(f.publicState().projects[0].terminals[0].error, '没有启动成功。');
});

test('closing a pane while waiting for old native session shutdown does not resurrect it', async t => {
  const gate = Promise.withResolvers(), closeStarted = Promise.withResolvers();
  const f = createHarness(t, { onClose: () => { closeStarted.resolve(); return gate.promise; } });
  const paneId = f.store.addTerminal(f.project.id);
  const convId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  f.store.setRestore(paneId, { agent: 'agy', threadId: convId, cwd: f.project.path });
  await f.router.start(paneId, { agent: 'agy', resume: true });

  const pending = f.restart(paneId);
  await closeStarted.promise;
  f.store.removeTerminal(paneId);
  gate.resolve();
  assert.equal(await pending, true);
  assert.equal(f.sessions.has(paneId), false);
  assert.equal(f.router.has(paneId), false);
  assert.equal(f.agy.created.length, 1, 'never reopened after pane removal');
});

test('a restart racing application quit closes the old session and never reopens it', async t => {
  const gate = Promise.withResolvers(), closeStarted = Promise.withResolvers();
  const f = createHarness(t, { onClose: () => { closeStarted.resolve(); return gate.promise; } });
  const convId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  f.store.setRestore(f.project.id, { agent: 'codex', threadId: convId, cwd: f.project.path });
  await f.router.start(f.project.id, { agent: 'codex', resume: true });

  const pending = f.restart(f.project.id);
  await closeStarted.promise;
  f.host.quitting = true;
  gate.resolve();
  await pending;
  assert.equal(f.router.has(f.project.id), false);
  assert.equal(f.sessions.has(f.project.id), false);
  assert.equal(f.codex.created.length, 1, 'never reopened while the application quits');
});

test('main hands the restart a readable quitting flag, so a restart during quit cannot open a new session', () => {
  const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');
  const [registration] = nodes(syntax('electron/main.cjs'), node => ts.isCallExpression(node) && ts.isIdentifier(node.expression)
    && node.expression.text === 'registerApplicationIpc');
  const accessors = registration.arguments[0].properties.filter(property => property.name?.text === 'quitting');
  assert.ok(accessors.some(property => ts.isGetAccessorDeclaration(property)), 'the application IPC host reads quitting');
});

// The desktop smoke's order with the real router, the real Codex app-server runtime and the app-server stand-in: a pane
// restored with an unfinished turn goes on with 继续, then the owner restarts it while that turn still runs.
const CODEX_PROTOCOL = path.join(__dirname, 'fixtures', 'gui-codex-app-server.cjs');

function createRealCodexHarness(t, answers) {
  const { spawn } = require('node:child_process');
  const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
  const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
  const { legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
  const children = [], dialogs = [];
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-pane-restart-codex-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const codex = createCodexRuntime({ resolveExecutable: async () => 'codex', spawnProcess: (_file, args, options) => {
    const child = spawn(process.execPath, [CODEX_PROTOCOL, ...args], options);
    children.push(child);
    return child;
  } });
  const waiting = [];
  const dialog = { showMessageBox: (_window, options) => {
    dialogs.push(options);
    for (const wake of waiting.splice(0)) wake();
    return answers.shift().promise;
  } };
  // Resolves once the owner has been asked `count` times.
  const asked = count => dialogs.length >= count ? Promise.resolve() : new Promise(resolve => waiting.push(resolve)).then(() => asked(count));
  let guards;
  const f = createHarness(t, { providers: { codex }, legacyRestoreAgent, confirm: (...args) => guards.confirmTerminalClose(...args),
    spec: spec => Object.assign(spec, { env: { ...process.env, CODEX_HOME: codexHome }, permissions: 'full' }) });
  guards = createCloseGuards({ dialog, getWindow: () => null, sessions: f.sessions, findProject: f.host.findProject, t: translate });
  return { ...f, children, dialogs, asked, codexHome, restoreTerminal: createTerminalLifecycle(f.host).restoreTerminal };
}

async function restoreUnfinishedCodex(f) {
  await f.router.start(f.project.id, { agent: 'codex', resume: false });
  const thread = f.store.findTerminal(f.project.id).record.restore.threadId;
  // The app quits: the session closes, and its saved conversation stopped inside a turn.
  await f.router.forget(f.project.id);
  f.host.disposeTerminal(f.project.id);
  const rollout = path.join(f.codexHome, 'sessions', `rollout-${thread}.jsonl`);
  fs.appendFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  f.store.setRestore(f.project.id, { terminal: true, codex: true, interrupted: true });
  await f.restoreTerminal(f.project.id);
  const receipt = () => JSON.parse(fs.readFileSync(path.join(f.project.path, 'resume-receipt.json'), 'utf8'));
  for (let i = 0; i < 200 && receipt().input !== '继续'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(receipt().input, '继续', 'the restored pane went on with its unfinished turn');
  return { thread, receipt };
}

test('restarting a restored Codex pane mid-turn waits only for the owner, then reopens the same conversation without ending the app', async t => {
  const exits = t.mock.method(process, 'exit', () => {});
  const kills = t.mock.method(process, 'kill');
  const faults = [], fault = error => faults.push(error);
  process.on('uncaughtException', fault); process.on('unhandledRejection', fault);
  t.after(() => { process.off('uncaughtException', fault); process.off('unhandledRejection', fault); });
  const cancel = Promise.withResolvers(), confirm = Promise.withResolvers();
  const f = createRealCodexHarness(t, [cancel, confirm]);
  // The app-servers run in the project folder: they end before the harness removes it.
  try { await restartRestoredCodex(f, { cancel, confirm }); }
  finally { await f.router.close(); }
  assert.equal(exits.mock.callCount(), 0);
  const own = new Set([process.pid, -process.pid, process.ppid, -process.ppid]);
  assert.ok(kills.mock.calls.every(call => !own.has(call.arguments[0])), 'no signal reaches this process or its parent');
  assert.deepEqual(faults, []);
});

async function restartRestoredCodex(f, { cancel, confirm }) {
  const { thread, receipt } = await restoreUnfinishedCodex(f);
  const before = f.sessions.get(f.project.id).nativeRuntimeSessionId, running = f.children.at(-1);

  // A live pane asks first; cancelling leaves the running conversation untouched.
  const cancelled = f.restart(f.project.id);
  cancel.resolve({ response: 0 });
  assert.equal(await cancelled, false);
  assert.equal(f.sessions.get(f.project.id).nativeRuntimeSessionId, before);
  assert.equal(running.exitCode, null);

  // The restart waits on the owner's answer: nothing ends and nothing reopens until it comes.
  fs.rmSync(path.join(f.project.path, 'resume-receipt.json'));
  const pending = f.restart(f.project.id);
  await f.asked(2);
  assert.equal(f.dialogs.length, 2);
  assert.match(f.dialogs[1].detail, /Codex/);
  assert.equal(f.sessions.get(f.project.id).nativeRuntimeSessionId, before, 'nothing happens before the owner confirms');
  confirm.resolve({ response: 1 });
  assert.equal(await pending, true);

  const pane = f.sessions.get(f.project.id);
  assert.equal(pane.nativeStructured, true);
  assert.notEqual(pane.nativeRuntimeSessionId, before);
  assert.equal(f.router.providerSessionId(f.project.id), thread);
  assert.equal(receipt().threadId, thread, 'the new app-server resumed the same conversation');
  assert.ok(running.exitCode !== null || running.signalCode !== null, 'the old app-server has ended');
  assert.equal(f.children.length, 3, 'one app-server for the first start, the restore and the restart each');
}
