const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');

function makeSession(project, terminalId, patch = {}) {
  return {
    terminalId, projectId: project.id, agent: 'claude', nativeStructured: true, status: 'codex', cliActive: true,
    codexActivity: 'unknown', nativeState: 'idle', error: null, activitySince: 0,
    completionWork: new CompletionWork(), promptQueue: new PromptQueue(() => {}),
    actions: { current: () => null }, conversation: { queue: [] },
    ...patch,
  };
}

function createHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-turn-activity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'workspace.json');
  const store = new WorkspaceStore(file);
  const { project } = store.add(dir);
  const secondId = store.addTerminal(project.id);
  const sessions = new Map(), startupErrors = new Map(), restorePlans = new Map();
  let now = 2000, alerts = 0;
  const FakeDate = class extends Date { static now() { return now; } };
  const deps = {
    app: { getVersion: () => 'test' }, t: text => text, getBranch: () => '', localShell: () => ({ kind: 'bash' }),
    dispatchedOnly: () => null, sessions, startupErrors, restorePlans, store, Date: FakeDate, now: () => now,
    broadcast() {}, scheduleState() {}, summarizeTask: () => '', scrubProjectSkills: async () => {},
    notifyCompletion() { alerts++; },
  };
  Object.assign(deps, createTurnActivity(deps), createPublicState(deps));
  const p1 = makeSession(project, project.id), p2 = makeSession(project, secondId);
  sessions.set(p1.terminalId, p1);
  sessions.set(p2.terminalId, p2);
  t.after(() => {
    for (const s of sessions.values()) { s.completionWork?.reset?.(); s.promptQueue?.reset?.(); }
  });
  const snap = (s, state, turnId, extra = {}) => {
    now += 10;
    if (state === 'working') { s.completionWork?.begin(now); store.expectCompletion(project.id, true, { acknowledge: true }); }
    deps.applyActivity(project, s, { threadId: `th-${s.terminalId}`, turnId, state, ended: state !== 'working', updatedAt: now, ...extra });
  };
  const state = () => deps.publicState().projects[0];
  return { file, store, project, sessions, startupErrors, deps, p1, p2, snap, state,
    alerts: () => alerts, tick: ms => { now += ms; } };
}

test('an unused (unknown) or previously interrupted sibling pane does not block another pane completion or public state', t => {
  // Case A: sibling pane is newly opened and unused (unknown).
  const a = createHarness(t);
  a.snap(a.p1, 'working', 't1');
  a.snap(a.p1, 'complete', 't1');
  assert.deepEqual([a.project.unread, a.alerts(), a.project.completionArmed], [1, 1, false]);
  assert.equal(a.state().codexActivity, 'complete');
  a.store.acknowledge(a.project.id);
  assert.equal(a.state().codexActivity, 'complete');

  // Case B: sibling pane was previously interrupted before this pane runs and completes.
  const b = createHarness(t);
  b.snap(b.p2, 'working', 'old-2');
  b.snap(b.p2, 'interrupted', 'old-2');
  assert.deepEqual([b.project.unread, b.alerts(), b.state().codexActivity], [0, 0, 'interrupted']);
  b.snap(b.p1, 'working', 't1');
  b.snap(b.p1, 'complete', 't1');
  assert.deepEqual([b.project.unread, b.alerts(), b.state().codexActivity], [1, 1, 'complete']);

  // Case C: sibling pane is interrupted while this pane is still working; this pane still completes and alerts once.
  const c = createHarness(t);
  c.snap(c.p1, 'working', 't1');
  c.snap(c.p2, 'working', 't2');
  c.snap(c.p2, 'interrupted', 't2');
  assert.equal(c.project.completionArmed, true, 'interrupting one pane must not disarm another working pane');
  c.snap(c.p1, 'complete', 't1');
  assert.deepEqual([c.project.unread, c.alerts(), c.state().codexActivity], [1, 1, 'complete']);
});

test('working and waiting-for-owner sibling panes still block completion and public complete state', t => {
  // Working sibling (direct working, completionWork.reading, queued prompt, open dispatch).
  for (const kind of ['working', 'reading', 'queued', 'dispatch']) {
    const h = createHarness(t);
    h.snap(h.p1, 'working', 't1');
    if (kind === 'working') h.snap(h.p2, 'working', 't2');
    if (kind === 'reading') h.p2.completionWork.reading = true;
    if (kind === 'queued') h.p2.promptQueue.enqueue('next', 2000, 'q1');
    if (kind === 'dispatch') h.p2.calls = { openDispatch: () => ({ count: 1, deadline: 100000 }) };
    h.snap(h.p1, 'complete', 't1');
    assert.deepEqual([h.project.unread, h.alerts(), h.state().codexActivity], [0, 0, 'working'], kind);
    if (kind === 'working') {
      h.snap(h.p2, 'complete', 't2');
      assert.deepEqual([h.project.unread, h.alerts(), h.state().codexActivity], [1, 1, 'complete'], 'completes once working sibling finishes');
    }
  }

  // Waiting-for-owner sibling (needsInput, nativeState waiting).
  for (const kind of ['needsInput', 'nativeWaiting']) {
    const h = createHarness(t);
    h.snap(h.p1, 'working', 't1');
    if (kind === 'needsInput') h.p2.needsInput = { message: '允许运行命令？' };
    if (kind === 'nativeWaiting') h.p2.nativeState = 'waiting';
    h.snap(h.p1, 'complete', 't1');
    assert.deepEqual([h.project.unread, h.alerts()], [0, 0], kind);
    assert.notEqual(h.state().codexActivity, 'complete', kind);
  }

});

test('a failed pane, one that did not start and one with a decision open do not swallow another pane’s reminder, and clearing them brings no second one', t => {
  for (const kind of ['activeError', 'failedSession', 'startupError', 'decision']) {
    const h = createHarness(t);
    h.snap(h.p1, 'working', 't1');
    if (kind === 'activeError') h.p2.error = 'API error';
    if (kind === 'failedSession') Object.assign(h.p2, { cliActive: false, status: 'exited', nativeState: 'failed', error: 'session failed' });
    if (kind === 'startupError') { h.sessions.delete(h.p2.terminalId); h.startupErrors.set(h.p2.terminalId, 'start failed'); }
    if (kind === 'decision') ownerDecisionsOf(h.sessions).observe(h.project, h.p2.terminalId, { key: 'd1', at: 2001, text: '@主人 请决定' });
    h.snap(h.p1, 'complete', 't1');
    assert.deepEqual([h.project.unread, h.alerts(), h.project.completionArmed, h.state().codexActivity], [1, 1, false, 'complete'], kind);
    if (kind !== 'decision') assert.ok(h.state().error, `${kind}: the error itself stays in the state`);
    h.store.acknowledge(h.project.id);
    h.startupErrors.clear();
    h.sessions.set(h.p2.terminalId, makeSession(h.project, h.p2.terminalId));
    h.deps.replayCompletion(h.project, h.p1);
    assert.deepEqual([h.project.unread, h.alerts()], [0, 1], `${kind}: no late alert`);
  }
});

test('same round notifies once; empty-pane state changes, background callbacks, and restart recovery never re-notify or mark unread', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-idle-sibling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'workspace.json');
  const store = new WorkspaceStore(file);
  const { project } = store.add(dir);
  const secondId = store.addTerminal(project.id);
  const sessions = new Map();
  const LogStub = class { current() { return null; } };
  let now = 2000, alerts = 0;
  const specFor = id => ({ owner: 'gui', terminalId: id, projectId: project.id, runtimeSessionId: `rt-${id}`, agent: 'claude', sessionId: `s-${id}`, sessionKey: `k-${id}`, cwd: dir });
  const deps = {
    sessions, nativeSpecs: new Map([[project.id, specFor(project.id)], [secondId, specFor(secondId)]]),
    PromptQueue, CompletionWork, ActionLog: LogStub, ConversationLog: LogStub,
    nativeSessions: { stop: async () => {}, tokenRate: () => null },
    createNativeUsage: () => ({ apply() {} }), bindDispatchInbox() {}, dashboard: { run() {} },
    store, Date: class extends Date { static now() { return now; } }, now: () => now,
    broadcast() {}, scheduleState() {}, summarizeTask: () => '', scrubProjectSkills: async () => {},
    notifyCompletion() { alerts++; }, t: text => text,
  };
  Object.assign(deps, createTurnActivity(deps));
  const shell = createShellEvents(deps);
  const emit = (id, type, payload, extra = {}) => shell.structuredEvent(id, {
    type, payload, runtimeSessionId: `rt-${id}`, providerSessionId: `prov-${id}`, transport: 'claude-sdk', receivedAtMs: ++now, ...extra,
  });
  emit(project.id, 'session.state', { state: 'starting' });
  emit(secondId, 'session.state', { state: 'starting' });
  t.after(() => { for (const s of sessions.values()) { s.completionWork?.reset?.(); s.promptQueue?.reset?.(); } });

  emit(project.id, 'turn.started', { origin: 'user', clientMessageId: 'm1' }, { turnId: 'turn-1' });
  emit(project.id, 'turn.completed', { status: 'completed' }, { turnId: 'turn-1' });
  assert.deepEqual([project.unread, alerts], [1, 1]);

  // Duplicate replay on completed pane does not repeat alert.
  deps.replayCompletion(project, sessions.get(project.id));
  assert.deepEqual([project.unread, alerts], [1, 1]);

  // After owner views completion, empty sibling state changes and background callbacks never re-notify or mark unread.
  store.acknowledge(project.id);
  assert.equal(project.unread, 0);
  emit(secondId, 'session.state', { state: 'idle' });
  emit(secondId, 'turn.started', { origin: 'automatic', clientMessageId: 'bg-1' }, { turnId: 'bg-turn' });
  emit(secondId, 'turn.completed', { status: 'completed' }, { turnId: 'bg-turn' });
  emit(secondId, 'turn.completed', { status: 'unknown' }, { turnId: 'bg-unknown' });
  emit(secondId, 'turn.completed', { status: 'interrupted' }, { turnId: 'bg-int' });
  emit(secondId, 'session.state', { state: 'stopped' });
  deps.replayCompletion(project, sessions.get(project.id));
  assert.deepEqual([project.unread, alerts, project.completionArmed], [0, 1, false]);

  // After restart recovery, replaying completed turn or background turn on restored store never re-notifies or marks unread.
  const restored = new WorkspaceStore(file);
  const restoredProject = restored.projects[0];
  let restoredAlerts = 0;
  const restoredSessions = new Map([[project.id, makeSession(restoredProject, project.id)], [secondId, makeSession(restoredProject, secondId)]]);
  t.after(() => { for (const s of restoredSessions.values()) { s.completionWork?.reset?.(); s.promptQueue?.reset?.(); } });
  const restoredActivity = createTurnActivity({
    sessions: restoredSessions, store: restored, Date: class extends Date { static now() { return now; } },
    broadcast() {}, scheduleState() {}, summarizeTask: () => '', scrubProjectSkills: async () => {},
    notifyCompletion() { restoredAlerts++; },
  });
  restoredActivity.applyActivity(restoredProject, restoredSessions.get(project.id), { threadId: `prov-${project.id}`, turnId: 'turn-1', state: 'complete', ended: true, updatedAt: ++now });
  restoredActivity.applyActivity(restoredProject, restoredSessions.get(secondId), { threadId: `prov-${secondId}`, turnId: 'after-restart', state: 'complete', ended: true, updatedAt: ++now });
  assert.deepEqual([restoredProject.unread, restoredAlerts, restoredProject.completionArmed], [0, 0, false]);
});

test('an interrupted conversation does not count as complete alone, with an unused pane, or after an earlier viewed round', t => {
  // Interrupted pane alongside unused (unknown) pane stays interrupted with no completion.
  const a = createHarness(t);
  a.snap(a.p1, 'working', 't1');
  a.snap(a.p1, 'interrupted', 't1');
  assert.deepEqual([a.project.unread, a.alerts(), a.project.completionArmed, a.state().codexActivity], [0, 0, false, 'interrupted']);

  // Single interrupted pane also stays interrupted.
  const b = createHarness(t);
  b.sessions.delete(b.p2.terminalId);
  b.snap(b.p1, 'working', 't1');
  b.snap(b.p1, 'interrupted', 't1');
  assert.deepEqual([b.project.unread, b.alerts(), b.project.completionArmed, b.state().codexActivity], [0, 0, false, 'interrupted']);

  // Pane 1 completed and viewed earlier, then Pane 2 runs and is interrupted: no new alert or unread.
  const c = createHarness(t);
  c.snap(c.p1, 'working', 't1');
  c.snap(c.p1, 'complete', 't1');
  c.store.acknowledge(c.project.id);
  const completedAt = c.project.lastCompletedAt;
  c.snap(c.p2, 'working', 't2');
  c.snap(c.p2, 'interrupted', 't2');
  c.deps.replayCompletion(c.project, c.p1);
  assert.deepEqual([c.project.unread, c.alerts(), c.project.completionArmed, c.project.lastCompletedAt], [0, 1, false, completedAt]);
});
