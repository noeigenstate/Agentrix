require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createDispatchIntake, readRoleReceipt } = require('../electron/features/agents/dispatch-intake.cjs');
const { dispatchDirectory, dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { DetachedRuns, DispatchOutbox } = require('../integration/dispatch-outbox.cjs');

test('applyCall throttles rate/receipt/input/notice via scheduleState, suppresses stale broadcasts, and broadcasts lifecycle transitions', async t => {
  const calls = new AgentCalls({ local: false });
  t.after(() => calls.dispose());
  const events = [];
  const intake = createDispatchIntake({
    callsOf: () => calls,
    broadcast: () => events.push('broadcast'),
    scheduleState: () => events.push('schedule'),
    rememberClaudeSource() {},
    send() {},
  });
  t.after(() => intake.disposeDispatchInbox());
  const project = { id: 'project', kind: 'local', path: os.tmpdir() };
  const session = { terminalId: 'pane', sessionKey: 'key-1', projectId: 'project', nativeSpec: { leadScope: 'scope-1' } };
  const id = randomUUID(), base = { projectId: 'pane', sessionKey: 'key-1', id };
  const send = event => intake.acceptDispatchEvent(session, project, { ...base, ...event });

  send({ type: 'dispatch-declared', helperPid: process.pid, agent: 'codex', role: '执行', title: 'Task', cwd: os.tmpdir(), worktree: os.tmpdir(),
    requested: { model: 'gpt-test', effort: 'high', fast: false }, source: 'dispatch', at: 1000 });
  send({ type: 'dispatch-start', agent: 'codex', role: '执行', title: 'Task', cwd: os.tmpdir(), brief: '/b', out: '/o',
    model: 'gpt-test', effort: 'high', fast: false, sessionId: 'sess-1', startedAt: 1001 });
  send({ type: 'dispatch-routing', model: 'gpt-test-2', effort: 'high', fast: true });
  send({ type: 'dispatch-rate', outputTokens: 10, activeMs: 500 });
  send({ type: 'dispatch-receipt', messageId: randomUUID(), status: 'delivered' });
  send({ type: 'dispatch-input', sessionId: 'sess-1', entryId: 'u:1', origin: 'planner', at: 1002 });
  send({ type: 'dispatch-notice', controlFailure: 'control_connect/ENOENT', at: 1003 });
  assert.deepEqual(events, ['broadcast', 'broadcast', 'broadcast', 'schedule', 'schedule', 'schedule', 'schedule']);

  // A switched session makes this run stale: non-lifecycle updates are suppressed,
  // while a dispatch-end that changes a live surviving card still schedules a state update.
  events.length = 0;
  session.nativeSpec.leadScope = 'scope-2';
  send({ type: 'dispatch-rate', outputTokens: 20, activeMs: 1000 });
  send({ type: 'dispatch-routing', model: 'gpt-test-3', effort: 'high', fast: true });
  assert.deepEqual(events, []);
  send({ type: 'dispatch-end', model: 'gpt-test-2', effort: 'high', fast: true, reason: 'exit', exitCode: 0, outputTokens: 20, activeMs: 1000, endedAt: 1010 });
  assert.deepEqual(events, ['schedule']);
  // A duplicate stale dispatch-end on an already-ended card triggers nothing.
  events.length = 0;
  send({ type: 'dispatch-end', model: 'gpt-test-2', effort: 'high', fast: true, reason: 'exit', exitCode: 0, outputTokens: 20, activeMs: 1000, endedAt: 1011 });
  assert.deepEqual(events, []);

  // A current run's end still broadcasts immediately.
  const id2 = randomUUID();
  const send2 = event => intake.acceptDispatchEvent(session, project, { projectId: 'pane', sessionKey: 'key-1', id: id2, ...event });
  send2({ type: 'dispatch-start', agent: 'codex', role: '执行', title: 'Task 2', cwd: os.tmpdir(), brief: '/b', out: '/o',
    model: 'gpt-test', effort: 'high', fast: false, sessionId: 'sess-2', startedAt: 2000 });
  send2({ type: 'dispatch-end', model: 'gpt-test', effort: 'high', fast: false, reason: 'exit', exitCode: 0, outputTokens: 5, activeMs: 100, endedAt: 2005 });
  assert.deepEqual(events, ['broadcast', 'broadcast']);
});

test('disposeDispatchInbox cleans outbox directories asynchronously without synchronous fs.rmSync', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-intake-dispose-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = createDispatchIntake({});
  const first = { terminalId: 'first', sessionKey: 'k1', bootstrapFile: path.join(root, 'first.json') };
  const second = { terminalId: 'second', sessionKey: 'k2', bootstrapFile: path.join(root, 'second.json') };
  for (const session of [first, second]) {
    intake.bindDispatchInbox(session, { id: 'project', kind: 'local' });
    fs.mkdirSync(dispatchDirectory(session.bootstrapFile), { recursive: true });
    fs.writeFileSync(path.join(dispatchDirectory(session.bootstrapFile), 'marker'), 'synthetic');
  }
  const rmSync = t.mock.method(fs, 'rmSync');
  const pending = intake.disposeDispatchInbox('first');
  assert.equal(typeof pending?.then, 'function');
  assert.equal(rmSync.mock.callCount(), 0);
  await pending;
  assert.equal(fs.existsSync(dispatchDirectory(first.bootstrapFile)), false);
  assert.equal(fs.existsSync(dispatchDirectory(second.bootstrapFile)), true);
  await intake.disposeDispatchInbox();
  assert.equal(fs.existsSync(dispatchDirectory(second.bootstrapFile)), false);
});

test('readRoleReceipt reads DetachedRuns asynchronously without sync I/O and caches unchanged receipts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-receipt-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const detachedDir = path.join(root, 'detached'), id = randomUUID();
  const store = new DetachedRuns(detachedDir);
  store.create({ id, argv: ['codex'], source: 'dispatch', cwd: root, out: path.join(root, 'out.md'), createdAt: 100, activity: { confirmedAt: 100 } });
  const deps = {
    locateTeam: async () => ({ status: 'found', team: { directory: root } }),
    dispatch: { detachedRuns: () => new DetachedRuns(detachedDir), readDetachedRun: assert.fail },
  };
  const syncReads = t.mock.method(fs, 'readFileSync');
  const asyncReads = t.mock.method(fs.promises, 'readFile');
  const first = await readRoleReceipt(deps, root, id);
  const second = await readRoleReceipt(deps, root, id);
  assert.equal(syncReads.mock.callCount(), 0);
  assert.equal(asyncReads.mock.callCount(), 1, 'second unchanged read hits the (mtimeMs, size) cache');
  assert.deepEqual(first.activity, { confirmedAt: 100 });
  first.activity.confirmedAt = 999;
  assert.equal(second.activity.confirmedAt, 100, 'cached receipt returns an isolated clone');
  await store.update(id, { activity: { confirmedAt: 200 }, startedAt: 200 });
  const third = await readRoleReceipt(deps, root, id);
  assert.equal(asyncReads.mock.callCount(), 2, 'updated receipt invalidates the cache');
  assert.equal(third.activity.confirmedAt, 200);
  // A SyntaxError evicts receiptCache so a subsequent valid read with restored stat never serves stale cache.
  const receiptFile = store.file(id);
  const savedText = fs.readFileSync(receiptFile, 'utf8'), savedStat = fs.statSync(receiptFile);
  fs.writeFileSync(receiptFile, '{truncated');
  assert.equal(await readRoleReceipt(deps, root, id), undefined);
  fs.writeFileSync(receiptFile, savedText);
  fs.utimesSync(receiptFile, savedStat.atime, savedStat.mtime);
  const afterRepair = await readRoleReceipt(deps, root, id);
  assert.equal(afterRepair.activity.confirmedAt, 200);
  assert.equal(asyncReads.mock.callCount(), 4, 'SyntaxError cleared the cache entry before the repaired read');
});

test('disposeDispatchInbox followed immediately by bindDispatchInbox never deletes the new session outbox', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-intake-rebind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local' };
  const bootstrapFile = path.join(root, 'pane.json');
  const outboxDir = dispatchDirectory(bootstrapFile);
  const intake = createDispatchIntake({});
  t.after(() => intake.disposeDispatchInbox());

  intake.bindDispatchInbox({ terminalId: 'pane', sessionKey: 'k1', bootstrapFile }, project);
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.writeFileSync(path.join(outboxDir, 'old-event.json'), '{"old":1}');

  // Immediately rebind the same terminalId and write a new event before the async disposal finishes.
  const pending = intake.disposeDispatchInbox('pane');
  intake.bindDispatchInbox({ terminalId: 'pane', sessionKey: 'k2', bootstrapFile }, project);
  const newEventFile = path.join(outboxDir, 'new-event.json');
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.writeFileSync(newEventFile, '{"new":2}');
  await pending;
  assert.equal(fs.existsSync(newEventFile), true);
  assert.equal(fs.readFileSync(newEventFile, 'utf8'), '{"new":2}');

  // Rebinding while fsp.rm is removing the renamed staging directory also leaves the newly created outbox untouched.
  const rmStarted = Promise.withResolvers(), releaseRm = Promise.withResolvers();
  const realRm = fs.promises.rm.bind(fs.promises);
  t.mock.method(fs.promises, 'rm', async (target, options) => {
    rmStarted.resolve(target);
    await releaseRm.promise;
    return realRm(target, options);
  });
  const secondDispose = intake.disposeDispatchInbox('pane');
  const removedTarget = await rmStarted.promise;
  assert.notEqual(path.resolve(removedTarget), path.resolve(outboxDir), 'old directory is renamed to a unique staging path before rm');
  intake.bindDispatchInbox({ terminalId: 'pane', sessionKey: 'k3', bootstrapFile }, project);
  const newerEventFile = path.join(outboxDir, 'newer-event.json');
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.writeFileSync(newerEventFile, '{"new":3}');
  releaseRm.resolve();
  await secondDispose;
  assert.equal(fs.existsSync(newerEventFile), true);
  assert.equal(fs.readFileSync(newerEventFile, 'utf8'), '{"new":3}');
});

test('removeOutboxDirectory refuses rename failures without deleting the directory or rejecting when dispatchRefused throws', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-intake-err-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bootstrapFile = path.join(root, 'pane.json');
  const outboxDir = dispatchDirectory(bootstrapFile);
  const reported = [];
  const intake = createDispatchIntake({
    dispatchRefused() { throw new Error('refusal sink failed'); },
    report(error) { reported.push(error); },
  });
  intake.bindDispatchInbox({ terminalId: 'pane', sessionKey: 'k1', bootstrapFile }, { id: 'project', kind: 'local' });
  fs.mkdirSync(outboxDir, { recursive: true });
  const marker = path.join(outboxDir, 'keep.json');
  fs.writeFileSync(marker, '{"keep":true}');
  t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  await assert.doesNotReject(() => intake.disposeDispatchInbox('pane'));
  assert.equal(fs.existsSync(marker), true, 'rename failure must not fall back to deleting the live path');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].message, 'refusal sink failed');
});

test('rotate keeps the prior session origin so an un-swept local end cannot wake a new conversation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-intake-rotate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = new AgentCalls({ local: false }), sameCalls = new AgentCalls({ local: false });
  t.after(() => { calls.dispose(); sameCalls.dispose(); });
  const sessions = new Map(), told = [], refused = [];
  const intake = createDispatchIntake({
    sessions,
    callsOf: s => s.terminalId === 'pane-same' ? sameCalls : calls,
    roleEnded: (s, _, event) => told.push([s.nativeSpec?.leadScope, event.id]),
    dispatchRefused: value => refused.push(value),
    broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {},
  });
  t.after(() => intake.disposeDispatchInbox());
  const project = { id: 'project', kind: 'local', path: root };
  const model = { model: 'gpt-test', effort: 'high', fast: false };

  const bootstrap = path.join(root, 'pane.json');
  const oldS = { terminalId: 'pane', sessionKey: 'key-a', projectId: 'project', bootstrapFile: bootstrap, nativeSpec: { leadScope: 'scope-a' } };
  sessions.set('pane', oldS);
  const inbox = intake.bindDispatchInbox(oldS, project);
  const idA = randomUUID(), outboxA = new DispatchOutbox({ directory: dispatchDirectory(bootstrap), id: idA, projectId: 'pane', sessionKey: 'key-a' });
  outboxA.append({ type: 'dispatch-declared', id: idA, helperPid: process.pid, agent: 'codex', role: '执行', title: 'Old task',
    cwd: root, worktree: root, requested: model, source: 'dispatch', at: 1000 });
  outboxA.append({ type: 'dispatch-end', id: idA, ...model, reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null,
    endedAt: 1001, mentionsOwner: true, ownerMentionExcerpt: 'Check old task' });

  const newS = { terminalId: 'pane', sessionKey: 'key-b', projectId: 'project', bootstrapFile: bootstrap, nativeSpec: { leadScope: 'scope-b' } };
  sessions.set('pane', newS);
  intake.bindDispatchInbox(newS, project);
  await inbox.work;
  assert.deepEqual(told, [], 'conversation A end must not wake conversation B');
  assert.equal(calls.byId(`dispatch:${idA}`)?.done, true);
  assert.ok(refused.some(entry => entry.id === idA && entry.code === 'dispatch.conversation_changed'));
  assert.equal(ownerDecisionsOf(sessions).get('pane'), null);

  // Rotating sessionKey within the same durable conversation still delivers once.
  const sameBoot = path.join(root, 'same.json');
  const sameA = { terminalId: 'pane-same', sessionKey: 'key-c', projectId: 'project', bootstrapFile: sameBoot,
    roleDeliveryId: 'conv-same', nativeSpec: { leadScope: 'scope-same' } };
  sessions.set('pane-same', sameA);
  const sameInbox = intake.bindDispatchInbox(sameA, project);
  const idSame = randomUUID(), outboxSame = new DispatchOutbox({ directory: dispatchDirectory(sameBoot), id: idSame, projectId: 'pane-same', sessionKey: 'key-c' });
  outboxSame.append({ type: 'dispatch-declared', id: idSame, helperPid: process.pid, agent: 'codex', role: '执行', title: 'Same conv task',
    cwd: root, worktree: root, requested: model, source: 'dispatch', at: 2000 });
  outboxSame.append({ type: 'dispatch-end', id: idSame, ...model, reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, endedAt: 2001 });
  const sameB = { ...sameA, sessionKey: 'key-d' };
  sessions.set('pane-same', sameB);
  intake.bindDispatchInbox(sameB, project);
  await sameInbox.work;
  assert.deepEqual(told, [['scope-same', idSame]]);
});

test('stale dispatch-steps never re-register roleWaits after switching conversation and leadScope change cancels prior waits', async t => {
  const calls = new AgentCalls({ local: false });
  t.after(() => calls.dispose());
  const observed = [], cancelled = [], appended = [];
  const intake = createDispatchIntake({
    callsOf: () => calls,
    roleWaits: { observeSteps: args => observed.push(args.call.key), cancelTerminal: id => cancelled.push(id), roleEnded() {}, dispose() {} },
    appendRunSteps: (runId, steps) => { appended.push([runId, steps.length]); return { revision: appended.length }; },
    broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {},
  });
  t.after(() => intake.disposeDispatchInbox());
  const project = { id: 'project', kind: 'local', path: os.tmpdir() };
  const sA = { terminalId: 'pane', sessionKey: 'key-a', projectId: 'project', nativeSpec: { leadScope: 'scope-a' } };
  const inbox = intake.bindDispatchInbox(sA, project);
  const id = randomUUID(), model = { model: 'gpt-test', effort: 'high', fast: false };
  const sendSigned = (session, seq, event) => intake.acceptDispatchEvent(session, project,
    dispatchFrame({ id, ...event }, { projectId: 'pane', sessionKey: 'key-a', seq }));

  sendSigned(sA, 1, { type: 'dispatch-declared', helperPid: process.pid, agent: 'codex', role: '执行', title: 'Task A',
    cwd: os.tmpdir(), worktree: os.tmpdir(), requested: model, source: 'dispatch', at: 1000 });
  sendSigned(sA, 2, { type: 'dispatch-start', agent: 'codex', role: '执行', title: 'Task A', cwd: os.tmpdir(),
    brief: '/b', out: '/o', ...model, sessionId: 'sess-a', startedAt: 1001 });
  await inbox.work;
  assert.deepEqual(observed, [id]);

  const sB = { terminalId: 'pane', sessionKey: 'key-b', projectId: 'project', nativeSpec: { leadScope: 'scope-b' } };
  intake.bindDispatchInbox(sB, project);
  await inbox.work;
  assert.deepEqual(cancelled, ['pane']);

  const step = { id: 'cmd-1', act: 'run', phase: 'command', status: 'running', at: 1002, endedAt: null,
    count: 1, area: null, phrase: 'Run test', said: null, detail: null, check: null, items: [] };
  sendSigned(sB, 3, { type: 'dispatch-steps', at: 1002, steps: [step] });
  await inbox.work;
  assert.deepEqual(observed, [id], 'stale role steps must not re-register roleWaits on conversation B');
  assert.deepEqual(appended, [[id, 1]], 'live steps still update the role feed');
});

test('reusing an SSH channel across conversations stashes the active conversation disconnect end and drops finished runs', async t => {
  const calls = new AgentCalls({ local: false });
  t.after(() => calls.dispose());
  const sessions = new Map(), stashed = [], refused = [], told = [], exitHandlers = [];
  const channel = { onExit: fn => exitHandlers.push(fn) };
  let allowStash = true;
  const intake = createDispatchIntake({
    sessions,
    callsOf: () => calls,
    stashRemoteEnd: (s, _, event) => { if (!allowStash) return false; stashed.push([s.nativeSpec?.leadScope, event.id]); return true; },
    roleEnded: (s, _, event) => told.push([s.nativeSpec?.leadScope, event.id]),
    dispatchRefused: value => refused.push(value),
    broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {}, report: assert.ifError,
  });
  t.after(() => intake.disposeDispatchInbox());
  const project = { id: 'project', kind: 'ssh', path: '/srv/project' };
  const model = { model: 'opus', effort: 'high', fast: false };

  const s1 = { terminalId: 'pane', sessionKey: 'key-1', projectId: 'project', nativeStructured: true,
    nativeRuntimeSessionId: 'rt-1', nativeSpec: { leadScope: 'scope-1' }, remoteConnection: channel };
  sessions.set('pane', s1);
  intake.bindDispatchInbox(s1, project);
  const id1 = randomUUID();
  intake.acceptDispatchEvent(s1, project, { type: 'dispatch-declared', id: id1, projectId: 'pane', sessionKey: 'key-1',
    helperPid: 1, agent: 'claude', role: '执行', title: 'Task 1', cwd: '/srv/project', worktree: '/srv/project',
    requested: model, source: 'dispatch', at: 1000 });
  intake.acceptDispatchEvent(s1, project, { type: 'dispatch-end', id: id1, projectId: 'pane', sessionKey: 'key-1',
    ...model, reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, endedAt: 1001 });

  const s2 = { terminalId: 'pane', sessionKey: 'key-2', projectId: 'project', nativeStructured: true,
    nativeRuntimeSessionId: 'rt-2', nativeSpec: { leadScope: 'scope-2' }, remoteConnection: channel };
  sessions.set('pane', s2);
  intake.bindDispatchInbox(s2, project);
  const id2 = randomUUID();
  intake.acceptDispatchEvent(s2, project, { type: 'dispatch-declared', id: id2, projectId: 'pane', sessionKey: 'key-2',
    helperPid: 2, agent: 'claude', role: '执行', title: 'Task 2', cwd: '/srv/project', worktree: '/srv/project',
    requested: model, source: 'dispatch', at: 2000 });

  s2.status = 'exited';
  for (const fn of exitHandlers) fn();
  await new Promise(queueMicrotask);
  assert.equal(calls.byId(`dispatch:${id2}`)?.done, true);
  assert.deepEqual(stashed, [['scope-2', id2]]);
  assert.deepEqual(refused, []);

  // When stash fails on a reused channel, reconnect delivers once to the owning conversation only.
  allowStash = false;
  const exitHandlers2 = [], channel2 = { onExit: fn => exitHandlers2.push(fn) };
  const s3 = { terminalId: 'pane', sessionKey: 'key-3', projectId: 'project', nativeStructured: true,
    nativeRuntimeSessionId: 'rt-3', nativeSpec: { leadScope: 'scope-3' }, remoteConnection: channel2 };
  sessions.set('pane', s3);
  intake.bindDispatchInbox(s3, project);
  const id3 = randomUUID();
  intake.acceptDispatchEvent(s3, project, { type: 'dispatch-declared', id: id3, projectId: 'pane', sessionKey: 'key-3',
    helperPid: 3, agent: 'claude', role: '执行', title: 'Task 3', cwd: '/srv/project', worktree: '/srv/project',
    requested: model, source: 'dispatch', at: 3000 });
  const s4 = { terminalId: 'pane', sessionKey: 'key-4', projectId: 'project', nativeStructured: true,
    nativeRuntimeSessionId: 'rt-4', nativeSpec: { leadScope: 'scope-4' }, remoteConnection: channel2 };
  sessions.set('pane', s4);
  intake.bindDispatchInbox(s4, project);
  const id4 = randomUUID();
  intake.acceptDispatchEvent(s4, project, { type: 'dispatch-declared', id: id4, projectId: 'pane', sessionKey: 'key-4',
    helperPid: 4, agent: 'claude', role: '执行', title: 'Task 4', cwd: '/srv/project', worktree: '/srv/project',
    requested: model, source: 'dispatch', at: 4000 });
  s4.status = 'exited';
  for (const fn of exitHandlers2) fn();
  await new Promise(queueMicrotask);
  const s4Reconnect = { ...s4, status: 'running', sessionKey: 'key-5', nativeRuntimeSessionId: 'rt-5' };
  sessions.set('pane', s4Reconnect);
  intake.bindDispatchInbox(s4Reconnect, project);
  await new Promise(queueMicrotask);
  assert.deepEqual(told.filter(([, id]) => id === id4), [['scope-4', id4]]);
});

test('lost-helper recovery preserves needsDecision and restart-interrupted, and passThrough wakes on non-zero exit', async t => {
  const sessions = new Map(), told = [], refused = [], receipts = new Map(), handbacks = new Map();
  const ownerRuns = new Set(), passThroughRuns = new Set();
  let roomAllows = true;
  const deps = {
    AgentCalls, sessions, os, sameDirectory: (a, b) => a === b, claudeConfigDir: () => os.tmpdir(),
    readRoleReceipt: async (_, id) => receipts.get(id) ?? null,
    readLeadHandback: async (_, __, id) => handbacks.get(id) ?? null,
    roomHost: {
      isOwnerRun: id => ownerRuns.has(id),
      isPassThrough: id => passThroughRuns.has(id),
      observe: async () => ({ available: true }),
      needsLeadNotice: () => roomAllows,
    },
    roleEnded: (_s, _p, event) => told.push(event),
    dispatchRefused: value => refused.push(value),
    broadcast() {}, scheduleState() {}, send() {}, rememberClaudeSource() {}, report: assert.ifError,
  };
  const intake = Object.assign(deps, createDispatchIntake(deps));
  t.after(() => intake.disposeDispatchInbox());
  const localProject = { id: 'local-proj', kind: 'local', path: os.tmpdir() };
  const s = { terminalId: 'pane', sessionKey: 'key-1', projectId: 'local-proj', nativeSpec: { leadScope: 'scope-1' } };
  sessions.set('pane', s);
  const calls = intake.callsOf(s, localProject);
  t.after(() => calls.dispose());
  const model = { model: 'opus', effort: 'high', fast: false };
  const declare = (session, project, id, extra = {}) => intake.acceptDispatchEvent(session, project, {
    type: 'dispatch-declared', id, projectId: session.terminalId, sessionKey: session.sessionKey, helperPid: 1,
    agent: 'claude', role: '执行', title: 'Task', cwd: project.path, worktree: project.path,
    requested: model, source: 'dispatch', at: 1000, ...extra,
  });

  // Local roomOwner run with needsDecision recovered from receipt.ended wakes the lead once.
  const idOwner = randomUUID();
  ownerRuns.add(idOwner);
  declare(s, localProject, idOwner);
  receipts.set(idOwner, { ended: { agent: 'claude', reason: 'exit', exitCode: 0, needsDecision: true, at: 2000 }, endedAt: 2000 });
  await calls.endLostDispatch(idOwner, calls.byId(`dispatch:${idOwner}`), false);
  assert.equal(told.filter(event => event.id === idOwner && event.needsDecision === true).length, 1);

  // Local passThrough run with needsDecision array and numeric endedAt recovered from readLeadHandback wakes once.
  const idStored = randomUUID();
  passThroughRuns.add(idStored);
  declare(s, localProject, idStored);
  handbacks.set(idStored, { state: 'ended', reason: 'exit', exitCode: 0, endedAt: 2001,
    needsDecision: [{ question: 'Pick', options: [{ label: 'A', effect: 'Go' }], recommendation: 'A' }] });
  await calls.endLostDispatch(idStored, calls.byId(`dispatch:${idStored}`), false);
  assert.equal(told.filter(event => event.id === idStored && event.needsDecision === true).length, 1);

  // Room refusal still blocks a lost-helper decision wake.
  roomAllows = false;
  const idBlocked = randomUUID();
  ownerRuns.add(idBlocked);
  declare(s, localProject, idBlocked);
  receipts.set(idBlocked, { ended: { agent: 'claude', reason: 'exit', exitCode: 0, needsDecision: true, at: 2002 }, endedAt: 2002 });
  await calls.endLostDispatch(idBlocked, calls.byId(`dispatch:${idBlocked}`), false);
  assert.equal(told.filter(event => event.id === idBlocked).length, 0);
  assert.ok(refused.some(entry => entry.id === idBlocked && entry.code === 'dispatch.conversation_changed'));
  roomAllows = true;

  // passThrough run ending with reason 'exit' and non-zero exitCode wakes the lead once.
  const idNonZero = randomUUID();
  passThroughRuns.add(idNonZero);
  declare(s, localProject, idNonZero);
  intake.acceptDispatchEvent(s, localProject, { type: 'dispatch-end', id: idNonZero, projectId: 'pane', sessionKey: 'key-1',
    ...model, reason: 'exit', exitCode: 1, outputTokens: null, activeMs: null, endedAt: 2003 });
  assert.equal(told.filter(event => event.id === idNonZero).length, 1);

  // SSH checkRemoteDispatch preserves restart-interrupted (agent: null) and needsDecision on toOwner runs.
  const sshProject = { id: 'ssh-proj', kind: 'ssh', path: '/srv/project' };
  const remoteReceipts = new Map();
  const sshS = { terminalId: 'pane-ssh', sessionKey: 'key-ssh', projectId: 'ssh-proj', nativeSpec: { leadScope: 'scope-ssh' },
    remoteConnection: { closed: false, onExit() {}, request: async (_, { runId }) => ({ alive: false, receipt: remoteReceipts.get(runId) }) } };
  sessions.set('pane-ssh', sshS);
  const sshCalls = intake.callsOf(sshS, sshProject);
  t.after(() => sshCalls.dispose());

  const idRestart = randomUUID(), idRemoteDecision = randomUUID();
  declare(sshS, sshProject, idRestart, { toOwner: true });
  declare(sshS, sshProject, idRemoteDecision, { toOwner: true });
  remoteReceipts.set(idRestart, { ended: { agent: null, reason: 'restart-interrupted', exitCode: 1, at: 3000 }, endedAt: 3000 });
  remoteReceipts.set(idRemoteDecision, { ended: { agent: 'claude', reason: 'exit', exitCode: 0, needsDecision: true, at: 3001 }, endedAt: 3001 });
  for (const id of [idRestart, idRemoteDecision]) {
    const call = sshCalls.calls.get(id);
    for (const at of [10000, 16000]) { sshCalls.now = () => at; await sshCalls.checkRemoteDispatch(id, call, sshCalls.calls); }
  }
  assert.equal(told.find(event => event.id === idRestart)?.reason, 'restart-interrupted');
  assert.equal(told.find(event => event.id === idRemoteDecision)?.needsDecision, true);
});
