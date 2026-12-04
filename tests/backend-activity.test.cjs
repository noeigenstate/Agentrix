const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { assertIdlePowerShellHook } = require('./helpers/powershell-hook.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { WorkspaceStore } = require('../electron/state.cjs');
const { SubmissionTracker } = require('../electron/terminal-input.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');
const { PromptQueue, promptText } = require('../electron/prompt-queue.cjs');
const { claudeResumeCommand } = require('../electron/session-restore.cjs');
const { isLocalAgentCommand } = require('../electron/agent-commands.cjs');
const { CompletionWork, LOST_WORK_TIMEOUT } = require('../electron/completion-work.cjs');
const { CodexActivityReader, monitorActivity } = require('../electron/codex-activity.cjs');
const { TranscriptTail } = require('../electron/agent-actions.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');

async function harness(t, kind = 'local', agent = 'codex') {
  const scratch = path.resolve(__dirname, '../.test-output/bug-fixes-work/backend/unit-tmp');
  await fs.mkdir(scratch, { recursive: true });
  const directory = await fs.mkdtemp(path.join(scratch, 'lifecycle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(directory, 'workspace.json'));
  const project = store.add(directory).project; project.kind = kind;
  const s = { terminalId: project.id, projectId: project.id, sessionId: 'pty', agent, cliActive: true, status: 'running',
    activitySince: 1000, activityInputAt: 0, submissions: new SubmissionTracker(),
    actions: { settle() {} }, gate: { input() {} } };
  const sessions = new Map([[s.terminalId, s]]);
  let now = 2000, alerts = 0, armings = 0;
  const expectCompletion = store.expectCompletion.bind(store);
  store.expectCompletion = (id, expected = true) => {
    const armed = project.completionArmed;
    expectCompletion(id, expected);
    if (!armed && project.completionArmed) armings++;
  };
  const context = vm.createContext({ sessions, store,
    ...require('../electron/features/cli-adapters/registry.cjs'),
    readingHistory: { summary: () => null, close() {} }, prepareReading: async () => {}, summarizeTask: () => '', isLocalAgentCommand, promptText,
    notifyCompletion: () => alerts++, broadcast() {}, publishConversation() {}, refreshClaudeAccounts() {}, describeActions() {},
    memoryFolder: () => directory, memoryDir: () => directory, roundsOf: () => [], remember: async () => {},
    setTimeout: () => ({ unref() {} }), scrubProjectSkills: async () => {},
    followClaude() {}, followClaudeSession: async () => {}, claudeResumeCommand,
    startSkillSession() {}, endSkillSession() {},
    restorePlans: new Map(), Date: class extends Date { static now() { return now; } },
  });
  context.openCodexFromShell = createShellEvents(context).openCodexFromShell;
  defineMain(context, 'publishCliState', 'applyActivity', 'claudeActivity');
  Object.assign(context, { findProject: () => project, scheduleState() {}, randomUUID: require('node:crypto').randomUUID,
    s, project, id: s.terminalId, PromptQueue, CompletionWork, queueMicrotask });
  Object.assign(context, createNativeHost(context));
  context.now = context.Date.now;
  context.structuredEvent = createShellEvents(context).structuredEvent;
  defineMain(context, 'writeBootstrap', 'nativeEnvironment', 'nativeSpec');
  const lifecycle = createTerminalLifecycle(context);
  // Bind the production observers to the fixture's terminal without replacing its input gate.
  const gate = s.gate;
  context.InputGate = require('../electron/terminal-input.cjs').InputGate;
  context.ConversationLog = ConversationLog;
  lifecycle.registerTerminalSession(s, project);
  s.gate = gate;
  s.completionWork.now = s.promptQueue.now = () => now;
  t.after(() => { s.cliActive = false; s.promptQueue.reset(); s.completionWork.reset(); });
  Object.assign(context, { resumeAfterPrompt: lifecycle.resumeAfterPrompt, restoreTerminal: lifecycle.restoreTerminal });
  const listeners = {};
  registerTerminalIpc({ handle() {}, listen: (name, fn) => { listeners[name] = fn; },
    getSession: id => sessions.get(id), getProjectById: () => project,
    acknowledgeProject: id => store.acknowledge(id), expectCompletion: id => store.expectCompletion(id),
    scheduleState() {}, pollAfterSubmission() {}, applyActivity: context.applyActivity, now: () => now,
  });
  return { project, s, store, sessions, context, alerts: () => alerts, armings: () => armings, now: value => { now = value; },
    write: text => listeners['terminal:write'](s.terminalId, text),
    apply: (state, turnId, updatedAt = now) => context.applyActivity(project, s, {
      state, turnId, threadId: s.cliProviderId || s.claudeSessionId || s.reportedThreadId || s.rootThreadId || 'thread', updatedAt }),
    user: (text, at = now) => agent === 'claude'
      ? claudeConversation(s.conversation, { type: 'user', uuid: `user-${at}`, timestamp: new Date(at).toISOString(), message: { content: text } })
      : codexConversation(s.conversation, { type: 'event_msg', timestamp: new Date(at).toISOString(), payload: { type: 'user_message', message: text } }),
  };
}

const stamp = at => new Date(at).toISOString();

test('D3 an explicit neutral end releases the round without claiming completion or notifying, and idle stays quiet', async t => {
  const h = await harness(t, 'local', 'claude');
  h.s.completionWork.begin(2000); h.store.expectCompletion(h.project.id);
  h.context.applyActivity(h.project, h.s, { threadId: 'thread', turnId: 'neutral', state: 'unknown', ended: true, updatedAt: 2100 });
  assert.equal(h.s.completionWork.reviewAt, 0); assert.equal(h.s.cliState.state, 'idle');
  assert.equal(h.s.codexActivity, 'unknown'); assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 0);
  h.apply('unknown', 'neutral', 2200);
  assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 0);
});

test('D1 D3 D5 real CLI shell then compact completes and notifies once through the product main process', {
  skip: !process.env.AGENTRIX_REAL_CLAUDE && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000,
}, async t => {
  const real = require('./fixtures/claude-real.cjs'), bodies = [];
  const f = await real.harness(t, data => { bodies.push(data); return [real.opening(data), ...real.textBlock(0, 'UI BACKEND ACK'), ...real.finish('end_turn')]; });
  const h = await harness(t, 'local', 'claude'), events = [], runtimeId = require('node:crypto').randomUUID();
  Object.assign(h.s, { nativeStructured: true, nativeRuntimeSessionId: runtimeId, nativeMessages: new Map() });
  Object.assign(h.context, { nativeSpecs: new Map([[h.s.terminalId, { agent: 'claude' }]]), quitting: false, nativeSessions: { tokenRate: () => session.tokenRate() },
    createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage });
  const runtime = require('../electron/features/claude-sdk/index.cjs').createClaudeRuntime({ directory: path.join(f.cwd, 'state'),
    loadSdk: async () => f.sdk, resolveExecutable: async () => process.env.AGENTRIX_REAL_CLAUDE,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  f.cleanup(() => runtime.close()); runtime.credentials.save('sk-ant-offline-ui-backend-fixture');
  const session = runtime.create({ owner: 'gui', cwd: f.cwd, env: f.env, runtimeSessionId: runtimeId, agent: 'claude' }, event => {
    events.push(event); h.now(event.receivedAtMs); h.context.structuredEvent(h.s.terminalId, event);
  });
  const wait = async count => {
    for (let index = 0; index < 500; index++) {
      if (events.filter(event => event.type === 'turn.completed').length === count && session.snapshot().state === 'idle') return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('real product turn did not finish');
  };
  await session.start(); await session.send({ clientMessageId: 'warmup', text: 'Warmup' }); await wait(1);
  assert.equal(h.alerts(), 1); h.store.acknowledge(h.project.id);
  const beforeModel = events.length;
  await assert.rejects(session.runOptions({ model: 'claude-sonnet-4-5' }), { code: 'routing-owned' });
  await session.shell('bang', 'echo UI_BACKEND_BANG'); await wait(2);
  assert.ok(!events.slice(beforeModel).some(event => event.type === 'item.upsert' && event.itemId?.startsWith('local-command:')),
    'a refused model change leaves no local command reply after shell delivery');
  assert.equal(h.alerts(), 2); h.store.acknowledge(h.project.id);
  const start = events.length, requestStart = bodies.length;
  await session.send({ clientMessageId: 'compact-after-bang', text: '/compact' }); await wait(3);
  const compact = events.slice(start);
  assert.ok(compact.some(event => event.type === 'context.compacted' && event.payload.trigger === 'manual'));
  assert.equal(compact.find(event => event.type === 'turn.completed').payload.status, 'completed');
  assert.ok(!compact.some(event => event.type === 'item.upsert' && event.payload.kind === 'agent-message'), 'compact has its own context notice');
  assert.ok(!bodies.slice(requestStart).some(body => JSON.stringify(body.messages.at(-1)).includes('/compact')));
  assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.s.nativeState, 'idle');
  assert.equal(h.alerts(), 3); assert.equal(h.project.completionArmed, false); h.store.acknowledge(h.project.id);
  const arms = h.armings();
  for (let index = 0; index < 5; index++) h.context.structuredEvent(h.s.terminalId, { ...events.at(-1), type: 'session.state', payload: { state: 'idle' } });
  assert.equal(h.alerts(), 3); assert.equal(h.armings(), arms); assert.equal(h.project.unread, 0);
  // /context is a read-only question: the real CLI's context usage comes back in the send receipt. It is no round, so nothing is published, completed or notified.
  const contextStart = events.length, asked = bodies.length;
  const receipt = await session.send({ clientMessageId: 'context-after-compact', text: '/context' });
  assert.deepEqual([receipt.status, receipt.local.command, Number.isSafeInteger(receipt.local.context.tokens)], ['consumed', 'context', true]);
  assert.deepEqual([events.length, bodies.length, h.alerts(), h.armings(), h.project.unread], [contextStart, asked, 3, arms, 0]);
});

for (const kind of ['local', 'ssh']) test(`a second Codex launch from the ${kind} shell cannot bind native input to the previous provider`, async t => {
  const h = await harness(t, kind), { s, context, project } = h;
  const launches = [], errors = [], nativeSpecs = new Map();
  const agentSeats = { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: true } };
  if (kind === 'ssh') project.path = '/remote/project';
  Object.assign(context, { path, nativeSpecs, launchPlans: new Map(), startupErrors: new Map(), quitting: false,
    AgentCalls, os: { homedir: context.memoryDir }, claudeConfigDir: context.memoryDir, send() {},
    acceptShellEvent: require('../electron/terminal-input.cjs').acceptShellEvent, stopUsageAccount() {}, launchAfterPrompt() {},
    require: name => { assert.equal(name, './features/agents/agent-command.cjs'); return require('../electron/features/agents/agent-command.cjs'); },
    ActionLog: require('../electron/agent-actions.cjs').ActionLog,
    createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage,
    clearTimeout, routing: { endSession() {}, launch: () => ({ agentSeats }) },
    cleanupTerminalFiles() {}, report: error => errors.push(error),
    runtimeDir: project.path, fs: syncFs, process: { platform: process.platform, env: {} },
    createTerminalEnvironment: () => ({}), withoutAppImage: value => value, eventServer: { name: 'fixture-pipe' }, controlAddress: 'fixture-control',
    startupNote: () => '', READING_NOTE: '', handoffFile: () => '', integrationDir: 'integration' });
  Object.assign(context, createDispatchIntake(context));
  defineMain(context, 'bindDispatchInbox', 'disposeDispatchInbox', 'replayCompletion');
  const calls = context.callsOf(s, project), runId = context.randomUUID();
  t.after(() => { context.disposeDispatchInbox(); calls.dispose(); });
  calls.dispatch({ type: 'dispatch-start', id: runId, agent: 'codex', model: 'synthetic-model', cwd: project.path,
    title: 'Synthetic retained worker', startedAt: Date.now(), helperPid: process.pid });
  s.sessionKey = 'old-cap'; s.gate.dispose = () => {};
  s.terminal = { kill() {} };
  context.disposeTerminal = createTerminalLifecycle(context).disposeTerminal;
  const publish = (type, payload, at, extra = {}) => context.structuredEvent(s.terminalId, {
    runtimeSessionId: 'new-runtime', providerSessionId: 'new-provider', transport: 'codex-app-server', type, payload, receivedAtMs: at, ...extra,
  });
  Object.assign(context, { nativeSessions: {
    forget: async () => {},
    start: async (id, options) => {
      // Exercise main's real shell route, spec resolution, old-host disposal and
      // structured host creation; only the app-server process is a fake peer.
      const spec = context.nativeSpec(id, options.agent, options.resume, false, options.launch);
      launches.push(spec); publish('session.state', { state: 'starting' }, 2300);
      return { runtimeSessionId: 'new-runtime' };
    },
  } });
  context.now = context.Date?.now;
  context.onEvent = createShellEvents(context).onEvent;
  defineMain(context, 'acceptDispatchEvent');
  const event = (type, sequence) => context.onEvent({ projectId: s.terminalId, sessionKey: 'old-cap', type, sequence, agent: 'codex', args: [], cwd: project.path, sentAt: 2300 });
  h.write('First task\r'); h.user('First task', 2000); h.apply('complete', 'first', 2100);
  // The retained worker holds the old round open; switching hosts must preserve that hold too.
  assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 0); h.store.acknowledge(project.id);
  const previous = s.rootThreadId;
  // The wrapper returns to a shell prompt before a manually typed codex can
  // request a native session. It no longer launches another Codex TUI in this PTY.
  h.now(2300); event('agent-exited', 1); event('shell-prompt', 2); event('agent-started', 3);
  await Promise.resolve();
  assert.equal(launches.length, 1); assert.deepEqual(errors, []);
  if (kind === 'local') {
    const snapshot = syncFs.readFileSync(launches[0].bootstrapFile + '.seats', 'utf8');
    assert.deepEqual(JSON.parse(snapshot), { format: 'agentrix.seat-map', version: 1, seats: agentSeats });
    assert.equal(launches[0].env.AGENTRIX_SEATS, snapshot);
    const { argumentsOf } = require('../integration/dispatch.cjs');
    const { updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
    const bootstrap = launches[0].bootstrapFile;
    updateDispatchSeats(bootstrap, { developer: { model: 'gpt-6.2-astra', effort: 'medium', fast: false } });
    const dispatch = argumentsOf(['codex', '--role', 'exec', '--title', 'Test', '--cwd', project.path, '--brief', 'brief.md',
      '--out', 'out.md', '--seat', 'developer', '--model', 'gpt-6.2-sol', '--effort', 'high', '--fast'], { AGENTRIX_BOOTSTRAP: bootstrap });
    assert.deepEqual([dispatch.model, dispatch.effort, dispatch.fast], ['gpt-6.2-astra', 'medium', false]);
  }
  assert.equal(context.startupErrors.size, 0); assert.equal(launches[0].providerSessionId, null, 'a fresh launch never inherits the old restore binding');
  const next = h.sessions.get(s.terminalId);
  t.after(() => { next?.promptQueue.reset(); next?.completionWork.reset(); });
  assert.equal(next.calls, calls, 'the new host retains the terminal\'s worker tracker');
  assert.equal(next.calls.byId(`dispatch:${runId}`).done, false);
  assert.notEqual(next, s); assert.equal(next.nativeStructured, true); assert.notEqual(next.sessionId, 'pty');
  assert.equal(next.cliProviderId, undefined); assert.notEqual(next.reportedThreadId, previous);
  publish('item.upsert', { kind: 'user-message', content: { clientMessageId: 'second-input', text: 'Second task' } }, 2400, { itemId: 'second-input' });
  publish('input.receipt', { clientMessageId: 'second-input', status: 'consumed' }, 2400);
  publish('turn.started', { origin: 'user' }, 2400, { turnId: 'second' });
  assert.equal(next.rootThreadId, 'new-provider', 'new input cannot revive the old root binding');
  assert.equal(next.nativeMessages.has('second-input'), false);
  assert.deepEqual(next.promptQueue.list().map(({ text, state }) => [text, state]), [['Second task', 'working']]);
  assert.equal(s.promptQueue.list().length, 0);
  assert.equal(next.codexActivity, 'working'); assert.equal(h.alerts(), 0);
  const snapshot = next.activitySnapshot;
  h.user('Late old PTY input', 2450);
  event('agent-started', 4); // The old shell capability cannot open another native host.
  context.applyActivity(project, s, { threadId: previous, turnId: 'first', state: 'complete', updatedAt: 2600 });
  context.applyActivity(project, next, { threadId: previous, turnId: 'first', state: 'complete', updatedAt: 2600 });
  publish('item.upsert', { kind: 'user-message', content: { clientMessageId: 'stale', text: 'Wrong session' } }, 2600, { runtimeSessionId: 'old-runtime', providerSessionId: previous });
  publish('turn.completed', { status: 'completed' }, 2600, { runtimeSessionId: 'old-runtime', providerSessionId: previous, turnId: 'first' });
  assert.equal(launches.length, 1); assert.equal(next.activitySnapshot, snapshot); assert.equal(next.nativeMessages.has('stale'), false);
  assert.equal(next.codexActivity, 'working'); assert.equal(h.alerts(), 0); assert.equal(project.unread, 0);
  publish('turn.completed', { status: 'completed' }, 2700, { turnId: 'second' });
  assert.equal(next.codexActivity, 'working'); assert.equal(h.alerts(), 0); assert.equal(project.unread, 0);
  const end = { type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0, model: 'synthetic-model', effort: null, fast: null,
    endedAt: 2800, outputTokens: null, activeMs: null };
  assert.equal(calls.dispatch(end), true);
  assert.equal(next.codexActivity, 'complete'); assert.equal(h.alerts(), 1); assert.equal(project.unread, 1);
  assert.equal(next.rootThreadId, 'new-provider');
  assert.equal(calls.dispatch(end), false); context.replayCompletion(project, next);
  assert.equal(h.alerts(), 1, 'only the new provider completes once after the retained dispatch ends');
});

// The desktop stand-in reports a user message once, when it is complete; Codex 0.167 also sends item/started first.
test('a native Codex message reported only when complete is taken up, so its turn completes the card once', async t => {
  const h = await harness(t), { s, project } = h, events = [], lifetime = require('./fixtures/codex-app-server-lifecycle.cjs').resources(t);
  // The peer runs in a folder of its own, removed after it has exited (the harness removes its folder first).
  const cwd = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'agx-native-receipt-'));
  lifetime.defer('remove the peer folder', () => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  Object.assign(s, { nativeStructured: true, nativeRuntimeSessionId: 'runtime', nativeMessages: new Map() });
  Object.assign(h.context, { nativeSpecs: new Map([[s.terminalId, { agent: 'codex' }]]), quitting: false, nativeSessions: { tokenRate: () => null },
    createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage });
  const runtime = require('../electron/features/codex-app-server/index.cjs').createCodexRuntime({ resolveExecutable: async () => 'synthetic-only',
    spawnProcess: (_file, args, options) => lifetime.child(require('node:child_process').spawn(process.execPath, [path.join(__dirname, 'fixtures/gui-codex-app-server.cjs'), ...args], options)) })
    .create({ owner: 'gui', projectId: project.id, terminalId: s.terminalId, runtimeSessionId: 'runtime', cwd, env: { PATH: '', CODEX_HOME: path.join(cwd, 'codex-home') } },
      event => { events.push(event); h.now(event.receivedAtMs); h.context.structuredEvent(s.terminalId, event); });
  lifetime.defer('close runtime', () => runtime.close());
  await runtime.start(); await runtime.send({ clientMessageId: 'only-completed', text: 'PG native prompt' });
  for (let index = 0; index < 500 && !events.some(event => event.type === 'turn.completed'); index++) await new Promise(resolve => setTimeout(resolve, 10));
  const message = events.findIndex(event => event.type === 'item.upsert' && event.payload.content.clientMessageId === 'only-completed');
  assert.ok(message >= 0 && message < events.findIndex(event => event.type === 'input.receipt' && event.payload.status === 'consumed'), 'the receipt follows the message it names');
  assert.equal(events.some(event => event.type === 'item.upsert' && event.payload.kind === 'user-message' && event.payload.status !== 'completed'), false, 'the message was never announced as started');
  assert.deepEqual(s.promptQueue.list(), [], 'the prompt was taken up and ended with its turn; nothing stays queued');
  assert.equal(s.codexActivity, 'complete'); assert.equal(h.alerts(), 1); assert.equal(project.unread, 1);
  // The owner's rules hold: neither idle callbacks nor the same completion delivered again alert or rearm.
  h.store.acknowledge(project.id);
  const arms = h.armings(), completed = events.find(event => event.type === 'turn.completed');
  for (const event of [completed, { ...completed, type: 'session.state', payload: { state: 'idle' } }]) h.context.structuredEvent(s.terminalId, event);
  assert.equal(s.codexActivity, 'complete'); assert.deepEqual([h.alerts(), h.armings(), project.unread], [1, arms, 0]);
});

test('completion catch-up hides provisional completion without finishing prompts, notifying or rearming', async t => {
  const h = await harness(t), { s, project, store } = h;
  h.user('Actual human prompt', 2000);
  s.completionWork.reading = true;
  h.apply('complete', 'turn', 2100);
  assert.equal(s.codexActivity, 'working');
  assert.equal(s.activityRawSnapshot.turnId, 'turn', 'catch-up retains the deferred completion');
  assert.equal(s.promptQueue.list()[0].state, 'working');
  assert.equal(s.completionWork.endedAt, 0);
  assert.equal(h.alerts(), 0); assert.equal(project.unread, 0); assert.equal(h.armings(), 1);
  s.completionWork.start('prefix-worker', 1000);
  s.completionWork.reading = false;
  h.apply('complete', 'turn', 2100);
  assert.equal(s.codexActivity, 'working'); assert.equal(project.unread, 0);
  s.completionWork.finish('prefix-worker');
  h.apply('complete', 'turn', 2100);
  assert.equal(s.codexActivity, 'complete'); assert.equal(h.alerts(), 1); assert.equal(project.unread, 1);
  store.acknowledge(project.id);
  s.completionWork.reading = true; h.apply('complete', 'turn', 2100);
  s.completionWork.reading = false; h.apply('complete', 'turn', 2100);
  assert.equal(h.armings(), 1); assert.equal(h.alerts(), 1); assert.equal(project.unread, 0);
});

for (const agent of ['codex', 'claude']) test(`${agent}: catch-up completion is applied when an empty remote batch changes only reading state`, async t => {
  const h = await harness(t, 'ssh', agent), feed = await activityFeed(t, h, { clockOffset: 0 });
  h.write('A received human request\r');
  await feed.user('A received human request', 2000);
  const snapshot = { threadId: h.s.cliProviderId || h.s.claudeSessionId || h.s.rootThreadId, turnId: 'parent', state: 'complete', updatedAt: 2100 };
  let done = false;
  h.s.activityRawSnapshot = snapshot;
  h.s.terminal.request = async () => ({ snapshot, records: [], historyDone: done });
  await feed.poll();
  assert.equal(h.s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
  const version = h.s.completionWork.version;
  done = true; await feed.poll();
  assert.equal(h.s.completionWork.version, version); assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.alerts(), 1);
  h.store.acknowledge(h.project.id); await feed.poll();
  assert.equal(h.alerts(), 1); assert.equal(h.project.unread, 0); assert.equal(h.armings(), 1);
});

test('consumed restore plans without a launched CLI close their preview, including shell input and missing agents', async t => {
  for (const [agent, failure] of [['claude', 'missing'], ['claude', 'terminal-only'], ['codex', 'missing'], ['codex', 'dirty'], ['codex', 'lookup-failed']]) {
    const h = await harness(t, 'local', agent), closed = [];
    h.context.readingHistory.close = id => closed.push(id);
    h.store.setRestore(h.s.terminalId, { agent });
    Object.assign(h.s, { ready: true, cliActive: false, claudeAvailable: true, codexAvailable: true });
    h.context.restorePlans.set(h.s.terminalId, { codex: failure !== 'terminal-only' });
    if (failure === 'missing') h.s[agent === 'claude' ? 'claudeAvailable' : 'codexAvailable'] = false;
    if (failure === 'dirty') h.s.inputDirty = true;
    if (failure === 'lookup-failed') h.context.recentSession = async () => { throw new Error('synthetic failure'); };
    await h.context.resumeAfterPrompt(h.project, h.s);
    assert.deepEqual(closed, [h.s.terminalId], `${agent} ${failure}`);
    assert.equal(h.context.restorePlans.size, 0); assert.ok(!h.s.agentStarting);
  }
});

test('a late Codex read cannot alter the next launch of the same terminal or bind its reading preview', async t => {
  const h = await harness(t), readers = [], bindings = [];
  Object.assign(h.context, {
    CodexActivityReader: class {
      constructor(_cwd, _home, _since, options) { this.options = options; this.filename = 'synthetic.jsonl'; readers.push(this); }
      read() { return new Promise(resolve => { this.resolve = resolve; }); }
    },
    monitorActivity: read => ({ poll: read, stop() {} }), readEvery: () => 1000,
    codexConversation, codexRecord: () => [], noteSettings() {}, usageHistory() {},
    prepareReading: (...args) => bindings.push(args),
  });
  h.s.actions.reset = () => {};
  const { watchCodexActivity } = createShellEvents(h.context);
  watchCodexActivity(h.project, h.s, { cwd: h.project.path, sentAt: 1000 });
  const pending = h.s.activityMonitor.poll();
  watchCodexActivity(h.project, h.s, { cwd: h.project.path, sentAt: 2000 });
  readers[1].options.onHistory(false); h.s.completionWork.start('new-worker', 2000);
  const version = h.s.completionWork.version;
  readers[0].options.onHistory(true);
  readers[0].options.onRecord({ type: 'event_msg', timestamp: stamp(2100), payload: { type: 'user_message', message: 'stale prompt' } });
  readers[0].options.onWorkRecord({ type: 'event_msg', timestamp: stamp(2200), payload: { type: 'task_complete' } });
  readers[0].resolve({ threadId: 'old-thread', state: 'complete', turnId: 'old-turn', updatedAt: 2200 });
  assert.equal(await pending, null);
  assert.equal(readers[0].options.isCurrent(), false); assert.equal(readers[1].options.isCurrent(), true);
  assert.equal(h.s.completionWork.reading, true); assert.equal(h.s.completionWork.version, version);
  assert.ok(h.s.completionWork.find('new-worker')); assert.equal(h.s.conversation.list.length, 0);
  assert.deepEqual(bindings, []); assert.equal(h.armings(), 0); assert.equal(h.alerts(), 0);
});

const background = (name, id, at) => ({ type: 'assistant', timestamp: stamp(at), message: { content: [
  { type: 'tool_use', name, id, input: { run_in_background: 'true' } },
] } });
const taskNotice = (id, at, type = 'queue-operation') => ({ type, operation: 'enqueue', timestamp: stamp(at),
  ...(type === 'user' ? { message: { content: `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>` } }
    : { content: `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>` }),
});

// Drive the real local/SSH reader callbacks and monitor deduplication without Electron.
async function activityFeed(t, h, { clockOffset = h.project.kind === 'ssh' ? 100000 : 0, initialTurn = true } = {}) {
  const { s, project, context } = h, remote = project.kind === 'ssh';
  const home = path.join(project.path, 'activity-home'), thread = '00000000-0000-4000-8000-000000000001';
  const file = s.agent === 'claude' ? path.join(home, 'session.jsonl') : path.join(home, 'sessions', `rollout-${thread}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '');
  s.activityClockOffset = clockOffset;
  // Local transcripts share the main clock; only SSH records come from another clock.
  const timestamp = at => stamp(at - (remote ? clockOffset : 0)), records = [];
  const reader = new CodexActivityReader(project.path, home, 1000);
  reader.snapshot = { threadId: thread, turnId: null, state: 'unknown', updatedAt: 0 };
  let changes = 0;
  const append = async record => {
    if (remote) { records.push(record); reader.record(record); }
    else await fs.appendFile(file, `${JSON.stringify(record)}\n`);
  };
  s.actions.reset = () => {};
  s.terminal = { request: async () => ({ records: records.splice(0), snapshot: reader.snapshot, historyDone: true }) };
  Object.assign(context, {
    path, TranscriptTail, CodexActivityReader, claudeConversation, codexConversation,
    claudeConfigDir: () => home, claudeRecord: () => [], codexRecord: () => [],
    describeActions() {}, noteSettings() {}, usageHistory() {}, readEvery: () => 1000,
    callsOf: (session, owner) => session.calls ||= new AgentCalls({ local: owner.kind !== 'ssh' }),
    monitorActivity: (read, changed, options) => monitorActivity(read, snapshot => { changes++; changed(snapshot); }, { ...options, watch: null }),
  });
  if (s.agent === 'claude') {
    defineMain(context, 'followClaude');
    context.followClaude(project, s, { sessionId: 'session', transcriptPath: remote ? '/srv/claude/projects/session.jsonl' : file, sentAt: 1000 - s.activityClockOffset });
  } else {
    await append({ type: 'session_meta', timestamp: timestamp(1000), payload: { id: thread, cwd: project.path, source: 'cli' } });
    if (initialTurn) await append({ type: 'event_msg', timestamp: timestamp(1900), payload: { type: 'task_started', turn_id: 'parent' } });
    createShellEvents(context).watchCodexActivity(project, s, { cwd: project.path, codexHome: home, sentAt: 1000 - s.activityClockOffset });
  }
  t.after(() => s.activityMonitor.stop());
  await s.activityMonitor.poll();
  return {
    append,
    changes: () => changes,
    poll: () => s.activityMonitor.poll(),
    start: (at, turnId = 'parent') => append({ type: 'event_msg', timestamp: timestamp(at), payload: { type: 'task_started', turn_id: turnId } }),
    user: async (text, at) => {
      await append(s.agent === 'claude'
        ? { type: 'user', uuid: `user-${at}`, timestamp: timestamp(at), message: { content: text } }
        : { type: 'event_msg', timestamp: timestamp(at), payload: { type: 'user_message', message: text } });
      await s.activityMonitor.poll();
    },
    complete: async (at, turnId = 'parent') => {
      await append(s.agent === 'claude'
        ? { type: 'assistant', uuid: turnId, timestamp: timestamp(at), message: { stop_reason: 'end_turn', content: [] } }
        : { type: 'event_msg', timestamp: timestamp(at), payload: { type: 'task_complete', turn_id: turnId } });
      await s.activityMonitor.poll();
    },
  };
}

for (const clockOffset of [100000, -100000]) test(`SSH Codex null history polls preserve the cached main-clock time with offset ${clockOffset}`, async t => {
  const h = await harness(t, 'ssh'), { s, project } = h, feed = await activityFeed(t, h, { clockOffset });
  h.write('First request\r'); await feed.user('First request', 2000); await feed.complete(2100);
  assert.equal(h.alerts(), 1); h.store.acknowledge(project.id);
  h.now(2200); h.write('Current request\r'); h.user('Current request', 2200 - clockOffset);
  const response = { snapshot: null, records: [], historyDone: false };
  s.terminal.request = async () => response;
  for (let poll = 0; poll < 4; poll++) {
    await feed.poll();
    assert.equal(s.activityRawSnapshot.updatedAt, 2100, 'cached timestamps are already on the main clock');
    assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 1); assert.equal(project.unread, 0);
  }
  response.historyDone = true;
  await feed.poll();
  s.completionWork.changed(); await Promise.resolve();
  assert.equal(s.activityRawSnapshot.updatedAt, 2100); assert.equal(s.codexActivity, 'working');
  response.snapshot = { threadId: s.rootThreadId, turnId: 'current', state: 'working', updatedAt: 2300 - clockOffset };
  await feed.poll();
  assert.equal(s.activityRawSnapshot.updatedAt, 2300, 'a fresh remote snapshot is shifted once and replaces the cache');
  s.completionWork.changed(); await Promise.resolve();
  const otherId = h.store.addTerminal(project.id);
  const other = { terminalId: otherId, projectId: project.id, sessionId: 'other-pty', agent: 'codex', cliActive: true, promptQueue: new PromptQueue() };
  h.sessions.set(otherId, other); t.after(() => other.promptQueue.reset());
  h.context.applyActivity(project, other, { threadId: 'sibling', turnId: 'done', state: 'complete', updatedAt: 2400 });
  assert.equal(s.codexActivity, 'working'); assert.equal(project.unread, 0); assert.equal(h.alerts(), 1);
  assert.equal(h.armings(), 2, 'history polls and completion refreshes never arm another round');
});

for (const kind of ['local', 'ssh']) test(`Codex ${kind} thread switches discard cached snapshots before a null history read`, async t => {
  const h = await harness(t, kind), { s, project } = h, feed = await activityFeed(t, h);
  h.write('First request\r'); await feed.user('First request', 2000); await feed.complete(2100);
  h.store.acknowledge(project.id);
  h.now(2200); h.write('Current request\r');
  s.reportedThreadId = '00000000-0000-4000-8000-000000000002';
  if (kind === 'ssh') {
    let reset = true;
    s.terminal.request = async () => { const value = { snapshot: null, records: [], historyDone: false, reset }; reset = false; return value; };
  }
  for (let poll = 0; poll < 3; poll++) {
    assert.equal(await feed.poll(), null);
    assert.equal(s.activityRawSnapshot, null); assert.equal(s.activitySnapshot, null);
    s.completionWork.changed(); s.promptQueue.changed(); await Promise.resolve();
    assert.equal(s.activityRawSnapshot, null, 'completion callbacks cannot recover the old thread');
    assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 1); assert.equal(project.unread, 0);
  }
  assert.equal(h.armings(), 2);
});

const userRoundFixture = require('./fixtures/claude-user-round-background.json');
const recordedLine = line => userRoundFixture.records[userRoundFixture.sourceLines.indexOf(line)];

for (const kind of ['local', 'ssh']) {
  test(`Claude ${kind} main rounds show delivered background sources without consuming queued human prompts`, async t => {
    const h = await harness(t, kind, 'claude'), { s } = h;
    const feed = await activityFeed(t, h, { clockOffset: 0 });
    const mainTurn = () => s.completionWork.mainTurn(s.activitySnapshot);
    const append = async record => { h.now(Date.parse(record.timestamp)); await feed.append(record); await feed.poll(); };
    const content = id => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>launch-${id}</tool-use-id>\n<status>completed</status>\n<summary>${id} verification finished</summary>\n<result>Worker output is not a main-agent prompt.</result>\n</task-notification>`;
    const receipt = (id, at) => ({ type: 'user', uuid: `notice-${id}`, timestamp: stamp(at), message: { content: content(id) } });
    h.write('Verify the parser\r');
    await feed.user('Verify the parser', 2000);
    assert.equal(mainTurn().state, 'working'); assert.equal(s.promptQueue.list()[0].summary, 'Verify the parser');
    await append(background('Agent', 'launch-first', 2050));
    await append({ type: 'user', timestamp: stamp(2060), toolUseResult: { isAsync: true, agentId: 'first' }, message: { content: [{ type: 'tool_result', tool_use_id: 'launch-first' }] } });
    await feed.complete(2200);
    assert.equal(s.codexActivity, 'working', 'the project still has background work');
    assert.equal(mainTurn().state, 'complete', 'the main agent has ended its prompt round');
    assert.deepEqual(s.promptQueue.list(), []);
    await append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(2300), content: content('first') });
    assert.equal(mainTurn().state, 'complete', 'enqueue alone never starts a main-agent round');
    await append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(2310) });
    assert.equal(mainTurn().state, 'complete', 'an anonymous dequeue is not delivery');
    await append(receipt('first', 2320));
    assert.deepEqual(mainTurn().background, { text: 'first verification finished', summary: 'first verification finished', at: 2320, count: 1 });
    assert.equal(mainTurn().state, 'working'); assert.deepEqual(s.promptQueue.list(), []);
    await append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(2330), content: 'Check the next change' });
    assert.deepEqual(s.promptQueue.list().map(item => item.state), ['queued']);
    await append(receipt('second', 2340));
    await append({ ...receipt('first', 2350), uuid: 'duplicate-first' });
    assert.equal(mainTurn().background.count, 2); assert.equal(mainTurn().background.at, 2320);
    assert.equal(mainTurn().background.summary, 'first verification finished');
    await append({ type: 'user', uuid: 'sidechain', isSidechain: true, timestamp: stamp(2360), message: { content: 'PRIVATE WORKER PROMPT' } });
    await append({ type: 'assistant', uuid: 'sidechain-end', isSidechain: true, timestamp: stamp(2370), message: { stop_reason: 'end_turn', content: [] } });
    assert.equal(mainTurn().state, 'working'); assert.equal(mainTurn().background.count, 2);
    await feed.complete(2500, 'review-end');
    assert.equal(mainTurn().state, 'complete');
    assert.equal(s.codexActivity, 'working', 'the queued human prompt still blocks project completion');
    assert.deepEqual(s.promptQueue.list().map(item => item.state), ['queued']);
    await feed.user('Check the next change', 2600);
    assert.equal(mainTurn().state, 'working'); assert.equal(mainTurn().background, null);
    assert.deepEqual(s.promptQueue.list().map(item => item.state), ['working']);
    await feed.complete(2700, 'next-end');
    assert.equal(mainTurn().state, 'complete'); assert.deepEqual(s.promptQueue.list(), []);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
    h.store.acknowledge(h.project.id);
    await append(receipt('first', 2800));
    assert.equal(mainTurn().state, 'complete', 'a repeated receipt cannot reopen an ended review');
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1); assert.equal(h.project.unread, 0);
  });

  test(`Claude ${kind} interrupted rounds end promptly and compaction cannot invent or finish a round`, async t => {
    const h = await harness(t, kind, 'claude'), { s } = h;
    const feed = await activityFeed(t, h, { clockOffset: 0 });
    const mainTurn = () => s.completionWork.mainTurn(s.activitySnapshot);
    const append = async record => { h.now(Date.parse(record.timestamp)); await feed.append(record); await feed.poll(); };
    await feed.user('Test interruption', 2000);
    await append(background('Agent', 'pending-child', 2100));
    const compact = at => [
      { type: 'system', subtype: 'compact_boundary', timestamp: stamp(at) },
      { type: 'user', uuid: `compact-${at}`, isCompactSummary: true, timestamp: stamp(at + 1), message: { content: 'This session is being continued from a previous conversation. Synthetic summary.' } },
      { type: 'assistant', uuid: `synthetic-${at}`, timestamp: stamp(at + 2), message: { model: '<synthetic>', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Compacted context.' }] } },
    ];
    for (const record of compact(2200)) await append(record);
    assert.equal(mainTurn().state, 'working'); assert.equal(s.promptQueue.list().length, 1);
    await append({ type: 'user', uuid: 'interrupt', timestamp: stamp(2300), message: { content: '[Request interrupted by user for tool use]' } });
    assert.equal(mainTurn().state, 'interrupted'); assert.equal(s.codexActivity, 'working', 'the child still blocks project completion');
    assert.deepEqual(s.promptQueue.list(), []); assert.equal(h.alerts(), 0);
    await append({ type: 'system', subtype: 'stop_hook_summary', uuid: 'stop', timestamp: stamp(2400) });
    assert.equal(mainTurn().state, 'interrupted', 'Stop after interruption cannot become success');
    for (const record of compact(2500)) await append(record);
    assert.equal(mainTurn().state, 'interrupted'); assert.deepEqual(s.promptQueue.list(), []);
    await feed.user('A fresh round', 2600);
    assert.equal(mainTurn().state, 'working'); assert.equal(mainTurn().background, null);
    await feed.complete(2700, 'fresh-end');
    assert.equal(mainTurn().state, 'complete'); assert.deepEqual(s.promptQueue.list(), []);
    for (const record of compact(2800)) await append(record);
    assert.equal(mainTurn().state, 'complete', 'compaction after completion cannot reopen work');
  });
}

test('Claude terminal API errors interrupt the main round; retry records and later Stop hooks cannot misreport it', async t => {
  const h = await harness(t, 'local', 'claude'), { s } = h;
  const feed = await activityFeed(t, h, { clockOffset: 0 });
  await feed.user('Verify error recovery', 2000);
  await feed.append({ type: 'system', subtype: 'api_error', timestamp: stamp(2100), retryInMs: 500, retryAttempt: 1 }); await feed.poll();
  assert.equal(s.completionWork.mainTurn(s.activitySnapshot).state, 'working');
  await feed.append({ type: 'assistant', uuid: 'api-error', timestamp: stamp(2200), isApiErrorMessage: true,
    message: { model: '<synthetic>', stop_reason: null, content: [{ type: 'text', text: 'API request failed.' }] } }); await feed.poll();
  assert.equal(s.completionWork.mainTurn(s.activitySnapshot).state, 'interrupted');
  assert.equal(s.codexActivity, 'interrupted'); assert.deepEqual(s.promptQueue.list(), []);
  h.now(2300);
  h.context.claudeActivity(h.project, s, { state: 'complete', sessionId: 'session', eventId: 'session:stop' });
  await s.activityMonitor.poll(); await Promise.resolve();
  assert.equal(s.completionWork.mainTurn(s.activitySnapshot).state, 'interrupted');
  assert.equal(s.codexActivity, 'interrupted'); assert.equal(h.alerts(), 0);
});

for (const kind of ['local', 'ssh']) for (const order of ['prefixes', 'batched-background', 'late-user']) {
  test(`Claude ${kind} real user round clears at its own end (${order}) while project completion waits for background work`, async t => {
    const h = await harness(t, kind, 'claude'), { s } = h, offset = kind === 'ssh' ? 100000 : 0;
    const prompt = recordedLine(16501), at = Date.parse(prompt.timestamp) + offset;
    const prefixEnd = order === 'batched-background' ? 16541 : 16532;
    s.activitySince = at - 1000; h.now(at);
    const feed = await activityFeed(t, h, { clockOffset: offset });
    h.write(`${prompt.message.content[0].text}\r`);
    let prefix = userRoundFixture.records.filter((_, index) => userRoundFixture.sourceLines[index] <= prefixEnd);
    if (order === 'late-user') prefix = [...prefix.filter(record => record !== prompt), prompt];
    for (const record of prefix) await feed.append(record);
    await feed.poll();
    assert.deepEqual(s.promptQueue.list(), [], 'the first end_turn retires the user prompt even if the same poll ends in background work');
    assert.equal(s.promptQueue.task.endedAt, Date.parse(recordedLine(16532).timestamp) + offset);
    assert.equal(s.completionWork.tasks.size, order === 'batched-background' ? 1 : 2);
    assert.equal(s.codexActivity, 'working', 'tracked background work still blocks the project alert');
    assert.equal(h.alerts(), 0); assert.equal(h.project.completionArmed, true);
    const rest = userRoundFixture.records.filter((_, index) => userRoundFixture.sourceLines[index] > prefixEnd && userRoundFixture.sourceLines[index] <= 16564);
    for (const record of rest) {
      h.now(Date.parse(record.timestamp) + offset);
      await feed.append(record); await feed.poll();
      assert.deepEqual(s.promptQueue.list(), [], 'notifications, their tools and system records cannot revive a completed user task');
    }
    assert.equal(s.codexActivity, 'complete'); assert.equal(s.completionWork.tasks.size, 0);
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1); assert.equal(h.project.unread, 1);
    h.store.acknowledge(h.project.id);
    const later = Date.parse(recordedLine(16564).timestamp) + 1000;
    for (const record of [
      { ...recordedLine(16550), timestamp: stamp(later), uuid: 'later-notice' },
      { type: 'user', timestamp: stamp(later + 1), uuid: 'later-reminder', isMeta: true, message: { content: '<system-reminder>Background context.</system-reminder>' } },
      { ...recordedLine(16562), timestamp: stamp(later + 2), uuid: 'later-background-end' },
    ]) {
      h.now(Date.parse(record.timestamp) + offset);
      await feed.append(record); await feed.poll();
      assert.deepEqual(s.promptQueue.list(), []);
    }
    s.promptQueue.changed(); s.completionWork.changed(); await Promise.resolve();
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.project.unread, 0);
    assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
  });
}

for (const kind of ['local', 'ssh']) test(`Claude ${kind} real queued inputs survive round ends and anonymous dequeues, and named/actual receipts pair once`, async t => {
  const h = await harness(t, kind, 'claude'), { s } = h, offset = kind === 'ssh' ? 100000 : 0;
  const first = recordedLine(16608), second = recordedLine(16609), at = Date.parse(first.timestamp);
  h.now(at + offset); s.activitySince = at + offset - 1000;
  const feed = await activityFeed(t, h, { clockOffset: offset });
  h.write(`${first.content}\r`);
  for (const record of [first, second, { ...first, timestamp: stamp(at + 90000) }]) await feed.append(record);
  await feed.poll();
  assert.equal(s.promptQueue.list().length, 3, 'the transcript pairs its first enqueue with the terminal echo, leaving distinct sends');
  h.now(at + offset + 120000); h.apply('complete', 'previous', at + offset - 1);
  assert.deepEqual(s.promptQueue.list().map(item => item.state), ['queued', 'queued', 'queued']);
  const record = async (value, when) => {
    h.now(when + offset); await feed.append({ ...value, timestamp: stamp(when) }); await feed.poll();
  };
  await record({ type: 'queue-operation', operation: 'dequeue' }, at + 120001);
  assert.equal(s.promptQueue.list().length, 3, 'an anonymous dequeue cannot select an arbitrary real input');
  await record({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content: first.content }, at + 120002);
  const accepted = s.promptQueue.list().find(item => item.state === 'working').id;
  await record({ type: 'user', uuid: 'accepted-first', promptSource: 'queued', origin: { kind: 'human' }, message: { content: first.content } }, at + 120003);
  assert.equal(s.promptQueue.list().find(item => item.state === 'working').id, accepted);
  assert.deepEqual(s.promptQueue.list().map(item => item.state), ['working', 'queued', 'queued'], 'the later transcript echo does not consume the next identical send');
  await feed.complete(at + offset + 120004, 'first');
  assert.deepEqual(s.promptQueue.list().map(item => item.text), [second.content, first.content]);
  assert.equal(h.alerts(), 0, 'the project still has recorded queued work');
  await record({ type: 'queue-operation', operation: 'dequeue', content: second.content }, at + 120005);
  await record({ type: 'user', uuid: 'accepted-second', promptSource: 'queued', message: { content: second.content } }, at + 120006);
  await feed.complete(at + offset + 120007, 'second');
  assert.deepEqual(s.promptQueue.list().map(item => item.text), [first.content]);
  await record({ type: 'user', uuid: 'accepted-third', promptSource: 'queued', message: { content: first.content } }, at + 120008);
  await feed.complete(at + offset + 120009, 'third');
  assert.deepEqual(s.promptQueue.list(), []); assert.equal(s.conversation.queue.length, 0);
  assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
  h.store.acknowledge(h.project.id);
  s.promptQueue.changed(); s.completionWork.changed(); await Promise.resolve();
  assert.equal(h.alerts(), 1); assert.equal(h.project.unread, 0); assert.equal(h.project.completionArmed, false);
});

test('a running Claude dev server lets its session card complete and cannot rearm it after acknowledgment', async t => {
  {
    const h = await harness(t, 'local', 'claude'), { s } = h;
    const record = { ...background('Bash', 'dev', 2050), message: { content: [
      { type: 'tool_use', name: 'Bash', id: 'dev', input: { command: 'cd /work/app && npm run dev', run_in_background: true } },
    ] } };
    h.write('Fix the app\r'); h.user('Fix the app');
    s.completionWork.record(record, 'claude');
    s.completionWork.record({ type: 'user', timestamp: stamp(2070), toolUseResult: { backgroundTaskId: 'server' },
      message: { content: [{ type: 'tool_result', tool_use_id: 'dev' }] } }, 'claude');
    h.apply('complete', 'parent', 2100);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.project.unread, 1); assert.equal(h.alerts(), 1);
    h.store.acknowledge(h.project.id);
    h.now(2050 + 2 * LOST_WORK_TIMEOUT); h.apply('complete', 'parent', 2100);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 1);
    s.completionWork.record(taskNotice('server', 2200), 'claude'); h.apply('complete', 'background', 2300);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 1);
  }
});

test('Claude completion waits for every background agent and command and the notification review turn', async t => {
  for (const kind of ['local', 'ssh']) {
    const h = await harness(t, kind, 'claude'), work = h.s.completionWork;
    h.write('finish all work\r'); h.user('finish all work', 2000);
    for (const [name, id] of [['Agent', 'agent'], ['Bash', 'shell']]) work.record(background(name, id, 2050), 'claude');
    h.apply('complete', 'main-stop', 2100);
    assert.equal(h.s.codexActivity, 'working'); assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
    work.record(taskNotice('agent', 2200), 'claude'); h.apply('complete', 'main-stop', 2100);
    assert.equal(h.s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
    work.record(taskNotice('shell', 2300), 'claude'); h.apply('complete', 'main-stop', 2100);
    assert.equal(h.s.codexActivity, 'working', 'completed tasks still have queued notification work');
    for (const id of ['agent', 'shell']) work.record(taskNotice(id, 2400, 'user'), 'claude');
    h.apply('complete', 'main-stop', 2100);
    assert.equal(h.s.codexActivity, 'working', 'delivery starts the parent review, not project completion');
    work.record({ type: 'assistant', uuid: 'review-stop', timestamp: stamp(2500), message: { stop_reason: 'end_turn', content: [] } }, 'claude');
    h.apply('complete', 'review-stop', 2500);
    assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.project.unread, 1); assert.equal(h.alerts(), 1);
    h.store.acknowledge(h.project.id);
    work.record(taskNotice('shell', 2600), 'claude'); work.record(taskNotice('shell', 2700, 'user'), 'claude');
    work.end(2800); h.apply('complete', 'late-review', 2800);
    assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 1, 'background callbacks never rearm completion');
  }
});

test('Claude orphan receipts and stopped services leave the badge state complete without rearming alerts', async t => {
  for (const kind of ['local', 'ssh']) {
    const h = await harness(t, kind, 'claude'), { s } = h, work = s.completionWork;
    const orphan = { ...taskNotice('old-shell', 1900), content: '<task-notification>\n<task-id>old-shell</task-id>\n<tool-use-id>old-launch</tool-use-id>\n<status>killed</status>\n<summary>Previous shell was stopped</summary>\n</task-notification>' };
    work.record({ type: 'system', subtype: 'compact_boundary', timestamp: stamp(1850) }, 'claude');
    work.record(orphan, 'claude');
    const service = { ...background('Bash', 'dev', 1920), message: { content: [
      { type: 'tool_use', name: 'Bash', id: 'dev', input: { command: 'cd /work/app && AGENTRIX_DATA_DIR=/scratch/profile AGENTRIX_TEST_HOME=1 npm run dev', run_in_background: true } },
    ] } };
    work.record(service, 'claude');
    work.record({ type: 'user', timestamp: stamp(1930), toolUseResult: { backgroundTaskId: 'server' },
      message: { content: [{ type: 'tool_result', tool_use_id: 'dev' }] } }, 'claude');
    const stopped = { ...taskNotice('server', 1940), content: '<task-notification>\n<task-id>server</task-id>\n<tool-use-id>dev</tool-use-id>\n<status>stopped</status>\n<summary>Previous shell did not finish before the session ended</summary>\n</task-notification>' };
    work.record(stopped, 'claude');
    work.record({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(1950) }, 'claude');
    work.record({ type: 'user', timestamp: stamp(1960), message: { content: stopped.content } }, 'claude');
    h.write('Finish the task\r'); h.user('Finish the task');
    work.record({ type: 'assistant', uuid: 'done', timestamp: stamp(2100), message: { stop_reason: 'end_turn', content: [] } }, 'claude');
    h.apply('complete', 'done', 2100);
    assert.equal(work.tasks.size, 0); assert.equal(work.notifications.size, 0);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.project.unread, 1);
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
    h.store.acknowledge(h.project.id);
    work.record({ ...orphan, timestamp: stamp(2200) }, 'claude');
    work.changed(); h.apply('complete', 'idle', 2300);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.project.unread, 0);
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
  }
});

test('queued terminal submissions block the gap between turns without consuming the project alert', async t => {
  const h = await harness(t);
  h.write('first task\r'); h.user('first task', 2050);
  h.now(2100); h.write('queued task\r');
  h.apply('complete', 'first', 2200);
  assert.equal(h.s.codexActivity, 'working'); assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
  h.user('queued task', 2300); h.apply('complete', 'first', 2200);
  assert.equal(h.s.codexActivity, 'working'); assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
  h.apply('complete', 'second', 2400);
  assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.project.unread, 1); assert.equal(h.alerts(), 1);
});

for (const kind of ['local', 'ssh']) for (const injectReset of [false, true]) {
  test(`Claude ${kind} named handoff completes accepted queued work once${injectReset ? ' alongside the real reset sequence' : ''}`, async t => {
    const h = await harness(t, kind, 'claude'), { s, project } = h;
    const fixture = require('./fixtures/claude-usage-reset.json');
    const offset = kind === 'ssh' ? 100000 : 0;
    s.activityClockOffset = offset;
    const record = (value, at) => {
      const row = { ...value, timestamp: stamp(at - offset) };
      s.completionWork.record(row, 'claude', offset);
      claudeConversation(s.conversation, row);
    };
    const automatic = at => fixture.records.slice(0, 3).forEach((row, index) => record(row, at + index));
    h.write('First task\r'); record({ type: 'user', uuid: 'first', message: { content: 'First task' } }, 2050);
    h.apply('working', null, 2050);
    h.now(2100); h.write('Real queued follow-up\r');
    record({ type: 'queue-operation', operation: 'enqueue', content: 'Real queued follow-up' }, 2101);
    if (injectReset) automatic(2120);
    h.apply('complete', 'first-stop', 2200);
    assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
    assert.deepEqual(s.promptQueue.list().map(item => [item.text, item.state]), [['Real queued follow-up', 'queued']]);
    h.now(23000);
    assert.equal(s.promptQueue.list().length, 1, 'accepted queue entries survive the unrecorded submission grace');
    h.apply('complete', 'first-stop', 2200);
    assert.equal(h.alerts(), 0);
    record({ type: 'queue-operation', operation: 'remove', content: 'Real queued follow-up', reason: 'absorbed_mid_turn' }, 23100);
    assert.equal(s.conversation.queue.length, 0);
    assert.equal(s.conversation.list.find(entry => entry.text === 'Real queued follow-up').at, 2101 - offset, 'the reading entry retains its send time');
    assert.deepEqual(s.promptQueue.list().map(item => item.state), ['working']);
    assert.equal(s.activityConfirmedInputAt, 23100, 'the handoff guards its own round using the main clock');
    h.apply('complete', 'first-stop', 2200);
    assert.equal(s.promptQueue.list().length, 1, 'an older completed round cannot consume this handoff');
    record({ type: 'assistant', uuid: 'last', message: { content: [], stop_reason: 'end_turn' } }, 23200);
    h.apply('complete', 'last', 23200);
    assert.equal(s.codexActivity, 'complete'); assert.equal(s.promptQueue.list().length, 0);
    assert.equal(project.unread, 1); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
    h.store.acknowledge(project.id);
    if (injectReset) automatic(23300);
    s.promptQueue.changed(); s.completionWork.changed();
    h.apply('working', 'background', 23400); h.apply('complete', 'background', 23500);
    await Promise.resolve();
    assert.equal(project.unread, 0); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
  });
}

for (const kind of ['local', 'ssh']) for (const flags of [{ isMeta: true }, { isCompactSummary: true }, { isVisibleInTranscriptOnly: true }]) for (const markedRemoval of [false, true]) {
  test(`review: Claude ${kind} ${markedRemoval ? 'withdraws a marked removal' : 'retracts a promoted receipt'} with ${Object.keys(flags)[0]} without consuming a real identical send or rearming`, async t => {
    const h = await harness(t, kind, 'claude'), { s, project } = h, text = 'Automatic neutral message';
    const offset = kind === 'ssh' ? 100000 : 0;
    s.activityClockOffset = offset;
    const record = (row, at, queueOnly = false) => {
      const value = { ...row, timestamp: stamp(at - offset) };
      s.completionWork.record(value, 'claude', offset);
      claudeConversation(s.conversation, value, undefined, { queueOnly });
      return value;
    };
    h.write('First real request\r'); record({ type: 'user', uuid: 'first', message: { content: 'First real request' } }, 2050);
    h.apply('working', null, 2050);
    record({ type: 'queue-operation', operation: 'enqueue', content: text }, 2100);
    record({ type: 'queue-operation', operation: 'remove', content: text, ...(markedRemoval ? flags : {}) }, 2150);
    h.now(2160); h.write(`${text}\r`);
    record({ type: 'queue-operation', operation: 'enqueue', content: text }, 2161);
    const actualId = s.conversation.queue[0].id;
    record({ type: 'user', uuid: 'automatic', message: { content: text }, ...flags }, 2180);
    assert.deepEqual(s.conversation.list.filter(entry => !entry.queued).map(entry => entry.text), ['First real request']);
    assert.equal(s.conversation.queue[0].id, actualId);
    assert.deepEqual(s.promptQueue.list().map(entry => [entry.text, entry.state]), [['First real request', 'working'], [text, 'queued']]);
    assert.notEqual(s.promptQueue.task?.text, text, 'the automatic task title is also withdrawn');
    record({ type: 'assistant', uuid: 'first-end', message: { content: [], stop_reason: 'end_turn' } }, 2200);
    h.apply('complete', 'first-end', 2200);
    assert.equal(h.alerts(), 0); assert.equal(h.armings(), 1);
    record({ type: 'queue-operation', operation: 'remove', content: text }, 2300);
    const accepted = record({ type: 'user', uuid: 'real-queued', promptSource: 'queued', message: { content: text } }, 2250, true);
    claudeConversation(s.conversation, accepted);
    assert.equal(s.conversation.list.find(entry => entry.id === actualId).receivedAt, 2300 - offset);
    assert.equal(s.activityConfirmedInputAt, 2300);
    h.apply('complete', 'old-end', 2290);
    assert.deepEqual(s.promptQueue.list().map(entry => entry.state), ['working']);
    record({ type: 'assistant', uuid: 'real-end', message: { content: [], stop_reason: 'end_turn' } }, 2400);
    h.apply('complete', 'real-end', 2400);
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1); assert.equal(project.unread, 1);
    h.store.acknowledge(project.id);
    s.promptQueue.changed(); s.completionWork.changed(); h.apply('working', 'background', 2450); h.apply('complete', 'background', 2500);
    await Promise.resolve();
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1); assert.equal(project.unread, 0);
    h.now(2600); h.write('Another real request\r'); record({ type: 'user', uuid: 'next-real', message: { content: 'Another real request' } }, 2650);
    record({ type: 'assistant', uuid: 'next-end', message: { content: [], stop_reason: 'end_turn' } }, 2700);
    h.apply('complete', 'next-end', 2700);
    assert.equal(h.alerts(), 2); assert.equal(h.armings(), 2); assert.equal(project.unread, 1);
  });
}

for (const agent of ['claude', 'codex']) for (const kind of ['local', 'ssh']) for (const readAtExpiry of [false, true]) {
  test(`${agent} ${kind} drops an unrecorded typed answer after grace and grants the deferred completion once${readAtExpiry ? ' despite a state read at expiry' : ''}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await harness(t, kind, agent), { s, project } = h;
    h.write('Finish the task\r'); h.user('Finish the task'); h.apply('working', 'parent', 2050);
    h.now(2100); h.write('Use the suggested option\r');
    assert.equal(s.promptQueue.items.at(-1).expires, Infinity, 'an answer waits while its round is running');
    h.now(2200); h.apply('complete', 'parent', 2200);
    await Promise.resolve();
    assert.equal(s.codexActivity, 'working'); assert.equal(project.unread, 0); assert.equal(h.alerts(), 0);
    assert.equal(project.completionArmed, true); assert.equal(h.armings(), 1);
    assert.equal(s.activitySnapshot.state, 'complete', 'the same parent completion is deferred');
    assert.deepEqual(s.promptQueue.list().map(item => item.text), ['Use the suggested option']);

    const grace = s.promptQueue.grace;
    h.now(2200 + grace - 1); t.mock.timers.tick(grace - 1);
    await Promise.resolve();
    assert.equal(s.codexActivity, 'working'); assert.equal(project.unread, 0); assert.equal(h.alerts(), 0);
    if (readAtExpiry) {
      h.now(2200 + grace); t.mock.timers.tick(1);
      assert.deepEqual(s.promptQueue.list(), [], 'a state read prunes the answer before the expiry timer fires');
    }
    // The queue timer has a 10 ms margin. No new lifecycle event grants this completion.
    h.now(2200 + grace + 10); t.mock.timers.tick(readAtExpiry ? 10 : 11);
    await Promise.resolve();
    assert.equal(s.codexActivity, 'complete'); assert.deepEqual(s.promptQueue.list(), []);
    assert.equal(project.unread, 1); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
    assert.equal(project.lastCompletedAt, 2200); assert.equal(project.completionArmed, false);

    s.promptQueue.changed(); s.completionWork.changed(); h.apply('complete', 'parent', 2200);
    await Promise.resolve();
    assert.equal(project.unread, 1); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
    h.store.acknowledge(project.id);
    s.promptQueue.changed(); s.completionWork.changed();
    h.apply('working', 'background', 2300); h.apply('complete', 'background', 2400);
    await Promise.resolve();
    assert.equal(s.codexActivity, 'complete'); assert.equal(project.unread, 0);
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1); assert.equal(project.completionArmed, false);
  });
}

for (const agent of ['claude', 'codex']) for (const kind of ['local', 'ssh']) for (const clockOffset of [kind === 'ssh' ? 100000 : 0, 2000, -2000]) {
  test(`${agent} ${kind} publishes working and completes each round once with clock offset ${clockOffset} ms`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await harness(t, kind, agent), { s, project } = h, feed = await activityFeed(t, h, { clockOffset, initialTurn: false });
    for (const [at, turnId] of [[1000000, 'first'], [1001000, 'next']]) {
      if (agent === 'codex') await feed.start(at, turnId);
      h.now(at); await feed.user(`Finish the ${turnId} task`, at);
      assert.equal(s.codexActivity, 'working', `snapshot ${s.activityRawSnapshot?.updatedAt}, input guard ${s.activityInputAt}`);
      assert.equal(s.activitySnapshot.state, 'working'); assert.equal(s.activitySnapshot.updatedAt, at);
      assert.equal(s.activityInputAt, at); assert.equal(s.activityConfirmedInputAt, at);
      assert.deepEqual(s.promptQueue.list().map(item => [item.state, item.at]), [['working', at]]);
      // Claude's prompt hook can arrive after the transcript; only it arms a CLI round without typed input.
      if (agent === 'claude') h.context.claudeActivity(project, s, { state: 'working', sessionId: 'session', eventId: `session:${turnId}`, prompt: `Finish the ${turnId} task` });
      h.now(at + 100); await feed.complete(at + 100, turnId);
      const count = turnId === 'first' ? 1 : 2;
      assert.equal(s.codexActivity, 'complete'); assert.deepEqual(s.promptQueue.list(), []);
      assert.equal(s.promptQueue.finishedAt, at + 100); assert.equal(project.lastCompletedAt, at + 100);
      assert.equal(project.unread, 1); assert.equal(h.alerts(), count); assert.equal(h.armings(), count);
      h.store.acknowledge(project.id);
      await feed.poll(); s.promptQueue.changed(); s.completionWork.changed(); await Promise.resolve();
      assert.equal(project.unread, 0); assert.equal(project.completionArmed, false);
      assert.equal(h.alerts(), count); assert.equal(h.armings(), count);
    }
  });
}

for (const kind of ['local', 'ssh']) {
  test(`Codex ${kind} publishes working when the prompt is recorded a millisecond after task_started`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await harness(t, kind), { s } = h, feed = await activityFeed(t, h, { initialTurn: false });
    await feed.start(1000000);
    h.now(1000001); await feed.user('Finish the task', 1000001);
    assert.equal(s.codexActivity, 'working', `snapshot ${s.activityRawSnapshot?.updatedAt}, input guard ${s.activityInputAt}`);
    assert.equal(s.activitySnapshot.updatedAt, 1000001); assert.equal(s.activityInputAt, 1000001);
    await feed.complete(1000000);
    assert.equal(s.codexActivity, 'working'); assert.equal(s.activitySnapshot.state, 'working');
    assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
    h.now(1000100); await feed.complete(1000100);
    assert.equal(s.codexActivity, 'complete'); assert.equal(h.alerts(), 1);
  });
}

for (const agent of ['claude', 'codex']) for (const kind of ['local', 'ssh']) for (const clockOffset of [kind === 'ssh' ? 100000 : 0, 2500, -2500]) for (const completionAt of [2099, 2200]) for (const readAtExpiry of [false, true]) {
  test(`${agent} ${kind} replays a deduplicated completion ${completionAt < 2100 ? 'before' : 'after'} the handled answer only when it expires${readAtExpiry ? ' in a state read' : ''} with clock offset ${clockOffset} ms`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await harness(t, kind, agent), { s, project } = h, feed = await activityFeed(t, h, { clockOffset });
    h.write('Finish the task\r'); await feed.user('Finish the task', 2000);
    h.now(2100); h.write('Use the suggested option\r');
    h.now(2200); await feed.complete(completionAt);
    assert.equal(s.activityRawSnapshot.state, 'complete'); assert.equal(s.activityRawSnapshot.updatedAt, completionAt);
    assert.equal(s.activityInputAt, 2100); assert.equal(s.codexActivity, 'working');
    assert.equal(project.unread, 0); assert.equal(h.alerts(), 0); assert.equal(h.armings(), 1);
    assert.deepEqual(s.promptQueue.list().map(item => item.text), ['Use the suggested option']);
    const changes = feed.changes();
    await feed.poll();
    assert.equal(feed.changes(), changes, 'an identical poll cannot rescue the rejected completion');

    const grace = s.promptQueue.grace;
    h.now(2200 + grace - 1); t.mock.timers.tick(grace - 1); await Promise.resolve();
    assert.equal(s.codexActivity, 'working'); assert.equal(project.unread, 0); assert.equal(h.alerts(), 0);
    if (readAtExpiry) {
      h.now(2200 + grace); t.mock.timers.tick(1);
      assert.deepEqual(s.promptQueue.list(), []);
    }
    h.now(2200 + grace + 10); t.mock.timers.tick(readAtExpiry ? 10 : 11); await Promise.resolve();
    assert.equal(s.activityInputAt, 2000, 'only the unrecorded answer loses its input guard');
    assert.equal(s.codexActivity, 'complete'); assert.deepEqual(s.promptQueue.list(), []);
    assert.equal(project.unread, 1); assert.equal(project.lastCompletedAt, completionAt);
    assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1); assert.equal(project.completionArmed, false);
    await feed.poll(); s.promptQueue.changed(); s.completionWork.changed(); await Promise.resolve();
    assert.equal(feed.changes(), changes); assert.equal(project.unread, 1); assert.equal(h.alerts(), 1);
    h.store.acknowledge(project.id);
    t.mock.timers.tick(grace + 10); await feed.poll(); await Promise.resolve();
    assert.equal(project.unread, 0); assert.equal(h.alerts(), 1); assert.equal(h.armings(), 1);
  });
}

for (const agent of ['claude', 'codex']) for (const kind of ['local', 'ssh']) for (const clockOffset of [kind === 'ssh' ? 100000 : 0, 2500, -2500]) for (const completionAt of [2099, 2200]) {
  test(`${agent} ${kind} preserves a recorded new prompt's guard when an unrecorded answer after completion at ${completionAt} expires with clock offset ${clockOffset} ms`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await harness(t, kind, agent), { s, project } = h, feed = await activityFeed(t, h, { clockOffset });
    h.write('Finish the task\r'); await feed.user('Finish the task', 2000);
    h.now(2100); h.write('Use the suggested option\r');
    h.now(2200); await feed.complete(completionAt);
    h.now(2300); h.write('A real new task\r'); await feed.user('A real new task', 2299);
    assert.equal(s.activityConfirmedInputAt, 2300, 'receipt preserves the handled input time even if the transcript timestamp is older');
    h.now(2200 + s.promptQueue.grace + 10); t.mock.timers.tick(s.promptQueue.grace + 10);
    await Promise.resolve();
    assert.equal(s.activityInputAt, 2300); assert.equal(s.codexActivity, 'working');
    assert.deepEqual(s.promptQueue.list().map(item => item.text), ['A real new task']);
    assert.equal(project.unread, 0); assert.equal(h.alerts(), 0); assert.equal(h.armings(), 1); assert.equal(project.completionArmed, true);
    h.apply('complete', 'parent', completionAt); s.promptQueue.changed(); s.completionWork.changed(); await Promise.resolve();
    assert.equal(s.codexActivity, 'working'); assert.equal(project.unread, 0); assert.equal(h.alerts(), 0);
    h.apply('complete', 'new-task', 2400);
    assert.equal(s.codexActivity, 'complete'); assert.equal(project.unread, 1); assert.equal(h.alerts(), 1);
  });
}

test('a terminal cannot consume unread or notify until all other project terminals complete', async t => {
  const h = await harness(t);
  const id = h.store.addTerminal(h.project.id);
  const other = { ...h.s, terminalId: id, codexActivity: 'working', promptQueue: new PromptQueue(), completionWork: new CompletionWork() };
  h.sessions.set(id, other); t.after(() => other.completionWork.reset());
  h.write('parallel work\r'); h.user('parallel work', 2050); h.apply('complete', 'first', 2200);
  assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.project.unread, 0); assert.equal(h.project.lastCompletedAt, null);
  assert.equal(h.project.completionArmed, true); assert.equal(h.alerts(), 0);
  h.context.applyActivity(h.project, other, { state: 'complete', threadId: 'other', turnId: 'last', updatedAt: 2300 });
  assert.equal(h.project.unread, 1); assert.equal(h.project.lastCompletedAt, 2300); assert.equal(h.alerts(), 1);
});

test('Codex parent completion waits for child handbacks and review while leftover shell sessions remain open', async t => {
  const { CodexActivityReader } = require('../electron/codex-activity.cjs');
  const h = await harness(t), reader = new CodexActivityReader(h.project.path, undefined, 1000, {
    onRecord(record) { h.s.completionWork.record(record, 'codex'); codexConversation(h.s.conversation, record); },
  });
  reader.snapshot = { threadId: 'parent', turnId: null, state: 'unknown', updatedAt: 0 };
  const feed = (type, payload, at) => reader.record({ type, timestamp: stamp(at), payload });
  const apply = () => h.context.applyActivity(h.project, h.s, reader.snapshot);
  h.write('complete every subtask\r');
  feed('event_msg', { type: 'task_started', turn_id: 'first' }, 2050);
  feed('event_msg', { type: 'user_message', message: 'complete every subtask' }, 2050);
  feed('response_item', { type: 'function_call', name: 'spawn_agent', call_id: 'spawn', arguments: '{"task_name":"child"}' }, 2100);
  feed('response_item', { type: 'function_call_output', call_id: 'spawn', output: '{"task_name":"/root/child"}' }, 2150);
  feed('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'shell', input: 'text(await tools.exec_command({cmd:"check"}))' }, 2200);
  feed('response_item', { type: 'custom_tool_call_output', call_id: 'shell', output: [
    { type: 'input_text', text: 'Script completed\nOutput:\n' },
    { type: 'input_text', text: '{"session_id":77717,"wall_time_seconds":10,"output":"running"}' },
  ] }, 2250);
  feed('event_msg', { type: 'task_complete', turn_id: 'first' }, 2300); apply();
  assert.equal(h.s.codexActivity, 'working'); assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
  feed('response_item', { type: 'agent_message', author: '/root/child', content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/child\nPayload:\nDone' }] }, 2400); apply();
  assert.equal(h.s.codexActivity, 'working', 'the parent still owes its child-result review');
  feed('event_msg', { type: 'task_started', turn_id: 'review' }, 2450);
  feed('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'poll', input: 'text(await tools.write_stdin({session_id:77717}))' }, 2500);
  feed('response_item', { type: 'custom_tool_call_output', call_id: 'poll', output: [{ type: 'input_text', text: '{"session_id":77717,"wall_time_seconds":1,"output":"running"}' }] }, 2550);
  apply(); assert.equal(h.s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
  feed('event_msg', { type: 'task_complete', turn_id: 'review' }, 2600); apply();
  assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.project.unread, 1); assert.equal(h.alerts(), 1);
});

test('a lost background task times out to interrupted without unread, success notification or callback rearming', async t => {
  const h = await harness(t, 'local', 'claude');
  h.write('check background work\r'); h.user('check background work');
  h.s.completionWork.record(background('Agent', 'lost', 2050), 'claude');
  h.apply('complete', 'stop', 2100);
  assert.equal(h.s.codexActivity, 'working'); assert.equal(h.project.completionArmed, true);
  h.now(2050 + LOST_WORK_TIMEOUT - 1); h.apply('complete', 'stop', 2100);
  assert.equal(h.s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
  h.now(2050 + LOST_WORK_TIMEOUT);
  h.apply('complete', 'stop', 2100);
  assert.equal(h.s.codexActivity, 'interrupted'); assert.equal(h.project.completionArmed, false);
  assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
  h.s.completionWork.record(taskNotice('lost', 2200), 'claude');
  h.apply('complete', 'late-stop', 2300);
  assert.equal(h.project.unread, 0); assert.equal(h.alerts(), 0);
});





for (const kind of ['local', 'ssh']) test(`${kind} project waits for children while its Main card is interrupted; callbacks stay disarmed`, async t => {
  const h = await harness(t, kind), { s } = h;
  h.write('Finish the work\r'); h.user('Finish the work');
  s.completionWork.start('child', 2050);
  h.apply('interrupted', 'main', 2100);
  assert.equal(s.codexActivity, 'working');
  assert.equal(s.completionWork.mainTurn(s.activitySnapshot).state, 'interrupted');
  assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 0);
  const armed = h.armings();
  s.completionWork.finish('child'); s.completionWork.changed();
  assert.equal(s.codexActivity, 'interrupted');
  assert.equal(s.completionWork.mainTurn(s.activitySnapshot).state, 'interrupted');
  h.apply('complete', 'background', 2200); h.store.acknowledge(h.project.id);
  s.promptQueue.changed(); s.completionWork.changed(); await Promise.resolve();
  assert.equal(h.armings(), armed); assert.equal(h.alerts(), 0); assert.equal(h.project.unread, 0);
  assert.equal(h.project.completionArmed, false);
});

test('an interrupted main round with no pending work interrupts the project', async t => {
  const h = await harness(t), { s } = h;
  h.write('Do the task\r'); h.user('Do the task'); h.apply('interrupted', 'main', 2100);
  assert.equal(s.codexActivity, 'interrupted');
  assert.equal(s.completionWork.mainTurn(s.activitySnapshot).state, 'interrupted');
  assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 0);
});









test('native process exit cancels its pending work and alert without waiting for the fallback', async t => {
  const h = await harness(t, 'local', 'claude'), { s, context } = h;
  let exited;
  s.native = { registry: { close() {} } };
  h.write('background work\r'); h.user('background work');
  s.completionWork.start('pending-native-task', 2000); h.apply('complete', 'parent', 2100);
  s.terminal = { onData() {}, onExit: callback => { exited = callback; } };
  Object.assign(context, { nativeSessions: null, stopUsageAccount() {}, restorePlans: new Map(), quitting: false,
    startupErrors: new Map(), bindDispatchInbox() {}, captureBranch() {}, endSkillSession() {}, routing: { endSession() {} } });
  createTerminalLifecycle(context).bindTerminalEvents(s, h.project, {});
  exited({ exitCode: 0 });
  assert.equal(s.completionWork.tasks.size, 0); assert.equal(s.completionWork.timer, null); assert.equal(s.activitySnapshot, null);
  assert.equal(s.cliActive, false); assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 0);
});

test('actual activity + store alerts once per input, stays quiet after acknowledgment and automatically acknowledges next send', async t => {
  for (const kind of ['local', 'ssh']) for (const agent of ['codex', 'claude']) {
    const h = await harness(t, kind, agent);
    h.write('first task\r'); h.user('first task');
    h.apply('working', null, 2100); h.apply('complete', 'first', 2200);
    assert.equal(h.alerts(), 1); assert.equal(h.project.unread, 1);
    h.store.acknowledge(h.project.id);
    h.apply('complete', 'first', 2200); // duplicate callback
    h.apply('working', null, 2300); // idle/background work
    h.apply('complete', 'background', 2400); // distinct background completion
    assert.equal(h.alerts(), 1); assert.equal(h.project.unread, 0); assert.equal(h.project.completionArmed, false);
    assert.ok(h.project.seenEvents.includes('thread:background'));
    h.now(2500); h.write('second task\r'); h.user('second task'); h.apply('complete', 'second', 2600);
    assert.equal(h.alerts(), 2); assert.equal(h.project.unread, 1);
    h.now(2700); h.write('third task\r'); h.user('third task');
    assert.equal(h.project.unread, 0, 'real terminal IPC acknowledges the preceding result');
    h.apply('complete', 'second', 2600); // stale completion cannot consume third input
    assert.equal(h.project.completionArmed, true);
    h.apply('complete', 'third', 2800);
    assert.equal(h.alerts(), 3); assert.equal(h.project.unread, 1);
    h.now(2900); h.write('interrupted task\r'); h.user('interrupted task'); h.apply('interrupted', null, 3000);
    h.apply('complete', 'after-interruption', 3100);
    assert.equal(h.alerts(), 3); assert.equal(h.project.completionArmed, false);
    h.now(3200); h.write('fresh task after interruption\r'); h.user('fresh task after interruption'); h.apply('complete', 'recovery', 3300);
    assert.equal(h.alerts(), 4); assert.equal(h.project.unread, 1);
    const persisted = JSON.parse(await fs.readFile(h.store.filename, 'utf8')).projects[0];
    assert.equal(persisted.completionArmed, false); assert.equal(persisted.unread, 1);
  }
});

test('Codex received user records preserve command-line, recalled and custom-command rounds without rearming replayed history', async t => {
  for (const kind of ['local', 'ssh']) {
    const h = await harness(t, kind);
    h.s.activityClockOffset = kind === 'ssh' ? 100000 : 0;
    const remoteAt = at => at - h.s.activityClockOffset;
    // First command-line prompt is received after CLI startup; no active-terminal key event exists for it.
    h.user('initial command-line task', remoteAt(2000));
    h.apply('complete', 'initial', 2100); h.store.acknowledge(h.project.id);
    h.s.conversation.reset(); h.user('initial command-line task', remoteAt(2000));
    h.user('older history', remoteAt(900));
    h.apply('working', null, 2200); h.apply('complete', 'idle', 2300);
    assert.equal(h.alerts(), 1); assert.equal(h.project.completionArmed, false);
    for (const [keys, prompt, at] of [['\x1b[A\r', 'recalled task', 3000], ['/custom-task\r', 'expanded custom task', 4000]]) {
      h.now(at); h.write(keys);
      assert.equal(h.project.completionArmed, false, 'an unknown menu choice/slash command alone is not a round');
      h.user(prompt, remoteAt(at + 1)); h.apply('complete', `turn-${at}`, at + 100);
      h.store.acknowledge(h.project.id);
    }
    assert.equal(h.alerts(), 3);
    h.user('late prompt from already completed work', remoteAt(4050));
    h.apply('complete', 'late-background', 4300);
    assert.equal(h.alerts(), 3); assert.equal(h.project.unread, 0);
    codexConversation(h.s.conversation, { type: 'event_msg', timestamp: new Date(remoteAt(4500)).toISOString(),
      payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'modern-user', content: [{ type: 'input_text', text: 'modern prompt' }] } } });
    h.apply('complete', 'modern-turn', 4600);
    assert.equal(h.alerts(), 4);
    h.s.conversation.put({ id: 'answer', role: 'user', answer: true, at: remoteAt(5000), text: 'permission answer' });
    assert.equal(h.project.completionArmed, false);
  }
});

test('Claude UserPromptSubmit arms actual rounds, while local commands, duplicate hooks and generic working snapshots do not', async t => {
  for (const kind of ['local', 'ssh']) {
    const h = await harness(t, kind, 'claude');
    const hook = (state, id, prompt) => h.context.claudeActivity(h.project, h.s, { state, eventId: `session:${id}`, sessionId: 'session', prompt });
    hook('working', 'start', 'first actual prompt'); h.now(2100); hook('complete', 'stop');
    h.store.acknowledge(h.project.id);
    hook('working', 'start', 'first actual prompt'); hook('complete', 'background-stop');
    assert.equal(h.alerts(), 1); assert.equal(h.project.unread, 0);
    hook('working', 'local-command', '/context'); hook('complete', 'local-command-stop');
    assert.equal(h.project.completionArmed, false);
    h.now(2300); hook('working', 'custom-command', '/custom-task');
    h.now(2400); hook('complete', 'custom-stop');
    assert.equal(h.alerts(), 2);
  }
});

test('restore routes Claude to its own local/SSH gate and only interrupted work arms completion', async t => {
  const id = '00000000-0000-4000-8000-000000000001';
  for (const kind of ['local', 'ssh']) for (const interrupted of [false, true]) {
    const h = await harness(t, kind, 'claude'), writes = [], follows = [];
    h.store.setRestore(h.s.terminalId, { agent: 'claude', threadId: id, interrupted });
    Object.assign(h.s, { ready: true, cliActive: false, claudeAvailable: true, codexAvailable: false,
      gate: { input: text => writes.push(['input', text]), afterPrompt: text => writes.push(['afterPrompt', text]) },
      terminal: { request: () => assert.fail('Claude must never request Codex resume-info') } });
    h.context.followClaudeSession = async (...args) => follows.push(args);
    h.context.restorePlans.set(h.s.terminalId, { codex: true });
    await h.context.resumeAfterPrompt(h.project, h.s);
    assert.deepEqual(writes, [[kind === 'ssh' ? 'input' : 'afterPrompt', `claude --resume ${id}${interrupted ? ' "继续"' : ''}\r`]]);
    assert.equal(follows.length, kind === 'ssh' ? 0 : 1); assert.equal(h.s.claudeResumeId, id);
    assert.equal(h.project.completionArmed, interrupted);
    // Exercise the real activity/store boundary after restart, with no new manually typed prompt.
    h.s.cliActive = true; h.apply('complete', 'restored', 3000);
    assert.equal(h.alerts(), interrupted ? 1 : 0);
    h.store.acknowledge(h.project.id); h.apply('working', null, 3100); h.apply('complete', 'background', 3200);
    assert.equal(h.alerts(), interrupted ? 1 : 0);
  }
});

test('restore preserves plan/readiness/input safeguards and the recorded newest-Claude fallback', async t => {
  for (const change of ['no-plan', 'not-ready', 'dirty', 'active', 'not-installed', 'terminal-only']) {
    const h = await harness(t, 'ssh', 'claude'), writes = [];
    h.store.setRestore(h.s.terminalId, { agent: 'claude' });
    Object.assign(h.s, { ready: true, cliActive: false, claudeAvailable: true, gate: { input: text => writes.push(text) } });
    h.context.restorePlans.set(h.s.terminalId, { codex: true });
    if (change === 'no-plan') h.context.restorePlans.clear();
    if (change === 'not-ready') h.s.ready = false;
    if (change === 'dirty') h.s.inputDirty = true;
    if (change === 'active') h.s.cliActive = true;
    if (change === 'not-installed') h.s.claudeAvailable = false;
    if (change === 'terminal-only') h.context.restorePlans.set(h.s.terminalId, { codex: false });
    await h.context.resumeAfterPrompt(h.project, h.s);
    assert.deepEqual(writes, [], change);
  }
  const h = await harness(t, 'ssh', 'claude'), writes = [];
  h.store.setRestore(h.s.terminalId, { agent: 'claude' });
  Object.assign(h.s, { ready: true, cliActive: false, claudeAvailable: true, gate: { input: text => writes.push(text) } });
  h.context.restorePlans.set(h.s.terminalId, { codex: true });
  await h.context.resumeAfterPrompt(h.project, h.s);
  assert.deepEqual(writes, ['claude --continue\r']);
});

test('local and remote Codex restoreTerminal routes continuation without a shell', async t => {
  for (const kind of ['local', 'ssh']) for (const interrupted of [true, false]) {
    const h = await harness(t, kind), starts = [], sent = [];
    h.store.setRestore(h.s.terminalId, { agent: 'codex', threadId: '00000000-0000-4000-8000-000000000002', codex: true, interrupted });
    h.context.nativeSessions = { start: async (...args) => { starts.push(args); return { runtimeSessionId: 'restored' }; },
      async continueInterrupted(id, runtime, beforeSend) { beforeSend(); sent.push([id, runtime]); h.store.expectCompletion(h.project.id); } };
    h.context.startupErrors = new Map();
    await h.context.restoreTerminal(h.s.terminalId);
    assert.equal(starts.length, 1); assert.equal(starts[0][0], h.s.terminalId);
    assert.equal(starts[0][1].agent, 'codex'); assert.equal(starts[0][1].resume, true);
    assert.equal(h.project.completionArmed, interrupted); assert.equal(sent.length, interrupted ? 1 : 0);
    if (interrupted) assert.notEqual(h.store.findTerminal(h.s.terminalId).record.restore.interrupted, true);
  }
});

test('the local-only Claude session follower rejects SSH before accessing any local transcript', async t => {
  const h = await harness(t, 'ssh', 'claude');
  h.context.findClaudeSession = () => assert.fail('must not look for remote Claude sessions locally');
  defineMain(h.context, 'followClaudeSession');
  assert.equal(await h.context.followClaudeSession(h.project, h.s, 'remote-session'), false);
});

test('two SSH Claude terminals restore their own recorded conversations through their own gates', async t => {
  const h = await harness(t, 'ssh', 'claude'), writes = [];
  const secondId = h.store.addTerminal(h.project.id);
  const second = { terminalId: secondId };
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  [h.s, second].forEach((s, index) => {
    Object.assign(s, { ready: true, inputDirty: false, cliActive: false, claudeAvailable: true, codexAvailable: false,
      gate: { input: command => writes.push([s.terminalId, command]) },
      terminal: { request: () => assert.fail('no extra remote query or login is needed') } });
    h.sessions.set(s.terminalId, s);
    h.store.setRestore(s.terminalId, { agent: 'claude', threadId: ids[index] });
    h.context.restorePlans.set(s.terminalId, { codex: true });
  });
  await Promise.all([h.context.resumeAfterPrompt(h.project, h.s), h.context.resumeAfterPrompt(h.project, second)]);
  assert.deepEqual(writes, [[h.s.terminalId, `claude --resume ${ids[0]}\r`], [secondId, `claude --resume ${ids[1]}\r`]]);
  assert.equal(h.s.claudeResumeId, ids[0]); assert.equal(second.claudeResumeId, ids[1]);
});

test('desktop task fixture emits a fresh received prompt that completes through the real reader and store, and releases its shell', async t => {
  const { runDesktopTask } = await import('./helpers/desktop-task-fixture.mjs');
  for (const observationFails of [false, true]) {
    const h = await harness(t, 'local', 'claude'), home = path.join(h.project.path, 'claude-home'), waits = [], records = [];
    const startedAt = Date.now();
    h.s.cliActive = false;
    let script, session;
    const hook = (state, id, extra = {}) => h.context.claudeActivity(h.project, h.s, { state, sessionId: session, eventId: `${session}:${id}`, ...extra });
    const page = { evaluate: async (_callback, args) => {
      if (args) {
        assert.equal(args.id, h.project.id);
        const file = /^& '(.+)'\r$/.exec(args.command)?.[1];
        assert.ok(file, 'the terminal runs the fixture script');
        script = await fs.readFile(file, 'utf8'); session = path.basename(file, '.ps1');
        // The script reports the shell as the wrapper does, then sends each hook through the real hook script.
        assert.ok(script.includes("Send-AgentrixEvent 'agent-started' -Agent 'claude'"));
        assert.ok(script.includes("Send-AgentrixEvent 'agent-exited' -Agent 'claude'"));
        assert.ok(script.includes('Test-Path -LiteralPath'));
        assert.deepEqual([...script.matchAll(/-Kind (\w+)/g)].map(match => match[1]), ['start', 'stop', 'stop', 'notify']);
        assert.ok(script.includes('"prompt":"Run desktop test task fixture-input-turn."'));
        // Simulate only shell startup, leaving notification arming to the real hook and store path below.
        h.s.cliActive = true; h.s.activitySince = Date.now(); h.now(h.s.activitySince);
        return;
      }
      return { value: { projects: [{ ...h.project, agent: h.s.agent, cliActive: h.s.cliActive, codexActivity: h.s.codexActivity, shellReady: !h.s.cliActive }] } };
    } };
    const waitFor = async (predicate, label) => {
      waits.push(label);
      if (label === 'offline task starts with its prompt') {
        h.now(h.s.activitySince + 100);
        hook('working', 'start', { prompt: 'Run desktop test task fixture-input-turn.' });
        assert.equal(h.project.completionArmed, true, 'the received prompt arms the round');
      }
      if (label === 'interactive parent task completion') {
        // The round's records are read by the real transcript reader from the file the fixture wrote.
        const { TranscriptTail } = require('../electron/agent-actions.cjs');
        await new TranscriptTail(path.join(home, 'projects', 'desktop-task', session + '.jsonl')).read(record => records.push(record));
        h.now(h.s.activitySince + 200);
        hook('complete', 'stop');
        if (observationFails) throw new Error('completion observation failed');
      }
      if (label === 'the repeated Stop and the idle notification are sent') {
        h.now(h.s.activitySince + 300);
        hook('complete', 'stop-again');
        // claude-hook.ps1 sends nothing for an idle_prompt notification, so the host sees only the repeated Stop.
        await assertIdlePowerShellHook();
        assert.ok(script.includes('idle_prompt'));
        await fs.writeFile(path.join(home, 'projects', 'desktop-task', session + '.quiet'), 'sent');
      }
      if (label === 'offline task returns to shell') {
        assert.equal(await fs.readFile(path.join(home, 'projects', 'desktop-task', session + '.done'), 'utf8'), '');
        h.s.cliActive = false;
      }
      assert.equal(await predicate(), true, label);
    };
    const running = runDesktopTask(page, h.project, home, 'fixture-input-turn', waitFor);
    if (observationFails) await assert.rejects(running, /completion observation failed/);
    else await running;
    assert.deepEqual(records.map(record => record.type + ':' + (record.message.stop_reason || '')), ['user:', 'assistant:end_turn']);
    const [prompt, reply] = records;
    assert.equal(prompt.message.content, 'Run desktop test task fixture-input-turn.');
    assert.equal(prompt.sessionId, session); assert.equal(prompt.cwd, h.project.path);
    assert.ok(Date.parse(prompt.timestamp) >= startedAt && Date.parse(prompt.timestamp) <= Date.parse(reply.timestamp), 'the received prompt is fresh and precedes the reply');
    // One completion: the repeated Stop and the idle notification neither notify again nor arm.
    assert.equal(h.project.unread, 1); assert.equal(h.project.completionArmed, false); assert.equal(h.alerts(), 1);
    assert.equal(h.project.lastCompletedAt, h.s.activitySince + 200);
    assert.equal(h.s.codexActivity, 'complete');
    assert.equal(await fs.readFile(path.join(home, 'projects', 'desktop-task', session + '.done'), 'utf8'), '', 'finally releases the occupied shell on success or failure');
    assert.deepEqual(waits, ['offline task starts with its prompt', 'interactive parent task completion',
      ...(observationFails ? [] : ['the repeated Stop and the idle notification are sent', 'offline task returns to shell'])]);
  }
});

test('visual smoke fixture records arm only its two fresh submissions, while duplicate completion and reopened history stay quiet', async t => {
  const h = await harness(t, 'local', 'claude'), session = '00000000-0000-4000-8000-000000000003';
  // Take just the real smoke's hook calls, in order, without importing its GUI runner.
  const source = await fs.readFile(path.join(__dirname, '../scripts/visual-smoke.mjs'), 'utf8');
  const calls = [...source.matchAll(/await hook\('(\w+)'(?:, (\{[^\n]*?\}))?\);/g)].map(match => ({ kind: match[1], payload: match[2] ? new Function(`return ${match[2]};`)() : {} }));
  assert.deepEqual(calls.map(call => call.kind), ['start', 'stop', 'stop', 'notify', 'start', 'stop']);
  assert.equal(calls[3].payload.notification_type, 'idle_prompt');
  // claude-hook.ps1 turns start/stop into working/complete and drops an idle_prompt notification before it reaches the host.
  await assertIdlePowerShellHook();
  const states = { start: 'working', stop: 'complete' }, prompts = [];
  for (let index = 0; index < calls.length; index++) {
    const { kind, payload } = calls[index];
    h.now(2000 + index * 100);
    if (kind !== 'notify') {
      if (kind === 'start') prompts.push(payload.prompt);
      h.context.claudeActivity(h.project, h.s, { state: states[kind], sessionId: session, eventId: `${session}:${index}`, prompt: payload.prompt });
    }
    // 0 and 4 are the two fresh submissions; every other call is a completion, a repeat or the dropped idle notification.
    if (index === 0 || index === 4) {
      assert.equal(h.s.codexActivity, 'working'); assert.equal(h.project.completionArmed, true);
    } else {
      assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.project.completionArmed, false);
    }
    assert.equal(h.alerts(), index === 0 ? 0 : index < 5 ? 1 : 2);
    if (index === 1) h.store.acknowledge(h.project.id);
    if (index >= 2 && index <= 3) assert.equal(h.project.unread, 0, 'duplicate completion cannot rearm the acknowledged result');
  }
  assert.deepEqual(prompts, ['验证独立项目的任务状态', '继续验证下一轮任务完成后的提醒']);
  assert.equal(h.project.unread, 1); assert.equal(h.project.lastCompletedAt, 2500);
  h.store.acknowledge(h.project.id);
  // Reopened history: the earlier round's Stop, replayed after the terminal reopened, is older than it and never completes.
  h.s.activitySince = 2600; h.s.activityPromptAt = 0; h.now(2700);
  h.context.claudeActivity(h.project, h.s, { state: 'complete', sessionId: session, eventId: `${session}:replayed`, sentAt: 2500 });
  assert.equal(h.alerts(), 2); assert.equal(h.project.unread, 0); assert.equal(h.project.completionArmed, false);
});

test('role completion replay clears working state even after a local slash command or compact session hook', async t => {
  for (const interruption of ['local-before-end', 'local-during-end', 'compact']) {
    const h = await harness(t, 'local', 'claude'), { s, project, context } = h;
    const calls = new AgentCalls({ terminalId: s.terminalId, local: true, now: () => context.Date.now(), dispatchAlive: () => true });
    s.calls = calls; s.sessionKey = 'cap'; s.claudeSessionId = 'provider';
    Object.assign(context, { AgentCalls, os: { homedir: context.memoryDir }, claudeConfigDir: context.memoryDir,
      send() {}, rememberClaudeSource() {}, callsOf: () => calls });
    Object.assign(context, createDispatchIntake(context));
    defineMain(context, 'replayCompletion');
    context.bindDispatchInbox(s, project);
    t.after(() => { context.disposeDispatchInbox(); calls.dispose(); });
    let serial = 0;
    const hook = (state, extra = {}) => context.claudeActivity(project, s, { state, sessionId: 'provider',
      eventId: `provider:ev-${++serial}`, sentAt: context.Date.now(), ...extra });
    const runId = context.randomUUID();
    const dispatch = value => context.acceptDispatchEvent(s, project, { projectId: s.terminalId, sessionKey: s.sessionKey, ...value });
    hook('working', { prompt: 'Run background role' });
    dispatch({ type: 'dispatch-declared', id: runId, agent: 'claude', role: '执行', title: 'Worker', cwd: project.path, worktree: project.path,
      requested: { model: 'opus', effort: 'high', fast: true }, helperPid: 12345, source: 'dispatch', at: context.Date.now() });
    h.now(2050); hook('complete');
    assert.equal(s.cliState.state, 'idle'); assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
    if (interruption === 'local-before-end') {
      h.now(2100); hook('working', { prompt: '/status' });
      h.now(2110); hook('complete');
      assert.equal(s.cliState.state, 'idle'); assert.equal(s.codexActivity, 'working');
      h.now(2200); dispatch({ type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0, model: 'opus', effort: 'high', fast: true,
        endedAt: 2200, outputTokens: null, activeMs: null });
    } else if (interruption === 'local-during-end') {
      h.now(2100); hook('working', { prompt: '/status' });
      h.now(2105); dispatch({ type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0, model: 'opus', effort: 'high', fast: true,
        endedAt: 2105, outputTokens: null, activeMs: null });
      assert.equal(s.codexActivity, 'working', 'while local command runs the replay waits');
      h.now(2110); hook('complete');
    } else {
      h.now(2100); hook('session', { sessionSource: 'compact' });
      h.now(2200); dispatch({ type: 'dispatch-end', id: runId, reason: 'exit', exitCode: 0, model: 'opus', effort: 'high', fast: true,
        endedAt: 2200, outputTokens: null, activeMs: null });
    }
    assert.equal(s.codexActivity, 'complete', interruption);
    assert.equal(s.cliState.state, 'idle', interruption);
    h.store.acknowledge(project.id);
    const alertsAfter = h.alerts(), armingsAfter = h.armings();
    h.now(2300); hook('working', { prompt: '/status' }); h.now(2310); hook('complete');
    context.replayCompletion(project, s);
    assert.equal(h.alerts(), alertsAfter, 'local command and replay never rearm completion');
    assert.equal(h.armings(), armingsAfter);
  }
});

test('Claude Stop poll still settles codexActivity when an idle-state hook advances revision mid-poll', async t => {
  const h = await harness(t, 'local', 'claude'), { s, project, context } = h;
  s.claudeSessionId = 'provider';
  let finishPoll;
  s.activityMonitor = { poll: () => new Promise(resolve => { finishPoll = resolve; }) };
  let serial = 0;
  const hook = (state, extra = {}) => context.claudeActivity(project, s, { state, sessionId: 'provider',
    eventId: `provider:poll-${++serial}`, sentAt: context.Date.now(), ...extra });
  hook('working', { prompt: 'Answer owner' });
  assert.equal(s.codexActivity, 'working');
  h.now(2050); hook('complete');
  assert.equal(s.cliState.state, 'idle'); assert.equal(s.codexActivity, 'working');
  // A compact SessionStart advances revision and cliStateMeta.at while leaving cliState idle.
  h.now(2060); hook('session', { sessionSource: 'compact' });
  assert.equal(s.cliState.state, 'idle');
  finishPoll();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(s.codexActivity, 'complete');
  assert.equal(h.alerts(), 1);
});

test('dispatch-start without helperPid retains declared helperPid and ENOENT board releases missing local worker', async t => {
  const s = { terminalId: 't', projectId: 'p', recordRun() {} }, project = { id: 'p', kind: 'local', path: '/synthetic' };
  let now = 1000, statThrows = false;
  const context = {
    AgentCalls: class extends AgentCalls { static alive(pid) { return pid === 54321; } },
    path, os: { homedir: () => '/synthetic' }, sessions: new Map([['t', s]]), scheduleState() {}, send() {},
    loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'found', team: { board: '/synthetic/board' } }) }),
    fs: { lstatSync() { if (statThrows) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return { size: 100, isFile: () => true }; },
      readFileSync: () => JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', pid: 54321, allow: [], cwd: '/synthetic' }) },
  };
  Object.assign(context, createDispatchIntake(context));
  const calls = context.callsOf(s, project); calls.now = () => now; calls.feeds.readDispatch = async () => {};
  t.after(() => calls.dispose());
  const idA = '11111111-1111-4111-8111-111111111111', idB = '22222222-2222-4222-8222-222222222222';
  calls.dispatch({ type: 'dispatch-declared', id: idA, agent: 'codex', role: '执行', title: 'A', cwd: '/synthetic', worktree: '/synthetic',
    requested: { model: 'gpt-test', effort: 'high', fast: true }, helperPid: 54321, source: 'dispatch', at: now });
  calls.dispatch({ type: 'dispatch-start', id: idA, agent: 'codex', model: 'gpt-test', effort: 'high', fast: true,
    role: '执行', title: 'A', sessionId: 'thread-a', cwd: '/synthetic', startedAt: now });
  assert.equal(calls.byId(`dispatch:${idA}`).helperPid, 54321, 'missing helperPid on dispatch-start must not wipe declared pid');
  // A running worker without helperPid whose team board entry vanished (ENOENT) is treated as gone.
  statThrows = true;
  calls.dispatch({ type: 'dispatch-start', id: idB, agent: 'codex', model: 'gpt-test', effort: 'high', fast: true,
    role: '执行', title: 'B', sessionId: 'thread-b', cwd: '/synthetic', startedAt: now });
  assert.equal(calls.openDispatch().count, 2);
  calls.refresh(idB); await calls.work;
  now += 1100;
  calls.refresh(idB); await calls.work;
  assert.equal(calls.byId(`dispatch:${idB}`).done, true);
  assert.equal(calls.byId(`dispatch:${idB}`).failure.reason, 'killed');
  assert.equal(calls.openDispatch().count, 1);
});

test('native structured session wires CompletionWork.changed and PromptQueue expiry to replayCompletion', async t => {
  const h = await harness(t, 'local', 'claude'), { project, context } = h;
  const spec = { agent: 'claude', sessionId: 'native-pty', skillSessionId: 'skill', sessionKey: 'cap', controlCapability: 'ctrl', env: {} };
  Object.assign(context, {
    nativeSpecs: new Map([[project.id, spec]]), quitting: false,
    dashboard: { run() {} }, nativeSessions: { stop: async () => {}, tokenRate: () => null },
    ActionLog: require('../electron/agent-actions.cjs').ActionLog,
    createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage,
    bindDispatchInbox() {},
  });
  defineMain(context, 'replayCompletion');
  const emit = (type, payload, at = context.Date.now(), extra = {}) => context.structuredEvent(project.id, {
    runtimeSessionId: 'rt-1', providerSessionId: 'prov-1', transport: 'claude-sdk', type, payload, receivedAtMs: at, ...extra,
  });
  emit('session.state', { state: 'starting' }, 2000);
  const s = context.sessions.get(project.id);
  s.completionWork.now = s.promptQueue.now = () => context.Date.now();
  t.after(() => { s.promptQueue.reset(); s.completionWork.reset(); });
  emit('turn.started', { origin: 'user' }, 2010, { turnId: 't1' });
  s.completionWork.native({ type: 'system', subtype: 'task_started', tool_use_id: 'tu1', task_id: 'bg1' }, 'claude', 2020);
  emit('turn.completed', { status: 'completed' }, 2050, { turnId: 't1' });
  assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 0);
  // Child finishes via nativeCompletion; CompletionWork.changed must replay and settle completion.
  s.completionWork.finish('bg1');
  s.completionWork.changed();
  assert.equal(s.codexActivity, 'complete'); assert.equal(h.alerts(), 1);
  // Next turn held only by an expiring unrecorded submission replays via PromptQueue.changed.
  h.store.acknowledge(project.id);
  h.now(3000); emit('turn.started', { origin: 'user' }, 3000, { turnId: 't2' });
  s.promptQueue.submit('provisional answer', true, 3010);
  emit('turn.completed', { status: 'completed' }, 3050, { turnId: 't2' });
  assert.equal(s.codexActivity, 'working'); assert.equal(h.alerts(), 1);
  h.now(3050 + 25000);
  s.promptQueue.prune();
  await Promise.resolve();
  assert.equal(s.codexActivity, 'complete'); assert.equal(h.alerts(), 2);
});

test('retainAgentState clears completionWork.reading on switch to native structured host and replays raw snapshot', async t => {
  const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
  const h = await harness(t, 'local', 'claude'), { s: source, project, context } = h;
  const switchHost = createSwitchHost(context);
  source.completionWork.reading = true;
  const target = { terminalId: source.terminalId, projectId: project.id, sessionId: 'native-2', agent: 'claude',
    nativeStructured: true, cliActive: true, activitySince: 1000, actions: { settle() {} }, conversation: { settle() {}, list: [] } };
  switchHost.retainAgentState(target, source);
  context.sessions.set(target.terminalId, target);
  assert.equal(target.completionWork.reading, false, 'native host has no transcript reader to clear reading');
  target.completionWork.begin(2000); h.store.expectCompletion(project.id);
  target.completionWork.start('bg', 2010);
  context.applyActivity(project, target, { threadId: 'prov', turnId: 't1', state: 'complete', ended: true, updatedAt: 2050 });
  assert.equal(target.codexActivity, 'working');
  // Even when only activityRawSnapshot holds the completion, changed() must replay it.
  target.activitySnapshot = null;
  target.completionWork.finish('bg');
  target.completionWork.changed();
  assert.equal(target.codexActivity, 'complete'); assert.equal(h.alerts(), 1);
});
