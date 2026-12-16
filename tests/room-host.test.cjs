const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

// The room host hands each run to the room's entries (electron/app/room-entries.cjs): the lead's dispatch names the role sent, so the window draws the
// role's answer in its own name and model from the run's first second, before the role says anything itself.
const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };
const backend = { kind: 'agent', role: 'role', seatId: 'backend', seatName: '后端', agent: 'gemini', model: 'gemini-4-neon', modelVerified: true, runId: 'run-b' };
const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', lead };

function setup() {
  const pushed = [];
  const room = createRoomEntries({ save: async () => true, load: async () => [], publish: packet => pushed.push(packet) });
  return { room, dispatches: () => pushed.flatMap(packet => packet.entries).filter(entry => entry.blocks[0].kind === 'dispatch') };
}

test('a dispatch is the lead’s and names the role sent, from the start through its handback', async () => {
  const { room, dispatches } = setup();
  const run = { id: 'run-b', seat: 'backend', title: '修接口', startedAt: 100, speaker: backend };
  await room.run(scope, { ...run, state: 'starting' });
  await room.run(scope, { ...run, state: 'done', endedAt: 160, handback: { summary: '已修好', changedFiles: 1, checks: { passed: 2, failed: 0 }, needsDecision: 0 } });
  assert.deepEqual(dispatches().map(entry => [entry.speaker.seatId, entry.blocks[0].state, entry.blocks[0].speaker]), [['lead', 'running', backend], ['lead', 'done', backend]]);
});

test('a run with no known role keeps the dispatch as before, and a run the owner started has no dispatch', async () => {
  const { room, dispatches } = setup();
  await room.run(scope, { id: 'run-x', seat: 'backend', title: '旧记录', startedAt: 100, state: 'running' });
  assert.equal('speaker' in dispatches()[0].blocks[0], false);
  await room.run(scope, { id: 'run-o', seat: 'backend', title: '主人发起', startedAt: 120, state: 'running', ownerStarted: true, speaker: backend });
  assert.equal(dispatches().length, 1);
});

function hostFixture(t, intervene, presence) {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'room-stop-'));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd }, terminalId = 'pane', userData = path.join(root, 'profile');
  const memories = [];
  const openMemory = () => { const instance = createMainMemory({ userData }); memories.push(instance); return instance; };
  const memory = openMemory();
  t.after(async () => {
    for (const instance of memories) await instance.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const roles = [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'backend', name: '后端', enabled: true, presence }];
  const session = { terminalId, agent: 'claude', nativeRuntimeSessionId: 'segment', cliProviderId: 'thread', calls: { calls: new Map() } };
  const context = () => ({ project, cwd, terminalId, segmentId: 'segment', segmentIds: ['segment'], session, lead });
  const makeHost = (mem = memory) => {
    const pushed = [];
    const host = createRoomHost({ history: { context }, memory: mem, intervene, report: assert.fail,
      routing: () => ({ seatsInfo: () => ({ roles, lead: 'lead', conductor: true, effective: { backend: { model: 'sonnet' } } }) }),
      send: (channel, packet) => channel === 'room:entries' && pushed.push(...packet.entries) });
    return { host, pushed };
  };
  const makeHistory = (mem = memory) => createRoomHistory({ userData, memory: mem, findTerminal: id => id === terminalId ? { project } : null,
    getSession: () => session, readRoomRecords: (proj, filter, dir) => mem.openProjectMemory(proj, 'room-records', filter, dir) });
  return { cwd, project, terminalId, session, memory, openMemory, makeHost, history: makeHistory(), makeHistory };
}

test('plain-text room messages reopen with the original text and each target’s delivery status and failure reason', async t => {
  let receipt = { status: 'delivered' };
  const f = hostFixture(t, async () => receipt);
  f.session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', model: 'sonnet', startedAt: 100 });
  const { host } = f.makeHost();
  const text = '请复查\n保留第二行。', target = { seat: 'backend' };
  const send = targets => host.send(f.project.id, f.terminalId, { text, targets });
  const delivered = await send([target]);
  const mixed = await send([target, { seat: 'retired' }]);
  receipt = { status: 'rejected', reason: '角色已离线。' };
  const failed = await send([target]);
  assert.deepEqual(delivered.deliveries.map(item => item.status), ['delivered']);
  assert.deepEqual(mixed.deliveries.map(item => item.status), ['delivered', 'failed']);
  assert.deepEqual(failed.deliveries, [{ target, runId: 'run-b', status: 'failed', reason: receipt.reason }]);

  const reopened = f.makeHost(f.openMemory()).host;
  const entries = await reopened.entries(f.project.id, f.terminalId);
  for (const result of [delivered, mixed, failed]) {
    const entry = entries.find(item => item.id === result.messageId);
    assert.deepEqual(entry.blocks, [{ kind: 'text', text }]);
    assert.deepEqual(entry.deliveries, result.deliveries);
    assert.equal(entry.delivery, result === failed ? 'failed' : undefined);
  }
});

test('a message to a member reaches its live replica and names that replica in the lead note', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }));
  f.session.calls.calls.set('copy', { dispatch: true, key: 'copy', seat: 'backend#2', sourceAgent: 'claude', startedAt: 100 });
  const { host } = f.makeHost();
  const result = await host.send(f.project.id, f.terminalId, { text: '请复查', targets: [{ seat: 'backend' }] });
  assert.deepEqual(result.deliveries.map(item => [item.runId, item.status]), [['copy', 'delivered']]);
  assert.match(host.claimNote(f.project.id, f.terminalId).text, /后端 #2：请复查/);
});

test('withdrawing offline mail pushes the new receipt for the same message before returning and preserves it on reopen', async t => {
  const f = hostFixture(t, assert.fail, { state: 'offline', reason: 'not_logged_in' });
  const { host, pushed } = f.makeHost(), target = { seat: 'backend' };
  const { messageId } = await host.send(f.project.id, f.terminalId, { text: '请复查', targets: [target] });
  const latest = () => pushed.findLast(entry => entry.id === messageId);
  assert.equal(latest().deliveries[0].status, 'waiting');

  await host.withdraw(f.project.id, f.terminalId, messageId, target);
  const withdrawn = [{ target, runId: null, status: 'withdrawn' }];
  assert.deepEqual(latest().deliveries, withdrawn);
  const entries = await f.makeHost(f.openMemory()).host.entries(f.project.id, f.terminalId);
  assert.deepEqual(entries.find(entry => entry.id === messageId).deliveries, withdrawn);
});

test('room host records owner/lead/unattributed stops, marks process loss as failed, and backfills next across live and reopened history', async t => {
  const f = hostFixture(t);
  const { host, pushed } = f.makeHost();
  const taskA = randomUUID(), taskB = randomUUID();
  const runOwner = randomUUID(), runLead = randomUUID(), runFinal = randomUUID();
  const runOther = randomUUID(), runLegacy = randomUUID(), runLost = randomUUID();

  const mkCall = (key, extra = {}) => ({ dispatch: true, key, seat: 'backend', title: '原方案', sourceAgent: 'codex',
    model: 'gpt-test', startedAt: 100, done: false, ...extra });

  // 1. Owner stops runOwner on taskA -> by: 'owner', no next yet.
  await host.observe(f.project, f.session, mkCall(runOwner, { taskId: taskA, title: '方案一', startedAt: 100 }), { type: 'dispatch-start' });
  await host.observe(f.project, f.session, mkCall(runOwner, { taskId: taskA, title: '方案一', startedAt: 100, finishedAt: 140, done: true,
    failure: { reason: 'killed', exitCode: null, stoppedBy: 'owner' } }), { type: 'dispatch-end' });
  const ownerStopInitial = pushed.findLast(entry => entry.id === `segment:room:stop:${runOwner}`).blocks[0];
  assert.equal(ownerStopInitial.by, 'owner');
  assert.equal('next' in ownerStopInitial, false);

  // 2. Replacement runLead starts on the same taskA -> backfills next onto runOwner immediately.
  await host.observe(f.project, f.session, mkCall(runLead, { taskId: taskA, title: '方案二', startedAt: 160 }), { type: 'dispatch-start' });
  const ownerStopUpdated = pushed.findLast(entry => entry.id === `segment:room:stop:${runOwner}`).blocks[0];
  assert.deepEqual(ownerStopUpdated.next, { runId: runLead, title: '方案二' });
  assert.equal(ownerStopUpdated.by, 'owner');

  // 3. Lead stops runLead on taskA -> by: 'lead'; starting runOther on taskB must NOT attach to runLead.
  await host.observe(f.project, f.session, mkCall(runLead, { taskId: taskA, title: '方案二', startedAt: 160, finishedAt: 200, done: true,
    failure: { reason: 'killed', exitCode: null, stoppedBy: 'lead' } }), { type: 'dispatch-end' });
  await host.observe(f.project, f.session, mkCall(runOther, { taskId: taskB, title: '无关任务', startedAt: 210 }), { type: 'dispatch-start' });
  const leadStopBefore = pushed.findLast(entry => entry.id === `segment:room:stop:${runLead}`).blocks[0];
  assert.equal(leadStopBefore.by, 'lead');
  assert.equal('next' in leadStopBefore, false);

  // 4. Starting runFinal on taskA backfills runLead without overwriting runOwner's next.
  await host.observe(f.project, f.session, mkCall(runFinal, { taskId: taskA, title: '方案三', startedAt: 240 }), { type: 'dispatch-start' });
  assert.deepEqual(pushed.findLast(entry => entry.id === `segment:room:stop:${runLead}`).blocks[0].next, { runId: runFinal, title: '方案三' });
  assert.deepEqual(pushed.findLast(entry => entry.id === `segment:room:stop:${runOwner}`).blocks[0].next, { runId: runLead, title: '方案二' });

  // 5. Legacy/unattributed stop has no `by` and no `next`.
  await host.observe(f.project, f.session, mkCall(runLegacy, { title: '旧停止', startedAt: 260, finishedAt: 290, done: true,
    failure: { reason: 'killed', exitCode: null } }), { type: 'dispatch-end' });
  const legacyStop = pushed.findLast(entry => entry.id === `segment:room:stop:${runLegacy}`).blocks[0];
  assert.equal(legacyStop.kind, 'run-stop');
  assert.equal('by' in legacyStop, false);
  assert.equal('next' in legacyStop, false);

  // 6. Synthetic process-loss end is recorded as failed, not stopped.
  await host.observe(f.project, f.session, mkCall(runLost, { title: '意外退出', startedAt: 300, finishedAt: 330, done: true,
    failure: { reason: 'killed', exitCode: null, detail: '角色进程已意外退出。' } }), { type: 'dispatch-end' });
  assert.equal(pushed.findLast(entry => entry.id === `segment:room:dispatch:${runLost}`).blocks[0].state, 'failed');
  assert.equal(pushed.some(entry => entry.id === `segment:room:stop:${runLost}`), false);
  assert.equal(pushed.some(entry => entry.id === `segment:room:handback:${runLost}`), true);

  // 7. Reopening history on a fresh host and through roomHistory matches the live stops.
  const reopened = f.makeHost().host;
  const freshEntries = await reopened.entries(f.project.id, f.terminalId);
  const historyPage = await f.history.history(f.project.id, f.terminalId);
  for (const list of [freshEntries, historyPage.activeEntries]) {
    const byId = new Map(list.map(entry => [entry.id, entry.blocks[0]]));
    assert.deepEqual(byId.get(`segment:room:stop:${runOwner}`).next, { runId: runLead, title: '方案二' });
    assert.equal(byId.get(`segment:room:stop:${runOwner}`).by, 'owner');
    assert.deepEqual(byId.get(`segment:room:stop:${runLead}`).next, { runId: runFinal, title: '方案三' });
    assert.equal(byId.get(`segment:room:stop:${runLead}`).by, 'lead');
    assert.equal('by' in byId.get(`segment:room:stop:${runLegacy}`), false);
    assert.equal('next' in byId.get(`segment:room:stop:${runLegacy}`), false);
    assert.equal(byId.get(`segment:room:dispatch:${runLost}`).state, 'failed');
    assert.equal(byId.has(`segment:room:stop:${runLost}`), false);
  }
});

test('reopening history fills in next from project memory even when the replacement run started after restart', async t => {
  const f = hostFixture(t);
  const { host } = f.makeHost();
  const taskId = randomUUID(), firstRun = randomUUID(), secondRun = randomUUID();

  // First session records stop before any replacement exists.
  await host.observe(f.project, f.session, { dispatch: true, key: firstRun, seat: 'backend', title: '初版', sourceAgent: 'codex',
    model: 'gpt-test', startedAt: 100, finishedAt: 140, done: true, taskId, failure: { reason: 'killed', exitCode: null, stoppedBy: 'lead' } }, { type: 'dispatch-end' });
  await f.memory.flush();

  // Populate runs in SQLite as dispatch admission does, including a replacement run started after a restart.
  const dbPath = path.join(f.cwd, '.git', 'agentrix', 'memory.db');
  const db = openMemoryDb(dbPath);
  try {
    const writer = createMemoryWriter(db);
    writer.planTask({ id: taskId, title: '重启后的新任务', description: 'restarted task', seat: 'backend', role: '执行', created_at: 90 });
    writer.createRun({ id: firstRun, task_id: taskId, seat: 'backend', role: '执行', agent: 'codex', started_at: 100 });
    writer.finalizeRun({ run_id: firstRun, end_reason: 'killed', ended_at: 140 });
    writer.createRun({ id: secondRun, task_id: taskId, seat: 'backend', role: '执行', agent: 'codex', started_at: 200 });
  } finally { db.close(); }

  const nextMemory = f.openMemory();
  const reopened = f.makeHost(nextMemory).host;
  const entries = await reopened.entries(f.project.id, f.terminalId);
  const page = await f.makeHistory(nextMemory).history(f.project.id, f.terminalId);
  for (const list of [entries, page.activeEntries]) {
    const stop = list.find(entry => entry.id === `segment:room:stop:${firstRun}`).blocks[0];
    assert.equal(stop.by, 'lead');
    assert.deepEqual(stop.next, { runId: secondRun, title: '重启后的新任务' });
  }
});

test('same-millisecond runs on one task only link forward, never back to an earlier run', async t => {
  const f = hostFixture(t);
  const { host, pushed } = f.makeHost();
  const taskId = randomUUID(), firstRun = randomUUID(), secondRun = randomUUID();
  const mk = (key, extra) => ({ dispatch: true, key, seat: 'backend', sourceAgent: 'codex', model: 'gpt-test', startedAt: 500, done: false, taskId, ...extra });

  await host.observe(f.project, f.session, mk(firstRun, { title: '第一版' }), { type: 'dispatch-start' });
  await host.observe(f.project, f.session, mk(firstRun, { title: '第一版', finishedAt: 500, done: true,
    failure: { reason: 'killed', exitCode: null, stoppedBy: 'owner' } }), { type: 'dispatch-end' });
  await host.observe(f.project, f.session, mk(secondRun, { title: '第二版' }), { type: 'dispatch-start' });
  await host.observe(f.project, f.session, mk(secondRun, { title: '第二版', finishedAt: 520, done: true,
    failure: { reason: 'killed', exitCode: null, stoppedBy: 'lead' } }), { type: 'dispatch-end' });

  assert.deepEqual(pushed.findLast(entry => entry.id === `segment:room:stop:${firstRun}`).blocks[0].next, { runId: secondRun, title: '第二版' });
  assert.equal('next' in pushed.findLast(entry => entry.id === `segment:room:stop:${secondRun}`).blocks[0], false);
});

