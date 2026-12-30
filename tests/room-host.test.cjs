const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./fixtures/team-isolation.cjs');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { createRoomHost, createOwnerRunRegistry, createSshRunStore } = require('../electron/app/room-host.cjs');
const { roomRecord, roomTargetRecord } = require('../electron/features/memory/room-records.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomSegments } = require('../electron/app/room-segments.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { bindRoleConversation, watchedLeadRunFile } = require('../electron/features/agents/lead-runs.cjs');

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

function hostFixture(t, intervene, presence, remoteLaunch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-stop-'));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd }, terminalId = 'pane', userData = path.join(root, 'profile');
  const memories = [], hosts = [];
  const openMemory = () => { const instance = closingMemory(userData); memories.push(instance); return instance; };
  const memory = openMemory();
  t.after(async () => {
    // Hosts first: one with waiting mail would write it into the folder being removed.
    for (const host of hosts) await host.dispose();
    for (const instance of memories) await instance.flush();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const roles = [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'backend', name: '后端', enabled: true, presence }];
  const seats = { roles, lead: 'lead', conductor: true, effective: { backend: { model: 'sonnet' } } };
  const session = { terminalId, agent: 'claude', nativeRuntimeSessionId: 'segment', cliProviderId: 'thread', calls: { calls: new Map() } };
  const makeHost = (mem = memory, report = assert.fail, pendingDirectory, previous = [], published = () => {}) => {
    const context = () => ({ project, cwd, terminalId, segmentId: session.nativeRuntimeSessionId, segmentIds: [...previous, session.nativeRuntimeSessionId], session, lead });
    const pushed = [];
    const host = createRoomHost({ history: { context, pendingDirectory }, memory: mem, intervene, report, remoteLaunch,
      integrationDir: session.bootstrapFile && path.resolve(__dirname, '../integration'),
      routing: () => ({ seatsInfo: () => seats }),
      send(channel, packet) {
        if (channel !== 'room:entries') return;
        pushed.push(...packet.entries);
        published(packet.entries[0]);
      } });
    hosts.push(host);
    return { host, pushed };
  };
  const makeHistory = (mem = memory, publish) => createRoomHistory({ userData, memory: mem, publish, findTerminal: id => id === terminalId ? { project } : null,
    getSession: () => session, readRoomRecords: (proj, filter, dir) => mem.openProjectMemory(proj, 'room-records', filter, dir) });
  return { cwd, userData, project, terminalId, session, seats, memory, openMemory, makeHost, history: makeHistory(), makeHistory };
}

function bindMember(f, key, seat) {
  const call = { key, dispatch: true, seat, sourceAgent: 'claude', cwd: f.cwd, title: seat, startedAt: Date.now() };
  f.session.calls.calls.set(key, call);
  return call;
}

function historyRouter(t, f, rooms) {
  const handlers = {}, settings = { get: () => ({}) }, { session, terminalId } = f;
  let disconnect;
  const agy = { create(spec, emit) {
    const stream = createEventStream(spec, emit);
    let state = 'starting';
    const update = (next, reason = null) => stream.publish('session.state', { state: state = next, reason });
    disconnect = () => update('disconnected', 'process_exited');
    return {
      async resume() {
        Object.assign(session, { agent: spec.agent, nativeSpec: spec, nativeRuntimeSessionId: spec.runtimeSessionId, cliProviderId: spec.providerSessionId });
        stream.provider(spec.providerSessionId);
        update('idle');
        return { providerSessionId: spec.providerSessionId };
      },
      snapshot: () => ({ ...stream.snapshot(), state, requests: [] }), async close() { state = 'stopped'; },
    };
  } };
  const router = createRouter({ agy, claude: { usage: { summary: () => ({}) } }, rooms, settings, roomError: assert.fail, emit() {},
    resolveSpec: (terminalId, agent) => ({ terminalId, agent, projectId: f.project.id, owner: 'gui', cwd: f.cwd, providerSessionId: session.cliProviderId }) });
  registerIpc({ handle: (name, fn) => { handlers[name] = fn; }, router, settings, claude: {} });
  t.after(() => router.close());
  return {
    async resume(sessionId) {
      const prior = router.snapshot(terminalId);
      if (prior) await router.stop(terminalId, prior.runtimeSessionId);
      return handlers['native:resume'](terminalId, { agent: 'agy', sessionId });
    },
    async reconnect() { router.focusChanged(terminalId); disconnect(); await router.settled(); },
  };
}

const resendable = ({ conversation, entries }) => entries.filter(entry => entry.conversation === conversation
  && entry.deliveries?.some(item => item.status === 'failed' && !item.resentAs)).length;

test('native resume selects a separate room for B and restores the same refusals when returning to A', async t => {
  const f = hostFixture(t), { history, memory, project, terminalId } = f, packets = [];
  const router = historyRouter(t, f, history), a = randomUUID(), b = randomUUID();
  let status = 'rejected';
  const host = createRoomHost({ history, memory, routing: () => ({ seatsInfo: () => f.seats }), report: assert.fail,
    intervene: async () => ({ status }), send: (channel, packet) => { if (channel === 'room:entries') packets.push(packet); } });
  t.after(async () => { host.dispose(); await history.flush(); });
  const send = text => host.send(project.id, terminalId, { text, targets: [{ seat: 'backend' }] });
  const read = () => host.entries(project.id, terminalId);
  await router.resume(a);
  bindMember(f, 'run-b', 'backend');
  const refused = await send('甲拒收'), first = packets.at(-1);
  status = 'delivered';
  const received = await send('甲已送达');
  await router.resume(b);
  const other = await send('乙已送达'), pushed = packets.at(-1), away = await read();
  await router.resume(a);
  const back = await read();
  assert.notEqual(first.conversation, away.conversation);
  assert.deepEqual([pushed.conversation, back.conversation], [away.conversation, first.conversation]);
  assert.deepEqual([first, pushed, away, back].map(resendable), [1, 0, 0, 1]);
  assert.deepEqual([away, back].map(packet => packet.entries.map(e => e.id)), [[other.messageId], [refused.messageId, received.messageId]]);
});

test('legacy A to B and back keep live mail and the roster separate while older messages still page in', async t => {
  const f = hostFixture(t), { project, terminalId, session, seats, memory } = f;
  seats.roles.push({ id: 'frontend', name: '前端', enabled: true });
  seats.effective.frontend = { model: 'sonnet' };
  const { file } = createRoomSegments(f.userData).room(project.id, terminalId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  function open(id, providerSessionId) {
    Object.assign(session, { nativeRuntimeSessionId: id, cliProviderId: providerSessionId });
    const to = { id, agent: session.agent, providerSessionId, cwd: f.cwd, startedAt: Date.now(), seatNames: {}, runIds: [] };
    const record = { version: 1, operationId: randomUUID(), at: to.startedAt, reason: 'new-conversation', to };
    fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    const history = f.makeHistory();
    const host = createRoomHost({ history, memory, routing: () => ({ seatsInfo: () => seats }), report: assert.fail, send() {},
      intervene: async () => ({ status: id === 'first' ? 'rejected' : 'delivered' }) });
    t.after(() => host.dispose());
    return { host, history };
  }
  async function send({ host }, seat, key) {
    const call = bindMember(f, key, seat);
    const { messageId } = await host.send(project.id, terminalId, { text: key, targets: [{ seat }] });
    Object.assign(call, { done: true, finishedAt: Date.now() });
    await host.observe(project, session, call, { type: 'dispatch-end', id: key });
    session.calls.calls.clear();
    return messageId;
  }
  async function check({ host, history }, messages, runs, prior) {
    const live = await host.entries(project.id, terminalId), roster = await host.members(project.id, terminalId);
    assert.deepEqual(live.entries.filter(e => e.deliveries).map(e => e.id), messages);
    assert.deepEqual(roster.map(member => member.lastRunId).filter(Boolean), runs);
    const page = await history.history(project.id, terminalId);
    assert.deepEqual(page.segments.flatMap(group => group.entries.filter(e => e.deliveries).map(e => [e.id, e.conversation])), [prior]);
  }
  const a = await send(open('first', 'A'), 'backend', 'run-A');
  const other = open('second', 'B'), b = await send(other, 'frontend', 'run-B');
  await check(other, [b], ['run-B'], [a, 'first']);
  await check(open('third', 'A'), [], [], [b, 'second']);
});

test('automatic reconnect, a cross-CLI lead switch and reopening either history after restart keep one room chain', async t => {
  const f = hostFixture(t), { history, project, terminalId, session } = f, a = randomUUID();
  const router = historyRouter(t, f, history);
  const { runtimeSessionId } = await router.resume(a);
  await router.reconnect();
  assert.notEqual(session.nativeRuntimeSessionId, runtimeSessionId);
  assert.deepEqual(history.context(project.id, terminalId).segmentIds, [runtimeSessionId]);
  const next = { ...session.nativeSpec, agent: 'codex', runtimeSessionId: 'next', providerSessionId: randomUUID() };
  history.commit({ spec: session.nativeSpec }, next, Date.now(), {});
  Object.assign(session, { agent: next.agent, nativeRuntimeSessionId: next.runtimeSessionId, cliProviderId: next.providerSessionId });
  const chain = [runtimeSessionId, next.runtimeSessionId];
  assert.deepEqual(history.context(project.id, terminalId).segmentIds, chain);
  await history.flush();
  const reopened = f.makeHistory();
  assert.deepEqual(reopened.context(project.id, terminalId).segmentIds, chain);
  assert.equal((await reopened.history(project.id, terminalId)).segments[0].switchAfter.blocks[0].reason, 'lead-switch');
  const picker = historyRouter(t, f, reopened);
  await picker.resume(randomUUID());
  await picker.resume(a);
  await reopened.flush();
  const restored = f.makeHistory();
  assert.deepEqual(restored.context(project.id, terminalId).segmentIds, chain);
  const { segments } = await restored.history(project.id, terminalId);
  assert.deepEqual(segments.map(group => [group.segment.id, group.switchAfter]), [['next', null]]);
});

for (const same of [true, false]) test(`an SSH launch holds its seat before declaration across segments (same conversation=${same})`, async t => {
  const launches = [], previous = [], inbox = [];
  const f = hostFixture(t, (_pane, call) => { inbox.push(call); return { status: 'delivered' }; }, undefined,
    (_room, { runId }) => { launches.push(runId); return { status: 'started', runId }; });
  Object.assign(f.project, { kind: 'ssh', path: '/repo', ssh: { host: 'fixture' } });
  const { host } = f.makeHost(f.memory, assert.fail, undefined, previous, entry => {
    if (launches.length && !entry.deliveries) bindMember(f, launches[0], 'backend');
  });
  t.after(() => host.dispose());
  const send = () => host.send(f.project.id, f.terminalId, { text: '请看', targets: [{ seat: 'backend' }] });
  const { deliveries: [first] } = await send();
  if (same) previous.push(f.session.nativeRuntimeSessionId);
  f.session.nativeRuntimeSessionId = 'next';
  const { deliveries: [second] } = await send();
  assert.deepEqual([launches.length, second.status, inbox], same ? [1, 'delivered', [`dispatch:${first.runId}`]] : [2, 'started', []]);
});

test('room packets follow the conversation across reconnect, /new and returning to a selected history', async t => {
  const f = hostFixture(t), { project, terminalId, session, memory } = f, packets = [];
  const history = f.makeHistory(memory, packet => packets.push(packet));
  const host = createRoomHost({ history, memory, report: assert.fail, routing: () => ({ seatsInfo: () => f.seats }),
    intervene: async () => ({ status: 'rejected' }), send: (channel, packet) => { if (channel === 'room:entries') packets.push(packet); } });
  t.after(async () => { host.dispose(); await history.flush(); });
  const read = () => host.entries(project.id, terminalId);
  const send = resendOf => host.send(project.id, terminalId, { text: '请复查', targets: [{ seat: 'backend' }], resendOf });
  const select = (id, thread = id) => {
    session.nativeRuntimeSessionId = id;
    session.cliProviderId = thread;
    return { owner: 'gui', projectId: project.id, terminalId, agent: session.agent, runtimeSessionId: id, providerSessionId: thread, cwd: f.cwd };
  };
  select('empty', null);
  assert.deepEqual(await read(), { conversation: null, entries: [] });
  history.observe(select('first'), 1);
  bindMember(f, 'review', 'backend');
  const { messageId } = await send(), { conversation } = packets[0];
  assert.equal(typeof conversation, 'string');
  assert.deepEqual([packets[0].projectId, packets[0].terminalId, packets[0].entries[0].conversation], [project.id, terminalId, conversation]);

  const reconnected = select('reconnected');
  history.observe(reconnected, 2);
  const prior = await read();
  assert.deepEqual([prior.conversation, prior.entries[0].conversation, prior.entries[0].earlier], [conversation, conversation, true]);
  const retry = await send(messageId);
  const batch = packets.find(packet => packet.entries.length === 2);
  assert.deepEqual(batch.entries.map(e => [e.id, e.conversation]), [[retry.messageId, conversation], [messageId, conversation]]);
  assert.equal(batch.conversation, conversation);

  const pending = read();
  history.commit({ spec: reconnected }, select('fresh'), 3, { newConversation: true });
  const fresh = await read();
  assert.equal(typeof fresh.conversation, 'string');
  assert.notEqual(fresh.conversation, conversation);
  assert.deepEqual(packets.at(-1), { projectId: project.id, terminalId, conversation: fresh.conversation, entries: [], replace: true });
  const late = await pending;
  assert.deepEqual([late.conversation, late.entries[0].conversation], [fresh.conversation, conversation]);
  select('outside');
  assert.notEqual((await read()).conversation, fresh.conversation);
  select('restored', 'reconnected');
  assert.equal((await read()).conversation, conversation);
  const before = packets.length;
  await send();
  assert.equal(packets[before].conversation, conversation);
});

function answer(f, host, replyTo, runId) {
  return host.message(f.project, f.session, { kind: 'owner-reply', id: randomUUID(), at: Date.now(), replyTo, text: '收到',
    from: { runId, seat: f.session.calls.calls.get(runId).seat }, to: { kind: 'owner' } });
}

function bindPane(f) {
  const folder = fs.mkdtempSync(path.join(path.dirname(f.cwd), 'runtime-'));
  f.session.sessionKey = randomUUID();
  f.session.bootstrapFile = path.join(folder, 'pane.json');
  fs.writeFileSync(f.session.bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: f.terminalId,
    projectPath: f.cwd, sessionKey: f.session.sessionKey, pipeName: 'fixture' }), { mode: 0o600 });
  bindRoleConversation(f.session.bootstrapFile, 'claude', 'thread');
}

function localLauncher(t, f, started) {
  bindPane(f);
  t.mock.method(require('../integration/dispatch.cjs'), 'startDetached', async (argv, { store, roleArtifacts, beforeLaunch, onEvent }) => {
    const id = randomUUID(), out = path.join(roleArtifacts.folder, 'answer.md');
    t.after(() => fs.rmSync(roleArtifacts.folder, { recursive: true, force: true }));
    store.create({ id, argv, cwd: f.cwd, out, roleArtifacts, createdAt: Date.now() });
    await beforeLaunch(id);
    const brief = fs.readFileSync(argv[argv.indexOf('--brief') + 1], 'utf8');
    await started(id, brief, onEvent);
  });
}

function endOtherRun(f, host) {
  const call = bindMember(f, randomUUID(), 'other');
  Object.assign(call, { done: true, finishedAt: call.startedAt + 1 });
  return host.observe(f.project, f.session, call, { type: 'dispatch-end', id: call.key });
}

test('offline mail follows a reconnect while the local launch waits for the signed registry', async t => {
  const presence = { state: 'offline' }, f = hostFixture(t, assert.fail, presence), previous = [], starts = [];
  localLauncher(t, f, (id, _brief, emit) => { starts.push(f.session.nativeRuntimeSessionId); emit({ type: 'dispatch.started', id }); });
  const receipt = Promise.withResolvers(), waiting = Promise.withResolvers();
  const { host } = f.makeHost(f.memory, assert.fail, f.history.pendingDirectory, previous, entry => {
    if (entry.deliveries && entry.deliveries[0].status !== 'waiting') receipt.resolve(entry.deliveries[0]);
  });
  t.after(() => host.dispose());
  const sent = await host.send(f.project.id, f.terminalId, { text: '上线后请看', targets: [{ seat: 'backend' }] });
  assert.equal(sent.deliveries[0].status, 'waiting');
  const lock = watchedLeadRunFile(f.session.bootstrapFile, f.terminalId) + '.lock', owner = path.join(lock, process.pid + '-' + randomUUID());
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(owner, '', { mode: 0o600 });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === lock) waiting.resolve(); return rename(from, to); });
  presence.state = 'online';
  const ending = endOtherRun(f, host);
  await waiting.promise;
  previous.push(f.session.nativeRuntimeSessionId);
  f.session.nativeRuntimeSessionId = 'reconnected';
  fs.unlinkSync(owner);
  fs.rmdirSync(lock);
  await ending;
  assert.deepEqual([await receipt.promise.then(item => item.status), starts], ['started', ['reconnected']]);
});

for (const running of [true, false]) test(`an unavailable reservation leaves only that message for the next refresh (running=${running})`, async t => {
  const presence = { state: 'offline' }, received = [], first = randomUUID(), second = randomUUID();
  const f = hostFixture(t, (_pane, _call, _text, id) => { received.push(id); return { status: 'delivered' }; }, presence);
  if (!running) localLauncher(t, f, (id, brief, emit) => {
    received.push(/message_id=([\w-]+)/.exec(brief)[1]);
    bindMember(f, id, 'backend');
    emit({ type: 'dispatch.started', id });
  });
  let unavailable = true;
  const { host } = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    if (unavailable && data.entries?.[0]?.id.startsWith('room:target:' + first)) return { available: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, assert.fail, f.history.pendingDirectory);
  t.after(() => host.dispose());
  for (const messageId of [first, second]) await host.send(f.project.id, f.terminalId, { text: '请看', messageId, targets: [{ seat: 'backend' }] });
  if (running) bindMember(f, randomUUID(), 'backend');
  presence.state = 'online';
  await host.refreshRoom(f.project.id, f.terminalId);
  assert.deepEqual(received, [second]);
  unavailable = false;
  await host.refreshRoom(f.project.id, f.terminalId);
  assert.deepEqual(received, [second, first]);
});

test('a local launch rechecks the seat after publishing the signed run list', async t => {
  const f = hostFixture(t, assert.fail);
  let launches = 0;
  localLauncher(t, f, () => { launches++; });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.basename(to) === 'runs.json') f.seats.lead = 'backend';
  });
  const { host } = f.makeHost(f.memory, assert.fail, f.history.pendingDirectory);
  t.after(() => host.dispose());
  const result = await host.send(f.project.id, f.terminalId, { text: '请看', targets: [{ seat: 'backend' }] });
  assert.deepEqual([f.seats.lead, launches, result.deliveries[0].status], ['backend', 0, 'failed']);
});

test('a roster-only change while saving the proof prevents a running role taking the message', async t => {
  let calls = 0;
  const f = hostFixture(t, async () => { calls++; return { status: 'delivered' }; });
  bindMember(f, 'run', 'backend');
  const open = f.memory.openProjectMemory;
  t.mock.method(f.memory, 'openProjectMemory', async (...args) => {
    const result = await open(...args);
    if (args[2].entries?.[0]?.id.startsWith('room:target:')) f.seats.roles[1].enabled = false;
    return result;
  });
  const { host } = f.makeHost();
  const { deliveries } = await host.send(f.project.id, f.terminalId, { text: '请看', targets: [{ seat: 'backend' }] });
  assert.deepEqual([calls, deliveries[0].status], [0, 'failed']);
});

test('a local retry rechecks the conversation after saving its candidate run', async t => {
  const presence = { state: 'offline' }, f = hostFixture(t, assert.fail, presence);
  let launched = 0;
  localLauncher(t, f, (id, _brief, emit) => { launched++; emit({ type: 'dispatch.started', id }); });
  const directory = f.history.pendingDirectory, { host } = f.makeHost(f.memory, assert.fail, directory);
  t.after(() => host.dispose());
  const { messageId } = await host.send(f.project.id, f.terminalId, { text: '旧留言', targets: [{ seat: 'backend' }] });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === path.join(directory, messageId + '.json') && JSON.parse(fs.readFileSync(to)).candidateRunId) f.session.nativeRuntimeSessionId = 'next';
  });
  presence.state = 'online';
  await host.refreshRoom(f.project.id, f.terminalId);
  const { entries } = await f.memory.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, key: messageId });
  assert.deepEqual([f.session.nativeRuntimeSessionId, launched, entries[0].deliveries[0].status], ['next', 0, 'failed']);
});

for (const mode of ['direct', 'retry', 'refresh-first', 'silent', 'new']) test(`a signed local launch after key rotation (${mode})`, async t => {
  const presence = { state: 'offline' }, f = hostFixture(t, assert.fail, presence);
  const directory = f.history.pendingDirectory, messageId = randomUUID(), results = [];
  localLauncher(t, f, async (id, brief, emit) => {
    const proof = async () => (await f.memory.openProjectMemory(f.project, 'room-records', {
      terminalId: f.terminalId, segmentId: 'segment', target: { messageId, runId: id },
    })).proved;
    if (mode === 'silent') {
      const call = { ...bindMember(f, id, 'backend'), unconfirmed: true };
      await host.observe(f.project, f.session, call, { type: 'dispatch-start', id, unconfirmed: true, sessionId: null });
      results.push(await proof());
      return emit({ id, type: 'dispatch.start-failed' });
    }
    bindPane(f);
    if (mode === 'new') f.session.nativeRuntimeSessionId = 'new';
    const { host: reopened, pushed } = f.makeHost(f.openMemory(), assert.fail, directory);
    if (mode === 'refresh-first') await reopened.refreshRoom(f.project.id, f.terminalId);
    const call = bindMember(f, id, 'backend');
    if (mode !== 'retry') await reopened.observe(f.project, f.session, call, { type: 'dispatch-start', id, seat: call.seat, sessionId: 'worker' });
    const reply = () => answer(f, reopened, /message_id=([\w-]+)/.exec(brief)[1], id);
    results.push(await reply(), await proof(), await reply());
    if (mode === 'new') assert.deepEqual([pushed, reopened.claimNote(f.project.id, f.terminalId)], [[], null]);
    reopened.dispose();
    emit({ id, type: 'dispatch.started' });
  });
  const { host } = f.makeHost(f.memory, assert.fail, directory);
  const send = () => host.send(f.project.id, f.terminalId, { messageId, text: '请看', targets: [{ seat: 'backend' }] });
  const retry = mode === 'retry' || mode === 'refresh-first';
  if (retry) await send();
  presence.state = 'online';
  if (retry) await host.refreshRoom(f.project.id, f.terminalId);
  else await send();
  host.dispose();
  if (mode === 'new') f.session.nativeRuntimeSessionId = 'segment';
  const saved = (await f.makeHost(f.openMemory()).host.entries(f.project.id, f.terminalId)).entries.filter(entry => entry.replyTo?.entryId === messageId);
  assert.deepEqual([results, saved.length], mode === 'silent' ? [[false], 0] : [[true, true, false], 1]);
});

for (const retry of [false, true]) for (const early of [false, true]) for (const seats of [['backend'], ['docs'], ['backend', 'docs']]) {
  test(`local ${seats} replies once with retry=${retry}, before receipt=${early}`, async t => {
    const messageId = randomUUID(), running = randomUUID(), answers = [];
    const presence = { state: 'offline' };
    const f = hostFixture(t, async (_pane, call) => {
      if (early) answers.push(await answer(f, host, messageId, call.slice(9)));
      return { status: 'delivered' };
    }, presence);
    f.seats.roles.push({ id: 'docs', name: '文档', enabled: true, presence });
    f.seats.effective.docs = { model: 'sonnet' };
    const directory = f.history.pendingDirectory, file = path.join(directory, messageId + '.json');
    const phases = [];
    localLauncher(t, f, async (id, brief, onEvent) => {
      if (retry) phases.push(JSON.parse(fs.readFileSync(file)).candidateRunId === id);
      await host.observe(f.project, f.session, bindMember(f, id, 'backend'), { type: 'dispatch-start', id });
      if (early) answers.push(await answer(f, host, /message_id=([\w-]+)/.exec(brief)[1], id));
      onEvent({ id, type: 'dispatch.started' });
    });
    const { host, pushed } = f.makeHost(f.memory, assert.fail, directory);
    const send = () => host.send(f.project.id, f.terminalId, { text: '请看', messageId, targets: seats.map(seat => ({ seat })) });
    if (retry) await send();
    presence.state = 'online';
    bindMember(f, running, 'docs');
    const open = f.memory.openProjectMemory;
    t.mock.method(f.memory, 'openProjectMemory', (...args) => {
      const row = args[2].entries?.[0];
      if (retry && row?.id.startsWith('room:target:') && row.run_id !== running) phases.push(JSON.parse(fs.readFileSync(file)).preparing);
      return open(...args);
    });
    if (retry) await host.refreshRoom(f.project.id, f.terminalId);
    else await send();
    const { deliveries } = pushed.findLast(entry => entry.id === messageId);
    assert.deepEqual(deliveries.map(item => item.status), seats.map(seat => seat === 'docs' ? 'delivered' : 'started'));
    if (retry && seats.includes('backend')) assert.deepEqual(phases, [true, true]);
    if (!early) for (const item of deliveries) answers.push(await answer(f, host, messageId, item.runId));
    host.dispose();
    const reopened = f.makeHost(f.openMemory()).host;
    const { entries: stored } = await reopened.entries(f.project.id, f.terminalId);
    assert.deepEqual([answers, stored.filter(item => item.replyTo?.entryId === messageId).length], [seats.map(() => true), seats.length]);
    for (const item of deliveries) assert.equal(await answer(f, reopened, messageId, item.runId), false);
  });
}

test('a legacy queued retry missing its first receipt cannot reply before recovery', async t => {
  const f = hostFixture(t, assert.fail), id = randomUUID(), run = bindMember(f, 'old', 'backend'), target = { seat: run.seat };
  const entry = { id, roomId: f.terminalId, segmentId: 'segment', at: Date.now(), speaker: { kind: 'owner' }, targets: [target], blocks: [{ kind: 'text', text: '请看' }] };
  const directory = f.history.pendingDirectory;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({ projectId: f.project.id, images: [], inFlight: 0,
    entry: { ...entry, deliveries: [{ target, status: 'waiting' }] } }), { mode: 0o600 });
  await f.memory.openProjectMemory(f.project, 'write', { entries: [roomRecord(f.terminalId, entry), roomTargetRecord(f.terminalId, 'segment', id, run.key, entry.at)] });
  const { host } = f.makeHost(f.openMemory(), assert.fail, directory);
  assert.equal(await answer(f, host, id, run.key), false);
  await host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(await answer(f, host, id, run.key), false);
  host.dispose();
});

test('plain-text room messages reopen with the original text and each target’s delivery status and failure reason', async t => {
  let receipt = { status: 'unknown', reason: '无法确认是否送达。' };
  const f = hostFixture(t, async () => receipt);
  f.session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', model: 'sonnet', startedAt: 100 });
  const { host, pushed } = f.makeHost();
  const text = '请复查\n保留第二行。', target = { seat: 'backend' };
  const send = targets => host.send(f.project.id, f.terminalId, { text, targets });
  const unknown = await send([target]);
  assert.deepEqual(unknown.deliveries, [{ target, runId: 'run-b', ...receipt }]);
  assert.deepEqual(pushed.at(-1).deliveries, unknown.deliveries);
  receipt = { status: 'queued' };
  const queued = await send([target]);
  assert.equal(queued.deliveries[0].status, 'queued');
  // The role's inbox took it, so the lead hears of it; the unknown one before it is never told.
  assert.match(host.claimNote(f.project.id, f.terminalId).text, /请复查/);
  receipt = { status: 'delivered' };
  const delivered = await send([target]);
  const mixed = await send([target, { seat: 'retired' }]);
  receipt = { status: 'rejected', reason: '角色已离线。' };
  const failed = await send([target]);
  assert.deepEqual(delivered.deliveries.map(item => item.status), ['delivered']);
  assert.deepEqual(mixed.deliveries.map(item => item.status), ['delivered', 'failed']);
  assert.deepEqual(failed.deliveries, [{ target, runId: 'run-b', status: 'failed', reason: receipt.reason }]);

  const reopened = f.makeHost(f.openMemory()).host;
  const { entries } = await reopened.entries(f.project.id, f.terminalId);
  for (const result of [unknown, queued, delivered, mixed, failed]) {
    const entry = entries.find(item => item.id === result.messageId);
    assert.deepEqual(entry.blocks, [{ kind: 'text', text }]);
    assert.deepEqual(entry.deliveries, result.deliveries);
    assert.equal(entry.delivery, result === failed ? 'failed' : undefined);
  }
});

test('a refusal addressed by run and resent to its roster seat has no second resend after restart', async t => {
  const received = [];
  let status = 'rejected';
  const f = hostFixture(t, async (_id, call) => {
    if (status === 'delivered') received.push(call);
    return { status };
  });
  const { host } = f.makeHost();
  bindMember(f, 'r-b', 'developer/backend');
  const send = (app, target, resendOf) => app.send(f.project.id, f.terminalId, { text: '旧留言', targets: [target], resendOf });
  const original = await send(host, { runId: 'r-b' });
  status = 'delivered';
  const retry = await send(host, { seat: 'backend' }, original.messageId);
  host.dispose();
  const reopened = f.makeHost(f.openMemory()).host;
  t.after(() => reopened.dispose());
  const read = await reopened.entries(f.project.id, f.terminalId);
  assert.equal(read.entries.find(entry => entry.id === original.messageId).deliveries[0].resentAs, retry.messageId);
  assert.equal(resendable(read), 0);
  await assert.rejects(send(reopened, { seat: 'backend' }, original.messageId), /留言编号重复/);
  assert.deepEqual(received, ['dispatch:r-b']);
});

test('a saved resend marks only matching refusals across lead switches, withdrawal and restart', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }), { state: 'offline' });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  bindMember(f, 'run', 'docs');
  const previous = [], directory = f.history.pendingDirectory, { host, pushed } = f.makeHost(f.memory, assert.fail, directory, previous);
  const targets = [{ seat: 'missing' }, { runId: 'retired' }, { seat: 'docs' }, { seat: 'backend' }];
  const send = (targets, resendOf) => host.send(f.project.id, f.terminalId, { text: '原文', targets, resendOf, withLead: true });
  const original = await send(targets);
  f.session.nativeRuntimeSessionId = 'next';
  await send([targets[0]], original.messageId);
  assert.equal(pushed.findLast(entry => entry.id === original.messageId).deliveries[0].resentAs, undefined);
  previous.push('segment');
  const list = async app => (await app.entries(f.project.id, f.terminalId)).entries;
  const earlier = (await list(host)).find(entry => entry.earlier);
  const retry = await send([targets[1]], original.messageId);
  const updated = pushed.findLast(entry => entry.id === original.messageId);
  assert.deepEqual(updated, { ...earlier, deliveries: original.deliveries.map((item, i) => i === 1 ? { ...item, resentAs: retry.messageId } : item) });
  await host.withdraw(f.project.id, f.terminalId, original.messageId, targets[3]);
  host.dispose();
  const reopened = f.makeHost(f.openMemory(), assert.fail, directory, previous).host;
  assert.equal((await list(reopened)).find(entry => entry.earlier).deliveries[1].resentAs, retry.messageId);
  await reopened.send(f.project.id, f.terminalId, { text: '补发', targets: [targets[0]], resendOf: original.messageId });
  const last = f.makeHost(f.openMemory(), assert.fail, directory, previous).host;
  assert.equal((await list(last)).some(entry => entry.earlier), false);
  reopened.dispose();
  last.dispose();
});

for (const published of [true, false]) test(`a receipt arriving during the resend id check skips only the member who already got the message (published=${published})`, async t => {
  const late = Promise.withResolvers(), revised = Promise.withResolvers(), received = [], original = randomUUID(), retry = randomUUID();
  const f = hostFixture(t, async (_pane, call, _text, id) => {
    if (id === original) return call === 'dispatch:r' ? { status: 'unknown', late: late.promise } : { status: 'rejected' };
    received.push(call);
    return { status: 'delivered' };
  });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  bindMember(f, 'r', 'developer/backend');
  bindMember(f, 'd', 'docs');
  const { host, pushed } = f.makeHost({ async openProjectMemory(project, op, data, cwd) {
    if (data.sentId === retry) { late.resolve({ status: 'consumed' }); await revised.promise; }
    const entry = data.entries?.[0]?.metadata?.roomEntry;
    if (!published && entry?.id === original && entry.deliveries?.[0].status === 'delivered') return { available: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, published ? assert.fail : error => { assert.equal(error.message, '项目记录暂时无法保存送达状态。'); revised.resolve(); }, undefined, [], entry => {
    if (entry.id === original && entry.deliveries?.[0].status === 'delivered') revised.resolve();
  });
  t.after(() => host.dispose());
  const send = payload => host.send(f.project.id, f.terminalId, { text: '原文', ...payload });
  const backend = { seat: 'backend' }, docs = { seat: 'docs' };
  await send({ messageId: original, targets: [{ runId: 'r' }, docs] });
  const result = await send({ messageId: retry, resendOf: original, targets: [backend, docs] });
  assert.deepEqual([received, pushed.find(entry => entry.id === retry).targets, result.deliveries.map(item => item.target)], [['dispatch:d'], [docs], [docs]]);
  const again = randomUUID(), targets = [backend, { runId: 'r' }];
  assert.deepEqual(await send({ messageId: again, resendOf: original, targets }),
    { messageId: original, deliveries: [backend, { runId: 'r' }].map(target => ({ target, runId: 'r', status: 'delivered' })) });
  assert.deepEqual([received, pushed.some(entry => entry.id === again)], [['dispatch:d'], false]);
  await assert.rejects(send({ messageId: retry, resendOf: original, targets: [backend] }), { message: '留言编号重复。' });
});

for (const [waiting, empty] of [[true, false], [false, false], [true, true]]) test(`an unreadable original blocks a resend after restart (waiting=${waiting}, empty=${empty})`, async t => {
  const original = randomUUID(), retry = randomUUID(), received = [];
  const f = hostFixture(t, async (_pane, call, _text, id) => {
    received.push(call);
    return { status: id === original && call === 'dispatch:d' ? 'rejected' : 'delivered' };
  });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true }, { id: 'qa', name: '测试', enabled: true, presence: { state: 'offline' } });
  f.seats.effective.docs = f.seats.effective.qa = { model: 'sonnet' };
  bindMember(f, 'r', 'backend');
  bindMember(f, 'd', 'docs');
  const directory = f.history.pendingDirectory, file = path.join(directory, original + '.json');
  const targets = [{ seat: 'backend' }, { seat: 'docs' }], qa = { seat: 'qa' };
  const first = f.makeHost(f.memory, assert.fail, directory).host;
  await first.send(f.project.id, f.terminalId, { text: '原文', messageId: original, targets: waiting ? [...targets, qa] : targets });
  first.dispose();
  await f.memory.flush();
  const before = waiting && fs.readFileSync(file), memory = f.openMemory();
  let reads = 0;
  const { host, pushed } = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    if (data.key === original && ++reads === (waiting ? 2 : 1)) return empty ? { available: true, entries: [] } : { available: false };
    return memory.openProjectMemory(project, op, data, cwd);
  } }, assert.fail, directory);
  t.after(() => host.dispose());
  if (empty) await host.refreshRoom(f.project.id, f.terminalId);
  const resend = () => host.send(f.project.id, f.terminalId, { text: '原文', messageId: retry, resendOf: original, targets });
  await assert.rejects(resend(), { message: '项目记录暂时读不了，这条留言没有发出，请稍后再试。' });
  assert.deepEqual([received.sort(), pushed, waiting && fs.readFileSync(file)], [['dispatch:d', 'dispatch:r'], [], before]);
  const result = await resend();
  if (waiting) await host.withdraw(f.project.id, f.terminalId, original, qa);
  const receipts = pushed.findLast(entry => entry.id === original).deliveries;
  assert.deepEqual([received, result.messageId, result.deliveries.map(item => item.target), receipts.map(item => item.resentAs)],
    [['dispatch:d', 'dispatch:r', 'dispatch:d'], retry, [targets[1]], waiting ? [undefined, retry, undefined] : [undefined, retry]]);
});

test('a resend before the first refresh reconciles a late receipt saved only in the pending file', async t => {
  const original = randomUUID(), late = Promise.withResolvers(), failed = Promise.withResolvers(), calls = [];
  const f = hostFixture(t, async (_pane, run, _text, id) => {
    calls.push(run);
    return id === original && run === 'dispatch:r' ? { status: 'unknown', late: late.promise } : { status: 'rejected' };
  });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true }, { id: 'qa', name: '测试', enabled: true, presence: { state: 'offline' } });
  f.seats.effective.docs = f.seats.effective.qa = { model: 'sonnet' };
  bindMember(f, 'r', 'backend');
  bindMember(f, 'd', 'docs');
  const directory = f.history.pendingDirectory, docs = { seat: 'docs' }, backend = { seat: 'backend' };
  const first = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    const entry = data.entries?.[0]?.metadata?.roomEntry;
    if (entry?.id === original && entry.deliveries?.[0].status === 'delivered') return { available: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, error => failed.resolve(error.message), directory);
  const send = (app, data) => app.host.send(f.project.id, f.terminalId, { text: '复查', ...data });
  await send(first, { messageId: original, targets: [backend, docs, { seat: 'qa' }] });
  late.resolve({ status: 'consumed' });
  assert.equal(await failed.promise, '项目记录暂时无法保存送达状态。');
  await f.memory.flush();
  first.host.dispose();
  const memory = f.openMemory();
  let readable = false;
  const next = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    if (!readable && data.key === original) return { available: true, entries: [] };
    return memory.openProjectMemory(project, op, data, cwd);
  } }, assert.fail, directory);
  t.after(() => next.host.dispose());
  await assert.rejects(send(next, { resendOf: original, targets: [backend] }), /项目记录暂时读不了/);
  readable = true;
  const result = await send(next, { resendOf: original, targets: [{ runId: 'r' }, docs] });
  await next.host.refreshRoom(f.project.id, f.terminalId);
  const receipts = next.pushed.findLast(entry => entry.id === original).deliveries;
  assert.deepEqual([calls.sort(), result.deliveries.map(item => item.target), receipts.map(item => [item.status, item.resentAs])],
    [['dispatch:d', 'dispatch:d', 'dispatch:r'], [docs], [['delivered', undefined], ['failed', result.messageId], ['waiting', undefined]]]);
});

test('a saved resend of an unknown delivery keeps its link after a late refusal and restart', async t => {
  const late = Promise.withResolvers(), revised = Promise.withResolvers();
  const f = hostFixture(t, async (_pane, _call, _text, id) => id === messageId ? { status: 'unknown', late: late.promise } : { status: 'rejected' });
  bindMember(f, 'review', 'backend');
  const directory = f.history.pendingDirectory, messageId = randomUUID();
  const { host, pushed } = f.makeHost(f.memory, assert.fail, directory, [], entry => {
    if (entry.id === messageId && entry.deliveries?.[0].status === 'failed') revised.resolve();
  });
  const target = { seat: 'backend' }, waiting = { seat: 'docs' };
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true, presence: { state: 'offline' } });
  f.seats.effective.docs = { model: 'sonnet' };
  const send = payload => host.send(f.project.id, f.terminalId, { text: '原文', ...payload });
  await send({ messageId, targets: [target, waiting] });
  const resent = await send({ targets: [target], resendOf: messageId });
  assert.deepEqual(pushed.findLast(e => e.id === messageId).deliveries.map(d => d.resentAs), [resent.messageId, undefined]);
  late.resolve({ status: 'rejected' });
  await revised.promise;
  await host.withdraw(f.project.id, f.terminalId, messageId, waiting);
  host.dispose();
  const { entries } = await f.makeHost(f.openMemory()).host.entries(f.project.id, f.terminalId);
  const [item] = entries.find(entry => entry.id === messageId).deliveries;
  assert.deepEqual([item.status, item.resentAs], ['failed', resent.messageId]);
});

test('a legacy uppercase owner id and reply keep one identity through withdrawal and resend', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' })), directory = f.history.pendingDirectory;
  const id = randomUUID().toUpperCase(), lower = id.toLowerCase(), runId = 'Review', at = Date.now();
  const targets = ['backend', 'docs', 'other'].map(seat => ({ seat }));
  const entry = { id, at, roomId: f.terminalId, segmentId: 'segment', speaker: { kind: 'owner' }, targets, blocks: [{ kind: 'text', text: '旧留言' }],
    deliveries: [{ target: targets[0], runId, status: 'delivered' }, { target: targets[1], status: 'waiting' }, { target: targets[2], status: 'failed' }] };
  const old = { ...entry, id: `segment:room:reply:${id}:${runId}`, speaker: { ...backend, runId }, replyTo: { entryId: id }, blocks: [{ kind: 'text', text: '答复' }] };
  await f.memory.openProjectMemory(f.project, 'write', { entries: [roomRecord(f.terminalId, entry), roomRecord(f.terminalId, old),
    roomTargetRecord(f.terminalId, entry.segmentId, id, runId, at)] });
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({ projectId: f.project.id, images: [], entry, inFlight: null }), { mode: 0o600 });
  const { host } = f.makeHost(f.openMemory(), assert.fail, directory);
  bindMember(f, runId, 'backend');
  await host.withdraw(f.project.id, f.terminalId, lower, targets[1]);
  assert.equal(await answer(f, host, lower, runId), false);
  const resent = await host.send(f.project.id, f.terminalId, { text: '旧留言', targets: [targets[2]], resendOf: lower });
  host.dispose();
  const { entries: rows } = await f.makeHost(f.openMemory()).host.entries(f.project.id, f.terminalId);
  assert.deepEqual(rows.filter(row => row.id.toLowerCase() === lower).map(row => [row.deliveries[1].status, row.deliveries[2].resentAs]), [['withdrawn', resent.messageId]]);
});

test('earlier failures have their own latest twenty slots beside a full current segment', async t => {
  const f = hostFixture(t), target = { seat: 'docs' };
  const rows = Array.from({ length: 124 }, (_, i) => roomRecord(f.terminalId, {
    id: randomUUID(), roomId: f.terminalId, segmentId: i < 23 ? 'old' : 'segment', at: i + 1, speaker: { kind: 'owner' },
    targets: [target], blocks: [{ kind: 'text', text: '请看' }], deliveries: [{ target, status: 'failed', ...(i === 22 && { resentAs: randomUUID() }) }],
  }));
  await f.memory.openProjectMemory(f.project, 'write', { entries: rows });
  const { host } = f.makeHost(f.openMemory(), assert.fail, undefined, ['old']);
  const { conversation, entries } = await host.entries(f.project.id, f.terminalId);
  assert.ok(entries.every(entry => entry.conversation === conversation));
  assert.deepEqual(entries.filter(entry => entry.earlier).map(e => e.at), Array.from({ length: 20 }, (_, i) => i + 3));
  assert.deepEqual(entries.filter(entry => !entry.earlier).map(e => e.at), Array.from({ length: 100 }, (_, i) => i + 25));
});

test('late room receipts revise one message without resending or confirming unknown targets', async t => {
  const late = new Map(['yes', 'no', 'uncertain'].map(id => [id, Promise.withResolvers()]));
  let calls = 0;
  const f = hostFixture(t, async (_pane, call) => {
    calls++;
    return { status: 'unknown', late: late.get(call.slice('dispatch:'.length)).promise };
  });
  const targets = [...late.keys()].map(runId => ({ runId }));
  for (const { runId } of targets) f.session.calls.calls.set(runId, { dispatch: true, key: runId, seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const revised = Promise.withResolvers();
  const { host, pushed } = f.makeHost({ openProjectMemory: () => ({ available: true }) }, assert.fail, undefined, [], entry => {
    if (entry.deliveries?.[0].status === 'delivered' && entry.deliveries[1].status === 'failed') revised.resolve();
  });
  const result = await host.send(f.project.id, f.terminalId, { text: '请检查', targets });
  assert.deepEqual(result.deliveries.map(item => item.status), ['unknown', 'unknown', 'unknown']);
  late.get('yes').resolve({ status: 'consumed' });
  late.get('no').resolve({ status: 'rejected', reason: '未收到' });
  late.get('uncertain').resolve({ status: 'unknown' });
  await revised.promise;
  await host.refreshRoom(f.project.id, f.terminalId);
  const last = pushed.at(-1);
  assert.deepEqual([last.id, last.deliveries.map(item => item.status), last.deliveries[1].reason, calls], [result.messageId, ['delivered', 'failed', 'unknown'], '未收到', 3]);
  assert.equal(await host.message(f.project, f.session, { kind: 'owner-reply', id: randomUUID(), replyTo: result.messageId, at: Date.now(),
    text: '收到', from: { runId: 'no', seat: 'backend' }, to: { kind: 'owner' } }), false);
});

for (const retry of [false, true]) test(`a run awaiting startup cannot reply live or after restart (retry=${retry})`, async t => {
  const f = hostFixture(t, assert.fail, { state: 'offline' }), directory = f.history.pendingDirectory;
  const { host } = f.makeHost(f.memory, assert.fail, directory);
  const id = randomUUID(), runId = 'unconfirmed';
  const send = () => host.send(f.project.id, f.terminalId, { messageId: id, text: '复查', targets: [{ seat: 'backend' }] });
  if (retry) await send();
  f.session.calls.calls.set(runId, { dispatch: true, key: runId, seat: 'backend', sourceAgent: 'claude', startedAt: 100, unconfirmed: true });
  const waiting = Promise.withResolvers(), schedule = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 60_000) waiting.resolve(fn);
    return schedule(fn, ms, ...args);
  });
  const sending = retry ? host.refreshRoom(f.project.id, f.terminalId) : send();
  const failStart = await waiting.promise;
  const reply = app => app.message(f.project, f.session, { kind: 'owner-reply', id: randomUUID(), replyTo: id,
    from: { runId, seat: 'backend' }, to: { kind: 'owner' }, at: Date.now(), text: '收到' });
  const live = await reply(host), reopened = f.makeHost(f.openMemory(), assert.fail, directory).host;
  const afterRestart = await reply(reopened);
  reopened.dispose();
  failStart();
  await sending;
  const { entries } = await host.entries(f.project.id, f.terminalId);
  host.dispose();
  assert.deepEqual([live, afterRestart, entries.some(e => e.replyTo?.entryId === id)], [false, false, false]);
  assert.equal(entries.find(e => e.id === id).deliveries[0].status, 'failed');
});

for (const cutAt of ['before the owner write', 'during handoff', 'during queued handoff']) test(`restart after a crash ${cutAt}`, async t => {
  const inbox = [], cut = Promise.withResolvers(), id = randomUUID();
  const handoff = cutAt !== 'before the owner write', queued = cutAt === 'during queued handoff';
  const f = hostFixture(t, (_pane, _call, _text, key) => {
    inbox.push(key);
    return key === id ? new Promise(() => {}) : { status: 'delivered' };
  }, { state: 'offline' });
  const directory = f.history.pendingDirectory, file = path.join(directory, id + '.json');
  const first = f.makeHost({ async openProjectMemory(project, op, data, cwd) {
    const row = data.entries?.[0];
    if (!handoff && row?.kind === 'owner_ask') { cut.resolve(); return new Promise(() => {}); }
    const result = await f.memory.openProjectMemory(project, op, data, cwd);
    if (row?.id.startsWith('room:handoff:')) cut.resolve();
    return result;
  } }, assert.fail, directory).host;
  const send = (host, data) => host.send(f.project.id, f.terminalId, { targets: [{ seat: 'backend' }], text: '请查看', ...data });
  if (queued) await send(first, { messageId: id });
  bindMember(f, 'run-b', 'backend');
  if (queued) void first.refreshRoom(f.project.id, f.terminalId);
  else void send(first, { messageId: id });
  await cut.promise;
  first.dispose();
  await f.memory.flush();
  if (handoff) fs.truncateSync(file, 15);
  const { host } = f.makeHost(f.openMemory(), error => assert.match(error.message, /无效的待送留言/), directory);
  t.after(() => host.dispose());
  for (let i = 0; i < 2; i++) await host.refreshRoom(f.project.id, f.terminalId);
  const { entries } = await host.entries(f.project.id, f.terminalId);
  assert.deepEqual([entries.map(entry => [entry.id, entry.blocks[0].text, entry.deliveries?.[0].status]), inbox],
    [[[id, '请查看', handoff ? 'unknown' : 'failed']], handoff ? [id] : []]);
  await assert.rejects(send(host, { messageId: id }), /留言编号重复/);
  if (!handoff) assert.deepEqual(inbox, [(await send(host, { resendOf: id })).messageId]);
});

const recordsFile = f => path.join(f.cwd, '.git', 'agentrix', 'memory.db');

test('a flushed memory has let go of the records even when its time to finish ran out', async t => {
  const f = hostFixture(t);
  await f.memory.openProjectMemory(f.project, 'write', { entries: [roomRecord(f.terminalId, { id: randomUUID(), roomId: f.terminalId,
    segmentId: 'segment', at: 1, speaker: { kind: 'owner' }, targets: [], blocks: [{ kind: 'text', text: '请看' }] })] }, f.cwd);
  assert.equal(fs.existsSync(recordsFile(f) + '-wal'), true);
  await f.memory.flush(0);
  // A connection holds every reader off while it closes. One that may not wait at all reads them at once now.
  const records = new DatabaseSync(recordsFile(f), { readOnly: true, timeout: 0 });
  try { assert.ok(records.prepare('SELECT count(*) AS count FROM sqlite_schema').get().count > 0); } finally { records.close(); }
});

test('a flush whose time ran out ends with the thread of the records, and with one that does not stop after a wait', async () => {
  for (const stops of [true, false]) {
    const ended = Promise.withResolvers(), asked = Promise.withResolvers(), waits = [];
    const thread = { on() {}, ref() {}, unref() {}, postMessage() {}, terminate() { asked.resolve(); return ended.promise; } };
    const memory = createMainMemory({ userData: os.tmpdir(), startWorker: () => thread, timers: { setTimeout: run => waits.push(run), clearTimeout() {} } });
    void memory.openProjectMemory({ id: 'p', kind: 'local', path: os.tmpdir() }, 'write', {}, os.tmpdir()).catch(() => {});
    let over = false;
    const flushed = memory.flush(0).then(() => { over = true; });
    waits.shift()(); await asked.promise; await Promise.resolve();
    assert.deepEqual([over, waits.length], [false, 1]);
    if (stops) ended.resolve(); else waits.shift()();
    await flushed;
  }
});

test('mail checked while the records are locked stays queued without an error and goes out once they can be read', async t => {
  const inbox = [], messageId = randomUUID(), f = hostFixture(t, (_pane, _call, text) => { inbox.push(text); return { status: 'delivered' }; }, { state: 'offline' });
  const directory = f.history.pendingDirectory, first = f.makeHost(f.memory, assert.fail, directory).host;
  await first.send(f.project.id, f.terminalId, { messageId, targets: [{ seat: 'backend' }], text: '请复查' });
  first.dispose();
  await f.memory.flush();
  bindMember(f, 'run-b', 'backend');
  const locked = new DatabaseSync(recordsFile(f));
  locked.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
  const { host } = f.makeHost(f.openMemory(), assert.fail, directory);
  t.after(() => host.dispose());
  try {
    await host.refreshRoom(f.project.id, f.terminalId);
    assert.deepEqual([inbox, fs.readdirSync(directory)], [[], [messageId + '.json']]);
    await assert.rejects(host.withdraw(f.project.id, f.terminalId, messageId, { seat: 'backend' }), /项目记录暂时读不了/);
  } finally { locked.close(); }
  await host.refreshRoom(f.project.id, f.terminalId);
  const { entries: [entry] } = await host.entries(f.project.id, f.terminalId);
  assert.deepEqual([inbox.length, entry.deliveries[0].status, fs.readdirSync(directory)], [1, 'delivered', []]);
});

for (const damage of ['missing images', 'missing group', 'retry marked failed']) for (const handoff of [true, false]) {
  test(`damaged picture mail keeps only a proved reply (${damage}, handoff=${handoff})`, async t => {
    const cut = Promise.withResolvers(), messageId = randomUUID(), runId = randomUUID(), inbox = [];
    const f = hostFixture(t, (_pane, call) => { inbox.push(call); return new Promise(() => {}); }, { state: 'offline' });
    const directory = f.history.pendingDirectory, file = path.join(directory, messageId + '.json');
    const first = f.makeHost({ async openProjectMemory(project, op, data, cwd) {
      const proof = data.entries?.[0]?.id.startsWith('room:handoff:');
      const result = proof && !handoff ? { available: true } : await f.memory.openProjectMemory(project, op, data, cwd);
      if (proof) cut.resolve();
      return result;
    } }, assert.fail, directory).host;
    const send = () => first.send(f.project.id, f.terminalId, { messageId, targets: [{ seat: 'backend' }], text: '', images: ['data:image/png;base64,AQID'] });
    const retry = damage === 'retry marked failed';
    if (retry) await send();
    bindMember(f, runId, 'backend');
    void (retry ? first.refreshRoom(f.project.id, f.terminalId) : send()).catch(cut.reject);
    await cut.promise;
    first.dispose();
    await f.memory.flush();
    const job = JSON.parse(fs.readFileSync(file));
    if (retry) job.entry.deliveries[0].status = 'failed';
    else if (damage === 'missing group') job.groups.pop();
    else job.entry.blocks.pop();
    const bytes = Buffer.from(JSON.stringify(job, null, 2));
    fs.writeFileSync(file, bytes);
    const { host } = f.makeHost(f.openMemory(), error => assert.match(error.message, /无效的待送留言/), directory);
    t.after(() => host.dispose());
    for (let i = 0; i < 2; i++) await host.refreshRoom(f.project.id, f.terminalId);
    const { entries: [entry] } = await host.entries(f.project.id, f.terminalId);
    const [item] = entry.deliveries;
    assert.deepEqual([item.status, item.runId, await answer(f, host, messageId, runId)], ['unknown', handoff ? runId : null, handoff]);
    const archived = fs.readdirSync(directory).find(name => name.endsWith('.corrupt'));
    assert.deepEqual([entry.blocks[1]?.count, inbox, archived && fs.readFileSync(path.join(directory, archived))], [1, ['dispatch:' + runId], bytes]);
  });
}

async function interruptedBroadcast(t, seats, reserved) {
  const cut = Promise.withResolvers(), messageId = randomUUID(), inbox = [];
  const f = hostFixture(t, (_pane, call) => { inbox.push(call); return new Promise(() => {}); });
  const directory = f.history.pendingDirectory, file = path.join(directory, messageId + '.json');
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  const runs = seats.map(seat => bindMember(f, randomUUID(), seat).key);
  let remaining = seats.length;
  const first = f.makeHost({ async openProjectMemory(project, op, data, cwd) {
    const row = data.entries?.[0], proof = row?.id.startsWith('room:handoff:');
    const result = proof && row.metadata.runId === runs[reserved] ? { available: true } : await f.memory.openProjectMemory(project, op, data, cwd);
    if (proof && !--remaining) cut.resolve();
    return result;
  } }, assert.fail, directory).host;
  void first.send(f.project.id, f.terminalId, { messageId, targets: seats.map(seat => ({ seat })), text: '请复查' }).catch(cut.reject);
  await cut.promise;
  first.dispose();
  await f.memory.flush();
  const open = (memory = f.openMemory()) => {
    const { host } = f.makeHost(memory, assert.fail, directory);
    t.after(() => host.dispose());
    return host;
  };
  return { ...f, file, directory, open, inbox, messageId, runs, job: JSON.parse(fs.readFileSync(file)) };
}

for (const fault of ['empty read', 'failed write', 'unavailable proof']) test(`a damaged handoff keeps its candidate through a temporary ${fault}`, async t => {
  const f = await interruptedBroadcast(t, ['backend']);
  f.job.groups.pop();
  const bytes = JSON.stringify(f.job);
  fs.writeFileSync(f.file, bytes);
  let failing = true;
  const memory = f.openMemory(), host = f.open({ openProjectMemory(project, op, data, cwd) {
    if (failing && fault === 'empty read' && data.key === f.messageId) return { available: true, entries: [] };
    if (failing && fault === 'unavailable proof' && data.target?.messageId === f.messageId) { failing = false; return { available: false }; }
    if (failing && fault === 'failed write' && data.entries?.[0]?.metadata.roomEntry?.deliveries) return { available: false };
    return memory.openProjectMemory(project, op, data, cwd);
  } });
  const refresh = () => host.refreshRoom(f.project.id, f.terminalId);
  if (fault !== 'failed write') await refresh();
  else await assert.rejects(refresh(), /无法保存送达状态/);
  const retained = fs.existsSync(f.file) && fs.readFileSync(f.file, 'utf8') === bytes;
  failing = false;
  await refresh();
  host.dispose();
  const next = f.open();
  await next.refreshRoom(f.project.id, f.terminalId);
  const archive = fs.readdirSync(f.directory).find(name => name.endsWith('.corrupt'));
  assert.deepEqual([retained, await answer(f, next, f.messageId, f.runs[0]), f.inbox.length], [true, true, 1]);
  assert.equal(archive && fs.readFileSync(path.join(f.directory, archive), 'utf8'), bytes);
});

for (const damage of ['a reserved run copied into an unknown receipt', 'swapped handoff candidates', 'a reservation in its own receipt']) test(`recovery rejects ${damage}`, async t => {
  const swap = damage === 'swapped handoff candidates', same = damage === 'a reservation in its own receipt';
  const f = await interruptedBroadcast(t, ['backend', 'docs'], swap ? undefined : 1);
  const [a, b] = f.job.entry.deliveries;
  if (swap) {
    [a.candidateRunId, b.candidateRunId] = [b.candidateRunId, a.candidateRunId];
    f.job.groups.pop();
  } else {
    delete a.candidateRunId;
    a.runId = f.runs[same ? 0 : 1];
    if (same) {
      delete b.candidateRunId;
      b.runId = f.runs[1];
    }
  }
  const bytes = JSON.stringify(f.job);
  fs.writeFileSync(f.file, bytes);
  const next = f.open();
  await next.refreshRoom(f.project.id, f.terminalId);
  const { entries: [entry] } = await next.entries(f.project.id, f.terminalId);
  const archive = fs.readdirSync(f.directory).find(name => name.endsWith('.corrupt'));
  assert.deepEqual([entry.deliveries.map(item => item.runId), await answer(f, next, f.messageId, f.runs[1])], [[same ? f.runs[0] : null, null], false]);
  assert.equal(archive && fs.readFileSync(path.join(f.directory, archive), 'utf8'), bytes);
});

test('a first send interrupted while awaiting startup after a lead switch can be resent under a new id', async t => {
  const inbox = [], previous = ['segment'], waiting = Promise.withResolvers();
  const f = hostFixture(t, (_pane, _call, _text, id) => { inbox.push(id); return { status: 'delivered' }; });
  const directory = f.history.pendingDirectory, messageId = randomUUID(), targets = [{ seat: 'backend' }];
  Object.assign(f.session, { nativeRuntimeSessionId: 'next', agent: 'codex' });
  const call = bindMember(f, 'launching', 'backend');
  call.unconfirmed = true;
  const open = memory => f.makeHost(memory, assert.fail, directory, previous).host;
  const first = open(f.memory), schedule = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 60_000) { waiting.resolve(); return { unref() {} }; }
    return schedule(fn, ms, ...args);
  });
  const send = (app, data) => app.send(f.project.id, f.terminalId, { text: '接着看', targets, ...data });
  void send(first, { messageId });
  await waiting.promise;
  first.dispose();
  call.unconfirmed = false;
  const next = open(f.openMemory());
  t.after(() => next.dispose());
  for (let i = 0; i < 2; i++) await next.refreshRoom(f.project.id, f.terminalId);
  const entries = async () => (await next.entries(f.project.id, f.terminalId)).entries.find(item => item.id === messageId);
  assert.deepEqual([(await entries()).deliveries?.[0].status, inbox], ['failed', []]);
  const resent = await send(next, { resendOf: messageId });
  assert.deepEqual([inbox, (await entries()).deliveries[0].resentAs, resent.messageId === messageId], [[resent.messageId], resent.messageId, false]);
});

test('a closed record store cannot spool or deliver a duplicate owner message after restart', async t => {
  const received = [];
  const f = hostFixture(t, async (_pane, _call, text) => { received.push(text); return { status: 'delivered' }; });
  f.session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const messageId = randomUUID(), send = (host, text) => host.send(f.project.id, f.terminalId, { messageId, text, targets: [{ seat: 'backend' }] });
  await send(f.makeHost().host, '原文');
  await f.memory.flush();
  await assert.rejects(send(f.makeHost().host, '重复'), { message: '项目记录暂时读不了，这条留言没有发出，请稍后再试。' });
  const { entries } = await f.makeHost(f.openMemory()).host.entries(f.project.id, f.terminalId);
  assert.deepEqual([received.length, entries.find(entry => entry.id === messageId)?.blocks[0].text], [1, '原文']);
});

test('a reply quotes the exact owner ID even when a newer entry has the same suffix', async t => {
  const f = hostFixture(t);
  f.session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const id = randomUUID(), entry = { id: id.toUpperCase(), roomId: f.terminalId, segmentId: 'segment', at: 10,
    speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '原文' }] };
  await f.memory.openProjectMemory(f.project, 'write', { entries: [
    roomRecord(f.terminalId, entry), roomTargetRecord(f.terminalId, 'segment', entry.id, 'run-b', 10),
    roomRecord(f.terminalId, { ...entry, id: 'segment:room:' + id, blocks: [{ kind: 'text', text: '另一条' }] }),
  ] });
  const { host, pushed } = f.makeHost(f.openMemory());
  const reply = replyTo => host.message(f.project, f.session, { id: randomUUID(), kind: 'owner-reply', replyTo, at: 20,
    from: { runId: 'run-b', seat: 'backend' }, to: { kind: 'owner' }, text: '收到' });
  assert.deepEqual([await reply(id), await reply(entry.id)], [true, false]);
  assert.deepEqual(pushed[0].replyTo, { entryId: entry.id, excerpt: '原文' });
});

test('a rejected run cannot reply to a broadcast accepted by another run, even after restart', async t => {
  const f = hostFixture(t, async (_pane, call) => ({ status: call === 'dispatch:refused' ? 'rejected' : 'delivered' }));
  const targets = ['accepted', 'refused'].map(runId => ({ runId }));
  for (const { runId } of targets) f.session.calls.calls.set(runId, { dispatch: true, key: runId, seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const { host } = f.makeHost();
  const { messageId, deliveries } = await host.send(f.project.id, f.terminalId, { text: '请复查', targets });
  assert.deepEqual(deliveries.map(item => item.status), ['delivered', 'failed']);
  const reply = (room, runId) => room.message(f.project, f.session, { id: randomUUID(), kind: 'owner-reply', replyTo: messageId,
    from: { runId, seat: 'backend' }, to: { kind: 'owner' }, at: Date.now(), text: '收到' });
  const live = await reply(host, 'refused'), reopened = f.makeHost(f.openMemory()).host;
  assert.deepEqual([live, await reply(reopened, 'refused'), await reply(reopened, 'accepted')], [false, false, true]);
});

test('a failed revocation survives restart before the broadcast receipt exists', async t => {
  const refused = Promise.withResolvers(), pending = Promise.withResolvers(), started = Promise.withResolvers();
  const f = hostFixture(t, async (_pane, call) => {
    if (call === 'dispatch:refused') return { status: 'rejected' };
    started.resolve();
    return pending.promise;
  });
  const targets = ['refused', 'accepted'].map(runId => ({ runId })), messageId = randomUUID();
  for (const { runId } of targets) f.session.calls.calls.set(runId, { dispatch: true, key: runId, seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const directory = f.history.pendingDirectory;
  const { host } = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    if (data.entries?.[0].id.startsWith('room:revoked:')) return { available: false, spooled: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, refused.resolve, directory);
  const sending = host.send(f.project.id, f.terminalId, { text: '复查', targets, messageId });
  await Promise.all([started.promise, refused.promise]);
  host.dispose();
  const { host: reopened } = f.makeHost(f.openMemory(), assert.fail, directory);
  const reply = runId => reopened.message(f.project, f.session, { id: randomUUID(), kind: 'owner-reply', replyTo: messageId.toUpperCase(),
    from: { runId, seat: 'backend' }, to: { kind: 'owner' }, at: Date.now(), text: '收到' });
  const answers = [await reply('refused'), await reply('accepted')];
  pending.resolve({ status: 'delivered' });
  await sending;
  reopened.dispose();
  assert.deepEqual(answers, [false, true]);
});

test('a saved broadcast refusal releases its fallback marker when pending mail is withdrawn', async t => {
  const f = hostFixture(t, async () => ({ status: 'rejected' }), { state: 'offline' });
  const runId = 'busy', waiting = { seat: 'backend' };
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  f.session.calls.calls.set(runId, { key: runId, seat: 'docs', dispatch: true, sourceAgent: 'claude', startedAt: 100 });
  const directory = f.history.pendingDirectory;
  const { host } = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    if (data.entries?.[0].id.startsWith('room:revoked:')) return { available: false, spooled: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, () => {}, directory);
  const { messageId } = await host.send(f.project.id, f.terminalId, { text: '群发', targets: [{ runId }, waiting] });
  await host.withdraw(f.project.id, f.terminalId, messageId, waiting);
  host.dispose();
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('restart removes an orphaned claim and revocation only after the refusal is saved', async t => {
  const f = hostFixture(t, async () => ({ status: 'rejected' })), directory = f.history.pendingDirectory;
  const runId = 'docs', id = randomUUID(), target = { runId };
  f.session.calls.calls.set(runId, { key: runId, seat: 'backend', dispatch: true, sourceAgent: 'claude', startedAt: 100 });
  const { host } = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    const row = data.entries?.[0];
    if (row?.id.startsWith('room:revoked:') || row?.metadata?.roomEntry?.deliveries) return { available: false, spooled: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, () => {}, directory);
  await host.send(f.project.id, f.terminalId, { text: '原文', targets: [target], messageId: id });
  host.dispose();
  const file = path.join(directory, id + '.json'), { entry } = JSON.parse(fs.readFileSync(file));
  fs.rmSync(file);
  fs.writeFileSync(path.join(directory, id + '.claimed'), '[]', { mode: 0o600 });
  const next = f.makeHost(f.openMemory(), assert.fail, directory).host;
  const refresh = () => next.refreshRoom(f.project.id, f.terminalId);
  await refresh();
  assert.equal(fs.readdirSync(directory).length, 2);
  await f.memory.openProjectMemory(f.project, 'write', { entries: [roomRecord(f.terminalId, entry)] });
  await Promise.all([refresh(), refresh()]);
  assert.deepEqual(fs.readdirSync(directory), []);
  next.dispose();
});

for (const change of ['roster', 'proof', 'new conversation']) {
  test(`a switch during the ${change === 'roster' ? 'second roster read' : 'proof write'} checks the submitted conversation (${change})`, async t => {
    const received = [], previous = [], messageId = randomUUID();
    const f = hostFixture(t, async (_pane, call) => { received.push(call); return { status: 'delivered' }; });
    const online = key => f.session.calls.calls.set(key, { key, dispatch: true, seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
    online('original');
    let reads = 0;
    const { host, pushed } = f.makeHost({ async openProjectMemory(project, op, data, cwd) {
      const result = await f.memory.openProjectMemory(project, op, data, cwd);
      if (change === 'roster' ? data.runSegments && ++reads === 2 : data.entries?.[0]?.id === `room:target:${messageId}:original`) {
        if (change !== 'new conversation') previous.push('segment');
        f.session.nativeRuntimeSessionId = 'next';
        if (change === 'roster') { f.session.calls.calls.clear(); online('replacement'); }
      }
      return result;
    } }, assert.fail, undefined, previous);
    const { deliveries } = await host.send(f.project.id, f.terminalId, { text: '请复查', targets: [{ seat: 'backend' }], messageId });
    if (change === 'new conversation') {
      const proof = await f.openMemory().openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, segmentId: 'segment', target: { messageId, runId: 'original' } });
      assert.deepEqual([received, deliveries[0].status, proof.proved], [[], 'failed', false]);
    } else {
      const run = change === 'roster' ? 'replacement' : 'original';
      assert.deepEqual([received, deliveries[0].status, pushed[0].segmentId], [[`dispatch:${run}`], 'delivered', change === 'roster' ? 'next' : 'segment']);
    }
  });
}

test('unfinished owner runs outlast ended runs at the registry and SSH file limits', async t => {
  const f = hostFixture(t);
  const binding = i => ({ id: 'run-' + i, ownerMessageId: 'msg-' + i, terminalId: f.terminalId, origin: 'owner', ssh: true, ...(i && { endedAt: i }) });
  const runs = Array.from({ length: 512 }, (_, i) => binding(i));
  const store = createSshRunStore(f.history.pendingDirectory, assert.fail);
  const registry = createOwnerRunRegistry({ load: () => runs, save: store.save });
  await registry.admit('ssh', binding(512));
  const restored = createOwnerRunRegistry(store);
  assert.deepEqual([restored.ssh.size, restored.get('run-0')?.ownerMessageId, restored.get('run-1')], [512, 'msg-0', null]);
  const small = createSshRunStore(f.history.pendingDirectory, assert.fail, { maxBytes: 500 });
  await small.save(new Map(runs.map(run => [run.id, run])));
  assert.ok(small.load().some(run => run.id === 'run-0'));
});

test('a message to a member reaches its live replica and names that replica in the lead note', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }));
  f.session.calls.calls.set('copy', { dispatch: true, key: 'copy', seat: 'backend#2', sourceAgent: 'claude', startedAt: 100 });
  const { host } = f.makeHost();
  const result = await host.send(f.project.id, f.terminalId, { text: '请复查', targets: [{ seat: 'backend' }] });
  assert.deepEqual(result.deliveries.map(item => [item.runId, item.status]), [['copy', 'delivered']]);
  assert.match(host.claimNote(f.project.id, f.terminalId).text, /后端 #2：请复查/);
});

for (const retry of [false, true]) test(`a claimed delivery stays read after EBUSY leaves the queue file (retry=${retry})`, async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }), { state: 'offline' });
  const directory = f.history.pendingDirectory, messageId = randomUUID(), file = path.join(directory, messageId + '.json');
  const errors = [], rm = fs.promises.rm;
  t.mock.method(fs.promises, 'rm', async (name, options) => {
    if (name === file && !errors.length) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return rm(name, options);
  });
  const host = f.makeHost(f.memory, e => errors.push(e.code), directory).host;
  if (!retry) bindMember(f, 'run', 'backend');
  await host.send(f.project.id, f.terminalId, { messageId, text: '只提醒一次', targets: [{ seat: 'backend' }] });
  if (retry) {
    bindMember(f, 'run', 'backend');
    await host.refreshRoom(f.project.id, f.terminalId).catch(e => errors.push(e.code));
  }
  assert.deepEqual([errors, fs.existsSync(file), host.claimNote(f.project.id, f.terminalId)?.text], [['EBUSY'], true, '你不在场时的对话\n主人 对 后端：只提醒一次']);
  host.dispose();
  const { host: next, pushed } = f.makeHost(f.openMemory(), assert.fail, directory);
  t.after(() => next.dispose());
  await next.refreshRoom(f.project.id, f.terminalId);
  assert.deepEqual([next.claimNote(f.project.id, f.terminalId), pushed.length, fs.existsSync(file)], [null, 0, false]);
});

test('all online recipients keep delivered results and a restart republishes only the missing receipt', async t => {
  const received = [], errors = [];
  const f = hostFixture(t, async (_pane, call) => { received.push(call); return { status: 'delivered' }; });
  const targets = ['run-b', 'copy'].map(runId => ({ runId }));
  for (const { runId } of targets) f.session.calls.calls.set(runId, { dispatch: true, key: runId, seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const directory = f.history.pendingDirectory;
  const { host } = f.makeHost({ openProjectMemory(project, op, ...args) {
    if (args[0].entries?.[0]?.metadata?.roomEntry?.deliveries && received.length === targets.length) return { available: false };
    return f.memory.openProjectMemory(project, op, ...args);
  } }, error => errors.push(error.message), directory);
  const result = await host.send(f.project.id, f.terminalId, { text: '请复查', targets });
  host.dispose();
  assert.deepEqual(result.deliveries.map(item => item.status), ['delivered', 'delivered']);
  assert.deepEqual(errors, ['项目记录暂时无法保存送达状态。']);
  f.session.nativeRuntimeSessionId = 'next-lead';
  const { host: recovered, pushed } = f.makeHost(f.memory, assert.fail, directory, ['segment']);
  const refresh = () => recovered.refreshRoom(f.project.id, f.terminalId);
  await Promise.all([refresh(), refresh()]);
  assert.deepEqual(pushed.map(entry => [entry.segmentId, entry.deliveries]), [['segment', result.deliveries]]);
  assert.match(recovered.claimNote(f.project.id, f.terminalId).text, /请复查/);
  recovered.dispose();
  const saved = await f.openMemory().openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, key: result.messageId });
  assert.deepEqual(saved.entries[0].deliveries, result.deliveries);
  assert.deepEqual(received.sort(), ['dispatch:copy', 'dispatch:run-b']);
  assert.deepEqual(fs.readdirSync(directory), []);
});

async function noteFixture(t, { text = 'B', targets = ['review', 'docs'], failReceipt = false } = {}) {
  let received = false;
  const f = hostFixture(t, async (_pane, call) => {
    received = true;
    return { status: call === 'dispatch:review' ? 'queued' : 'delivered' };
  });
  for (const id of targets) {
    f.seats.roles.push({ id, name: id, enabled: true, presence: { state: 'offline' } });
    f.seats.effective[id] = { model: 'sonnet' };
  }
  const online = seat => f.session.calls.calls.set(seat, { dispatch: true, key: seat, seat, sourceAgent: 'claude', startedAt: 100 });
  online('review');
  const previous = [], errors = [];
  const { host, pushed } = f.makeHost({ openProjectMemory(project, op, ...args) {
    if (failReceipt && received && args[0].entries?.[0]?.metadata?.roomEntry?.deliveries) { failReceipt = false; return { available: false }; }
    return f.memory.openProjectMemory(project, op, ...args);
  } }, error => errors.push(error.message), undefined, previous);
  const result = await host.send(f.project.id, f.terminalId, { text, targets: targets.map(seat => ({ seat })) });
  return {
    errors, initial: result.deliveries.map(item => item.status),
    claim: () => host.claimNote(f.project.id, f.terminalId),
    async refresh() {
      previous.push(f.session.nativeRuntimeSessionId);
      f.session.nativeRuntimeSessionId = 'next-lead';
      if (targets.includes('docs')) online('docs');
      await host.refreshRoom(f.project.id, f.terminalId);
      return pushed.at(-1).deliveries.map(item => item.status);
    },
  };
}

for (const kind of ['text', 'picture', 'picture with busy file', 'unclaimed picture']) test(`recovering a late receipt preserves the note claim (${kind})`, async t => {
  const late = Promise.withResolvers(), persisted = Promise.withResolvers(), messageId = randomUUID(), errors = [];
  const f = hostFixture(t, () => ({ status: 'queued', late: late.promise }));
  bindMember(f, 'run-b', 'backend');
  const directory = f.history.pendingDirectory, file = path.join(directory, messageId + '.json');
  const { host } = f.makeHost({ openProjectMemory(project, op, data, cwd) {
    if (data.entries?.[0]?.metadata?.roomEntry?.deliveries?.[0].status === 'delivered') return { available: false };
    return f.memory.openProjectMemory(project, op, data, cwd);
  } }, error => errors.push(error.code ?? error.message), directory);
  const remove = fs.promises.rm;
  const busy = t.mock.method(fs.promises, 'rm', async (name, options) => {
    if (name === file && kind === 'picture with busy file') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return remove(name, options);
  });
  const content = kind === 'text' ? { text: '请看' } : { text: '', images: ['data:image/png;base64,AQID'] };
  await host.send(f.project.id, f.terminalId, { messageId, targets: [{ seat: 'backend' }], ...content });
  busy.mock.restore();
  if (kind !== 'unclaimed picture') assert.match(host.claimNote(f.project.id, f.terminalId).text, /主人 对 后端/);
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === file) persisted.resolve();
  });
  late.resolve({ status: 'consumed' });
  await persisted.promise;
  host.dispose();
  const next = f.makeHost(f.openMemory(), assert.fail, directory).host;
  t.after(() => next.dispose());
  await next.refreshRoom(f.project.id, f.terminalId);
  const { entries: [entry] } = await next.entries(f.project.id, f.terminalId);
  if (kind === 'unclaimed picture') assert.match(next.claimNote(f.project.id, f.terminalId).text, /主人 对 后端/);
  assert.deepEqual([errors.at(-1), entry.deliveries[0].status, next.claimNote(f.project.id, f.terminalId)], ['项目记录暂时无法保存送达状态。', 'delivered', null]);
});

test('retrying a queued receipt after a lead change does not repeat a claimed note', async t => {
  const f = await noteFixture(t, { text: 'A', targets: ['review'], failReceipt: true });
  assert.deepEqual([f.errors, f.initial, f.claim().text], [['项目记录暂时无法保存送达状态。'], ['queued'], '你不在场时的对话\n主人 对 review：A']);
  assert.deepEqual([await f.refresh(), f.claim()], [['queued'], null]);
});

test('a later delivery joins the unclaimed recipient line across a lead change', async t => {
  const f = await noteFixture(t);
  assert.deepEqual([f.initial, await f.refresh()], [['queued', 'waiting'], ['queued', 'delivered']]);
  assert.equal(f.claim().text, '你不在场时的对话\n主人 对 review、docs：B');
});

test('a delivery after the first claim tells the new lead only about the new recipient', async t => {
  const f = await noteFixture(t);
  assert.equal(f.claim().text, '你不在场时的对话\n主人 对 review：B');
  await f.refresh();
  assert.equal(f.claim().text, '你不在场时的对话\n主人 对 docs：B');
});

test('a pending recipient keeps the first claim across 512 other delivery notes', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }), { state: 'offline' });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  const online = seat => f.session.calls.calls.set(seat, { dispatch: true, key: seat, seat, sourceAgent: 'claude', startedAt: 100 });
  online('docs');
  const { host } = f.makeHost({ openProjectMemory: () => ({ available: true }) });
  t.after(() => host.dispose());
  const claim = () => host.claimNote(f.project.id, f.terminalId)?.text;
  await host.send(f.project.id, f.terminalId, { text: '复查', targets: [{ seat: 'docs' }, { seat: 'backend' }] });
  assert.equal(claim(), '你不在场时的对话\n主人 对 文档：复查');
  for (let i = 0; i < 512; i++) {
    await host.send(f.project.id, f.terminalId, { text: String(i), targets: [{ seat: 'docs' }] });
    assert.ok(claim());
  }
  online('backend');
  await host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(claim(), '你不在场时的对话\n主人 对 后端：复查');
});

test('a full conversation refuses a waiting notice before recording or sending and withdrawal frees one place', async t => {
  let calls = 0;
  const f = hostFixture(t, async () => { calls++; return { status: 'delivered' }; }, { state: 'offline' });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  f.session.calls.calls.set('docs', { dispatch: true, key: 'docs', seat: 'docs', sourceAgent: 'claude', startedAt: 100 });
  const { host, pushed } = f.makeHost({ openProjectMemory: () => ({ available: true }) });
  t.after(() => host.dispose());
  const target = { seat: 'backend' };
  const send = () => host.send(f.project.id, f.terminalId, { text: '检查', targets: [target, { seat: 'docs' }] });
  const first = await send();
  for (let i = 1; i < 511; i++) await send();
  const last = await Promise.allSettled([send(), send()]);
  assert.deepEqual([last.find(item => item.reason)?.reason.message, calls, pushed.length], ['待送留言已达上限，请撤回一条或等留言送达后再发。', 512, 1024]);
  await host.withdraw(f.project.id, f.terminalId, first.messageId, target);
  assert.deepEqual((await send()).deliveries.map(item => item.status), ['waiting', 'delivered']);
});

test('claimed recipients stay out of the next lead note after restart while unclaimed ones remain', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }), { state: 'offline' });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  const online = key => f.session.calls.calls.set(key, { key, dispatch: true, seat: key, sourceAgent: 'claude', startedAt: 100 });
  online('docs');
  const open = (report = assert.fail) => f.makeHost(f.openMemory(), report, f.history.pendingDirectory).host;
  const errors = [], host = open(error => errors.push(error.message));
  const send = text => host.send(f.project.id, f.terminalId, { text, targets: [{ seat: 'docs' }, { seat: 'backend' }] });
  await send('已取走');
  const rename = fs.renameSync;
  const broken = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.claimed')) throw new Error('claim failed');
    rename(from, to);
  });
  const failed = host.claimNote(f.project.id, f.terminalId);
  broken.mock.restore();
  assert.deepEqual([failed, errors], [null, ['claim failed']]);
  host.claimNote(f.project.id, f.terminalId);
  await send('已退回');
  host.claimNote(f.project.id, f.terminalId).restore();
  host.dispose();
  const next = open();
  online('backend');
  await next.refreshRoom(f.project.id, f.terminalId);
  const note = next.claimNote(f.project.id, f.terminalId).text;
  next.dispose();
  assert.match(note, /主人 对 后端：已取走/);
  assert.match(note, /主人 对 文档、后端：已退回/);
});

const claimCases = ['partial', 'crash', 'return', 'restore', 'restore-cut', 'restore-journal', 'mixed', 'mixed-cut', 'unclaimed'];
for (const mode of claimCases) test(`a partial claim cannot lose either notice after restart (${mode})`, async t => {
  const mixed = mode.startsWith('mixed'), restore = mode.startsWith('restore'), prior = restore || mode === 'partial';
  const f = hostFixture(t, async () => ({ status: 'delivered' })), directory = f.history.pendingDirectory;
  const targets = ['backend', 'docs', 'other'].map(seat => ({ seat }));
  for (const id of ['docs', 'other']) {
    f.seats.roles.push({ id, name: id, enabled: true, presence: { state: 'offline' } });
    f.seats.effective[id] = { model: 'sonnet' };
  }
  const online = key => f.session.calls.calls.set(key, { key, dispatch: true, seat: key, sourceAgent: 'claude', startedAt: 100 });
  const open = () => f.makeHost(f.openMemory(), () => {}, directory).host;
  const host = open(), claim = app => app.claimNote(f.project.id, f.terminalId)?.text;
  online('backend');
  for (const text of ['首条', '次条']) await host.send(f.project.id, f.terminalId, { text, targets: mixed && text === '首条' ? targets.slice(0, 1) : targets });
  if (prior) {
    assert.match(claim(host), /后端/);
    online('docs');
    await host.refreshRoom(f.project.id, f.terminalId);
  }
  const note = restore && host.claimNote(f.project.id, f.terminalId);
  if (mode === 'restore-journal') await Promise.resolve();
  const rename = fs.renameSync;
  let snapshot, writes = 0;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (mode === 'restore-journal' && to.endsWith('claims.pending')) throw new Error('journal unavailable');
    if (to.endsWith('.claimed') && ++writes === (mode === 'mixed' ? 1 : 2) && mode !== 'return') throw new Error('claim failed');
    rename(from, to);
    if (to.endsWith('.claimed') && writes === (mode === 'return' ? 2 : 1)) {
      snapshot = fs.readdirSync(directory).map(name => [name, fs.readFileSync(path.join(directory, name))]);
    }
  });
  if (restore) note.restore();
  else if (mode === 'return' || mode === 'mixed-cut') assert.ok(claim(host));
  else if (mode !== 'unclaimed') assert.equal(claim(host), undefined);
  if (mode === 'return') assert.ok(fs.existsSync(path.join(directory, 'claims.pending')));
  fault.mock.restore();
  host.dispose();
  if (mode.endsWith('cut') || ['crash', 'return'].includes(mode)) {
    for (const [name, bytes] of snapshot) fs.writeFileSync(path.join(directory, name), bytes, { mode: 0o600 });
  }
  const next = open();
  if (mixed || restore || mode === 'unclaimed') {
    await Promise.all([1, 2].map(() => next.refreshRoom(f.project.id, f.terminalId)));
    const early = claim(next);
    for (const text of ['首条', '次条']) assert.ok(early.includes(`主人 对 ${prior ? 'docs' : '后端'}：${text}`));
    assert.equal(claim(next), undefined);
  }
  online('docs');
  online('other');
  await next.refreshRoom(f.project.id, f.terminalId);
  const notice = claim(next);
  const who = restore ? 'other' : mode === 'crash' || mode === 'return' ? '后端、docs、other' : 'docs、other';
  for (const text of mixed ? ['次条'] : ['首条', '次条']) assert.ok(notice.includes(`主人 对 ${who}：${text}`));
  assert.deepEqual([claim(next), fs.readdirSync(directory)], [undefined, []]);
  next.dispose();
});

test('restoring a rejected claim merges recipients that arrived while the claim was in flight', async t => {
  const f = await noteFixture(t);
  const note = f.claim();
  await f.refresh();
  note.restore();
  assert.equal(f.claim().text, '你不在场时的对话\n主人 对 review、docs：B');
  note.restore();
  assert.equal(f.claim(), null);
});

for (const step of ['save', 'claim', 'restore']) test(`a preview survives only until it is taken (${step})`, async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' })), errors = [], directory = f.history.pendingDirectory;
  const open = () => f.makeHost(f.openMemory(), e => errors.push(e.message), directory).host;
  const take = () => host.claimNote(f.project.id, f.terminalId);
  let host = open();
  bindMember(f, 'run', 'backend');
  const method = step === 'save' ? 'renameSync' : 'rmSync', original = fs[method];
  t.mock.method(fs, method, (...args) => {
    const file = args[method === 'renameSync' ? 1 : 0];
    if (!errors.length && step !== 'restore' && path.dirname(file) === directory + '-notes' && file.endsWith('.json')) throw Error('busy');
    return original(...args);
  });
  const { messageId } = await host.send(f.project.id, f.terminalId, { text: '原文', targets: [{ seat: 'backend' }] });
  if (step === 'restore') take().restore();
  if (step === 'claim') assert.match(take().text, /原文/);
  host.dispose();
  host = open();
  const first = take(), repeat = take();
  host.dispose();
  assert.deepEqual([!!first, repeat, fs.existsSync(path.join(directory, messageId + '.claimed')), errors],
    [step !== 'claim', null, false, step === 'restore' ? [] : ['busy']]);
});

test('a replay fills the notice gap after a saved reply, once even if the event id changes', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' })), directory = f.history.pendingDirectory;
  const boot = memory => f.makeHost(memory, assert.fail, directory).host;
  bindMember(f, 'run', 'backend');
  let host = boot({ async openProjectMemory(...args) {
    const result = await f.memory.openProjectMemory(...args);
    if (args[2].entries?.[0]?.metadata.roomEntry?.replyTo) throw Error('interrupted');
    return result;
  } });
  const { messageId } = await host.send(f.project.id, f.terminalId, { text: '原文', targets: [{ seat: 'backend' }] });
  const take = () => host.claimNote(f.project.id, f.terminalId)?.text;
  take();
  await assert.rejects(answer(f, host, messageId, 'run'), /interrupted/);
  host.dispose();
  for (const expected of ['你不在场时的对话\n后端 对 主人：收到', undefined]) {
    host = boot(f.openMemory());
    assert.deepEqual([await answer(f, host, messageId, 'run'), take(), take()], [false, expected, undefined]);
    host.dispose();
  }
});

for (const late of [false, true]) test(`an omitted broadcast counts once on a later delivery (late receipt=${late})`, async t => {
  const receipt = Promise.withResolvers(), delivered = Promise.withResolvers();
  const f = hostFixture(t, async (_pane, call) => late && call === 'dispatch:docs' ? { status: 'unknown', late: receipt.promise } : { status: 'delivered' });
  const directory = f.history.pendingDirectory;
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true, presence: { state: 'offline' } });
  f.seats.effective.docs = { model: 'sonnet' };
  bindMember(f, 'run', 'backend');
  if (late) bindMember(f, 'docs', 'docs');
  const seen = entry => { if (entry.id === id && entry.deliveries?.every(item => item.status === 'delivered')) delivered.resolve(); };
  const id = randomUUID(), { host } = f.makeHost(f.memory, assert.fail, directory, [], seen);
  const send = (seats, messageId = randomUUID()) => host.send(f.project.id, f.terminalId, { messageId, text: '请看', targets: seats.map(seat => ({ seat })) });
  for (let i = 0; i < 8; i++) await send(['backend']);
  const { deliveries } = await send(['backend', 'docs'], id);
  assert.deepEqual(deliveries.map(item => item.status), ['delivered', late ? 'unknown' : 'waiting']);
  let next = host;
  if (late) receipt.resolve({ status: 'delivered' });
  else {
    host.dispose();
    await f.memory.flush();
    next = f.makeHost(f.openMemory(), assert.fail, directory, [], seen).host;
    bindMember(f, 'docs', 'docs');
    await endOtherRun(f, next);
  }
  t.after(() => next.dispose());
  await delivered.promise;
  const lines = next.claimNote(f.project.id, f.terminalId).text.split('\n');
  assert.deepEqual([lines.length, lines.at(-1), next.claimNote(f.project.id, f.terminalId)], [10, '另有 1 条，请查项目记录。', null]);
});

test('eight partially delivered previews keep the omitted count across restart', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' })), directory = f.history.pendingDirectory;
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true, presence: { state: 'offline' } });
  f.seats.effective.docs = { model: 'sonnet' };
  bindMember(f, 'run', 'backend');
  const { host } = f.makeHost(f.memory, assert.fail, directory);
  for (let i = 0; i < 10; i++) await host.send(f.project.id, f.terminalId, { text: '原文' + i, targets: [{ seat: 'backend' }, { seat: 'docs' }].slice(0, i < 8 ? 2 : 1) });
  host.dispose();
  const next = f.makeHost(f.openMemory(), assert.fail, directory).host;
  const lines = next.claimNote(f.project.id, f.terminalId).text.split('\n');
  assert.deepEqual([lines.length, lines.at(-1), next.claimNote(f.project.id, f.terminalId)], [10, '另有 2 条，请查项目记录。', null]);
  next.dispose();
});

test('unclaimed deliveries, later recipients and replies survive two restarts and a returned note', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }), { state: 'offline' });
  f.seats.roles.push({ id: 'docs', name: '文档', enabled: true });
  f.seats.effective.docs = { model: 'sonnet' };
  const open = () => f.makeHost(f.openMemory(), assert.fail, f.history.pendingDirectory).host;
  let host = open();
  const claim = () => host.claimNote(f.project.id, f.terminalId);
  const send = (text, seats) => host.send(f.project.id, f.terminalId, { text, targets: seats.map(seat => ({ seat })) });
  bindMember(f, 'docs', 'docs');
  const first = await send('首条', ['docs', 'backend']);
  claim();
  await answer(f, host, first.messageId, 'docs');
  await send('直发', ['docs']);
  bindMember(f, 'backend', 'backend');
  await host.refreshRoom(f.project.id, f.terminalId);
  for (let i = 0; i < 3; i++) {
    host.dispose();
    host = open();
    await host.refreshRoom(f.project.id, f.terminalId);
    if (!i) { const note = claim(); note.restore(); note.restore(); }
  }
  const lines = claim().text.split('\n').slice(1).sort();
  assert.deepEqual(lines, ['主人 对 后端：首条', '主人 对 文档：直发', '文档 对 主人：收到'].sort());
  host.dispose();
  host = open();
  await host.refreshRoom(f.project.id, f.terminalId);
  assert.equal(claim(), null);
  host.dispose();
});

for (const same of [true, false]) test(`a late reply stays with its original conversation (same=${same})`, async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' })), previous = [];
  const { host, pushed } = f.makeHost(f.memory, assert.fail, f.history.pendingDirectory, previous);
  bindMember(f, 'run', 'backend');
  const { messageId } = await host.send(f.project.id, f.terminalId, { text: '旧留言', targets: [{ seat: 'backend' }] });
  const claim = () => host.claimNote(f.project.id, f.terminalId);
  claim();
  if (same) previous.push('segment');
  previous.push('new');
  f.session.nativeRuntimeSessionId = 'next-lead';
  assert.equal(await answer(f, host, messageId, 'run'), true);
  const rows = await f.memory.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, segmentId: 'segment' });
  assert.deepEqual([rows.rows.filter(r => r.entry.replyTo).length, pushed.some(e => e.replyTo), !!claim()], [1, same, same]);
  host.dispose();
});

test('a late role reply and an old claim cannot replace the next conversation’s notes on the same terminal', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }));
  const writing = Promise.withResolvers(), release = Promise.withResolvers();
  const { project, terminalId, session } = f;
  session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  let holdReply = false;
  const { host } = f.makeHost({ async openProjectMemory(project, op, ...args) {
    if (holdReply && op === 'write') {
      holdReply = false;
      writing.resolve();
      await release.promise;
    }
    return f.memory.openProjectMemory(project, op, ...args);
  } });
  const send = text => host.send(project.id, terminalId, { text, targets: [{ seat: 'backend' }] });
  const claim = () => host.claimNote(project.id, terminalId);
  const { messageId } = await send('旧留言');
  const old = claim();
  holdReply = true;
  const reply = host.message(project, session, { id: randomUUID(), kind: 'owner-reply', at: Date.now(), replyTo: messageId,
    text: '旧答复', from: { runId: 'run-b', seat: 'backend' }, to: { kind: 'owner' } });
  await writing.promise;
  session.nativeRuntimeSessionId = 'new-conversation';
  await send('新留言');
  release.resolve();
  assert.equal(await reply, true);
  old.restore();
  assert.equal(claim()?.text, '你不在场时的对话\n主人 对 后端：新留言');
});

test('retrying a receipt after terminal reuse updates only the original conversation', async t => {
  const writing = Promise.withResolvers(), receipt = Promise.withResolvers(), errors = [];
  let delivered = false;
  const f = hostFixture(t, async () => { delivered = true; return { status: 'delivered' }; });
  f.session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  const { host, pushed } = f.makeHost({ openProjectMemory(project, op, ...args) {
    if (args[0].entries?.[0]?.metadata?.roomEntry?.deliveries && delivered) {
      delivered = false;
      writing.resolve();
      return receipt.promise;
    }
    return f.memory.openProjectMemory(project, op, ...args);
  } }, error => errors.push(error.message));
  const sending = host.send(f.project.id, f.terminalId, { text: '旧对话的留言', targets: [{ seat: 'backend' }] });
  await writing.promise;
  host.forgetTerminal(f.terminalId);
  f.session.nativeRuntimeSessionId = 'reopened';
  receipt.resolve({ available: false });
  const result = await sending;
  assert.deepEqual(errors, ['项目记录暂时无法保存送达状态。']);
  await host.refreshRoom(f.project.id, f.terminalId);
  const saved = await f.memory.openProjectMemory(f.project, 'room-records', { terminalId: f.terminalId, segmentId: 'segment' });
  assert.equal(saved.rows.find(row => row.entry.id === result.messageId).entry.deliveries[0].status, 'delivered');
  assert.deepEqual(pushed.map(entry => [entry.segmentId, entry.deliveries]), [['segment', undefined]]);
  assert.equal(host.claimNote(f.project.id, f.terminalId), null);
});

test('a receipt write failure keeps the rejected and waiting results and delivers only the waiting message once', async t => {
  const received = [], errors = [];
  const f = hostFixture(t, async (_pane, _call, _text, id) => { received.push(id); return { status: 'delivered' }; }, { state: 'offline' });
  let writes = 0;
  const { host, pushed } = f.makeHost({ openProjectMemory(project, op, ...args) {
    if (op === 'write' && ++writes === 2) return { available: false };
    return f.memory.openProjectMemory(project, op, ...args);
  } }, error => errors.push(error.message));
  const targets = [{ seat: 'retired' }, { seat: 'backend' }];
  const result = await host.send(f.project.id, f.terminalId, { text: '请复查', targets });
  assert.deepEqual(result.deliveries.map(item => [item.target, item.status]), [[targets[0], 'failed'], [targets[1], 'waiting']]);
  assert.deepEqual(errors, ['项目记录暂时无法保存送达状态。']);
  const refresh = () => host.refreshRoom(f.project.id, f.terminalId);
  await refresh();
  assert.deepEqual(pushed.at(-1).deliveries, result.deliveries);
  f.session.calls.calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', startedAt: 100 });
  await Promise.all([refresh(), refresh()]);
  assert.deepEqual(received, [result.messageId]);
  assert.deepEqual(pushed.at(-1).deliveries.map(item => item.status), ['failed', 'delivered']);
});

test('a late startup failure stays in the old segment when the same terminal id reopens', async t => {
  const f = hostFixture(t, assert.fail), starting = Promise.withResolvers();
  const calls = f.session.calls.calls;
  calls.set('run-b', { dispatch: true, key: 'run-b', seat: 'backend', sourceAgent: 'claude', startedAt: 100, unconfirmed: true });
  t.mock.method(calls, 'get', key => { starting.resolve(); return Map.prototype.get.call(calls, key); });
  const { host, pushed } = f.makeHost();
  const sending = host.send(f.project.id, f.terminalId, { text: '请复查', targets: [{ seat: 'backend' }] });
  await starting.promise;
  host.forgetTerminal(f.terminalId);
  f.session.nativeRuntimeSessionId = 'reopened';
  const result = await sending;
  assert.equal(result.deliveries[0].reason, '角色未能确认启动。');
  assert.deepEqual(pushed.map(entry => [entry.segmentId, entry.deliveries]), [['segment', undefined]]);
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
  const { entries } = await f.makeHost(f.openMemory()).host.entries(f.project.id, f.terminalId);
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
  const { entries: freshEntries } = await reopened.entries(f.project.id, f.terminalId);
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
  const { entries } = await reopened.entries(f.project.id, f.terminalId);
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

test('explicitly closing an SSH pane clears ssh-runs.json while app quit preserves it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-ssh-forget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const closed = new Set();
  const projects = { 'proj-ssh': { id: 'proj-ssh', kind: 'ssh', path: '/remote', primaryTerminalClosed: false } };
  const store = createSshRunStore(dir, assert.fail);
  await store.save(new Map([
    ['run-split', { id: 'run-split', projectId: 'proj-ssh', terminalId: 'split-1', segmentId: 's1', origin: 'owner', ownerMessageId: 'm1', ssh: true }],
    ['run-primary', { id: 'run-primary', projectId: 'proj-ssh', terminalId: 'proj-ssh', segmentId: 's0', origin: 'owner', ownerMessageId: 'm0', ssh: true }],
    ['run-other', { id: 'run-other', projectId: 'proj-ssh', terminalId: 'split-2', segmentId: 's2', origin: 'owner', ownerMessageId: 'm2', ssh: true }],
  ]));
  const history = {
    pendingDirectory: dir,
    context(projectId, terminalId) {
      if (closed.has(terminalId) || !projects[projectId]) throw new Error('项目或窗格已关闭。');
      return { project: projects[projectId], terminalId, segmentId: 's', segmentIds: ['s'], cwd: '/remote', session: null, lead: null };
    },
  };
  const host = createRoomHost({ history, memory: { openProjectMemory: async () => ({ available: true }) }, routing: () => ({ seatsInfo: () => ({ roles: [] }) }),
    send() {}, report: assert.fail });
  t.after(() => host.dispose());

  // 1. Explicit secondary pane close: forgetTerminal followed synchronously by pane removal persists ssh-runs.json.
  const closingSplit = host.forgetTerminal('split-1');
  closed.add('split-1');
  await closingSplit;
  assert.deepEqual(store.load().map(r => r.id), ['run-primary', 'run-other']);

  // 2. Explicit primary pane close: primaryTerminalClosed=true persists ssh-runs.json.
  const closingPrimary = host.forgetTerminal('proj-ssh');
  projects['proj-ssh'].primaryTerminalClosed = true;
  await closingPrimary;
  assert.deepEqual(store.load().map(r => r.id), ['run-other']);

  // 3. Forgetting a still-open pane preserves ssh-runs.json and keeps the binding in memory.
  await host.forgetTerminal('split-2');
  assert.deepEqual(store.load().map(r => r.id), ['run-other']);

  // 4. App quit (dispose before forgetTerminal): preserves remaining open pane in ssh-runs.json across restart.
  host.dispose();
  await host.forgetTerminal('split-2');
  assert.deepEqual(store.load().map(r => r.id), ['run-other']);
  const reopened = createRoomHost({ history, memory: { openProjectMemory: async () => ({ available: true }) },
    routing: () => ({ seatsInfo: () => ({ roles: [] }) }), send() {}, report: assert.fail });
  t.after(() => reopened.dispose());
  assert.equal(reopened.isOwnerRun('run-split', { terminalId: 'split-1' }), false);
  assert.equal(reopened.isOwnerRun('run-primary', { terminalId: 'proj-ssh' }), false);
  assert.equal(reopened.isOwnerRun('run-other', { terminalId: 'split-2' }), true);
});

test('mentioning only a role without the lead keeps a pending lead decision while clearing role decisions or withLead', async t => {
  const { registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
  const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
  const f = hostFixture(t, async () => ({ status: 'delivered' }));
  const { host } = f.makeHost();
  const sessions = new Map([[f.terminalId, f.session]]), decisions = ownerDecisionsOf(sessions);
  const noop = () => {};
  registerApplicationIpc({
    createIpcAdapter: () => ({ handle: noop, listen: noop }), ipcMain: {}, devUrl: '', t: x => x, report: assert.fail,
    registerRoutingIpc: noop, routing: {}, dialog: {}, store: { projects: [f.project], findTerminal: () => ({ project: f.project, record: f.project }), settings: {} },
    registerAgentsIpc: noop, agents: {}, shell: {}, sessions, findProject: () => f.project, dashboard: {}, interventions: {},
    registerSshIpc: noop, getSSHInfo: noop, sshAuth: {}, startTerminal: noop, startupErrors: new Map(), broadcast: noop,
    registerUpdatesIpc: noop, updateManager: {}, updateStoreSettings: noop, allowEditorClose: noop, liveTerminalCount: noop,
    registerFilesIpc: noop, remoteFor: noop, fileOperations: {}, clipboardWrites: {}, clipboard: {}, previewResources: {}, affectsEditor: noop,
    send: noop, registerGitIpc: noop, projectGit: {}, setBranch: noop, registerVoiceIpc: noop, voiceManager: {},
    registerEditorIpc: noop, registerNativeIpc: noop, registerClipboardIpc: noop, registerWindowIpc: noop, requestQuit: noop,
    registerWorkspaceIpc: noop, registerImageIpc: noop, registerTerminalIpc: noop, registerUnavailableNative: noop, fs, roomHost: host,
  });

  // Lead asks owner to decide; owner sends to @backend only (without lead) -> lead decision stays.
  decisions.observe(f.project, f.terminalId, { key: 'lead:1', at: 10, text: '@主人 请决定方案', speaker: { kind: 'agent', role: 'lead' } });
  await host.send(f.project.id, f.terminalId, { text: '顺便查一下日志', targets: [{ seat: 'backend' }] });
  assert.equal(decisions.get(f.terminalId)?.id, 'lead:1');

  // Owner sends with withLead: true -> lead decision clears.
  await host.send(f.project.id, f.terminalId, { text: '用方案 A', targets: [{ seat: 'backend' }], withLead: true });
  assert.equal(decisions.get(f.terminalId), null);

  // Role asks owner to decide; owner sends to @backend only -> role decision clears.
  decisions.observe(f.project, f.terminalId, { key: 'role:1', at: 20, text: '@主人 确认接口', speaker: { kind: 'agent', role: 'role', seatId: 'backend' } });
  await host.send(f.project.id, f.terminalId, { text: '按新接口做', targets: [{ seat: 'backend' }] });
  assert.equal(decisions.get(f.terminalId), null);
});

test('legacy ssh-runs without projectId are kept unless the pane is identified and closed, and dispose awaits save', async t => {
  const { WorkspaceStore } = require('../electron/state.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-ssh-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const ws = new WorkspaceStore(path.join(root, 'workspace.json'), { report: () => {} });
  const projId = randomUUID();
  ws.projects.push({ id: projId, name: 'remote', kind: 'ssh', path: '/remote', ssh: { host: 'fixture' }, primaryTerminalClosed: false, terminals: [] });
  ws.save();
  const splitId = ws.addTerminal(projId);
  const split2Id = ws.addTerminal(projId);

  const history = createRoomHistory({ userData: root, memory: { openProjectMemory: async () => ({ available: true }) },
    findTerminal: id => ws.findTerminal(id), getSession: () => null, report: assert.fail });
  const dir = history.pendingDirectory;
  const store = createSshRunStore(dir, assert.fail);
  const mkRun = (id, terminalId, extra = {}) => ({ id, terminalId, segmentId: 's1', origin: 'owner', ownerMessageId: 'm-' + id, ssh: true, ...extra });
  await store.save(new Map([
    ['legacy-split', mkRun('legacy-split', splitId)],
    ['with-proj-split', mkRun('with-proj-split', splitId, { projectId: projId })],
    ['legacy-evicted', mkRun('legacy-evicted', split2Id)],
    ['unknown-legacy', mkRun('unknown-legacy', randomUUID())],
  ]));

  const boot = hist => createRoomHost({ history: hist, memory: { openProjectMemory: async () => ({ available: true }) },
    routing: () => ({ seatsInfo: () => ({ roles: [] }) }), send() {}, report: assert.fail });

  // 1. Direct forgetTerminal on unopened legacy split pane & unknown-ownership legacy run keeps both in ssh-runs.json.
  const host1 = boot(history);
  await host1.forgetTerminal(splitId);
  await host1.forgetTerminal(store.load().find(r => r.id === 'unknown-legacy').terminalId);
  assert.deepEqual(store.load().map(r => r.id).sort(), ['legacy-evicted', 'legacy-split', 'unknown-legacy', 'with-proj-split']);

  // 2. removeTerminal write failure rolls back store.terminals -> both legacy and modern runs stay in ssh-runs.json and memory.
  const failSave = t.mock.method(ws, 'save', () => { throw new Error('ENOSPC'); });
  const closingRollback = host1.forgetTerminal(splitId);
  assert.throws(() => ws.removeTerminal(splitId), /ENOSPC/);
  await closingRollback;
  failSave.mock.restore();
  assert.deepEqual(store.load().map(r => r.id).sort(), ['legacy-evicted', 'legacy-split', 'unknown-legacy', 'with-proj-split']);
  assert.equal(host1.isOwnerRun('legacy-split', { terminalId: splitId }), true);
  await host1.dispose();

  // 3. Stub history without projectIdOf: unopened legacy split and paneProjects > 256 eviction both preserve ssh-runs.json,
  // including direct forgetTerminal and forgetTerminal-before-dispose on an open pane.
  const openStub = {
    pendingDirectory: dir,
    context(projectId, terminalId) {
      if (projectId !== projId || ![projId, splitId, split2Id].includes(terminalId) && !terminalId.startsWith('extra-')) {
        throw new Error('项目或窗格已关闭。');
      }
      return { project: { id: projId, kind: 'ssh', primaryTerminalClosed: false }, terminalId, segmentId: 's', segmentIds: ['s'], cwd: '/remote', session: null, lead: null };
    },
  };
  const host2 = boot(openStub);
  // Populate paneProjects for split2Id, then evict it with 260 other panes.
  await host2.entries(projId, split2Id);
  for (let i = 0; i < 260; i++) await host2.entries(projId, `extra-${i}`);
  await host2.forgetTerminal(split2Id);
  const pOpen = host2.forgetTerminal(splitId);
  await host2.dispose();
  await pOpen;
  assert.deepEqual(store.load().map(r => r.id).sort(), ['legacy-evicted', 'legacy-split', 'unknown-legacy', 'with-proj-split']);

  // 4. Confirmed close followed immediately by dispose() (forgetTerminal -> removeTerminal -> dispose) awaits ssh-runs.json write.
  const host3 = boot(history);
  const renameOrig = fs.promises.rename;
  const renameStarted = Promise.withResolvers(), allowRename = Promise.withResolvers();
  let blockedRename = false;
  const renameMock = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (!blockedRename && path.basename(to) === 'ssh-runs.json') {
      blockedRename = true;
      renameStarted.resolve();
      await allowRename.promise;
    }
    return renameOrig(from, to);
  });
  const closing = host3.forgetTerminal(splitId);
  ws.removeTerminal(splitId);
  const disposing = host3.dispose();
  await renameStarted.promise;
  let disposeDone = false, forgetDone = false;
  void disposing.then(() => { disposeDone = true; });
  void closing.then(() => { forgetDone = true; });
  await Promise.resolve();
  assert.deepEqual([disposeDone, forgetDone], [false, false], 'neither dispose() nor forgetTerminal() resolves before ssh-runs.json save finishes');
  allowRename.resolve();
  await Promise.all([disposing, closing]);
  renameMock.mock.restore();
  assert.deepEqual(store.load().map(r => r.id).sort(), ['legacy-evicted', 'unknown-legacy']);
});

test('ended run re-read failure after segment switch keeps lead notice and does not duplicate or re-notify claimed notes', async t => {
  for (const claimed of [true, false]) {
    const f = hostFixture(t, async () => ({ status: 'delivered' }));
    f.seats.roles[1].access = 'all';
    const previous = [];
    let failHandback = false, runId = null;
    localLauncher(t, f, (id, _brief, emit) => {
      runId = id;
      bindMember(f, id, 'backend');
      emit({ type: 'dispatch.started', id });
    });
    const rawMemory = f.memory;
    const { host } = f.makeHost({
      async openProjectMemory(project, op, data, cwd) {
        if (op === 'room-handback') {
          if (failHandback) return { available: false };
          return { available: true, run: { answer_text: '最终结论', needs_decision_json: JSON.stringify([{ question: '请决定' }]) }, files: 1, checks: [] };
        }
        return rawMemory.openProjectMemory(project, op, data, cwd);
      },
    }, assert.fail, f.history.pendingDirectory, previous);
    t.after(() => host.dispose());

    await host.send(f.project.id, f.terminalId, { text: '请修改', targets: [{ seat: 'backend' }] });
    host.claimNote(f.project.id, f.terminalId); // clear send/start note
    const call = { ...f.session.calls.calls.get(runId), finishedAt: Date.now() + 10, done: true };
    f.session.calls.calls.set(runId, call);

    // 1. Run finishes in segment 1 -> needsLeadNotice is true, lead note has '最终结论'.
    await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId, needsDecision: true });
    assert.equal(host.needsLeadNotice(runId), true);
    if (claimed) {
      assert.match(host.claimNote(f.project.id, f.terminalId)?.text ?? '', /最终结论/);
      assert.equal(host.claimNote(f.project.id, f.terminalId), null);
    }

    // 2. Switch to segment 2 within the same conversation; room-handback fails -> state and notice stay intact.
    previous.push('segment');
    f.session.nativeRuntimeSessionId = 'segment-2';
    failHandback = true;
    const failed = await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId, needsDecision: true });
    assert.deepEqual(failed, { available: false });
    assert.equal(host.needsLeadNotice(runId), true, `needsLeadNotice stays true during failure (claimed=${claimed})`);
    if (claimed) assert.equal(host.claimNote(f.project.id, f.terminalId), null);

    // 3. room-handback recovers and observe retries in segment 2 -> still noticed once; claimed stays null.
    failHandback = false;
    const retried = await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId, needsDecision: true });
    assert.equal(retried, undefined);
    assert.equal(host.needsLeadNotice(runId), true);
    if (claimed) {
      assert.equal(host.claimNote(f.project.id, f.terminalId), null, 'claimed end notice must not repeat');
    } else {
      const note = host.claimNote(f.project.id, f.terminalId)?.text ?? '';
      assert.equal(note.split('最终结论').length - 1, 1, 'unclaimed end notice appears exactly once');
      assert.equal(host.claimNote(f.project.id, f.terminalId), null);
    }
  }
});

test('R4: end notice is not repeated after feed.message fails on segment switch or concurrent observe', async t => {
  for (const mode of ['segment-switch', 'concurrent']) {
    const f = hostFixture(t, async () => ({ status: 'delivered' }));
    f.seats.roles[1].definition = { access: 'all' };
    const previous = [], errors = [];
    let runId = null, failOwnerReplyWrite = true;
    localLauncher(t, f, (id, _brief, emit) => {
      runId = id;
      bindMember(f, id, 'backend');
      emit({ type: 'dispatch.started', id });
    });
    const rawMemory = f.memory;
    const { host } = f.makeHost({
      async openProjectMemory(project, op, data, cwd) {
        if (op === 'room-handback') {
          return { available: true, run: { answer_text: '任务已完成' }, files: 0, checks: [] };
        }
        if (op === 'write' && failOwnerReplyWrite && data.entries?.some(e => e.metadata?.roomEntry?.replyTo)) {
          failOwnerReplyWrite = false;
          throw new Error('FEED_MSG_FAIL');
        }
        return rawMemory.openProjectMemory(project, op, data, cwd);
      },
    }, err => errors.push(err.message), f.history.pendingDirectory, previous);
    t.after(() => host.dispose());

    await host.send(f.project.id, f.terminalId, { text: '请修改', targets: [{ seat: 'backend' }] });
    host.claimNote(f.project.id, f.terminalId);
    const call = { ...f.session.calls.calls.get(runId), finishedAt: Date.now() + 10, done: true };
    f.session.calls.calls.set(runId, call);

    if (mode === 'segment-switch') {
      await assert.rejects(host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId }), /FEED_MSG_FAIL/);
      assert.match(host.claimNote(f.project.id, f.terminalId)?.text ?? '', /后端 对 总指挥：任务已完成/);
      assert.equal(host.claimNote(f.project.id, f.terminalId), null);
      previous.push('segment');
      f.session.nativeRuntimeSessionId = 'segment-2';
      await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
      const after = host.claimNote(f.project.id, f.terminalId)?.text ?? '';
      assert.equal(after.includes('后端 对 总指挥：任务已完成'), false, 'R4 segment-switch: claimed lead end notice must not repeat');
    } else {
      const p1 = host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
      previous.push('segment');
      f.session.nativeRuntimeSessionId = 'segment-2';
      const p2 = host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
      await assert.rejects(p1, /FEED_MSG_FAIL/);
      await p2;
      const note = host.claimNote(f.project.id, f.terminalId)?.text ?? '';
      assert.equal(note.split('后端 对 总指挥：任务已完成').length - 1, 1, 'R4 concurrent: lead end notice appears once');
      assert.equal(host.claimNote(f.project.id, f.terminalId), null);
    }
  }
});

test('R8: empty summary on first finish still notifies once when summary appears after segment switch', async t => {
  const f = hostFixture(t, async () => ({ status: 'delivered' }));
  f.seats.roles[1].definition = { access: 'all' };
  const previous = [];
  let runId = null, summary = '';
  localLauncher(t, f, (id, _brief, emit) => {
    runId = id;
    bindMember(f, id, 'backend');
    emit({ type: 'dispatch.started', id });
  });
  const rawMemory = f.memory;
  const { host } = f.makeHost({
    async openProjectMemory(project, op, data, cwd) {
      if (op === 'room-handback') {
        return { available: true, run: { answer_text: summary }, files: 1, checks: [] };
      }
      return rawMemory.openProjectMemory(project, op, data, cwd);
    },
  }, assert.fail, f.history.pendingDirectory, previous);
  t.after(() => host.dispose());

  await host.send(f.project.id, f.terminalId, { text: '请修改', targets: [{ seat: 'backend' }] });
  host.claimNote(f.project.id, f.terminalId);
  const call = { ...f.session.calls.calls.get(runId), finishedAt: Date.now() + 10, done: true };
  f.session.calls.calls.set(runId, call);

  // 1. First end read returns available:true with empty summary -> no notice yet.
  await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
  assert.equal(host.claimNote(f.project.id, f.terminalId), null);
  assert.equal(host.needsLeadNotice(runId), true);

  // 2. Summary becomes available after switching segment -> lead end notice fires once!
  summary = '迟到的最终结论';
  previous.push('segment');
  f.session.nativeRuntimeSessionId = 'segment-2';
  await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
  assert.match(host.claimNote(f.project.id, f.terminalId)?.text ?? '', /后端 对 总指挥：迟到的最终结论/);
  assert.equal(host.claimNote(f.project.id, f.terminalId), null);

  // 3. Another segment switch must not repeat the notice.
  previous.push('segment-2');
  f.session.nativeRuntimeSessionId = 'segment-3';
  await host.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
  assert.equal(host.claimNote(f.project.id, f.terminalId), null);

  // 4. After restart, replaying an already-ended run must not re-notify the lead.
  host.dispose();
  const { host: reopened } = f.makeHost(f.openMemory(), assert.fail, f.history.pendingDirectory, previous);
  t.after(() => reopened.dispose());
  await reopened.observe(f.project, f.session, call, { type: 'dispatch-end', id: runId });
  assert.equal(reopened.claimNote(f.project.id, f.terminalId), null);
});

test('S5: serializeSshRuns prioritizes running records over smaller ended records under byte cap', async t => {
  const f = hostFixture(t);
  const dir = f.history.pendingDirectory;
  const store = createSshRunStore(dir, assert.fail, { maxBytes: 1024 });

  // 1. Large running record (oversized title > 1024 B) + small ended record -> running record is preserved!
  const runningLarge = { id: 'running-large', terminalId: f.terminalId, origin: 'owner', ownerMessageId: 'msg-r',
    title: 'x'.repeat(1100), ssh: true };
  const endedSmall = { id: 'ended-small', terminalId: f.terminalId, origin: 'owner', ownerMessageId: 'msg-e',
    endedAt: 100, ssh: true };
  await store.save(new Map([[endedSmall.id, endedSmall], [runningLarge.id, runningLarge]]));
  const loaded1 = store.load();
  assert.ok(loaded1.some(r => r.id === 'running-large'), 'running-large must be preserved under 1024 B cap');

  // 2. Irreducible running record overflow -> smaller ended record must never crowd out or replace running records.
  const tight = createSshRunStore(dir, assert.fail, { maxBytes: 420 });
  const r1 = { id: 'run-1', terminalId: f.terminalId, origin: 'owner', ownerMessageId: 'm1-' + 'a'.repeat(120), ssh: true };
  const r2 = { id: 'run-2', terminalId: f.terminalId, origin: 'owner', ownerMessageId: 'm2-' + 'b'.repeat(120), ssh: true };
  const eSmall = { id: 'ended-tiny', terminalId: f.terminalId, origin: 'owner', ownerMessageId: 'me', endedAt: 50, ssh: true };
  await tight.save(new Map([[eSmall.id, eSmall], [r1.id, r1], [r2.id, r2]]));
  const loaded2 = tight.load();
  assert.equal(loaded2.some(r => r.id === 'ended-tiny'), false, 'ended record must not be saved when a running record had to be dropped');
  assert.ok(loaded2.some(r => r.id === 'run-2'), 'newest running record must be retained');
});

test('room:members loads dispatch.cjs only when a run actually needs receipt inspection on a live team board', async t => {
  const f = hostFixture(t);
  const fakeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'room-lazy-dispatch-')));
  const fakeDispatch = path.join(fakeDir, 'dispatch.cjs');
  fs.writeFileSync(fakeDispatch, [
    'module.exports = {',
    '  detachedRuns() { return { ok: true }; },',
    '  async readDetachedRun(_store, id) { return { started: { session: "reconciled-" + id } }; },',
    '};',
  ].join('\n'));
  t.after(() => {
    delete require.cache[fakeDispatch];
    fs.rmSync(fakeDir, { recursive: true, force: true });
  });

  const host = createRoomHost({
    history: { context: () => ({ project: f.project, cwd: f.cwd, terminalId: f.terminalId, segmentId: 'segment', segmentIds: ['segment'], session: f.session, lead }) },
    memory: f.memory,
    routing: () => ({ seatsInfo: () => f.seats }),
    integrationDir: fakeDir,
    send() {},
    report: assert.fail,
  });
  t.after(() => host.dispose());

  // 1. Empty roster: dispatch.cjs must not be loaded.
  await host.members(f.project.id, f.terminalId);
  assert.equal(Boolean(require.cache[fakeDispatch]), false, 'empty roster should not require dispatch.cjs');

  // 2. Ended run with known sessionId: dispatch.cjs must not be loaded.
  f.session.calls.calls.set('done-run', { dispatch: true, key: 'done-run', seat: 'backend', sourceAgent: 'claude',
    cwd: f.cwd, title: 'done', startedAt: 1, finishedAt: 2, done: true, sessionId: 'sess-1' });
  await host.members(f.project.id, f.terminalId);
  assert.equal(Boolean(require.cache[fakeDispatch]), false, 'ended run with session should not require dispatch.cjs');

  // 3. Active run without a team board (.git/agentrix/board absent -> no_team): dispatch.cjs still not loaded.
  f.session.calls.calls.set('live-run', { dispatch: true, key: 'live-run', seat: 'backend', sourceAgent: 'claude',
    cwd: f.cwd, title: 'live', startedAt: 3, done: false });
  await host.members(f.project.id, f.terminalId);
  assert.equal(Boolean(require.cache[fakeDispatch]), false, 'active run with no_team should not require dispatch.cjs');

  // 4. Once the team board exists, dispatch.cjs is loaded on demand and reconciles the run.
  fs.mkdirSync(path.join(f.cwd, '.git', 'agentrix', 'board'), { recursive: true });
  const members = await host.members(f.project.id, f.terminalId);
  assert.equal(Boolean(require.cache[fakeDispatch]), true, 'active run with live team board loads dispatch.cjs');
  assert.equal(members.find(m => m.seat === 'backend').running[0].runId, 'live-run');
});

