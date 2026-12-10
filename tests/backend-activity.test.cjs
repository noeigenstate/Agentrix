// The product main process's handling of a native session's turns (completion alerts, idle replays) and of dispatch
// liveness, driven by the real Claude CLI where marked.
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { ConversationLog } = require('../electron/conversation.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');

// A project whose conversation is a native session: main's structured-event handler creates the session record from the
// session's own "starting" event, as it does in the app.
async function harness(t, agent = 'claude') {
  const scratch = path.resolve(__dirname, '../.test-output/bug-fixes-work/backend/unit-tmp');
  await fs.mkdir(scratch, { recursive: true });
  const directory = await fs.mkdtemp(path.join(scratch, 'lifecycle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(directory, 'workspace.json'));
  const project = store.add(directory).project, id = project.id, sessions = new Map();
  let now = 2000, alerts = 0, armings = 0;
  const expectCompletion = store.expectCompletion.bind(store);
  store.expectCompletion = (projectId, expected = true) => {
    const armed = project.completionArmed;
    expectCompletion(projectId, expected);
    if (!armed && project.completionArmed) armings++;
  };
  const context = { sessions, store, Date: class extends Date { static now() { return now; } }, now: () => now,
    notifyCompletion: () => alerts++, summarizeTask: () => '', scrubProjectSkills: async () => {}, broadcast() {}, scheduleState() {}, report() {},
    nativeSpecs: new Map([[id, { agent, owner: 'gui', terminalId: id, projectId: id, sessionId: 'pty' }]]), quitting: false,
    dashboard: { run() {} }, nativeSessions: { stop: async () => {}, tokenRate: () => null },
    PromptQueue, CompletionWork, ActionLog, ConversationLog, createNativeUsage, retainAgentState() {}, bindDispatchInbox() {}, t: text => text };
  defineMain(context, 'applyActivity', 'replayCompletion');
  context.structuredEvent = createShellEvents(context).structuredEvent;
  return { project, store, context, id, s: () => sessions.get(id), alerts: () => alerts, armings: () => armings, now: value => { now = value; } };
}

test('D1 D3 D5 real CLI shell then compact completes and notifies once through the product main process', {
  skip: !process.env.AGENTRIX_REAL_CLAUDE && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000,
}, async t => {
  const real = require('./fixtures/claude-real.cjs'), bodies = [];
  const f = await real.harness(t, data => { bodies.push(data); return [real.opening(data), ...real.textBlock(0, 'UI BACKEND ACK'), ...real.finish('end_turn')]; });
  const h = await harness(t, 'claude'), events = [], runtimeId = require('node:crypto').randomUUID();
  h.context.nativeSessions.tokenRate = () => session.tokenRate();
  const runtime = require('../electron/features/claude-sdk/index.cjs').createClaudeRuntime({ directory: path.join(f.cwd, 'state'),
    loadSdk: async () => f.sdk, resolveExecutable: async () => process.env.AGENTRIX_REAL_CLAUDE,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  f.cleanup(() => runtime.close()); runtime.credentials.save('sk-ant-offline-ui-backend-fixture');
  const session = runtime.create({ owner: 'gui', cwd: f.cwd, env: f.env, runtimeSessionId: runtimeId, agent: 'claude' }, event => {
    events.push(event); h.now(event.receivedAtMs); h.context.structuredEvent(h.id, event);
  });
  const wait = async count => {
    for (let index = 0; index < 500; index++) {
      if (events.filter(event => event.type === 'turn.completed').length === count && session.snapshot().state === 'idle') return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('real product turn did not finish');
  };
  await session.start();
  assert.equal(h.s()?.nativeRuntimeSessionId, runtimeId, 'the starting session becomes the project\'s conversation');
  await session.send({ clientMessageId: 'warmup', text: 'Warmup' }); await wait(1);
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
  assert.equal(h.s().codexActivity, 'complete'); assert.equal(h.s().nativeState, 'idle');
  assert.equal(h.alerts(), 3); assert.equal(h.project.completionArmed, false); h.store.acknowledge(h.project.id);
  const arms = h.armings();
  for (let index = 0; index < 5; index++) h.context.structuredEvent(h.id, { ...events.at(-1), type: 'session.state', payload: { state: 'idle' } });
  assert.equal(h.alerts(), 3); assert.equal(h.armings(), arms); assert.equal(h.project.unread, 0);
  // /context is a read-only question: the real CLI's context usage comes back in the send receipt. It is no round, so nothing is published, completed or notified.
  const contextStart = events.length, asked = bodies.length;
  const receipt = await session.send({ clientMessageId: 'context-after-compact', text: '/context' });
  assert.deepEqual([receipt.status, receipt.local.command, Number.isSafeInteger(receipt.local.context.tokens)], ['consumed', 'context', true]);
  assert.deepEqual([events.length, bodies.length, h.alerts(), h.armings(), h.project.unread], [contextStart, asked, 3, arms, 0]);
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

