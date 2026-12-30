const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { roomRecord } = require('../electron/features/memory/room-records.cjs');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };

function makePng(extraBytes = 4) {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const data = Buffer.concat([header, Buffer.alloc(Math.max(0, extraBytes), 0x41)]);
  return `data:image/png;base64,${data.toString('base64')}`;
}
function makeJpeg(extraBytes = 4) {
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const data = Buffer.concat([header, Buffer.alloc(Math.max(0, extraBytes), 0x42)]);
  return `data:image/jpeg;base64,${data.toString('base64')}`;
}
function makeWebp(extraBytes = 4) {
  const header = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const data = Buffer.concat([header, Buffer.alloc(Math.max(0, extraBytes), 0x43)]);
  return `data:image/webp;base64,${data.toString('base64')}`;
}

function sshFixture(t, { handlers = {}, pushControl, presence = {}, access = {}, conductor = true, now, previewImage, report = assert.fail } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-ssh-'));
  const userData = path.join(root, 'profile');
  const pendingDirectory = path.join(userData, 'room-pending');
  const project = { id: 'ssh-proj', kind: 'ssh', path: '/remote/repo', ssh: { host: 'dev-host' } };
  const terminalId = 'pane-ssh';
  const memory = createMainMemory({ userData });
  t.after(async () => {
    await memory.flush();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const requests = [];
  const exitListeners = new Set();
  const remote = {
    connected: true,
    closed: false,
    exited: false,
    info: { root: '/remote/repo', cwd: '/remote/repo' },
    onExit(callback) {
      exitListeners.add(callback);
      return { dispose: () => exitListeners.delete(callback) };
    },
    emitExit() {
      this.exited = true;
      this.connected = false;
      this.closed = true;
      for (const callback of [...exitListeners]) callback({ exitCode: 255 });
    },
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
    activitySnapshot: { turnId: 'turn-1' },
    calls: { calls: callsMap, byId: id => callsMap.get(id.replace(/^dispatch:/, '')), ownerInput() {} },
  };
  const sessions = new Map([[terminalId, session]]);
  const store = { findTerminal: id => id === terminalId ? { project, record: { id } } : null };
  const intake = createDispatchIntake({ sessions, store, report: assert.fail, ...(now && { now }) });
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
    { id: 'design', name: '设计', enabled: true, definition: { access: access.design ?? 'read' }, presence: presence.design },
    { id: 'docs', name: '文档', enabled: true, definition: { access: access.docs ?? 'read' }, presence: presence.docs },
    { id: 'qa', name: '测试', enabled: true, definition: { access: access.qa ?? 'read' }, presence: presence.qa },
    { id: 'security', name: '安全', enabled: true, definition: { access: access.security ?? 'read' }, presence: presence.security },
  ];
  const effective = {
    review: { model: 'sonnet' },
    backend: { model: 'gpt-5.4' },
    design: { model: 'agy-pro' },
    docs: { model: 'gpt-5.4' },
    qa: { model: 'sonnet' },
    security: { model: 'sonnet' },
  };
  const pushed = [];
  const seats = { roles: roleDefs, lead: 'lead', conductor, effective };
  const host = createRoomHost({
    history: {
      pendingDirectory,
      context() {
        const current = sessions.get(terminalId), segmentId = current.nativeRuntimeSessionId;
        return { project, cwd: '/remote/repo', terminalId, segmentId, segmentIds: current.segmentIds ?? [segmentId], session: current, lead };
      },
    },
    memory,
    routing: () => ({ seatsInfo: () => seats }),
    send: (channel, packet) => { if (channel === 'room:entries') pushed.push(...packet.entries); },
    intervene: interventions.interveneRoom, previewImage,
    stop: interventions.stopAgent,
    readReceipt: async () => null,
    remoteLaunch: (room, payload) => intake.launchRemoteRun(room.terminalId, payload),
    remoteWriters: (room, cwd) => intake.readRemoteWriters(room.terminalId, cwd),
    remoteReceipt: (room, cwd, runId) => intake.readRemoteReceipt(room.terminalId, cwd, runId),
    remoteImages: (room, images) => intake.uploadRemoteImages(room.terminalId, images),
    stashImages: (room, runId, refId, images, options) => intake.stashBrokerImages(room.terminalId, runId, refId, images, options),
    clearImages: (room, runId, refId) => intake.clearBrokerImages(room?.terminalId, runId, refId),
    report,
  });
  return { root, pendingDirectory, project, terminalId, session, sessions, callsMap, remote, requests, roleDefs, seats, pushed, host, memory, interventions, intake };
}

function sshAnswer(f, replyTo, runId) {
  return f.host.message(f.project, f.session, { id: randomUUID(), replyTo, kind: 'owner-reply', text: '收到', at: Date.now(),
    from: { runId, seat: f.callsMap.get(runId).seat }, to: { kind: 'owner' } });
}

function sshMember(f, key, seat) {
  f.callsMap.set(key, { key, seat, dispatch: true, title: seat, sourceAgent: 'claude', cwd: f.project.path, startedAt: Date.now() });
}

const linkChanges = ['lead', 'disabled', 'new', 'off', 'same', 'reconnected', 'ended', 'closed', 'twice', 'twice-disabled'];
for (const change of linkChanges) test(`SSH checks the recipient when the link becomes ready (${change})`, async t => {
  const f = sshFixture(t), runId = randomUUID(), requested = Promise.withResolvers(), writes = [], launches = [];
  function connect(name) {
    const remote = new RemoteConnection(f.project, {
      auth: { hasPending: () => false }, sessionKey: randomUUID(), integrationDir: path.dirname(require.resolve('../integration/dispatch.cjs')),
    }, () => ({ attach: () => 1, detach() {}, send(message) {
      if (message.op === 'dispatch-launch') {
        launches.push(message);
        queueMicrotask(() => remote.receive({ type: 'response', id: message.id, ok: true, value: { status: 'started', runId: message.runId } }));
      }
      if (message.op !== 'dispatch-intervene') return true;
      writes.push([name, message.runId]);
      queueMicrotask(() => remote.receive({ type: 'response', id: message.id, ok: true, value: { status: 'delivered' } }));
      return true;
    } }));
    t.after(() => remote.close());
    return f.session.remoteConnection = remote;
  }
  const remote = connect('first'), ready = link => link.receive({ type: 'ready', info: { root: f.project.path } });
  t.after(() => f.host.dispose());
  const request = remote.request.bind(remote);
  t.mock.method(remote, 'request', (...args) => { const pending = request(...args); requested.resolve(); return pending; });
  sshMember(f, runId, 'review');
  const sending = f.host.send(f.project.id, f.terminalId, { text: '请看', targets: [{ seat: 'review' }] });
  await requested.promise;
  if (change === 'reconnected') {
    f.session.nativeRuntimeSessionId = 'seg-2';
    f.session.segmentIds = ['seg-1', 'seg-2'];
    f.session.remoteConnection = { connected: true, async request(op, data) { writes.push([op, data.runId]); return { status: 'delivered' }; } };
  }
  if (change === 'closed' || change.startsWith('twice')) ready(connect('second'));
  if (change === 'ended') f.callsMap.get(runId).done = true;
  if (change === 'lead') f.seats.lead = 'review';
  if (change === 'disabled') f.roleDefs[1].enabled = false;
  if (change === 'new') f.session.nativeRuntimeSessionId = 'new';
  if (change === 'off') f.seats.conductor = false;
  if (change === 'closed') remote.close();
  else ready(remote);
  if (change.startsWith('twice')) {
    await remote.ready;
    const last = connect('third');
    ready(last);
    await last.ready;
    if (change === 'twice-disabled') f.roleDefs[1].enabled = false;
  }
  const { deliveries, messageId } = await sending;
  const proof = await f.memory.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, segmentId: 'seg-1', target: { messageId, runId } });
  const sent = { same: 'first', reconnected: 'dispatch-intervene', closed: 'second', twice: 'third' }[change];
  const status = sent ? 'delivered' : { off: 'waiting' }[change] ?? 'failed';
  assert.deepEqual([writes, deliveries[0].status, remote.pending.size], [sent ? [[sent, runId]] : [], status, 0]);
  // A member that ended without a conversation to go on with gives the message back: no new run may take it with other rights.
  assert.deepEqual(launches, []);
  assert.deepEqual([proof.proved, await sshAnswer(f, messageId, runId)], [!!sent, !!sent]);
});

for (const phase of ['queue', 'booking']) test(`a lead switch during SSH ${phase} sends once over the new session`, async t => {
  const stop = Promise.withResolvers(), queued = Promise.withResolvers(), key = randomUUID(), other = randomUUID();
  const f = sshFixture(t, { handlers: { 'dispatch-stop': () => stop.promise } });
  t.after(() => f.host.dispose());
  const writes = [];
  const next = { ...f.session, sessionId: 'lead-2', nativeRuntimeSessionId: 'seg-2', segmentIds: ['seg-1', 'seg-2'],
    remoteConnection: { connected: true, async request(op, data) {
      writes.push([op, data.runId]);
      return { status: op === 'dispatch-launch' ? 'started' : 'delivered', runId: data.runId };
    } } };
  const switchLead = () => { f.seats.lead = 'docs'; f.sessions.set(f.terminalId, next); };
  const send = () => f.host.send(f.project.id, f.terminalId, { text: '请看', targets: [{ seat: 'review' }] });
  let sending;
  if (phase === 'queue') {
    sshMember(f, key, 'review');
    sshMember(f, other, 'docs');
    const ahead = f.interventions.stopAgent(f.terminalId, 'dispatch:' + other);
    const queue = require('node:diagnostics_channel').channel('agentrix.room.intervention');
    queue.subscribe(queued.resolve);
    sending = send();
    await queued.promise;
    queue.unsubscribe(queued.resolve);
    switchLead();
    stop.resolve({ status: 'delivered' });
    await ahead;
  } else {
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (from, to) => {
      await rename(from, to);
      if (path.basename(to) === 'ssh-runs.json') switchLead();
    });
    sending = send();
  }
  const { deliveries: [item] } = await sending;
  assert.deepEqual([writes, item.status], phase === 'queue' ? [[['dispatch-intervene', key]], 'delivered'] : [[['dispatch-launch', item.runId]], 'started']);
});

test('SSH refreshes a stale empty roster after the first upload and launch finish during the second preview', async t => {
  const uploading = Promise.withResolvers(), upload = Promise.withResolvers(), previewing = Promise.withResolvers(), preview = Promise.withResolvers();
  const secondImage = makeWebp(8);
  const f = sshFixture(t, {
    previewImage(src) {
      if (src !== secondImage) return src;
      previewing.resolve();
      return preview.promise;
    },
    handlers: {
      'dispatch-launch': ({ runId }) => {
        sshMember(f, runId, 'docs');
        f.callsMap.get(runId).sourceAgent = 'codex';
        return { status: 'started', runId };
      },
      'dispatch-intervene': () => ({ status: 'delivered' }),
    },
  });
  t.after(() => f.host.dispose());
  t.mock.method(f.intake, 'uploadRemoteImages', async () => { uploading.resolve(); await upload.promise; return { status: 'ok', imageIds: [randomUUID()] }; });
  const send = image => f.host.send(f.project.id, f.terminalId, { text: '看图', targets: [{ seat: 'docs' }], images: [image] });
  const first = send(makeWebp());
  await uploading.promise;
  f.sessions.set(f.terminalId, { ...f.session, agent: 'codex', nativeRuntimeSessionId: 'seg-2', segmentIds: ['seg-1', 'seg-2'] });
  const second = send(secondImage);
  await previewing.promise;
  upload.resolve();
  const { deliveries: [started] } = await first;
  preview.resolve(secondImage);
  const { deliveries: [joined] } = await second;
  assert.deepEqual([started.status, joined.status, joined.runId], ['started', 'delivered', started.runId]);
  assert.deepEqual(f.requests.map(request => request.op), ['dispatch-launch', 'dispatch-intervene']);
});

for (const mode of ['busy', 'connecting', 'unwritable', 'sent', 'launch-busy']) test(`SSH reply proof requires a written request (${mode})`, async t => {
  const f = sshFixture(t), runId = randomUUID(), requests = [], requested = Promise.withResolvers();
  const link = { attach: () => 1, detach() {}, send: msg => mode !== 'unwritable' && requests.push(msg.op) };
  const remote = f.session.remoteConnection = new RemoteConnection(f.project, {
    auth: { hasPending: () => false }, sessionKey: randomUUID(), integrationDir: path.dirname(require.resolve('../integration/dispatch.cjs')),
  }, () => link);
  t.after(() => { remote.close(); f.host.dispose(); });
  if (mode !== 'connecting') remote.receive({ type: 'ready', info: { root: f.project.path } });
  if (mode.endsWith('busy')) {
    const reads = Promise.allSettled(Array.from({ length: 64 }, () => remote.request('stat', { path: '.' })));
    t.after(() => reads);
    await Promise.resolve();
    assert.equal(remote.pending.size, 64);
  }
  const request = remote.request.bind(remote);
  t.mock.method(remote, 'request', (...args) => {
    const receipt = request(...args);
    requested.resolve();
    return receipt;
  });
  if (mode !== 'launch-busy') sshMember(f, runId, 'review');
  const open = f.memory.openProjectMemory, handoffs = [];
  t.mock.method(f.memory, 'openProjectMemory', (...args) => {
    if (args[2].entries?.[0]?.id.startsWith('room:handoff:')) handoffs.push(args[2].entries[0].metadata.runId);
    return open(...args);
  });
  const sending = f.host.send(f.project.id, f.terminalId, { text: '请审核', targets: [{ seat: 'review' }] });
  await requested.promise;
  remote.close();
  const { messageId, deliveries } = await sending;
  assert.deepEqual(handoffs, mode === 'sent' ? [runId] : []);
  if (mode === 'launch-busy') return assert.equal(deliveries[0].status, 'failed');
  const proof = await f.memory.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, segmentId: 'seg-1', target: { messageId, runId } });
  const sent = mode === 'sent';
  assert.deepEqual([requests.includes('dispatch-intervene'), deliveries[0].status, proof.proved, await sshAnswer(f, messageId, runId)],
    [sent, sent ? 'unknown' : 'failed', sent, sent]);
});

test('an SSH retry does not launch a member promoted to lead while the final claim is written', async t => {
  const presence = { state: 'offline' }, f = sshFixture(t, { presence: { review: presence } });
  const { messageId } = await f.host.send(f.project.id, f.terminalId, { text: '旧留言', targets: [{ seat: 'review' }] });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === path.join(f.pendingDirectory, messageId + '.json') && JSON.parse(fs.readFileSync(to)).candidateRunId) f.seats.lead = 'review';
  });
  presence.state = 'online';
  await f.host.refreshRoom(f.project.id, f.terminalId);
  assert.deepEqual([f.seats.lead, f.requests.length, f.pushed.at(-1).deliveries[0].status], ['review', 0, 'failed']);
  f.host.dispose();
});

for (const retry of [false, true]) for (const channel of ['missing', 'closed', 'open']) {
  test(`SSH unknown is replyable only after a request (channel=${channel}, retry=${retry})`, async t => {
    const f = sshFixture(t, { presence: { review: { state: 'offline' } }, handlers: { 'dispatch-intervene': () => ({ status: 'unknown' }) } });
    const messageId = randomUUID(), runId = randomUUID();
    const send = () => f.host.send(f.project.id, f.terminalId, { messageId, text: '核对', targets: [{ seat: 'review' }] });
    if (retry) await send();
    sshMember(f, runId, 'review');
    if (channel === 'closed') f.remote.emitExit();
    if (channel === 'missing') delete f.session.remoteConnection;
    if (!retry) await send();
    await f.host.refreshRoom(f.project.id, f.terminalId);
    const item = f.pushed.findLast(entry => entry.id === messageId).deliveries[0];
    assert.deepEqual([item.status, await sshAnswer(f, messageId, runId), f.requests.length], channel === 'open' ? ['unknown', true, 1] : ['failed', false, 0]);
    f.host.dispose();
  });
}

for (const retry of [false, true]) for (const early of [false, true]) for (const seats of [['review'], ['docs'], ['review', 'docs']]) {
  test(`SSH ${seats} replies once with retry=${retry}, before receipt=${early}`, async t => {
    const presence = { state: 'offline' }, answers = [], messageId = randomUUID();
    const accept = async ({ runId, messageId, seat }) => {
      if (seat) sshMember(f, runId, seat);
      if (early) answers.push(await sshAnswer(f, messageId, runId));
      return { runId, status: seat ? 'started' : 'delivered' };
    };
    const f = sshFixture(t, { presence: { review: presence, docs: presence }, handlers: { 'dispatch-launch': accept, 'dispatch-intervene': accept } });
    const send = () => f.host.send(f.project.id, f.terminalId, { text: '请看', messageId, targets: seats.map(seat => ({ seat })) });
    if (retry) await send();
    presence.state = 'online';
    sshMember(f, randomUUID(), 'docs');
    if (retry) await f.host.refreshRoom(f.project.id, f.terminalId);
    else await send();
    const { deliveries } = f.pushed.findLast(entry => entry.id === messageId);
    assert.deepEqual(deliveries.map(item => item.status), seats.map(seat => seat === 'docs' ? 'delivered' : 'started'));
    if (!early) for (const item of deliveries) answers.push(await sshAnswer(f, messageId, item.runId));
    assert.deepEqual([answers, f.pushed.filter(item => item.replyTo?.entryId === messageId).length], [seats.map(() => true), seats.length]);
    f.host.dispose();
  });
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
    assert.equal(failed.deliveries[0].runId, failedRunId);
    assert.equal(f.host.isOwnerRun(failedRunId, f.session), false, 'booking is rolled back when launch does not start');
    const members = await f.host.members(f.project.id, f.terminalId);
    assert.deepEqual(members.find(m => m.seat === 'review').running, [], 'no phantom starting run after rollback');
  }
});

for (const retry of [false, true]) test(`a local intervention queue cannot grant reply rights (retry=${retry})`, async t => {
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers(), queued = Promise.withResolvers();
  const f = sshFixture(t, { presence: { docs: { state: 'offline' } }, handlers: {
    'dispatch-intervene': () => { entered.resolve(); return unblock.promise; },
  } });
  const id = randomUUID(), runId = randomUUID(), review = randomUUID();
  const send = () => f.host.send(f.project.id, f.terminalId, { messageId: id, text: '第二条', targets: [{ seat: 'docs' }] });
  if (retry) await send();
  for (const [seat, key] of [['review', review], ['docs', runId]]) {
    f.callsMap.set(key, { key, seat, dispatch: true, title: seat, sourceAgent: 'claude', cwd: f.project.path, startedAt: 100 });
  }
  const front = f.host.send(f.project.id, f.terminalId, { text: '第一条', targets: [{ seat: 'review' }] });
  await entered.promise;
  const queue = require('node:diagnostics_channel').channel('agentrix.room.intervention');
  queue.subscribe(queued.resolve);
  const second = retry ? f.host.refreshRoom(f.project.id, f.terminalId) : send();
  await queued.promise;
  queue.unsubscribe(queued.resolve);
  const reply = () => f.host.message(f.project, f.session, { id: randomUUID(), replyTo: id, kind: 'owner-reply', text: '提前回答', at: Date.now(),
    from: { runId, seat: 'docs' }, to: { kind: 'owner' } });
  const early = await reply();
  f.callsMap.get(runId).done = true;
  unblock.resolve({ status: 'delivered' });
  await Promise.all([front, second]);
  assert.deepEqual([early, await reply(), f.requests.map(r => r.data.runId)], [false, false, [review]]);
  const [told] = f.pushed.findLast(entry => entry.id === id).deliveries;
  assert.deepEqual([told.status, told.runId], ['waiting', retry ? null : runId], 'its member ended unread and is offline: the message waits for it');
  f.host.dispose();
});

test('a failed remote launch releases its revocation marker when the failed receipt is durable', async t => {
  const errors = [];
  const f = sshFixture(t, { handlers: { 'dispatch-launch': () => ({ status: 'failed', code: 'spawn_failed' }) }, report: error => errors.push(error.message) });
  const open = f.memory.openProjectMemory;
  t.mock.method(f.memory, 'openProjectMemory', (project, op, data, ...rest) =>
    data.entries?.[0]?.id.startsWith('room:revoked:') ? { available: false, spooled: false } : open(project, op, data, ...rest));
  const { deliveries } = await f.host.send(f.project.id, f.terminalId, { text: '尝试启动', targets: [{ seat: 'review' }] });
  assert.deepEqual([deliveries[0].runId, deliveries[0].status], [f.requests[0].data.runId, 'failed']);
  assert.deepEqual([errors, fs.readdirSync(f.pendingDirectory).some(name => name.startsWith('revoked-'))], [['项目记录暂时无法保存送达状态。'], false]);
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

  // 5. A disconnect before dispatch-intervene confirms the inbox write leaves delivery unknown.
  remoteReply = async () => { throw new Error('SSH 连接已断开，请重新连接。'); };
  const dropped = await f.host.send(f.project.id, f.terminalId, { text: '断连中发送', targets: [{ seat: 'review' }] });
  assert.equal(dropped.deliveries[0].status, 'unknown');
});

for (const lost of ['connection', 'reconnected']) test(`a message queued on a server is uncertain once its run is gone (${lost})`, async t => {
  let run = { alive: true, receipt: null };
  const f = sshFixture(t, { handlers: { 'dispatch-intervene': async () => ({ status: 'queued' }), 'dispatch-run': async () => run } });
  t.after(() => f.host.dispose());
  const key = randomUUID();
  sshMember(f, key, 'docs');
  const { messageId, deliveries } = await f.host.send(f.project.id, f.terminalId, { text: '请看', targets: [{ seat: 'docs' }] });
  const told = () => f.pushed.findLast(entry => entry.id === messageId).deliveries[0];
  assert.equal(deliveries[0].status, 'queued');
  if (lost === 'connection') {
    const call = Object.assign(f.callsMap.get(key), { done: true, failure: { reason: 'killed', stoppedBy: 'connection' } });
    await f.host.observe(f.project, f.session, call, { type: 'dispatch-end', id: key, reason: 'killed', stoppedBy: 'connection' });
  } else f.callsMap.clear();
  await f.host.refreshRoom(f.project.id, f.terminalId);
  if (lost === 'reconnected') {
    assert.equal(told().status, 'queued', 'the server still has its helper');
    run = { alive: false, receipt: { startedSession: 'talk' } };
    await f.host.refreshRoom(f.project.id, f.terminalId);
  }
  assert.deepEqual([told().status, told().runId], ['unknown', key]);
  assert.match(told().reason, /^SSH 连接已断开，不能确定消息是否送达/);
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
    /角色的消息通道不可用，消息没有送达/,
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

test('SSH offline waiting supports withdraw, delivers on reconnect, and never duplicates inFlight writable launches', async t => {
  const launches = [];
  const f = sshFixture(t, {
    presence: { review: { state: 'offline', reason: 'ssh' }, backend: { state: 'offline', reason: 'ssh' } },
    handlers: { 'dispatch-launch': async data => { launches.push(data); return { status: 'started', runId: data.runId }; } },
  });

  // Invalid image format on SSH is rejected before recording or sending anything.
  await assert.rejects(
    f.host.send(f.project.id, f.terminalId, { text: '看图', images: ['data:image/gif;base64,R0lGODlh'], targets: [{ seat: 'review' }] }),
    /只支持发送 PNG、JPEG 或 WebP 格式的图片/,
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
  const interruptedJob = {
    projectId: f.project.id,
    entry: {
      id: stuckMsgId, roomId: f.terminalId, segmentId: 'seg-1', turnId: null, at: Date.now(),
      speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets: [{ seat: 'backend' }],
      blocks: [{ kind: 'text', text: '改配置文件' }],
      deliveries: [{ target: { seat: 'backend' }, runId: null, status: 'waiting', reason: '远程电脑连不上', expiresAt: Date.now() + 60000 }],
    },
    images: [], groups: ['seat:backend'], inFlight: 0, unpublished: false,
  };
  fs.writeFileSync(path.join(f.pendingDirectory, `${stuckMsgId}.json`), JSON.stringify(interruptedJob), { mode: 0o600 });
  await f.memory.openProjectMemory(f.project, 'write', { entries: [roomRecord(f.terminalId, interruptedJob.entry)] }, f.project.path);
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
  const interrupted = f.pushed.findLast(entry => entry.id === stuckMsgId);
  assert.equal(interrupted.deliveries[0].status, 'unknown');
  assert.match(interrupted.deliveries[0].reason, /上次投递中断/);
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

test('SSH images over 4 or over raw 4 MiB in total go as files the brief names; a wrong MIME or magic bytes is refused', async t => {
  const started = [], launches = [];
  const start = op => async data => { started.push([op, data.size]); return { id: `${op}:${started.length}` }; };
  const f = sshFixture(t, {
    handlers: {
      'room-image-start': start('picture'), 'image-start': start('file'), 'upload-chunk': async () => ({ ok: true }),
      'upload-finish': async ({ transfer }) => transfer.startsWith('file') ? { path: `/tmp/${transfer.replace(':', '-')}.png` } : { imageId: randomUUID() },
      'dispatch-writers': async () => ({ git: true, writers: [] }),
      'dispatch-launch': async data => { launches.push(data); return { status: 'started', runId: data.runId }; },
    },
  });

  // Unsupported MIME (GIF) and spoofed MIME (PNG header with JPEG bytes).
  await assert.rejects(
    f.host.send(f.project.id, f.terminalId, { text: '动图', images: ['data:image/gif;base64,R0lGODlh'], targets: [{ seat: 'backend' }] }),
    /只支持发送 PNG、JPEG 或 WebP 格式的图片。/,
  );
  const spoofed = makeJpeg().replace('data:image/jpeg;base64,', 'data:image/png;base64,');
  await assert.rejects(
    f.host.send(f.project.id, f.terminalId, { text: '伪装格式', images: [spoofed], targets: [{ seat: 'backend' }] }),
    /只支持发送 PNG、JPEG 或 WebP 格式的图片。/,
  );
  assert.equal(f.requests.length, 0);

  // The fifth image, and the one that takes the raw total over 4 MiB, are files; the ones before them stay pictures.
  const png = makePng(), half = makePng(2 * 1024 * 1024);
  for (const [seat, images, pictures] of [['design', [png, png, png, png, png], 4], ['docs', [half, half], 1]]) {
    started.length = launches.length = 0;
    const { deliveries: [item] } = await f.host.send(f.project.id, f.terminalId, { text: '看图', images, targets: [{ seat }] });
    assert.equal(item.status, 'started');
    const sizes = images.map(image => Buffer.from(image.split(',')[1], 'base64').length);
    assert.deepEqual(started.toSorted(), sizes.map((size, i) => [i < pictures ? 'picture' : 'file', size]).toSorted());
    assert.equal(launches[0].imageIds.length, pictures);
    assert.match(JSON.stringify(launches[0]), new RegExp(`第 ${images.length} 张图片：/tmp/file-\\d\\.png`));
  }
});

test('SSH multi-target send uploads once for Codex/agy with 256 KiB chunks and stashes locally for Claude without server upload', async t => {
  const transfers = new Map(), launches = [];
  const f = sshFixture(t, {
    handlers: {
      'room-image-start': async data => {
        const id = `tx-${transfers.size + 1}`;
        transfers.set(id, { ...data, chunks: [] });
        return { id };
      },
      'upload-chunk': async data => {
        transfers.get(data.transfer).chunks.push({ offset: data.offset, bytes: Buffer.from(data.data, 'base64').length });
        return { ok: true };
      },
      'upload-finish': async data => {
        const tx = transfers.get(data.transfer);
        const total = tx.chunks.reduce((sum, c) => sum + c.bytes, 0);
        assert.equal(total, tx.size);
        return { imageId: randomUUID(), mimeType: `image/${tx.extension === 'jpg' ? 'jpeg' : tx.extension}`, size: tx.size };
      },
      'dispatch-writers': async () => ({ git: true, writers: [] }),
      'dispatch-launch': async data => { launches.push(data); return { status: 'started', runId: data.runId }; },
    },
  });

  // Big PNG (> 256 KiB) + JPEG + WebP sent to Codex (backend), agy (design), and Claude (review) in one message.
  const images = [makePng(300 * 1024), makeJpeg(16), makeWebp(16)];
  const sent = await f.host.send(f.project.id, f.terminalId, {
    text: '一起看这三张图',
    images,
    targets: [{ seat: 'backend' }, { seat: 'design' }, { seat: 'review' }],
  });
  assert.deepEqual(sent.deliveries.map(d => d.status), ['started', 'started', 'started']);

  // Only 3 room-image-start calls (one per image, shared across backend + design; zero for Claude).
  assert.equal(transfers.size, 3);
  const firstTx = transfers.get('tx-1');
  assert.equal(firstTx.extension, 'png');
  assert.equal(firstTx.chunks.length, 2, '300 KiB image splits across two 256 KiB chunks');
  assert.equal(firstTx.chunks[0].offset, 0);
  assert.equal(firstTx.chunks[1].offset, 256 * 1024);
  assert.equal(transfers.get('tx-2').extension, 'jpg');
  assert.equal(transfers.get('tx-3').extension, 'webp');

  const backendLaunch = launches.find(item => item.seat === 'backend');
  const designLaunch = launches.find(item => item.seat === 'design');
  const claudeLaunch = launches.find(item => item.seat === 'review');
  assert.equal(backendLaunch.imageIds.length, 3);
  assert.deepEqual(designLaunch.imageIds, backendLaunch.imageIds, 'Codex and agy share the same uploaded imageIds');
  assert.equal(backendLaunch.brokerImageRef, undefined);
  assert.equal(designLaunch.brokerImageRef, undefined);
  assert.equal(claudeLaunch.imageIds, undefined);
  assert.equal(claudeLaunch.brokerImageRef, claudeLaunch.runId);

  // Local broker stash resolves strictly by (terminalId, runId, refId) and returns { images, consume }.
  const resolvedStart = f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeLaunch.runId }, [claudeLaunch.runId]);
  assert.deepEqual(resolvedStart?.images, images);
  assert.equal(typeof resolvedStart?.consume, 'function');
  assert.equal(f.intake.resolveBrokerImages({ projectId: 'other-pane', runId: claudeLaunch.runId }, [claudeLaunch.runId]), null);
  assert.equal(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: randomUUID() }, [claudeLaunch.runId]), null);
});

test('SSH upload interruption cancels active transfer and reports contract Chinese error without launching', async t => {
  const cancelled = [];
  let launchCalls = 0;
  const f = sshFixture(t, {
    handlers: {
      'room-image-start': async () => ({ id: 'tx-drop' }),
      'upload-chunk': async () => { throw new Error('SSH 连接已断开，请重新连接。'); },
      'upload-cancel': async data => { cancelled.push(data.transfer); return { ok: true }; },
      'dispatch-launch': async () => { launchCalls++; return { status: 'started', runId: randomUUID() }; },
    },
  });

  const result = await f.host.send(f.project.id, f.terminalId, {
    text: '看这张图', images: [makePng()], targets: [{ seat: 'backend' }],
  });
  assert.equal(result.deliveries[0].status, 'failed');
  assert.equal(result.deliveries[0].reason, '图片上传中断，消息未发出，请重连后再试。');
  assert.deepEqual(cancelled, ['tx-drop']);
  assert.equal(launchCalls, 0);
});

test('SSH resume_unavailable preserves Codex/agy imageIds and rebinds Claude brokerImageRef to the new runId', async t => {
  let uploadCount = 0;
  const launches = [];
  const f = sshFixture(t, {
    handlers: {
      'room-image-start': async () => ({ id: `tx-${++uploadCount}` }),
      'upload-chunk': async () => ({ ok: true }),
      'upload-finish': async () => ({ imageId: randomUUID(), mimeType: 'image/png', size: 12 }),
      'dispatch-launch': async data => {
        launches.push(data);
        if (data.resume) return { status: 'resume_unavailable', reason: 'cwd_missing' };
        return { status: 'started', runId: data.runId };
      },
    },
  });

  const priorCodex = randomUUID(), priorClaude = randomUUID();
  f.callsMap.set(priorCodex, { dispatch: true, key: priorCodex, seat: 'backend', sourceAgent: 'codex', model: 'gpt-5.4', cwd: '/remote/old', sessionId: 'codex-s1', startedAt: 10, finishedAt: 20, done: true });
  f.callsMap.set(priorClaude, { dispatch: true, key: priorClaude, seat: 'review', sourceAgent: 'claude', model: 'sonnet', cwd: '/remote/old', sessionId: 'claude-s1', startedAt: 10, finishedAt: 20, done: true });

  const img = makePng();
  const codexRes = await f.host.send(f.project.id, f.terminalId, { text: '续聊看图', images: [img], targets: [{ seat: 'backend' }] });
  assert.equal(codexRes.deliveries[0].status, 'started');
  assert.equal(uploadCount, 1, 'fallback launch reuses channel imageIds without re-uploading');
  const codexLaunches = launches.filter(item => item.seat === 'backend');
  assert.equal(codexLaunches.length, 2);
  assert.deepEqual(codexLaunches[1].imageIds, codexLaunches[0].imageIds);

  const claudeRes = await f.host.send(f.project.id, f.terminalId, { text: 'Claude 续聊看图', images: [img], targets: [{ seat: 'review' }] });
  assert.equal(claudeRes.deliveries[0].status, 'started');
  assert.equal(uploadCount, 1, 'Claude fallback still performs zero server uploads');
  const claudeLaunches = launches.filter(item => item.seat === 'review');
  assert.equal(claudeLaunches.length, 2);
  assert.notEqual(claudeLaunches[1].runId, claudeLaunches[0].runId);
  assert.equal(claudeLaunches[0].brokerImageRef, claudeLaunches[0].runId);
  assert.equal(claudeLaunches[1].brokerImageRef, claudeLaunches[1].runId);
  assert.equal(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeLaunches[0].runId }, [claudeLaunches[0].runId]), null, 'old failed runId ref cleaned up');
  assert.deepEqual(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeLaunches[1].runId }, [claudeLaunches[1].runId])?.images, [img]);
});

test('SSH running interventions support >2 MiB raw images (<=4 MiB), Claude imageRef wake, rejection codes, and cleanup on disconnect/end/TTL', async t => {
  let clock = 1_000_000;
  const pushedControls = [], intervenePayloads = [];
  let interveneReply = async () => ({ status: 'queued' });
  let pushReply = async () => ({ status: 'delivered' });
  const f = sshFixture(t, {
    now: () => clock,
    pushControl: async (runId, control) => { pushedControls.push({ runId, control }); return pushReply(runId, control); },
    handlers: {
      'room-image-start': async () => ({ id: `tx-${randomUUID()}` }),
      'upload-chunk': async () => ({ ok: true }),
      'upload-finish': async () => ({ imageId: randomUUID(), mimeType: 'image/png', size: 12 }),
      'dispatch-intervene': async data => { intervenePayloads.push(data); return interveneReply(data); },
    },
  });

  const claudeRun = randomUUID(), codexRun = randomUUID(), agyRun = randomUUID();
  f.callsMap.set(claudeRun, { dispatch: true, key: claudeRun, seat: 'review', title: '审查', sourceAgent: 'claude', model: 'sonnet', cwd: '/remote/repo', startedAt: 100, done: false });
  f.callsMap.set(codexRun, { dispatch: true, key: codexRun, seat: 'backend', title: '后端', sourceAgent: 'codex', model: 'gpt-5.4', cwd: '/remote/repo', startedAt: 100, done: false });
  f.callsMap.set(agyRun, { dispatch: true, key: agyRun, seat: 'design', title: '设计', sourceAgent: 'agy', model: 'agy-pro', cwd: '/remote/repo', startedAt: 100, done: false });

  // 2.5 MiB raw (> 2 MiB local cap, <= 4 MiB SSH cap) succeeds for running SSH Codex role.
  const largePng = makePng(2.5 * 1024 * 1024);
  const codexRes = await f.host.send(f.project.id, f.terminalId, { text: '看大图', images: [largePng], targets: [{ seat: 'backend' }] });
  assert.equal(codexRes.deliveries[0].status, 'queued');
  assert.equal(intervenePayloads[0].imageIds.length, 1);
  assert.equal(intervenePayloads[0].brokerImageRef, undefined);

  // Running Claude role stashes locally, sends brokerImageRef in dispatch-intervene and imageRef in pushControl.
  const smallPng = makePng();
  const claudeRes = await f.host.send(f.project.id, f.terminalId, { text: '看截图', images: [smallPng], targets: [{ seat: 'review' }] });
  assert.equal(claudeRes.deliveries[0].status, 'delivered');
  const claudePayload = intervenePayloads[1];
  assert.equal(claudePayload.brokerImageRef, claudePayload.controlId);
  assert.equal(claudePayload.imageIds, undefined);
  assert.equal(pushedControls[0].control.imageRef, claudePayload.controlId);
  assert.deepEqual(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [claudePayload.controlId])?.images, [smallPng]);

  // Intervention TTL is 10 minutes: still valid at 9m, expired at 10m.
  clock += 9 * 60_000;
  assert.deepEqual(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [claudePayload.controlId])?.images, [smallPng]);
  clock += 60_000;
  assert.equal(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [claudePayload.controlId]), null);

  // Rejection codes map to contract Chinese sentences (including agy vs non-agy image_unsupported), and rejected Claude clears stash.
  for (const [seat, code, expected] of [
    ['design', 'image_unsupported', /当前 Antigravity 会话没有提供图片输入/],
    ['backend', 'image_unsupported', /当前使用的工具没有图片输入/],
    ['review', 'image_expired', /图片附件已过期或不可用，请重新发送/],
    ['review', 'image_rejected', /当前会话拒绝了附件/],
    ['backend', 'invalid_image_type', /只支持发送 PNG、JPEG 或 WebP 格式的图片/],
    ['backend', 'invalid_image', /只支持发送 PNG、JPEG 或 WebP 格式的图片/],
  ]) {
    interveneReply = async () => ({ status: 'rejected', reason: code });
    const res = await f.host.send(f.project.id, f.terminalId, { text: '再看图', images: [smallPng], targets: [{ seat }] });
    assert.equal(res.deliveries[0].status, 'failed', `${seat}:${code}`);
    assert.match(res.deliveries[0].reason, expected, `${seat}:${code}`);
    if (seat === 'review') {
      const last = intervenePayloads.at(-1);
      assert.equal(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [last.controlId]), null, 'rejected Claude intervention clears stash');
    }
  }

  // Disconnect (channel.onExit) immediately clears stashed Claude images; pane close also clears stash.
  interveneReply = async () => ({ status: 'queued' });
  pushReply = async () => ({ status: 'unknown' });
  await f.host.send(f.project.id, f.terminalId, { text: '断连清理测试', images: [smallPng], targets: [{ seat: 'review' }] });
  const liveRef = intervenePayloads.at(-1).controlId;
  assert.deepEqual(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [liveRef])?.images, [smallPng]);
  f.remote.emitExit();
  assert.equal(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [liveRef]), null, 'disconnect clears broker stash');

  f.intake.stashBrokerImages(f.terminalId, claudeRun, randomUUID(), [smallPng], { kind: 'launch' });
  f.intake.disposeDispatchInbox(f.terminalId);
  assert.equal(f.intake.resolveBrokerImages({ projectId: f.terminalId, runId: claudeRun }, [liveRef]), null);
});

test('SSH offline image message waits without uploading and uploads fresh imageIds after reconnect', async t => {
  let channelEpoch = 1;
  const uploadsByEpoch = [];
  const launches = [];
  const f = sshFixture(t, {
    presence: { backend: { state: 'offline', reason: 'ssh' } },
    handlers: {
      'room-image-start': async () => ({ id: `tx-${channelEpoch}-${uploadsByEpoch.length + 1}` }),
      'upload-chunk': async () => ({ ok: true }),
      'upload-finish': async () => {
        const imageId = randomUUID();
        uploadsByEpoch.push({ epoch: channelEpoch, imageId });
        return { imageId, mimeType: 'image/png', size: 12 };
      },
      'dispatch-writers': async () => ({ git: true, writers: [] }),
      'dispatch-launch': async data => { launches.push(data); return { status: 'started', runId: data.runId }; },
    },
  });

  const img = makePng();
  f.remote.connected = false;
  const queued = await f.host.send(f.project.id, f.terminalId, { text: '上线后看图', images: [img], targets: [{ seat: 'backend' }] });
  assert.equal(queued.deliveries[0].status, 'waiting');
  assert.equal(uploadsByEpoch.length, 0, 'no upload while offline');

  // Reconnect on new channel epoch -> refreshRoom uploads fresh imageId and launches.
  channelEpoch = 2;
  f.remote.connected = true;
  f.roleDefs.find(r => r.id === 'backend').presence = { state: 'online' };
  await f.host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(uploadsByEpoch.length, 1);
  assert.equal(uploadsByEpoch[0].epoch, 2);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].imageIds, [uploadsByEpoch[0].imageId]);
});

test('an SSH room wakes no colleague: the host has no peer ask and every SSH launch answers the owner', async t => {
  const launches = [];
  const f = sshFixture(t, {
    handlers: { 'dispatch-launch': async data => { launches.push(data); return { status: 'started', runId: data.runId }; } },
  });
  assert.equal(f.host.askPeer, undefined);
  const sent = await f.host.send(f.project.id, f.terminalId, { text: '检查后端接口', targets: [{ seat: 'review' }] });
  assert.equal(sent.deliveries[0].status, 'started');
  const [launch] = launches;
  assert.equal(launch.messageId, sent.messageId);
  assert.equal(launch.title, '审查 · 回答主人');
  assert.equal(Object.hasOwn(launch, 'peerAsk'), false);
  assert.match(launch.text, /这是主人直接发起的/);
  assert.equal(f.host.isOwnerRun(launch.runId, f.session), true);
});

test('SSH upload preserves server quota-full and format-mismatch errors, and invalid_image maps to format mismatch', async t => {
  const cancelled = [];
  let startError = null, finishError = null, launchReply = null;
  const f = sshFixture(t, {
    handlers: {
      'room-image-start': async () => {
        if (startError) throw new Error(startError);
        return { id: 'tx-check' };
      },
      'upload-chunk': async () => ({ ok: true }),
      'upload-finish': async () => {
        if (finishError) throw new Error(finishError);
        return { imageId: randomUUID(), mimeType: 'image/png', size: 12 };
      },
      'upload-cancel': async data => { cancelled.push(data.transfer); return { ok: true }; },
      'dispatch-launch': async () => launchReply ?? { status: 'failed', code: 'invalid_image', reason: 'bad header' },
    },
  });

  // 1. Server quota-full error during room-image-start is preserved instead of overwritten as upload_interrupted.
  startError = '远程图片暂存空间已满，请稍后再试。';
  const quotaLaunch = await f.host.send(f.project.id, f.terminalId, {
    text: '看图', images: [makePng()], targets: [{ seat: 'backend' }],
  });
  assert.equal(quotaLaunch.deliveries[0].status, 'failed');
  assert.equal(quotaLaunch.deliveries[0].reason, '远程图片暂存空间已满，请稍后再试。');

  // 2. Server format-mismatch error during upload-finish cancels upload and preserves the format error.
  startError = null;
  finishError = '只支持发送 PNG、JPEG 或 WebP 格式的图片。';
  const formatLaunch = await f.host.send(f.project.id, f.terminalId, {
    text: '看图', images: [makePng()], targets: [{ seat: 'backend' }],
  });
  assert.equal(formatLaunch.deliveries[0].status, 'failed');
  assert.equal(formatLaunch.deliveries[0].reason, '只支持发送 PNG、JPEG 或 WebP 格式的图片。');
  assert.deepEqual(cancelled, ['tx-check']);

  // 3. Running intervention through interveneRemoteRun also preserves quota-full reason when uploading directly.
  const runId = randomUUID();
  f.callsMap.set(runId, { dispatch: true, key: runId, seat: 'backend', title: '后端', sourceAgent: 'codex', model: 'gpt-5.4', cwd: '/remote/repo', startedAt: 10, done: false });
  startError = '远程图片暂存空间已满，请稍后再试。';
  finishError = null;
  const directIntervene = await f.intake.interveneRemoteRun(
    { terminalId: f.terminalId, runId, cwd: '/remote/repo', agent: 'codex' },
    { id: randomUUID(), text: '插话看图', room: { ownerMessageId: randomUUID(), images: [makePng()] } },
  );
  assert.deepEqual(directIntervene, { status: 'rejected', reason: 'remote_image_quota_exceeded' });

  // 4. Launch failure with invalid_image or invalid_image_type maps to format mismatch (not expired).
  startError = null;
  f.callsMap.delete(runId);
  for (const code of ['invalid_image', 'invalid_image_type']) {
    launchReply = { status: 'failed', code, reason: 'magic mismatch' };
    const res = await f.host.send(f.project.id, f.terminalId, {
      text: '看图', images: [makePng()], targets: [{ seat: 'backend' }],
    });
    assert.equal(res.deliveries[0].status, 'failed');
    assert.equal(res.deliveries[0].reason, '只支持发送 PNG、JPEG 或 WebP 格式的图片。');
  }
});
