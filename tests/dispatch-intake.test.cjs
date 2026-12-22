require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createDispatchIntake, readRoleReceipt } = require('../electron/features/agents/dispatch-intake.cjs');
const { dispatchDirectory } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { DetachedRuns } = require('../integration/dispatch-outbox.cjs');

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
