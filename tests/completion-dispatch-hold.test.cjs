const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { CompletionWork, LOST_WORK_TIMEOUT } = require('../electron/completion-work.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { sameDirectory } = require('../electron/session-files.cjs');

function fixture(t, agent = 'claude', nativeStructured = true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2000 });
  let armed = true, notifications = 0, alive = true, serial = 0;
  const completed = new Set(), project = { id: 'project', kind: 'local', path: '/synthetic' };
  const calls = new AgentCalls({ terminalId: 'terminal', local: true, dispatchAlive: () => alive });
  const s = { terminalId: 'terminal', projectId: project.id, sessionId: 'pty', sessionKey: 'synthetic',
    agent, nativeStructured, calls, cliActive: true, activitySince: 1000, claudeSessionId: 'provider', reportedThreadId: 'provider',
    completionWork: new CompletionWork(), promptQueue: { finish() {}, list: () => [] },
    actions: { settle() {} }, conversation: { settle() {}, list: [] } };
  const deps = { AgentCalls, sameDirectory, sessions: new Map([[s.terminalId, s]]),
    store: { projects: [project], setRestore() {}, expectCompletion(_id, value = true) { project.completionArmed = armed = value; },
      complete(_id, key) { if (!armed || completed.has(key)) return false; completed.add(key); project.completionArmed = armed = false; return true; } },
    broadcast() {}, scheduleState() {}, summarizeTask: () => '', refreshClaudeAccounts() {}, notifyCompletion() { notifications++; },
    memoryFolder: () => '', memoryDir: () => '', remember: async () => {}, roundsOf: () => [], scrubProjectSkills: async () => {},
    promptText: require('../electron/prompt-queue.cjs').promptText,
    isLocalAgentCommand: require('../electron/agent-commands.cjs').isLocalAgentCommand, rememberClaudeSource() {} };
  Object.assign(deps, createTurnActivity(deps), createDispatchIntake(deps));
  deps.followClaude = () => {};
  deps.bindDispatchInbox(s, project);
  t.after(() => { deps.disposeDispatchInbox(); calls.dispose(); s.completionWork?.reset(); });
  const event = value => deps.acceptDispatchEvent(s, project, { projectId: s.terminalId, sessionKey: s.sessionKey, ...value });
  function begin() {
    t.mock.timers.tick(1);
    { s.completionWork?.begin(); deps.store.expectCompletion(project.id); deps.applyActivity(project, s, { state: 'working', threadId: 'provider', turnId: `turn-${++serial}`, updatedAt: Date.now() }); }
  }
  function end() {
    t.mock.timers.tick(1);
    deps.applyActivity(project, s, { state: 'complete', threadId: 'provider', turnId: `turn-${serial}`, updatedAt: Date.now() });
  }
  function launch() {
    const id = randomUUID();
    event({ type: 'dispatch-declared', id, agent: 'claude', role: '\u6267\u884c', title: 'Synthetic worker', cwd: '/synthetic', worktree: '/synthetic',
      requested: { model: 'opus', effort: 'high', fast: true }, helperPid: 12345, source: 'dispatch', at: Date.now() });
    assert.equal(calls.openDispatch().count > 0, true);
    return id;
  }
  function finish(id) { event({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0, model: 'opus', effort: 'high', fast: true,
    endedAt: Date.now(), outputTokens: null, activeMs: null }); }
  return { calls, s, project, deps, begin, end, launch, finish, notifications: () => notifications, armed: () => armed,
    die: () => { alive = false; }, replay: () => deps.replayCompletion(project, s) };
}

for (const [agent, native] of [['claude', true], ['codex', true]]) {
  test(`${agent} ${native ? 'native' : 'terminal'} waits for a declared dispatch and completes once on its end`, t => {
    const h = fixture(t, agent, native); h.begin(); const id = h.launch(); h.end();
    assert.equal(h.notifications(), 0); assert.equal(h.s.codexActivity, 'working');
    if (agent === 'claude' && !native) assert.equal(h.s.cliState.background, true);
    h.finish(id); assert.equal(h.notifications(), 1); assert.equal(h.s.codexActivity, 'complete');
    h.replay(); h.finish(id); assert.equal(h.notifications(), 1);
    if (agent === 'claude' && !native) assert.equal(h.s.cliState.background, false);
  });
}

test('two dispatches hold until both end, and a newer owner turn must end too', t => {
  const h = fixture(t); h.begin(); const first = h.launch(), second = h.launch(); h.end();
  h.finish(first); assert.equal(h.s.codexActivity, 'working'); assert.equal(h.notifications(), 0);
  h.begin(); h.finish(second); assert.equal(h.s.codexActivity, 'working'); assert.equal(h.notifications(), 0);
  h.end(); assert.equal(h.notifications(), 1);
});

test('the liveness sweep releases a killed helper once', async t => {
  const h = fixture(t); h.begin(); const id = h.launch(); h.end(); h.die();
  h.calls.refresh(id); await h.calls.work;
  t.mock.timers.tick(1001); h.calls.refresh(id); await h.calls.work;
  assert.equal(h.calls.calls.get(id).failure.reason, 'killed');
  assert.equal(h.notifications(), 1); h.replay(); assert.equal(h.notifications(), 1);
});

for (const [agent, native] of [['claude', true], ['codex', true]]) {
test(`the dispatch deadline interrupts ${agent} ${native ? 'native' : 'terminal'} without notifying, including after late end`, t => {
  const h = fixture(t, agent, native); h.begin(); const id = h.launch();
  // The deadline timer is independent of the native CompletionWork changed callback.
  h.calls.local = false; clearTimeout(h.calls.timer); h.calls.timer = null;
  h.end(); t.mock.timers.tick(LOST_WORK_TIMEOUT);
  assert.equal(h.s.codexActivity, 'interrupted'); assert.equal(h.armed(), false); assert.equal(h.notifications(), 0);
  h.finish(id); assert.equal(h.notifications(), 0);
});
}

test('without dispatch runs completion is unchanged, and acknowledged holds never rearm', t => {
  const h = fixture(t); h.begin(); h.end(); assert.equal(h.notifications(), 1);
  const id = h.launch(); h.replay(); h.finish(id); h.replay(); assert.equal(h.notifications(), 1);
});

function nativeNoticeFixture(t, status) {
  const h = fixture(t, 'claude', true), sent = [];
  h.s.nativeRuntimeSessionId = 'runtime';
  Object.assign(h.deps, { randomUUID, routing: { seatsInfo: () => ({ conductor: true }) }, report: assert.ifError,
    nativeSessions: { async send(_id, _runtime, message, source) { sent.push({ ...message, source }); return { status }; } } });
  Object.assign(h.deps, createNativeHost(h.deps));
  return { ...h, sent };
}

test('the last role keeps the armed completion through delivery and the native summary turn', t => {
  const h = nativeNoticeFixture(t, 'queued');
  h.begin(); const id = h.launch(); h.end(); h.finish(id); h.replay();
  assert.equal(h.notifications(), 0);
  assert.equal(h.sent[0].source, 'system');
  const clientMessageId = h.sent[0].clientMessageId;
  h.deps.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId, status: 'delivered' } });
  h.replay(); assert.equal(h.notifications(), 0);
  const summary = { threadId: 'provider', turnId: 'summary', updatedAt: Date.now() + 1 };
  h.deps.applyActivity(h.project, h.s, { ...summary, state: 'working' });
  h.deps.roleInputEvent(h.s, { type: 'turn.started', payload: { clientMessageId, origin: 'automatic' } });
  assert.equal(h.notifications(), 0);
  h.deps.applyActivity(h.project, h.s, { ...summary, state: 'complete', ended: true, updatedAt: summary.updatedAt + 1 });
  h.replay(); assert.equal(h.notifications(), 1);
  h.finish(h.launch()); h.replay(); assert.equal(h.notifications(), 1);
});

for (const status of ['rejected', 'queued']) {
  test(`a ${status} native role notice releases completion on rejection or delivery timeout`, async t => {
    const h = nativeNoticeFixture(t, status);
    h.begin(); const id = h.launch(); h.end(); h.finish(id);
    assert.equal(h.notifications(), 0);
    await Promise.resolve();
    if (status === 'queued') t.mock.timers.tick(30000);
    h.replay(); assert.equal(h.notifications(), 1, status);
    assert.equal(h.armed(), false);
  });
}

test('a fresh run board inherits no hold, and done or reviewed rows do not count', t => {
  const h = fixture(t), id = h.launch();
  const fresh = new AgentCalls({ local: false }); t.after(() => fresh.dispose());
  assert.deepEqual(fresh.openDispatch(), { count: 0, deadline: null });
  h.calls.calls.get(id).reviewed = true;
  assert.equal(h.calls.openDispatch().count, 0);
});

for (const [agent, native] of [['claude', true], ['codex', true]]) {
  for (const fallback of [false, true]) {
    test(`an expired dispatch releases later ${agent} ${native ? 'native' : 'terminal'} rounds${fallback ? ' without CompletionWork' : ''}`, t => {
      const h = fixture(t, agent, native);
      if (fallback) h.s.completionWork = null;
      h.calls.local = false; // An SSH or hung helper has no local death proof.
      h.begin(); const old = h.launch(); h.end();
      t.mock.timers.tick(LOST_WORK_TIMEOUT);
      assert.equal(h.s.codexActivity, 'interrupted'); assert.equal(h.armed(), false); assert.equal(h.notifications(), 0);
      assert.deepEqual(h.calls.openDispatch(), { count: 0, deadline: null });
      assert.equal(h.calls.calls.get(old).done, false, 'expiry changes the hold, never invents a worker end');
      h.replay(); assert.equal(h.s.codexActivity, 'interrupted');
      if (fallback) {
        h.deps.applyActivity(h.project, h.s, { ...h.s.activityRawSnapshot, updatedAt: Date.now() });
        assert.equal(h.s.codexActivity, 'interrupted', 'a later snapshot of the same expired round stays interrupted');
      }
      h.begin(); assert.equal(h.s.codexActivity, 'working'); assert.equal(h.armed(), true);
      const fresh = h.launch(); h.end();
      assert.equal(h.s.codexActivity, 'working'); assert.equal(h.notifications(), 0);
      h.finish(fresh); assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.notifications(), 1);
      h.finish(old); h.replay(); assert.equal(h.notifications(), 1);
    });
  }
  test(`a newer working ${agent} ${native ? 'native' : 'terminal'} turn is not interrupted by the predecessor hold deadline`, t => {
    const h = fixture(t, agent, native); h.calls.local = false;
    h.begin(); h.launch(); h.end(); h.begin();
    t.mock.timers.tick(LOST_WORK_TIMEOUT);
    assert.equal(h.s.codexActivity, 'working'); assert.equal(h.armed(), true);
    h.end(); assert.equal(h.s.codexActivity, 'complete'); assert.equal(h.notifications(), 1);
  });
}

test('activity publication never creates a run board and reads a retained board', t => {
  const h = fixture(t);
  const intakeLookup = h.deps.callsOf;
  delete h.s.calls;
  h.deps.callsOf = () => assert.fail('publication must only look up an existing tracker');
  assert.equal(AgentCalls.forTerminal(h.deps.sessions, h.s.terminalId), null);
  h.begin(); h.end(); assert.equal(h.notifications(), 1);
  assert.equal(AgentCalls.forTerminal(h.deps.sessions, h.s.terminalId), null);
  AgentCalls.forTerminal(h.deps.sessions, h.s.terminalId, () => h.calls);
  h.begin(); h.deps.callsOf = intakeLookup;
  const id = h.launch();
  h.deps.callsOf = () => assert.fail('publication must only look up an existing tracker');
  h.end(); assert.equal(h.notifications(), 1);
  h.replay(); assert.equal(h.s.codexActivity, 'working');
  h.calls.dispatch({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0, model: 'opus', effort: 'high', fast: true,
    endedAt: Date.now(), outputTokens: null, activeMs: null });
  assert.equal(h.notifications(), 2);
});

test('without CompletionWork an already overdue hold interrupts the ended round', t => {
  const h = fixture(t); h.s.completionWork = null;
  h.s.calls = { openDispatch: () => ({ count: 1, deadline: Date.now() - 1 }) };
  h.begin(); h.end();
  assert.equal(h.s.codexActivity, 'interrupted'); assert.equal(h.armed(), false); assert.equal(h.notifications(), 0);
});

test('after the oldest dispatch lapses the timer still wakes for a newer held run', t => {
  const h = fixture(t, 'claude', true); h.calls.local = false;
  h.begin(); h.launch(); t.mock.timers.tick(10); h.launch(); h.end();
  t.mock.timers.tick(LOST_WORK_TIMEOUT - 11);
  assert.equal(h.s.codexActivity, 'interrupted'); assert.equal(h.calls.openDispatch().count, 1);
  h.begin(); h.end(); assert.equal(h.s.codexActivity, 'working');
  t.mock.timers.tick(8);
  assert.equal(h.s.codexActivity, 'interrupted'); assert.equal(h.calls.openDispatch().count, 0); assert.equal(h.notifications(), 0);
  h.begin(); h.end(); assert.equal(h.notifications(), 1);
});

test('expiring a provisional queue item keeps confirmed input and turn start timestamps so old completions cannot end the new round', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2000 });
  const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
  const { PromptQueue } = require('../electron/prompt-queue.cjs');
  const LogStub = class { settle() {} };
  let armed = false, notifications = 0;
  const completed = new Set(), project = { id: 'project', kind: 'local', path: '/synthetic' }, sessions = new Map();
  const spec = { owner: 'gui', terminalId: 'terminal', projectId: project.id, runtimeSessionId: 'rt-1', agent: 'claude', sessionId: 's1', sessionKey: 'k1', cwd: '/synthetic' };
  const deps = {
    sessions, nativeSpecs: new Map([[spec.terminalId, spec]]), PromptQueue, CompletionWork, ActionLog: LogStub, ConversationLog: LogStub,
    nativeSessions: { stop: async () => {}, tokenRate: () => null },
    createNativeUsage: () => ({ apply() {} }), bindDispatchInbox() {}, dashboard: { run() {} },
    store: {
      projects: [project], findTerminal: id => id === spec.terminalId ? { project, record: {} } : null, setRestore() {},
      expectCompletion(_id, value = true) { armed = value; },
      complete(_id, key) { if (!armed || completed.has(key)) return false; completed.add(key); armed = false; return true; },
    },
    broadcast() {}, scheduleState() {}, summarizeTask: () => '', notifyCompletion() { notifications++; }, scrubProjectSkills: async () => {},
  };
  Object.assign(deps, createTurnActivity(deps));
  const shell = createShellEvents(deps);
  const emit = (type, payload, extra = {}) => shell.structuredEvent(spec.terminalId, {
    type, payload, runtimeSessionId: 'rt-1', providerSessionId: 'prov-1', transport: 'claude-sdk', receivedAtMs: Date.now(), ...extra,
  });
  emit('session.state', { state: 'starting' });
  const s = sessions.get(spec.terminalId);
  t.after(() => { s.promptQueue.reset(); s.completionWork?.reset(); });
  // Turn 1 starts and completes at t=2100.
  t.mock.timers.tick(50); emit('turn.started', { origin: 'user' }, { turnId: 'turn-1' });
  t.mock.timers.tick(50); emit('turn.completed', { status: 'completed' }, { turnId: 'turn-1' });
  assert.equal(notifications, 1); assert.equal(s.codexActivity, 'complete');
  // A provisional prompt waits with grace, then a consumed owner input arrives before turn 2 starts.
  t.mock.timers.tick(50); s.promptQueue.submit('provisional', false, Date.now());
  t.mock.timers.tick(200);
  shell.rememberNativeInput(spec, { clientMessageId: 'msg-2', text: 'second request' }, 'owner');
  emit('input.receipt', { clientMessageId: 'msg-2', status: 'consumed' });
  assert.equal(s.activityConfirmedInputAt, 2350); assert.equal(s.activityInputAt, 2350);
  // Turn 2 starts at t=2500; provisional item expires later while queue is empty.
  t.mock.timers.tick(150); emit('turn.started', { origin: 'user', clientMessageId: 'msg-2' }, { turnId: 'turn-2' });
  assert.equal(s.activityConfirmedInputAt, 2500); assert.equal(s.activityInputAt, 2500);
  s.promptQueue.items = s.promptQueue.items.filter(item => item.text === 'provisional');
  // Force stale completion snapshot from turn 1 and let provisional item expire.
  s.activityRawSnapshot = { threadId: 'prov-1', turnId: 'turn-1', state: 'complete', ended: true, updatedAt: 2100 };
  t.mock.timers.tick(20100);
  await Promise.resolve();
  assert.equal(s.activityInputAt, 2500, 'queue expiry must not drop activityInputAt below activityConfirmedInputAt');
  assert.equal(s.codexActivity, 'working'); assert.equal(notifications, 1);
  // Real turn 2 completion still notifies once.
  emit('turn.completed', { status: 'completed' }, { turnId: 'turn-2' });
  assert.equal(s.codexActivity, 'complete'); assert.equal(notifications, 2);
});

test('structuredEvent takes the lightweight fast path for item.delta without calling scheduleState while still notifying roleInputEvent', () => {
  const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
  const { PromptQueue } = require('../electron/prompt-queue.cjs');
  const LogStub = class { settle() {} };
  const project = { id: 'project', kind: 'local', path: '/synthetic' }, sessions = new Map(), roleEvents = [];
  const spec = { owner: 'gui', terminalId: 'terminal', projectId: project.id, runtimeSessionId: 'rt-1', agent: 'codex',
    sessionId: 's1', sessionKey: 'k1', cwd: '/synthetic' };
  let scheduled = 0, findCalls = 0;
  const deps = {
    sessions, nativeSpecs: new Map([[spec.terminalId, spec]]), PromptQueue, CompletionWork, ActionLog: LogStub, ConversationLog: LogStub,
    nativeSessions: { stop: async () => {}, tokenRate: () => null },
    createNativeUsage: () => ({ apply() {} }), bindDispatchInbox() {}, dashboard: { run() {} },
    store: {
      projects: [project],
      findTerminal: id => { findCalls++; return id === spec.terminalId ? { project, record: {} } : null; },
      setRestore() {}, expectCompletion() {}, complete: () => false,
    },
    broadcast() {}, scheduleState() { scheduled++; }, applyActivity() {},
    roleInputEvent(s, event) { roleEvents.push([s.terminalId, event.type, event.payload.text]); },
  };
  const shell = createShellEvents(deps);
  shell.structuredEvent(spec.terminalId, {
    type: 'session.state', payload: { state: 'starting' }, runtimeSessionId: 'rt-1', transport: 'codex-app-server', receivedAtMs: 100,
  });
  roleEvents.length = 0;
  const beforeScheduled = scheduled, beforeFinds = findCalls;
  for (let i = 0; i < 20; i++) {
    shell.structuredEvent(spec.terminalId, {
      type: 'item.delta', payload: { channel: 'text', text: `c${i}` }, runtimeSessionId: 'rt-1',
      turnId: 't1', transport: 'codex-app-server', receivedAtMs: 100 + i,
    });
  }
  shell.structuredEvent(spec.terminalId, {
    type: 'item.delta', payload: { channel: 'text', text: 'stale' }, runtimeSessionId: 'rt-other',
    turnId: 't1', transport: 'codex-app-server', receivedAtMs: 200,
  });
  assert.equal(scheduled, beforeScheduled, 'item.delta must not trigger scheduleState');
  assert.equal(findCalls, beforeFinds, 'item.delta must skip store.findTerminal');
  assert.equal(roleEvents.length, 20);
  assert.deepEqual(roleEvents[0], ['terminal', 'item.delta', 'c0']);
  sessions.get(spec.terminalId).promptQueue.reset();
});
