const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { readLeadRoles } = require('../electron/features/agents/lead-runs.cjs');
const { handback, reconcileRoster } = require('../electron/app/room-runs.cjs');
const { roomRecord } = require('../electron/features/memory/room-records.cjs');
const dispatch = require('../integration/dispatch.cjs');
const roleArtifacts = require('../integration/role-artifacts.cjs');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };
const INTEGRATION_DIR = path.resolve(__dirname, '../integration');

// The app's memory, whose flush also waits for its thread to be gone. A flush that runs out of time returns while the thread still
// closes the records, and SQLite then refuses the next memory's reads.
function closingMemory(userData) {
  const gone = [];
  const memory = createMainMemory({ userData, startWorker(requestSignal) {
    const thread = new Worker(require.resolve('../electron/features/memory/ipc.cjs'), { workerData: { memoryHost: true, userData, requestSignal } });
    gone.push(new Promise(resolve => thread.once('exit', resolve)));
    return thread;
  } });
  return { ...memory, async flush(...limit) { await memory.flush(...limit); await Promise.all(gone); } };
}

function createFixture(t, { kind = 'local', access = 'read', remoteLaunch, remoteConnection, report = assert.fail } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'room-start-fail-')));
  const cwd = path.join(root, 'repo'), userData = path.join(root, 'profile');
  const pendingDirectory = path.join(userData, 'room-pending'), runtimeDir = path.join(userData, 'runtime-a');
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (kind === 'local') initMemoryTestGit(cwd);
  const terminalId = 'pane', sessionKey = randomUUID();
  const project = kind === 'ssh'
    ? { id: 'project', kind: 'ssh', path: '/remote/repo', ssh: { host: 'dev-host' } }
    : { id: 'project', kind: 'local', path: cwd };
  const bootstrapFile = kind === 'local' ? path.join(runtimeDir, `${terminalId}.json`) : null;
  if (bootstrapFile) {
    fs.writeFileSync(bootstrapFile, JSON.stringify({
      format: 'agentrix.bootstrap', version: 1, projectId: terminalId, projectPath: cwd, sessionKey, pipeName: 'fixture-pipe',
    }), { mode: 0o600 });
  }
  // Waiting mail is tried again every five seconds. Here that never comes by itself: it comes as the folder goes, its worst moment.
  const memories = [], hosts = [], retries = [], schedule = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => ms === 5000 ? { fn, unref: () => retries.push(fn) } : schedule(fn, ms, ...args));
  const openMemory = () => { const mem = closingMemory(userData); memories.push(mem); return mem; };
  const memory = openMemory();
  t.after(async () => {
    for (const host of hosts) await host.dispose();
    for (const mem of memories) await mem.flush();
    const late = t.mock.method(fs.promises, 'mkdir');
    for (const retry of retries.splice(0)) retry();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.equal(late.mock.callCount(), 0, 'no host writes mail into a folder being removed');
  });
  const roles = [
    { id: 'lead', name: '总指挥', enabled: true },
    { id: 'backend', name: '后端', enabled: true, definition: { access } },
    { id: 'docs', name: '文档', enabled: true, definition: { access: 'read' } },
  ];
  const seats = { roles, lead: 'lead', conductor: true, effective: { backend: { model: 'sonnet' }, docs: { model: 'sonnet' } } };
  const session = {
    terminalId, projectId: project.id, agent: 'claude', sessionKey, bootstrapFile,
    nativeRuntimeSessionId: 'segment', cliProviderId: 'thread', calls: { calls: new Map() },
    ...(remoteConnection && { remoteConnection }),
  };
  const makeHost = ({ mem = memory, dir = pendingDirectory, err = report, launch = remoteLaunch, sess = session } = {}) => {
    const pushed = [];
    const context = () => ({
      project, cwd: project.path, terminalId, segmentId: sess.nativeRuntimeSessionId,
      segmentIds: [sess.nativeRuntimeSessionId], session: sess, lead,
    });
    const host = createRoomHost({
      history: { context, pendingDirectory: dir }, memory: mem, report: err, remoteLaunch: launch,
      integrationDir: INTEGRATION_DIR, routing: () => ({ seatsInfo: () => seats }),
      intervene: async () => ({ status: 'delivered' }),
      send(channel, packet) { if (channel === 'room:entries') pushed.push(...packet.entries); },
    });
    hosts.push(host);
    return { host, pushed };
  };
  return { root, cwd, userData, runtimeDir, pendingDirectory, project, terminalId, session, seats, memory, openMemory, makeHost };
}

function failedCall(id, { seat = 'backend', title = '启动测试', cwd = '/repo', startedAt = 100, endedAt = 150,
  reason = 'unconfirmed', exitCode = 1, detail, refusal, stoppedBy, roomOwner = false } = {}) {
  const call = {
    dispatch: true, key: id, seat, title, sourceAgent: 'claude', model: 'unreported', cwd,
    startedAt, finishedAt: endedAt, done: true, unconfirmed: reason === 'unconfirmed', roomOwner,
    failure: { reason, exitCode, ...(detail && { detail }), ...(refusal && { refusal }), ...(stoppedBy && { stoppedBy }) },
  };
  const event = {
    type: 'dispatch-end', version: 1, id, reason, exitCode, endedAt,
    ...(detail && { detail }), ...(refusal && { refusal }), ...(stoppedBy && { stoppedBy }),
  };
  return { call, event };
}

function mockLocalStart(t, onStart) {
  t.mock.method(dispatch, 'startDetached', async (argv, { store, beforeLaunch, onEvent }) => {
    const id = randomUUID(), cwd = argv[argv.indexOf('--cwd') + 1];
    store.create({ id, argv, cwd, createdAt: Date.now() });
    await beforeLaunch(id, {});
    return onStart({ id, store, onEvent });
  });
}

test('core (1): failed reading and writing members with no answer get one clear sentence in conversation and lead note, told once across restart', async t => {
  for (const access of ['read', 'all']) {
    const f = createFixture(t, { access });
    const { host, pushed } = f.makeHost();
    t.after(() => host.dispose());

    const leadRunId = randomUUID(), detail = 'Claude Code was not found outside the Agentrix shim folder';
    await host.observe(f.project, f.session, {
      dispatch: true, key: leadRunId, seat: 'backend', title: '查日志', sourceAgent: 'claude',
      model: 'unreported', cwd: f.cwd, startedAt: 100, starting: true, unconfirmed: true, done: false,
    }, { type: 'dispatch-declared', version: 1, id: leadRunId });
    const { call: leadEnd, event: leadEndEvent } = failedCall(leadRunId, { title: '查日志', cwd: f.cwd, detail });
    await host.observe(f.project, f.session, leadEnd, leadEndEvent);
    assert.match(pushed.find(e => e.id === `segment:room:handback:${leadRunId}`)?.blocks[0].summary ?? '', /找不到这个角色需要的 CLI/);

    let ownerRunId = null;
    mockLocalStart(t, ({ id, onEvent }) => { ownerRunId = id; onEvent({ type: 'dispatch.detached', id }); return 0; });
    const sent = await host.send(f.project.id, f.terminalId, { text: '查一下', targets: [{ seat: 'backend' }] });
    assert.equal(sent.deliveries[0].status, 'started');
    host.claimNote(f.project.id, f.terminalId);

    const authDetail = 'agy 尚未登录。请在系统终端运行 agy 并按提示登录。';
    const { call: ownerEnd, event: ownerEndEvent } = failedCall(ownerRunId, { cwd: f.cwd, detail: authDetail, roomOwner: true });
    await host.observe(f.project, f.session, ownerEnd, ownerEndEvent);
    assert.equal(pushed.filter(e => e.id === `segment:room:handback:${ownerRunId}`).length, 1, access);
    assert.equal(pushed.find(e => e.id === `segment:room:handback:${ownerRunId}`).blocks[0].summary, authDetail, access);
    assert.match(host.claimNote(f.project.id, f.terminalId)?.text ?? '', /后端 对 总指挥：agy 尚未登录/, access);
    assert.equal(host.claimNote(f.project.id, f.terminalId), null, access);

    // Replay after restart does not re-emit dispatch, handback or lead note.
    await host.dispose();
    await f.memory.flush();
    const { host: reopened, pushed: pushed2 } = f.makeHost({ mem: f.openMemory() });
    t.after(() => reopened.dispose());
    await reopened.observe(f.project, f.session, leadEnd, leadEndEvent);
    await reopened.observe(f.project, f.session, ownerEnd, ownerEndEvent);
    assert.equal(pushed2.length, 0, access);
    assert.equal(reopened.claimNote(f.project.id, f.terminalId), null, access);
  }
});

test('core (2): throwing launch removes ownerRuns and lead-runs bindings, preserves failedRunId and cleans revocation marker', async t => {
  const f = createFixture(t, { access: 'all' });
  const rawMemory = f.memory;
  let blockRevoke = true, thrownId = null;
  const { host } = f.makeHost({
    err: () => {},
    mem: {
      openProjectMemory(project, op, data, cwd) {
        if (blockRevoke && op === 'write' && data.entries?.some(e => e.id.startsWith('room:revoked:'))) {
          blockRevoke = false;
          return { available: false, spooled: false };
        }
        return rawMemory.openProjectMemory(project, op, data, cwd);
      },
    },
  });
  t.after(() => host.dispose());

  mockLocalStart(t, ({ id }) => { thrownId = id; throw new Error('角色启动被拒绝。'); });
  const sent = await host.send(f.project.id, f.terminalId, { text: '修改接口', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'failed');
  assert.equal(sent.deliveries[0].runId, thrownId);
  assert.equal(host.isOwnerRun(thrownId, f.session), false);
  const leadRoles = await readLeadRoles(f.session.bootstrapFile, { terminalId: f.terminalId, sessionKey: f.session.sessionKey });
  assert.equal(leadRoles.some(run => run.id === thrownId), false);
  const markers = fs.existsSync(f.pendingDirectory) ? fs.readdirSync(f.pendingDirectory).filter(name => name.startsWith('revoked-')) : [];
  assert.deepEqual(markers, []);
});

test('core (3): remote start names not signed in and refused/permission only from exact app/helper codes and sentences', async t => {
  for (const [reply, expected, agent = 'claude'] of [
    [{ status: 'failed', code: 'not_logged_in', reason: 'not logged in' }, /在远程服务器上尚未登录/],
    [{ status: 'failed', code: 'agy_auth_required', reason: 'auth' }, /在远程服务器上尚未登录/, 'agy'],
    [{ status: 'failed', code: 'codex_auth_required', reason: 'auth' }, /在远程服务器上尚未登录/, 'codex'],
    [{ status: 'failed', code: 'claude_login_required', reason: 'auth' }, /在远程服务器上尚未登录/],
    [{ status: 'failed', code: 'runtime', reason: '请先在远端主机登录 Google Antigravity CLI（agy）。' }, /请先在远端主机登录/, 'agy'],
    [{ status: 'failed', code: 'unconfirmed', reason: '远端 Claude Code 还没有登录，尚未发送消息。' }, /远端 Claude Code 还没有登录/],
    [{ status: 'failed', code: 'permission', reason: 'scope_denied' }, /远程角色启动被拒绝/],
    [{ status: 'failed', code: 'refused', reason: 'denied by host' }, /远程角色启动被拒绝/],
    [{ status: 'failed', code: 'permissions_policy_refused', reason: 'policy' }, /远程角色启动被拒绝/, 'codex'],
    [{ status: 'failed', code: 'runtime', reason: 'Codex app-server startup failed (spawn/EACCES)' }, /远程角色启动被拒绝/, 'codex'],
    [{ status: 'failed', code: 'spawn', reason: 'spawn claude EACCES' }, /远程角色启动被拒绝/],
  ]) {
    const ssh = createFixture(t, { kind: 'ssh', remoteLaunch: async () => reply });
    ssh.seats.effective.backend = { model: agent === 'agy' ? 'agy:gemini-pro' : agent === 'codex' ? 'gpt-5' : 'sonnet' };
    const { host } = ssh.makeHost();
    t.after(() => host.dispose());
    const sent = await host.send(ssh.project.id, ssh.terminalId, { text: '远程检查', targets: [{ seat: 'backend' }] });
    assert.equal(sent.deliveries[0].status, 'failed', reply.code);
    assert.match(sent.deliveries[0].reason, expected, `${reply.code}: ${reply.reason}`);
  }

  // Prose words like refused, 401, authentication, login expired or generic EACCES must never be guessed as permission or sign-in.
  for (const [outcome, expected] of [
    [async () => ({ status: 'failed', code: 'runtime', reason: 'connection refused' }), /远程角色未能启动，请重试/],
    [async () => { throw new Error('connection refused'); }, /远程角色未能启动，请重试/],
    [async () => ({ status: 'failed', code: 'runtime', reason: 'proxy error on port 401 closed' }), /远程角色未能启动，请重试/],
    [async () => ({ status: 'failed', code: 'runtime', reason: 'ssh authentication timeout' }), /远程角色未能启动，请重试/],
    [async () => ({ status: 'failed', code: 'runtime', reason: 'Error: login expired, please sign in' }), /远程角色未能启动，请重试/],
    [async () => ({ status: 'failed', code: 'runtime', reason: 'EACCES: permission denied' }), /远程角色未能启动，请重试/],
    [async () => ({ status: 'failed', code: 'spawn_failed', reason: 'EACCES: permission denied' }), /无法启动角色进程/],
    [async () => ({ status: 'failed', code: 'helper-exit', reason: 'EPERM: operation not permitted' }), /远程角色启动中断/],
    [async () => ({ status: 'failed', code: 'runtime', reason: 'Node.js was not found on the remote login PATH' }), /远程角色未能启动，请重试/],
    [async () => ({ status: 'failed', code: 'spawn', reason: 'spawn git ENOENT' }), /无法启动角色进程/],
    [async () => ({ status: 'failed', code: 'spawn', reason: 'spawn codex ENOENT' }), /无法启动角色进程/],
  ]) {
    const ssh = createFixture(t, { kind: 'ssh', remoteLaunch: outcome });
    const { host } = ssh.makeHost();
    t.after(() => host.dispose());
    const sent = await host.send(ssh.project.id, ssh.terminalId, { text: '远程检查', targets: [{ seat: 'backend' }] });
    assert.equal(sent.deliveries[0].status, 'failed');
    assert.match(sent.deliveries[0].reason, expected);
    assert.doesNotMatch(sent.deliveries[0].reason, /尚未登录|被拒绝|找不到这个角色需要的 CLI/);
  }
});

test('core (4) & regression 6: synchronously failed owner launch suppresses late/replayed events even after >100 newer entries and restart', async t => {
  const f = createFixture(t);
  const { host, pushed } = f.makeHost();
  t.after(() => host.dispose());

  let failedId = null;
  const detail = 'Claude Code was not found outside the Agentrix shim folder';
  mockLocalStart(t, ({ id, onEvent }) => {
    failedId = id;
    onEvent({ type: 'dispatch.start-failed', id, code: 'runtime', message: detail });
    return 1;
  });

  const sent = await host.send(f.project.id, f.terminalId, { text: '查一下', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'failed');
  assert.equal(sent.deliveries[0].runId, failedId);
  assert.match(sent.deliveries[0].reason, /找不到这个角色需要的 CLI/);
  assert.equal(host.isOwnerRun(failedId, f.session), false);
  const leadRoles = await readLeadRoles(f.session.bootstrapFile, { terminalId: f.terminalId, sessionKey: f.session.sessionKey });
  assert.equal(leadRoles.some(run => run.id === failedId), false);

  // Late bare v1 dispatch-end after failed launch must not duplicate or create a phantom lead dispatch.
  const { call: endCall, event: endEvent } = failedCall(failedId, { cwd: f.cwd, detail });
  await host.observe(f.project, f.session, endCall, endEvent);
  assert.equal(pushed.some(e => e.id.includes(failedId)), false);
  assert.equal(host.claimNote(f.project.id, f.terminalId), null);

  // Push >100 newer entries into the segment, restart, and replay the v1 frames -> still no phantom card.
  const bulk = [];
  for (let i = 0; i < 105; i++) {
    bulk.push(roomRecord(f.terminalId, {
      id: randomUUID(), roomId: f.terminalId, segmentId: 'segment', turnId: null, at: 1000 + i,
      speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets: [{ seat: 'docs' }],
      blocks: [{ kind: 'text', text: `msg-${i}` }],
    }));
  }
  await f.memory.openProjectMemory(f.project, 'write', { entries: bulk }, f.cwd);
  await host.dispose();
  await f.memory.flush();

  const { host: reopened, pushed: pushed2 } = f.makeHost({ mem: f.openMemory() });
  t.after(() => reopened.dispose());
  f.session.calls.replaying = true;
  await reopened.observe(f.project, f.session, { ...endCall, done: false, starting: true }, { type: 'dispatch-declared', version: 1, id: failedId });
  await reopened.observe(f.project, f.session, endCall, endEvent);
  f.session.calls.replaying = false;
  await reopened.observe(f.project, f.session, endCall, endEvent);
  assert.equal(pushed2.some(e => e.id.includes(failedId)), false, 'no phantom dispatch or duplicate handback after >100 entries and restart');
  assert.equal(reopened.claimNote(f.project.id, f.terminalId), null);
});

test('core (4): dispatch-declared before failed launch followed by unconfirmed end does not duplicate card or note, live or after restart', async t => {
  const f = createFixture(t);
  const { host, pushed } = f.makeHost();
  t.after(() => host.dispose());

  let failedId = null;
  const detail = 'Claude Code was not found outside the Agentrix shim folder';
  mockLocalStart(t, async ({ id, onEvent }) => {
    failedId = id;
    await host.observe(f.project, f.session, {
      dispatch: true, key: id, seat: 'backend', title: '后端 · 回答主人', sourceAgent: 'claude',
      model: 'unreported', cwd: f.cwd, startedAt: 100, starting: true, unconfirmed: true, done: false, roomOwner: true,
    }, { type: 'dispatch-declared', version: 1, id });
    onEvent({ type: 'dispatch.start-failed', id, code: 'runtime', message: detail });
    return 1;
  });

  const sent = await host.send(f.project.id, f.terminalId, { text: '查一下', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'failed');
  const { call: endCall, event: endEvent } = failedCall(failedId, { cwd: f.cwd, detail, roomOwner: true });
  await host.observe(f.project, f.session, { ...endCall, done: false, unconfirmed: true }, { type: 'dispatch-start', version: 1, id: failedId, unconfirmed: true });
  await host.observe(f.project, f.session, endCall, endEvent);
  assert.equal(pushed.some(e => e.id.includes(failedId)), false);
  assert.equal(host.claimNote(f.project.id, f.terminalId), null);

  await host.dispose();
  await f.memory.flush();
  const { host: reopened, pushed: pushed2 } = f.makeHost({ mem: f.openMemory() });
  t.after(() => reopened.dispose());
  await reopened.observe(f.project, f.session, endCall, endEvent);
  assert.equal(pushed2.some(e => e.id.includes(failedId)), false);
  assert.equal(reopened.claimNote(f.project.id, f.terminalId), null);
});

test('regression 1 & 7: legacy clean exit, exitCode:null, agent-less killed receipts and started+startFailed are never failures', async t => {
  const f = createFixture(t);
  const { host, pushed } = f.makeHost();
  t.after(() => host.dispose());

  // 1a/1b/1c: handback() and observe() never turn clean exit, exitCode:null or stopped member into failure.
  assert.equal(handback({ available: true }, { reason: 'exit', exitCode: 0 }, undefined, null).summary, '');
  assert.equal(handback({ available: true }, { reason: 'exit', exitCode: null }, undefined, { reason: 'exit', exitCode: null }).summary, '');
  assert.equal(handback({ available: true }, { reason: 'killed', stoppedBy: 'owner' }, undefined, { reason: 'killed', stoppedBy: 'owner' }).summary, '');
  assert.equal(handback({ available: true }, { reason: 'killed', exitCode: null }, undefined, { reason: 'killed', exitCode: null }).summary, '');

  const stoppedId = randomUUID();
  await host.observe(f.project, f.session, {
    dispatch: true, key: stoppedId, seat: 'backend', title: '停止任务', sourceAgent: 'claude',
    model: 'sonnet', cwd: f.cwd, startedAt: 100, finishedAt: 120, done: true,
    failure: { reason: 'killed', exitCode: null, stoppedBy: 'owner' },
  }, { type: 'dispatch-end', version: 1, id: stoppedId, reason: 'killed', exitCode: null, stoppedBy: 'owner', endedAt: 120 });
  assert.equal(pushed.some(e => e.id === `segment:room:handback:${stoppedId}`), false);

  // Old/settled receipts on disk are never reconciled into false failure cards when entries() is listed.
  let ownerRunId = null;
  mockLocalStart(t, ({ id, onEvent }) => { ownerRunId = id; onEvent({ type: 'dispatch.detached', id }); return 0; });
  await host.send(f.project.id, f.terminalId, { text: '查一下', targets: [{ seat: 'backend' }] });
  host.claimNote(f.project.id, f.terminalId);
  const store = dispatch.detachedRuns(f.cwd, true);
  await store.update(ownerRunId, { settled: true, exitCode: 0, endedAt: 200, startedLine: 'ok', endedLine: 'ok' });
  await host.dispose();
  await f.memory.flush();

  const { host: reopened, pushed: pushed2 } = f.makeHost({ mem: f.openMemory() });
  t.after(() => reopened.dispose());
  const { entries } = await reopened.entries(f.project.id, f.terminalId);
  assert.equal(entries.some(e => e.id === `segment:room:handback:${ownerRunId}`), false);
  assert.equal(pushed2.length, 0);
  assert.equal(reopened.claimNote(f.project.id, f.terminalId), null);

  // reconcileRoster handles legacy clean exit, exitCode:null, agent-less killed, and started+startFailed accurately.
  const reconciled = await reconcileRoster([
    { id: 'legacy-ok', state: 'running', cwd: '/repo', session: null },
    { id: 'null-code', state: 'running', cwd: '/repo', session: null },
    { id: 'killed-no-agent', state: 'running', cwd: '/repo', session: null },
    { id: 'started-stale-fail', state: 'running', cwd: '/repo', session: null },
  ], {
    readRun: async run => ({
      'legacy-ok': { settled: true, exitCode: 0, startedLine: 's', endedLine: 'e' },
      'null-code': { settled: true, ended: { agent: 'claude', reason: 'exit', exitCode: null } },
      'killed-no-agent': { settled: true, ended: { agent: null, reason: 'killed', stoppedBy: 'owner' } },
      'started-stale-fail': { started: { session: 's1' }, startFailed: { code: 'timeout', message: 'stale' } },
    })[run.id],
  });
  assert.deepEqual(reconciled.map(r => [r.id, r.state]), [
    ['legacy-ok', 'done'], ['null-code', 'done'], ['killed-no-agent', 'stopped'], ['started-stale-fail', 'running'],
  ]);
});

test('regression 2: failed follow-up joinRun delivery never poisons an unrelated run’s start/run failure observation', async t => {
  const f = createFixture(t);
  const { host, pushed } = f.makeHost();
  t.after(() => host.dispose());

  // Lead-started run R exists in session.calls.calls with no prior saved dispatch-declared.
  const leadRunId = randomUUID();
  f.session.calls.calls.set(leadRunId, {
    dispatch: true, key: leadRunId, seat: 'backend', title: '查问题', sourceAgent: 'claude',
    model: 'sonnet', cwd: f.cwd, startedAt: 100, done: false,
  });
  // Owner sends M2 with >2 MB image, which goes as a file that cannot be saved -> joinRun fails with { status: 'failed', runId: leadRunId }.
  const folder = t.mock.method(roleArtifacts, 'createRoleArtifacts', async () => { throw new Error('ENOSPC: no space left'); });
  const bigImage = `data:image/png;base64,${'A'.repeat(2 * 1024 * 1024 + 100)}`;
  const m2 = await host.send(f.project.id, f.terminalId, { text: '附大图', images: [bigImage], targets: [{ seat: 'backend' }] });
  assert.equal(m2.deliveries[0].status, 'failed');
  assert.equal(m2.deliveries[0].runId, leadRunId);
  assert.equal(folder.mock.callCount(), 1);
  folder.mock.restore();

  // Observing R's dispatch-declared and dispatch-end must still record dispatch + handback.
  const { call: endCall, event: endEvent } = failedCall(leadRunId, { title: '查问题', cwd: f.cwd, reason: 'error', detail: 'boom' });
  await host.observe(f.project, f.session, { ...endCall, done: false, starting: true }, { type: 'dispatch-declared', version: 1, id: leadRunId });
  await host.observe(f.project, f.session, endCall, endEvent);
  assert.equal(pushed.findLast(e => e.id === `segment:room:dispatch:${leadRunId}`)?.blocks[0].state, 'failed');
  assert.match(pushed.find(e => e.id === `segment:room:handback:${leadRunId}`)?.blocks[0].summary ?? '', /boom/);
});

test('regression 3: SSH confirmed dispatch-start + dispatch-end before remoteLaunch timeout settles roomRun and reports failure without dropping end', async t => {
  const paused = Promise.withResolvers(), launched = Promise.withResolvers();
  let runId = null;
  const ssh = createFixture(t, {
    kind: 'ssh',
    remoteLaunch: async (_room, payload) => {
      runId = payload.runId;
      launched.resolve();
      await paused.promise;
      throw Object.assign(new Error('timeout'), { code: 'timeout' });
    },
  });
  const { host, pushed } = ssh.makeHost();
  t.after(() => host.dispose());

  const sending = host.send(ssh.project.id, ssh.terminalId, { text: '远端排查', targets: [{ seat: 'backend' }] });
  await launched.promise;

  // Confirmed dispatch-start then dispatch-end arrive while remoteLaunch is still awaiting response.
  const startCall = {
    dispatch: true, key: runId, seat: 'backend', title: '后端 · 回答主人', sourceAgent: 'claude',
    model: 'sonnet', cwd: '/remote/repo', startedAt: 100, done: false, roomOwner: true,
  };
  await host.observe(ssh.project, ssh.session, startCall, { type: 'dispatch-start', version: 1, id: runId, unconfirmed: false });
  const { call: endCall, event: endEvent } = failedCall(runId, { cwd: '/remote/repo', reason: 'error', detail: 'remote boom', roomOwner: true });
  await host.observe(ssh.project, ssh.session, endCall, endEvent);

  paused.resolve();
  const sent = await sending;
  assert.equal(sent.deliveries[0].status, 'failed');
  assert.match(pushed.find(e => e.id === `segment:room:handback:${runId}`)?.blocks[0].summary ?? '', /remote boom/);
  assert.match(host.claimNote(ssh.project.id, ssh.terminalId)?.text ?? '', /remote boom/);
  const stored = await ssh.memory.openProjectMemory(ssh.project, 'room-records', { terminalId: ssh.terminalId, runSegments: ['segment'] }, ssh.project.path);
  const runRow = stored.runs.find(r => r.id === runId);
  assert.equal(runRow?.state, 'failed');
  assert.ok(runRow?.endedAt != null, 'roomRun must not stay stuck running');
});

test('regression 4: events stay in arrival order and succeeded launch never regresses running back to starting', async t => {
  const f = createFixture(t);
  const { host } = f.makeHost();
  t.after(() => host.dispose());

  let runId = null;
  mockLocalStart(t, async ({ id, onEvent }) => {
    runId = id;
    const decl = {
      dispatch: true, key: id, seat: 'backend', title: '后端 · 回答主人', sourceAgent: 'claude',
      model: 'unreported', cwd: f.cwd, startedAt: 100, starting: true, unconfirmed: true, done: false, roomOwner: true,
    };
    const started = { ...decl, starting: false, unconfirmed: false, model: 'sonnet' };
    await host.observe(f.project, f.session, decl, { type: 'dispatch-declared', version: 1, id });
    await host.observe(f.project, f.session, started, { type: 'dispatch-start', version: 1, id, unconfirmed: false });
    onEvent({ type: 'dispatch.detached', id });
    return 0;
  });

  const sent = await host.send(f.project.id, f.terminalId, { text: '看代码', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'started');
  const stored = await f.memory.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, runSegments: ['segment'] }, f.cwd);
  assert.equal(stored.runs.find(r => r.id === runId)?.state, 'running');
});

test('regression 5: hung launch does not hold back failure event or break needsLeadNotice', async t => {
  const f = createFixture(t);
  const { host, pushed } = f.makeHost();
  const release = Promise.withResolvers(), admitted = Promise.withResolvers();
  let runId = null;
  mockLocalStart(t, async ({ id }) => { runId = id; admitted.resolve(); await release.promise; return 1; });
  t.after(async () => { release.resolve(); await sending.catch(() => {}); await host.dispose(); });

  const sending = host.send(f.project.id, f.terminalId, { text: '卡住启动', targets: [{ seat: 'backend' }] });
  await admitted.promise;
  const { call, event } = failedCall(runId, { cwd: f.cwd, detail: 'worker exited (exit 1)', roomOwner: true });
  event.needsDecision = true;
  await host.observe(f.project, f.session, call, event);

  assert.match(pushed.find(e => e.id === `segment:room:handback:${runId}`)?.blocks[0].summary ?? '', /worker exited/);
  assert.match(host.claimNote(f.project.id, f.terminalId)?.text ?? '', /worker exited/);
  assert.equal(host.needsLeadNotice(runId), true);
});

test('fault (1): RACE-A, RACE-C and RACE-D dispatch-end arriving during failed local launch cleanup never makes a second card or lead note', async t => {
  for (const [label, { roomOwner, throws, declareFirst }] of [
    ['RACE-A', { roomOwner: false, throws: false, declareFirst: false }],
    ['RACE-C', { roomOwner: false, throws: true, declareFirst: false }],
    ['RACE-D', { roomOwner: true, throws: false, declareFirst: false }],
    ['RACE-A-declared', { roomOwner: false, throws: false, declareFirst: true }],
    ['RACE-C-declared', { roomOwner: false, throws: true, declareFirst: true }],
    ['RACE-D-declared', { roomOwner: true, throws: false, declareFirst: true }],
  ]) {
    const f = createFixture(t);
    const rawMemory = f.memory;
    const writeStarted = Promise.withResolvers(), releaseWrite = Promise.withResolvers();
    let pausedOnce = false, failedId = null;
    const { host, pushed } = f.makeHost({
      mem: {
        async openProjectMemory(project, op, data, cwd) {
          if (!pausedOnce && op === 'write' && data.entries?.some(e => e.id?.startsWith('room:revoked:'))) {
            pausedOnce = true;
            writeStarted.resolve();
            await releaseWrite.promise;
          }
          return rawMemory.openProjectMemory(project, op, data, cwd);
        },
      },
    });
    t.after(() => host.dispose());

    const detail = 'Claude Code was not found outside the Agentrix shim folder';
    mockLocalStart(t, async ({ id, onEvent }) => {
      failedId = id;
      if (declareFirst) {
        const d = declaredCall(id, f.cwd, { roomOwner });
        await host.observe(f.project, f.session, d.call, d.event);
      }
      if (throws) throw new Error('startDetached boom');
      onEvent({ type: 'dispatch.start-failed', id, code: 'runtime', message: detail });
      return 1;
    });

    const sending = host.send(f.project.id, f.terminalId, { text: `race ${label}`, targets: [{ seat: 'backend' }] });
    await writeStarted.promise;

    // Cleanup is paused mid-write(revoked) while lead-runs still holds binding.id.
    const { call: endCall, event: endEvent } = failedCall(failedId, { cwd: f.cwd, detail, roomOwner });
    await host.observe(f.project, f.session, endCall, endEvent);

    releaseWrite.resolve();
    const sent = await sending;
    assert.equal(sent.deliveries[0].status, 'failed', label);
    assert.equal(sent.deliveries[0].runId, failedId, label);
    assert.equal(pushed.some(e => e.id.includes(failedId)), false, `${label}: no duplicate dispatch or handback card`);
    assert.equal(host.claimNote(f.project.id, f.terminalId), null, `${label}: no duplicate lead note`);
    const { entries } = await host.entries(f.project.id, f.terminalId);
    assert.equal(entries.some(e => e.id.includes(failedId)), false, `${label}: no persisted card for failed launch`);
    const leadRoles = await readLeadRoles(f.session.bootstrapFile, { terminalId: f.terminalId, sessionKey: f.session.sessionKey });
    assert.equal(leadRoles.some(run => run.id === failedId), false, `${label}: lead-runs cleared`);
  }
});

test('regression 8: missing-CLI sentence only for exact app/helper codes and spawn of that CLI; remote failureSummary names the server', async t => {
  const { startFailure, remoteLaunchFailure } = require('../electron/app/room-launch.cjs');
  const summaryOf = (failure, event = failure, opts) => handback({ available: true }, event, undefined, failure, opts).summary;
  // Non-CLI errors must never say missing CLI, and unconfirmed/startFailure show the original error text.
  for (const detail of [
    "ENOENT: no such file or directory, open 'config.json'",
    'session not found',
    'claude session abc not found',
    'claude exited: config file not found',
    'codex thread 123 not found',
    'agy failed: prompt file not found',
    'spawn git ENOENT',
    'bash: jq: command not found',
    'Node.js was not found on the remote login PATH',
    'connection refused',
    'proxy error on port 401 closed',
    'ssh authentication timeout',
  ]) {
    const unconfirmed = summaryOf({ reason: 'unconfirmed', exitCode: 1, detail }, undefined, { agent: 'claude' });
    assert.doesNotMatch(unconfirmed, /找不到这个角色需要的 CLI/, detail);
    assert.equal(unconfirmed, `角色未能启动。${detail}`, detail);
    assert.equal(startFailure({ code: 'runtime', message: detail }, 'claude'), `角色未能启动。${detail}`, detail);
    assert.doesNotMatch(remoteLaunchFailure('runtime', detail, 'claude'), /找不到这个角色需要的 CLI|尚未登录|被拒绝/, detail);
  }
  // spawn of a different CLI is not missing CLI for this role.
  assert.equal(summaryOf({ reason: 'unconfirmed', exitCode: 1, detail: 'spawn codex ENOENT' }, undefined, { agent: 'claude' }),
    '角色未能启动。spawn codex ENOENT');
  assert.equal(startFailure({ code: 'spawn', message: 'spawn codex ENOENT' }, 'claude'), '角色未能启动。spawn codex ENOENT');

  // Genuine missing-CLI codes/sentences get the missing-CLI sentence (local vs remote naming the server).
  for (const [detail, agent] of [
    ['Claude Code was not found outside the Agentrix shim folder', 'claude'],
    ['Codex was not found outside the Agentrix shim folder', 'codex'],
    ['Antigravity CLI (agy) was not found on the remote login PATH.', 'agy'],
    ['Claude Code was not found on the remote login PATH.', 'claude'],
    ['Codex app-server startup failed (resolve_executable/ENOENT)', 'codex'],
    ['Codex app-server startup failed (spawn/ENOENT)', 'codex'],
    ['codex_cli_required', 'codex'],
    ['agy_cli_required', 'agy'],
    ['claude_cli_required', 'claude'],
    ['spawn claude ENOENT', 'claude'],
    ['spawn C:\\Program Files\\Claude\\claude.exe ENOENT', 'claude'],
  ]) {
    assert.equal(summaryOf({ reason: 'unconfirmed', exitCode: 1, detail }, undefined, { agent }), '找不到这个角色需要的 CLI，请先安装。', detail);
    assert.equal(summaryOf({ reason: 'unconfirmed', exitCode: 1, detail }, undefined, { remote: true, agent }),
      '找不到这个角色需要的 CLI，请先在远程服务器上安装。', detail);
    assert.equal(startFailure({ code: 'runtime', message: detail }, agent), '找不到这个角色需要的 CLI，请先安装。', detail);
    assert.equal(remoteLaunchFailure('runtime', detail, agent), '找不到这个角色需要的 CLI，请先在远程服务器上安装。', detail);
  }

  // Remote observed start failure also names the server in handback and lead note.
  const ssh = createFixture(t, { kind: 'ssh' });
  const { host: sshHost, pushed: sshPushed } = ssh.makeHost();
  t.after(() => sshHost.dispose());
  const remoteRunId = randomUUID();
  await sshHost.observe(ssh.project, ssh.session, {
    dispatch: true, key: remoteRunId, seat: 'backend', title: '远端排查', sourceAgent: 'claude',
    model: 'unreported', cwd: '/remote/repo', startedAt: 100, starting: true, unconfirmed: true, done: false,
  }, { type: 'dispatch-declared', version: 1, id: remoteRunId });
  const { call: remoteEnd, event: remoteEvent } = failedCall(remoteRunId, {
    cwd: '/remote/repo', detail: 'Claude Code was not found on the remote login PATH.',
  });
  await sshHost.observe(ssh.project, ssh.session, remoteEnd, remoteEvent);
  assert.equal(sshPushed.find(e => e.id === `segment:room:handback:${remoteRunId}`)?.blocks[0].summary,
    '找不到这个角色需要的 CLI，请先在远程服务器上安装。');
  assert.equal(summaryOf({ reason: 'unconfirmed', exitCode: 1 }, undefined, { remote: true }), '远程角色未能确认启动，请重试。');

  // Non-killed error with stray stoppedBy must still produce a failure summary.
  assert.equal(summaryOf({ reason: 'error', exitCode: 1, stoppedBy: 'connection' }), '执行失败。');
  // Capacity, no-result and permission reasons each produce a clear sentence.
  assert.equal(summaryOf({ reason: 'capacity', exitCode: 1 }), '角色未能启动。达到容量上限。');
  assert.equal(summaryOf({ reason: 'no-result', exitCode: 0 }), '执行失败。角色未交回结果。');
  assert.match(summaryOf({ reason: 'permission', refusal: 'scope_denied' }), /操作被拒绝/);
});

function makeRemoteConn() {
  const written = new Set();
  return {
    connected: true, closed: false,
    onBeforeRequestWrite() { return { dispose() {} }; },
    onRequestWritten(fn) { written.add(fn); return { dispose: () => written.delete(fn) }; },
    emitWritten(op, data) { for (const fn of written) fn(op, data); },
  };
}

function declaredCall(id, cwd, { roomOwner = false, version = 1 } = {}) {
  return {
    call: {
      dispatch: true, key: id, seat: 'backend', title: '后端 · 回答主人', sourceAgent: 'claude',
      model: 'unreported', cwd, startedAt: 100, starting: true, unconfirmed: true, done: false, roomOwner,
    },
    event: { type: 'dispatch-declared', ...(version !== null && { version }), id, seat: 'backend' },
  };
}

function startedCall(id, cwd, { roomOwner = false, version = 1 } = {}) {
  return {
    call: {
      dispatch: true, key: id, seat: 'backend', title: '后端 · 回答主人', sourceAgent: 'claude',
      model: 'sonnet', cwd, startedAt: 100, starting: false, unconfirmed: false, done: false, roomOwner,
    },
    event: { type: 'dispatch-start', ...(version !== null && { version }), id, seat: 'backend', unconfirmed: false },
  };
}

function finishedCall(id, cwd, { roomOwner = false, answer = '这是真正的答复', reason = 'exit', exitCode = 0, detail } = {}) {
  const failed = reason !== 'exit' || exitCode;
  return {
    call: {
      dispatch: true, key: id, seat: 'backend', title: '后端 · 回答主人', sourceAgent: 'claude',
      model: 'sonnet', cwd, startedAt: 100, finishedAt: 200, done: true, unconfirmed: reason === 'unconfirmed', roomOwner,
      ...(failed && { failure: { reason, exitCode, ...(detail && { detail }) } }),
    },
    event: {
      type: 'dispatch-end', version: 1, id, reason, exitCode, endedAt: 200,
      ...(answer != null && { answer }), ...(detail && { detail }),
    },
  };
}

async function runSshGivenUp(t, { mode, version = 1, afterGiveUpOwner = false, endReason = 'exit', endExit = 0, endDetail,
  endAnswer = '这是真正的答复', restart = false }) {
  const conn = makeRemoteConn();
  let runId = null, hostRef = null;
  const f = createFixture(t, {
    kind: 'ssh', remoteConnection: conn,
    remoteLaunch: async (_room, payload) => {
      if (runId) return { status: 'offline', reason: 'ssh' };
      runId = payload.runId;
      if (mode !== 'throw-after-start-no-written') conn.emitWritten('dispatch-launch', payload);
      if (['throw-after-decl', 'throw-after-decl-start', 'throw-after-start-no-written', 'return-failed-after-start', 'return-offline-after-decl'].includes(mode)) {
        const d = declaredCall(runId, f.project.path, { roomOwner: true, version });
        await hostRef.observe(f.project, f.session, d.call, d.event);
      }
      if (['throw-after-start-no-decl', 'throw-after-decl-start', 'throw-after-start-no-written', 'return-failed-after-start'].includes(mode)) {
        const s = startedCall(runId, f.project.path, { roomOwner: true, version });
        await hostRef.observe(f.project, f.session, s.call, s.event);
      }
      if (mode === 'return-failed-after-start') return { status: 'failed', code: 'timeout', reason: 'timeout' };
      if (mode === 'return-offline-after-decl') return { status: 'offline', reason: 'ssh' };
      throw Object.assign(new Error('启动远程角色超时，请重试。'), { code: 'timeout' });
    },
  });
  let { host, pushed } = f.makeHost(), mem = f.memory;
  hostRef = host;
  const sent = await host.send(f.project.id, f.terminalId, { text: '远端问题', targets: [{ seat: 'backend' }] });
  if (restart) {
    await host.dispose();
    await f.memory.flush();
    mem = f.openMemory();
    ({ host, pushed } = f.makeHost({ mem }));
  }
  t.after(() => host.dispose());
  if (mode === 'throw-before-decl') {
    const d = declaredCall(runId, f.project.path, { roomOwner: afterGiveUpOwner });
    await host.observe(f.project, f.session, d.call, d.event);
  }
  if (['throw-before-decl', 'return-offline-after-decl', 'throw-after-decl'].includes(mode)) {
    const s = startedCall(runId, f.project.path, { roomOwner: mode === 'throw-before-decl' ? afterGiveUpOwner : true, version });
    await host.observe(f.project, f.session, s.call, s.event);
  }
  const e = finishedCall(runId, f.project.path, {
    roomOwner: mode === 'throw-before-decl' ? afterGiveUpOwner : true,
    reason: endReason, exitCode: endExit, detail: endDetail, answer: endAnswer,
  });
  await host.observe(f.project, f.session, e.call, e.event);
  const stored = await mem.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, runSegments: ['segment'] }, f.project.path);
  return {
    delivery: sent.deliveries[0].status,
    runRow: stored.runs.find(r => r.id === runId),
    pushed: pushed.filter(item => item.id.includes(runId)),
    note: host.claimNote(f.project.id, f.terminalId)?.text ?? null,
  };
}

async function runLocalGivenUp(t, mode) {
  const realAnswer = '本地真正的答复';
  const f = createFixture(t);
  const rawMemory = f.memory;
  const wrapHandback = mem => ({
    openProjectMemory(project, op, data, cwd) {
      if (op === 'room-handback') {
        return Promise.resolve({
          available: true, files: 0, checks: [], ran: [], taskId: 't1',
          run: { task_id: 't1', answer_text: realAnswer, needs_decision_json: 'false', answer_source: 'finish-role', findings_json: '[]', unverified_json: '[]' },
        });
      }
      return mem.openProjectMemory(project, op, data, cwd);
    },
  });
  let { host, pushed } = f.makeHost({ mem: wrapHandback(rawMemory) }), mem = rawMemory, runId = null;
  mockLocalStart(t, async ({ id, onEvent }) => {
    runId = id;
    if (mode === 'start-failed-after-decl') {
      const d = declaredCall(id, f.cwd, { roomOwner: true });
      await host.observe(f.project, f.session, d.call, d.event);
      onEvent({ type: 'dispatch.start-failed', id, code: 'timeout', message: 'admission not confirmed within 30 s' });
      return 1;
    }
    if (mode === 'throw-after-start' || mode === 'throw-after-start-restart') {
      const s = startedCall(id, f.cwd, { roomOwner: true });
      await host.observe(f.project, f.session, s.call, s.event);
    }
    throw new Error('lost answer');
  });
  const sent = await host.send(f.project.id, f.terminalId, { text: '本地问题', targets: [{ seat: 'backend' }] });
  if (mode === 'throw-after-start-restart') {
    await host.dispose();
    await rawMemory.flush();
    mem = f.openMemory();
    ({ host, pushed } = f.makeHost({ mem: wrapHandback(mem) }));
  }
  t.after(() => host.dispose());
  if (mode === 'throw-before-decl') {
    const d = declaredCall(runId, f.cwd, { roomOwner: false });
    await host.observe(f.project, f.session, d.call, d.event);
    const s = startedCall(runId, f.cwd, { roomOwner: false });
    await host.observe(f.project, f.session, s.call, s.event);
  } else if (mode === 'start-failed-after-decl') {
    const s = startedCall(runId, f.cwd, { roomOwner: true });
    await host.observe(f.project, f.session, s.call, s.event);
  }
  const e = finishedCall(runId, f.cwd, { roomOwner: mode !== 'throw-before-decl', answer: null });
  await host.observe(f.project, f.session, e.call, e.event);
  const stored = await mem.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, runSegments: ['segment'] }, f.cwd);
  return {
    delivery: sent.deliveries[0].status,
    runRow: stored.runs.find(r => r.id === runId),
    pushed: pushed.filter(item => item.id.includes(runId)),
    note: host.claimNote(f.project.id, f.terminalId)?.text ?? null,
  };
}

test('given-up SSH launches that really run still show start, end and answer (11 SSH cases)', async t => {
  for (const [name, opts, expected] of [
    ['SSH-1a', { mode: 'throw-before-decl', afterGiveUpOwner: false }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: true }],
    ['SSH-1b', { mode: 'throw-before-decl', afterGiveUpOwner: true }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
    ['SSH-2', { mode: 'throw-after-decl' }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
    ['SSH-3', { mode: 'return-failed-after-start' }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
    ['SSH-4', { mode: 'throw-after-start-no-decl' }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
    ['SSH-4b', { mode: 'throw-after-decl-start', version: null }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
    ['SSH-5', { mode: 'throw-before-decl', afterGiveUpOwner: false, endReason: 'error', endExit: 1, endDetail: 'real remote boom', endAnswer: null },
      { delivery: 'failed', state: 'failed', kind: 'handback', text: '执行失败。real remote boom', dispatch: true }],
    ['SSH-6', { mode: 'throw-before-decl', afterGiveUpOwner: false, restart: true }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: true }],
    ['SSH-7', { mode: 'throw-after-decl-start', version: 1 }, { delivery: 'started', state: 'done', kind: 'text', text: '这是真正的答复', dispatch: false, hasNote: true }],
    ['SSH-8', { mode: 'return-offline-after-decl' }, { delivery: 'waiting', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
    ['SSH-9', { mode: 'throw-after-start-no-written' }, { delivery: 'failed', state: 'done', kind: 'handback', text: '这是真正的答复', dispatch: false }],
  ]) {
    const res = await runSshGivenUp(t, opts);
    assert.equal(res.delivery, expected.delivery, name);
    assert.equal(res.runRow?.state, expected.state, name);
    assert.ok(res.runRow?.endedAt != null, `${name}: endedAt settled`);
    assert.equal(res.pushed.some(e => e.blocks[0].kind === 'dispatch'), expected.dispatch, name);
    const reply = res.pushed.find(e => e.blocks[0].kind === expected.kind);
    assert.equal(reply?.blocks[0].summary ?? reply?.blocks[0].text, expected.text, name);
    if (expected.hasNote) assert.match(res.note ?? '', /这是真正的答复/, name);
    else assert.equal(res.note, null, name);
  }
});

test('given-up local launches that really run still show start, end and answer (4 local cases + post-start unconfirmed)', async t => {
  for (const [name, mode, dispatch] of [
    ['LOCAL-1a', 'start-failed-after-decl', false],
    ['LOCAL-1b', 'throw-before-decl', true],
    ['LOCAL-1c', 'throw-after-start', false],
    ['LOCAL-1d', 'throw-after-start-restart', false],
  ]) {
    const res = await runLocalGivenUp(t, mode);
    assert.equal(res.delivery, 'failed', name);
    assert.equal(res.runRow?.state, 'done', name);
    assert.ok(res.runRow?.endedAt != null, `${name}: endedAt settled`);
    assert.equal(res.pushed.some(e => e.blocks[0].kind === 'dispatch'), dispatch, name);
    assert.equal(res.pushed.find(e => e.blocks[0].kind === 'handback')?.blocks[0].summary, '本地真正的答复', name);
    assert.equal(res.note, null, name);
  }

  // Once a confirmed start was seen, even an unconfirmed failure end on a revoked launch is shown.
  const f = createFixture(t);
  const { host, pushed } = f.makeHost();
  t.after(() => host.dispose());
  let runId = null;
  mockLocalStart(t, async ({ id }) => {
    runId = id;
    const s = startedCall(id, f.cwd, { roomOwner: true });
    await host.observe(f.project, f.session, s.call, s.event);
    throw new Error('lost answer');
  });
  const sent = await host.send(f.project.id, f.terminalId, { text: '已启动后结束', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'failed');
  const { call: endCall, event: endEvent } = failedCall(runId, { cwd: f.cwd, detail: 'late crash', roomOwner: true });
  await host.observe(f.project, f.session, endCall, endEvent);
  assert.match(pushed.find(e => e.id === `segment:room:handback:${runId}`)?.blocks[0].summary ?? '', /late crash/);
});
