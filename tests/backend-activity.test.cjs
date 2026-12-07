const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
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

const userRoundFixture = require('./fixtures/claude-user-round-background.json');
const recordedLine = line => userRoundFixture.records[userRoundFixture.sourceLines.indexOf(line)];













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

