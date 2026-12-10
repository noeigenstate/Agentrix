const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };

function sshFixture(t, { handlers = {}, pushControl, presence = {}, access = {}, conductor = true } = {}) {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'room-ssh-'));
  const userData = path.join(root, 'profile');
  const pendingDirectory = path.join(userData, 'room-pending');
  const project = { id: 'ssh-proj', kind: 'ssh', path: '/remote/repo', ssh: { host: 'dev-host' } };
  const terminalId = 'pane-ssh';
  const memory = createMainMemory({ userData });
  t.after(async () => {
    await memory.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const requests = [];
  const remote = {
    connected: true,
    closed: false,
    info: { root: '/remote/repo', cwd: '/remote/repo' },
    async request(op, data, options) {
      requests.push({ op, data, options });
      if (handlers[op]) return handlers[op](data, options, remote);
      throw new Error(`unexpected remote op: ${op}`);
    },
  };

  const callsMap = new Map();
  const session = {
    terminalId, projectId: project.id, sessionId: 'lead-session-1', agent: 'claude',
    nativeRuntimeSessionId: 'seg-1', cliProviderId: 'thread-1',
    remoteConnection: remote,
    calls: { calls: callsMap, byId: id => callsMap.get(id.replace(/^dispatch:/, '')), ownerInput() {} },
  };
  const sessions = new Map([[terminalId, session]]);
  const store = { findTerminal: id => id === terminalId ? { project, record: { id } } : null };
  const intake = createDispatchIntake({ sessions, store, report: assert.fail });
  const interventions = createInterventions({
    resolve: intake.resolveIntervention,
    stopRemote: intake.stopRemoteRun,
    interveneRemote: intake.interveneRemoteRun,
    pushControl,
  });

  const roleDefs = [
    { id: 'lead', name: '总指挥', enabled: true },
    { id: 'review', name: '审查', enabled: true, definition: { access: access.review ?? 'read' }, presence: presence.review },
    { id: 'backend', name: '后端', enabled: true, definition: { access: access.backend ?? 'all' }, presence: presence.backend },
  ];
  const effective = { review: { model: 'sonnet' }, backend: { model: 'gpt-5.4' } };
  const pushed = [];
  const host = createRoomHost({
    history: {
      pendingDirectory,
      context: () => ({ project, cwd: '/remote/repo', terminalId, segmentId: 'seg-1', segmentIds: ['seg-1'], session, lead }),
    },
    memory,
    routing: () => ({ seatsInfo: () => ({ roles: roleDefs, lead: 'lead', conductor, effective }) }),
    send: (channel, packet) => { if (channel === 'room:entries') pushed.push(...packet.entries); },
    intervene: interventions.interveneRoom,
    stop: interventions.stopAgent,
    readReceipt: async () => null,
    remoteLaunch: (room, payload) => intake.launchRemoteRun(room.terminalId, payload),
    remoteWriters: (room, cwd) => intake.readRemoteWriters(room.terminalId, cwd),
    readRemoteReceipt: (room, cwd, runId) => intake.readRemoteReceipt(room.terminalId, cwd, runId),
    report: assert.fail,
  });
  return { root, pendingDirectory, project, terminalId, session, callsMap, remote, requests, roleDefs, pushed, host, memory, interventions };
}

test('SSH idle launch pre-books owner binding before dispatch-launch and rolls back on failure', async t => {
  let bookedDuringLaunch = false;
  let mode = 'started';
  const f = sshFixture(t, {
    handlers: {
      'dispatch-launch': async (data, options) => {
        bookedDuringLaunch = f.host.isOwnerRun(data.runId, f.session);
        assert.equal(options.timeout, 75000);
        if (mode === 'started') return { status: 'started', runId: data.runId };
        if (mode === 'failed') return { status: 'failed', code: 'spawn_failed', reason: 'Could not run remote dispatch helper.' };
        throw new Error('SSH 连接已断开，请重新连接。');
      },
    },
  });

  const ok = await f.host.send(f.project.id, f.terminalId, { text: '检查一下配置', targets: [{ seat: 'review' }] });
  assert.equal(bookedDuringLaunch, true, 'ownerRun is booked before dispatch-launch reaches the server');
  assert.equal(ok.deliveries[0].status, 'started');
  const launchedId = ok.deliveries[0].runId;
  assert.equal(f.host.isOwnerRun(launchedId, f.session), true);
  assert.equal(f.requests[0].op, 'dispatch-launch');
  assert.equal(f.requests[0].data.seat, 'review');
  assert.equal(f.requests[0].data.agent, 'claude');
  assert.equal(f.requests[0].data.readOnly, true);
  assert.equal(f.requests[0].data.cwd, '/remote/repo');
  assert.equal(f.requests[0].data.resume, null);
  assert.match(f.requests[0].data.text, new RegExp(`message_id=${ok.messageId}`));

  // Mark first run finished so the seat is idle again, then test rollback on failed response and thrown disconnect.
  f.callsMap.set(launchedId, { dispatch: true, key: launchedId, seat: 'review', sourceAgent: 'claude', model: 'sonnet', startedAt: 100, finishedAt: 150, done: true });
  for (const nextMode of ['failed', 'throw']) {
    mode = nextMode;
    const before = f.requests.length;
    const failed = await f.host.send(f.project.id, f.terminalId, { text: '再次检查', targets: [{ seat: 'review' }] });
    assert.equal(failed.deliveries[0].status, 'failed');
    if (nextMode === 'failed') {
      assert.match(failed.deliveries[0].reason, /远程服务器暂时无法启动角色进程/);
      assert.doesNotMatch(failed.deliveries[0].reason, /spawn_failed|Could not run/);
    }
    const failedRunId = f.requests[before].data.runId;
    assert.equal(f.host.isOwnerRun(failedRunId, f.session), false, 'booking is rolled back when launch does not start');
    const members = await f.host.members(f.project.id, f.terminalId);
    assert.deepEqual(members.find(m => m.seat === 'review').running, [], 'no phantom starting run after rollback');
  }
});

test('SSH running intervention wakes Claude via pushControl, falls back to queued on push timeout, and handles Codex/reject/disconnect', async t => {
  const pushedControls = [];
  let pushReply = async () => ({ status: 'delivered' });
  let remoteReply = async () => ({ status: 'queued' });
  const f = sshFixture(t, {
    pushControl: async (runId, control) => { pushedControls.push({ runId, control }); return pushReply(runId, control); },
    handlers: { 'dispatch-intervene': async (data, options) => { assert.equal(options.timeout, 16000); return remoteReply(data); } },
  });

  const claudeRun = randomUUID(), codexRun = randomUUID();
  f.callsMap.set(claudeRun, { dispatch: true, key: claudeRun, seat: 'review', title: '审查', sourceAgent: 'claude', model: 'sonnet', cwd: '/remote/repo', startedAt: 100, done: false });
  f.callsMap.set(codexRun, { dispatch: true, key: codexRun, seat: 'backend', title: '后端', sourceAgent: 'codex', model: 'gpt-5.4', cwd: '/remote/repo', startedAt: 100, done: false });

  // 1. Claude immediate wake -> delivered.
  const woke = await f.host.send(f.project.id, f.terminalId, { text: '先看报错行', targets: [{ seat: 'review' }] });
  assert.equal(woke.deliveries[0].status, 'delivered');
  assert.equal(f.requests[0].op, 'dispatch-intervene');
  assert.equal(f.requests[0].data.runId, claudeRun);
  assert.equal(f.requests[0].data.messageId, woke.messageId);
  assert.equal(pushedControls.length, 1);
  assert.equal(pushedControls[0].control.messageId, f.requests[0].data.controlId);

  // 2. Claude pushControl timeout (unknown) -> stays queued, never failed.
  pushReply = async () => ({ status: 'unknown' });
  const timedOut = await f.host.send(f.project.id, f.terminalId, { text: '顺便看日志', targets: [{ seat: 'review' }] });
  assert.equal(timedOut.deliveries[0].status, 'queued');

  // 3. Codex running intervention -> does not call pushControl, stays queued for 250ms inbox poller.
  const pushCountBeforeCodex = pushedControls.length;
  const codexSent = await f.host.send(f.project.id, f.terminalId, { text: '补个单测', targets: [{ seat: 'backend' }] });
  assert.equal(codexSent.deliveries[0].status, 'queued');
  assert.equal(pushedControls.length, pushCountBeforeCodex);

  // 4. Server rejects with raw English codes -> mapped to Chinese sentences without leaking raw codes, no pushControl.
  for (const [code, expected] of [
    ['git_required', /不是 Git 仓库.*结束后再 @/],
    ['not_a_git_repository', /不是 Git 仓库.*结束后再 @/],
    ['inbox_closed', /正在结束.*结束后再 @/],
    ['inbox_full', /待处理消息太多.*再 @/],
    ['worker_unavailable', /已结束或暂时联系不上.*结束后再 @/],
    ['invalid_cwd', /远程目录无效.*重新 @/],
    ['invalid_message_id', /插话请求无效.*重新 @/],
    ['unexpected_server_code', /暂时收不到这条插话.*结束后再 @/],
  ]) {
    remoteReply = async () => ({ status: 'rejected', reason: code });
    const rejected = await f.host.send(f.project.id, f.terminalId, { text: '改一下', targets: [{ seat: 'review' }] });
    assert.equal(rejected.deliveries[0].status, 'failed', code);
    assert.match(rejected.deliveries[0].reason, expected, code);
    assert.ok(!rejected.deliveries[0].reason.includes(code), `must not leak raw code ${code}`);
    assert.equal(pushedControls.length, pushCountBeforeCodex, code);
  }

  // 4b. pushControl rejects with raw code -> mapped to Chinese sentence too.
  remoteReply = async () => ({ status: 'queued' });
  pushReply = async () => ({ status: 'rejected', reason: 'worker_ended_before_read' });
  const pushRejected = await f.host.send(f.project.id, f.terminalId, { text: '晚了一步', targets: [{ seat: 'review' }] });
  assert.equal(pushRejected.deliveries[0].status, 'failed');
  assert.match(pushRejected.deliveries[0].reason, /结束前未收到消息/);
  assert.ok(!pushRejected.deliveries[0].reason.includes('worker_ended_before_read'));

  // 5. Disconnect/timeout on dispatch-intervene -> treated as queued, not misjudged as failed.
  remoteReply = async () => { throw new Error('SSH 连接已断开，请重新连接。'); };
  const dropped = await f.host.send(f.project.id, f.terminalId, { text: '断连中发送', targets: [{ seat: 'review' }] });
  assert.equal(dropped.deliveries[0].status, 'queued');
});

test('SSH dispatch-launch failure codes and empty blockedBy title fall back cleanly in Chinese', async t => {
  let launchReply = async () => ({ status: 'failed', code: 'conductor_required', reason: 'Conductor mode is off.' });
  const f = sshFixture(t, {
    handlers: { 'dispatch-launch': async data => launchReply(data) },
  });

  for (const [reply, expected, forbidden] of [
    [{ status: 'failed', code: 'conductor_required', reason: 'Conductor mode is off.' }, /指挥家模式已关闭/, /conductor_required|Conductor mode/],
    [{ status: 'failed', code: 'unknown_seat', reason: 'Seat is not enabled in the team.' }, /没有启用这个角色/, /unknown_seat|Seat is not/],
    [{ status: 'failed', code: 'agent_mismatch', reason: 'Agent does not match the seat model.' }, /模型配置已变化/, /agent_mismatch|Agent does not/],
    [{ status: 'failed', code: 'read_only_required', reason: 'Seat only allows read-only room launches.' }, /只支持只读对话/, /read_only_required|read-only/],
    [{ status: 'failed', code: 'invalid_cwd', reason: 'Working directory is outside the project root.' }, /远程工作目录不存在或超出项目范围/, /invalid_cwd|Working directory/],
    [{ status: 'failed', code: 'worker_unavailable', reason: 'Dispatch helper is unavailable on this server.' }, /远程连接已断开或助手尚未就绪/, /worker_unavailable|Dispatch helper/],
    [{ status: 'failed', code: 'duplicate_run', reason: 'Run ID already exists.' }, /请勿重复发送/, /duplicate_run|Run ID/],
    [{ status: 'failed', code: 'timeout', reason: 'Timed out waiting for role to start.' }, /启动远程角色超时/, /timeout|Timed out/],
    [{ status: 'failed', code: 'spawn', reason: 'spawn claude ENOENT' }, /找不到这个角色需要的 CLI/, /ENOENT|spawn claude/],
    [{ status: 'failed', code: 'mystery_code', reason: 'Internal server boom' }, /远程角色未能启动，请重试/, /mystery_code|Internal server/],
  ]) {
    launchReply = async () => reply;
    const res = await f.host.send(f.project.id, f.terminalId, { text: '试一下', targets: [{ seat: 'review' }] });
    assert.equal(res.deliveries[0].status, 'failed', reply.code);
    assert.match(res.deliveries[0].reason, expected, reply.code);
    assert.doesNotMatch(res.deliveries[0].reason, forbidden, reply.code);
  }

  // Empty title on blockedBy falls back to seat id instead of empty string.
  launchReply = async () => ({ status: 'blocked', blockedBy: { id: randomUUID(), seat: 'ops', title: '' } });
  const blocked = await f.host.send(f.project.id, f.terminalId, { text: '改配置', targets: [{ seat: 'backend' }] });
  assert.equal(blocked.deliveries[0].status, 'queued');
  assert.deepEqual(blocked.deliveries[0].blockedBy, { seat: 'ops', name: 'ops' });
  assert.equal(blocked.deliveries[0].reason, 'ops正在改文件');
});

test('non-room interveneAgent on an SSH role rejects as unavailable without sending a remote request', async t => {
  const f = sshFixture(t, {
    handlers: { 'dispatch-intervene': async () => { throw new Error('must not call remote dispatch-intervene without room'); } },
  });
  const sshRun = randomUUID();
  f.callsMap.set(sshRun, {
    dispatch: true, key: sshRun, seat: 'review', title: '审查', sourceAgent: 'claude',
    model: 'sonnet', cwd: '/remote/repo', startedAt: 100, done: false,
  });

  await assert.rejects(
    f.interventions.interveneAgent(f.terminalId, `dispatch:${sshRun}`, '直接插话'),
    /此工作者的插话通道不可用/,
  );
  assert.equal(f.requests.length, 0);
});

test('SSH blocked writable launch queues, preserves queued across dispatch-writers disconnect/timeout, and starts once writer clears', async t => {
  let writerState = 'blocked';
  let launchCount = 0;
  const f = sshFixture(t, {
    handlers: {
      'dispatch-launch': async data => {
        launchCount++;
        assert.equal(data.readOnly, false);
        if (writerState !== 'free') return { status: 'blocked', blockedBy: { id: randomUUID(), seat: 'review', title: '审查改动' } };
        return { status: 'started', runId: data.runId };
      },
      'dispatch-writers': async (_data, options) => {
        assert.equal(options.timeout, 10000);
        if (writerState === 'timeout') throw new Error('timeout');
        if (writerState === 'blocked') return { git: true, writers: [{ id: randomUUID(), seat: 'review', title: '审查改动' }] };
        return { git: true, writers: [] };
      },
    },
  });

  const sent = await f.host.send(f.project.id, f.terminalId, { text: '重构接口', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'queued');
  assert.deepEqual(sent.deliveries[0].blockedBy, { seat: 'review', name: '审查' });
  assert.equal(f.host.isOwnerRun(f.requests[0].data.runId, f.session), false, 'blocked attempt rolled back');
  assert.equal(launchCount, 1);

  // Disconnect or timeout during dispatch-writers must keep the message queued without launching a writable run.
  writerState = 'timeout';
  await f.host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(launchCount, 1);
  let latest = f.pushed.findLast(entry => entry.id === sent.messageId);
  assert.equal(latest.deliveries[0].status, 'queued');

  f.remote.connected = false;
  await f.host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(launchCount, 1);
  latest = f.pushed.findLast(entry => entry.id === sent.messageId);
  assert.equal(latest.deliveries[0].status, 'queued');

  // Reconnect and writer finishes -> refreshRoom starts the queued writable role once.
  f.remote.connected = true;
  writerState = 'free';
  await f.host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(launchCount, 2);
  latest = f.pushed.findLast(entry => entry.id === sent.messageId);
  assert.equal(latest.deliveries[0].status, 'started');
  assert.ok(latest.deliveries[0].runId);
});

test('SSH resume_unavailable rolls back first attempt and falls back to a fresh conversation at coding root', async t => {
  const launches = [];
  const f = sshFixture(t, {
    handlers: {
      'dispatch-launch': async data => {
        launches.push(data);
        if (launches.length === 1) return { status: 'resume_unavailable', reason: 'cwd_missing' };
        return { status: 'started', runId: data.runId };
      },
    },
  });

  const priorId = randomUUID();
  f.callsMap.set(priorId, {
    dispatch: true, key: priorId, seat: 'review', sourceAgent: 'claude', model: 'sonnet',
    cwd: '/remote/old-worktree', sessionId: 'old-session-1', startedAt: 100, finishedAt: 150, done: true,
  });

  const result = await f.host.send(f.project.id, f.terminalId, { text: '接着审查', targets: [{ seat: 'review' }] });
  assert.equal(launches.length, 2);
  assert.equal(launches[0].resume, 'old-session-1');
  assert.equal(launches[0].cwd, '/remote/old-worktree');
  assert.equal(launches[0].includeBackground, false);
  assert.equal(f.host.isOwnerRun(launches[0].runId, f.session), false, 'failed resume runId rolled back');

  assert.equal(launches[1].resume, null);
  assert.equal(launches[1].cwd, '/remote/repo');
  assert.equal(launches[1].includeBackground, true);
  assert.notEqual(launches[1].runId, launches[0].runId);
  assert.equal(f.host.isOwnerRun(launches[1].runId, f.session), true);
  assert.equal(result.deliveries[0].status, 'started');
  assert.equal(result.deliveries[0].runId, launches[1].runId);
});

test('SSH offline waiting supports withdraw, delivers on reconnect, refuses images, and never duplicates inFlight writable launches', async t => {
  const launches = [];
  const f = sshFixture(t, {
    presence: { review: { state: 'offline', reason: 'ssh' }, backend: { state: 'offline', reason: 'ssh' } },
    handlers: { 'dispatch-launch': async data => { launches.push(data); return { status: 'started', runId: data.runId }; } },
  });

  // Image refusal on SSH before recording or sending anything.
  await assert.rejects(
    f.host.send(f.project.id, f.terminalId, { text: '看图', images: ['data:image/png;base64,AQID'], targets: [{ seat: 'review' }] }),
    /远程项目的角色暂时收不了图片/,
  );
  assert.equal(launches.length, 0);

  // Offline SSH message enters waiting (not failed) and supports withdraw.
  const waiting = await f.host.send(f.project.id, f.terminalId, { text: '上线后看下', targets: [{ seat: 'review' }, { seat: 'backend' }] });
  assert.deepEqual(waiting.deliveries.map(d => [d.status, d.reason]), [
    ['waiting', '远程电脑连不上'],
    ['waiting', '远程电脑连不上'],
  ]);
  await f.host.withdraw(f.project.id, f.terminalId, waiting.messageId, { seat: 'backend' });

  // Reconnect -> refreshRoom auto-delivers remaining waiting target.
  f.roleDefs[1].presence = { state: 'online' };
  f.roleDefs[2].presence = { state: 'online' };
  await f.host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].seat, 'review');
  const latest = f.pushed.findLast(entry => entry.id === waiting.messageId);
  assert.deepEqual(latest.deliveries.map(d => d.status), ['started', 'withdrawn']);

  // Channel closed right before launch -> enters waiting (not failed) instead of failing.
  f.callsMap.set(launches[0].runId, { dispatch: true, key: launches[0].runId, seat: 'review', sourceAgent: 'claude', model: 'sonnet', startedAt: 100, finishedAt: 120, done: true });
  f.remote.connected = false;
  const raceOffline = await f.host.send(f.project.id, f.terminalId, { text: '刚断连', targets: [{ seat: 'review' }] });
  assert.equal(raceOffline.deliveries[0].status, 'waiting');
  assert.equal(raceOffline.deliveries[0].reason, '远程电脑连不上');
  await f.host.withdraw(f.project.id, f.terminalId, raceOffline.messageId, { seat: 'review' });

  // Interrupted inFlight writable delivery on disk never silently re-launches on refreshRoom.
  f.remote.connected = true;
  const stuckMsgId = randomUUID();
  fs.mkdirSync(f.pendingDirectory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.pendingDirectory, `${stuckMsgId}.json`), JSON.stringify({
    projectId: f.project.id,
    entry: {
      id: stuckMsgId, roomId: f.terminalId, segmentId: 'seg-1', turnId: null, at: Date.now(),
      speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets: [{ seat: 'backend' }],
      blocks: [{ kind: 'text', text: '改配置文件' }],
      deliveries: [{ target: { seat: 'backend' }, runId: null, status: 'waiting', reason: '远程电脑连不上', expiresAt: Date.now() + 60000 }],
    },
    images: [], groups: ['seat:backend'], inFlight: 0, unpublished: false,
  }), { mode: 0o600 });
  const recovered = createRoomHost({
    history: {
      pendingDirectory: f.pendingDirectory,
      context: () => ({ project: f.project, cwd: '/remote/repo', terminalId: f.terminalId, segmentId: 'seg-1', segmentIds: ['seg-1'], session: f.session, lead }),
    },
    memory: f.memory,
    routing: () => ({ seatsInfo: () => ({ roles: f.roleDefs, lead: 'lead', conductor: true, effective: { review: { model: 'sonnet' }, backend: { model: 'gpt-5.4' } } }) }),
    send: (channel, packet) => { if (channel === 'room:entries') f.pushed.push(...packet.entries); },
    remoteLaunch: async () => { throw new Error('must not silently relaunch inFlight writable task'); },
    report: assert.fail,
  });
  await recovered.refreshRoom(f.project.id, f.terminalId);
  const failedInFlight = f.pushed.findLast(entry => entry.id === stuckMsgId);
  assert.equal(failedInFlight.deliveries[0].status, 'failed');
  assert.match(failedInFlight.deliveries[0].reason, /上次投递中断/);
});

test('SSH fallback owner-reply reads event.answer when reply_owner was not called and deduplicates if reply_owner arrived', async t => {
  const f = sshFixture(t, {
    handlers: { 'dispatch-launch': async data => ({ status: 'started', runId: data.runId }) },
  });

  // Case 1: role finishes with finish_role only (no reply_owner) -> event.answer becomes owner-reply.
  const first = await f.host.send(f.project.id, f.terminalId, { text: '查一下状态', targets: [{ seat: 'review' }] });
  const run1 = first.deliveries[0].runId;
  const call1 = { dispatch: true, key: run1, seat: 'review', title: '审查 · 回答主人', sourceAgent: 'claude', model: 'sonnet', cwd: '/remote/repo', startedAt: 100, finishedAt: 200, done: true };
  f.callsMap.set(run1, call1);
  await f.host.observe(f.project, f.session, call1, { type: 'dispatch-end', id: run1, endedAt: 200, reason: 'exit', answer: '服务器一切正常。' });

  const reply1 = f.pushed.find(entry => entry.id === `seg-1:room:reply:${first.messageId}:${run1}`);
  assert.ok(reply1, 'fallback owner-reply entry was emitted from event.answer');
  assert.equal(reply1.blocks[0].text, '服务器一切正常。');
  assert.equal(reply1.replyTo.entryId, first.messageId);
  assert.equal(f.pushed.some(entry => entry.id === `seg-1:room:handback:${run1}`), false, 'redundant handback card omitted after fallback reply');

  // Case 2: role already called reply_owner -> dispatch-end with event.answer does not duplicate owner-reply.
  const second = await f.host.send(f.project.id, f.terminalId, { text: '再查一次', targets: [{ seat: 'review' }] });
  const run2 = second.deliveries[0].runId;
  const call2 = { dispatch: true, key: run2, seat: 'review', title: '审查 · 回答主人', sourceAgent: 'claude', model: 'sonnet', cwd: '/remote/repo', startedAt: 300, done: false };
  f.callsMap.set(run2, call2);
  const directReplied = await f.host.message(f.project, f.session, {
    type: 'room-message', id: randomUUID(), runId: run2, at: 350, kind: 'owner-reply',
    from: { runId: run2, seat: 'review' }, to: { kind: 'owner' }, replyTo: second.messageId, text: '先通过 reply_owner 回复。',
  });
  assert.equal(directReplied, true);
  const ended2 = { ...call2, finishedAt: 400, done: true };
  f.callsMap.set(run2, ended2);
  await f.host.observe(f.project, f.session, ended2, { type: 'dispatch-end', id: run2, endedAt: 400, reason: 'exit', answer: '最终交回文本。' });

  const replies2 = f.pushed.filter(entry => entry.id === `seg-1:room:reply:${second.messageId}:${run2}`);
  assert.equal(replies2.length, 1);
  assert.equal(replies2[0].blocks[0].text, '先通过 reply_owner 回复。');
});

test('SSH stopAndResume requires settled ended executionExited receipt and resumes startedSession or prior.session', async t => {
  let receiptReply = { settled: true, ended: { reason: 'killed' }, executionExited: false };
  let launchReply = async data => ({ status: 'started', runId: data.runId });
  const launches = [];
  const f = sshFixture(t, {
    handlers: {
      'dispatch-stop': async () => ({ status: 'queued' }),
      'dispatch-run': async () => ({ alive: false, receipt: receiptReply }),
      'dispatch-launch': async data => { launches.push(data); return launchReply(data); },
    },
  });

  const run1 = randomUUID();
  f.callsMap.set(run1, {
    dispatch: true, key: run1, seat: 'review', title: '卡住的审查', sourceAgent: 'claude',
    model: 'sonnet', cwd: '/remote/repo', sessionId: 'prior-sess', startedAt: 100, done: false,
  });

  // 1. Missing executionExited=true -> refuses to resume.
  await assert.rejects(f.host.stopAndResume(f.project.id, f.terminalId, run1), /未能确认/);
  assert.equal(launches.length, 0);

  // 2. Settled + ended + executionExited=true + startedSession -> resumes startedSession read-only.
  receiptReply = { settled: true, ended: { reason: 'killed' }, executionExited: true, startedSession: 'server-sess-9' };
  await f.host.stopAndResume(f.project.id, f.terminalId, run1);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].resume, 'server-sess-9');
  assert.equal(launches[0].readOnly, true);

  // 3. Settled + ended + executionExited=true without startedSession -> falls back to prior.session.
  const run2 = randomUUID();
  f.callsMap.set(run1, { ...f.callsMap.get(run1), done: true, finishedAt: 150 });
  f.callsMap.set(launches[0].runId, {
    dispatch: true, key: launches[0].runId, seat: 'review', sourceAgent: 'claude',
    model: 'sonnet', startedAt: 160, finishedAt: 180, done: true,
  });
  f.callsMap.set(run2, {
    dispatch: true, key: run2, seat: 'review', title: '第二段', sourceAgent: 'claude',
    model: 'sonnet', cwd: '/remote/repo', sessionId: 'local-prior-sess', startedAt: 200, done: false,
  });
  receiptReply = { settled: true, ended: { reason: 'killed' }, executionExited: true };
  await f.host.stopAndResume(f.project.id, f.terminalId, run2);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].resume, 'local-prior-sess');

  // 4. resume_unavailable on strict stopAndResume shows a Chinese message, never raw English reason.
  const run3 = randomUUID();
  f.callsMap.set(run2, { ...f.callsMap.get(run2), done: true, finishedAt: 250 });
  f.callsMap.set(launches[1].runId, {
    dispatch: true, key: launches[1].runId, seat: 'review', sourceAgent: 'claude',
    model: 'sonnet', startedAt: 260, finishedAt: 280, done: true,
  });
  f.callsMap.set(run3, {
    dispatch: true, key: run3, seat: 'review', title: '第三段', sourceAgent: 'claude',
    model: 'sonnet', cwd: '/remote/repo', sessionId: 'missing-dir-sess', startedAt: 300, done: false,
  });
  launchReply = async () => ({ status: 'resume_unavailable', reason: 'Previous working directory no longer exists.' });
  await assert.rejects(f.host.stopAndResume(f.project.id, f.terminalId, run3), err => {
    assert.match(err.message, /上一段对话已无法继续/);
    assert.doesNotMatch(err.message, /Previous working directory/);
    return true;
  });
});
