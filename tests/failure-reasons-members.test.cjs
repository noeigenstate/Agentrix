'use strict';
// A message to a member is delivered when it can be, is never lost in silence, and otherwise says what happened and what to do next.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomSend, submitRemote } = require('../electron/app/room-send.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { releasesStart } = require('../electron/features/resources/role-starts.cjs');
const dispatch = require('../integration/dispatch.cjs');

const RAW = /[a-z]+_[a-z]+|收件箱|工作者|子代理/;
const ended = (message = '角色已结束。') => Object.assign(new Error(message), { runEnded: true });
const picture = bytes => 'data:image/png;base64,' + 'A'.repeat(Math.ceil(bytes / 3) * 4);
const MB = 1024 * 1024;

// A room of one member at work, whose launches and inbox writes are counted.
function room(overrides = {}, project = { id: 'p' }) {
  const run = { id: 'run-a', seat: 'dev', agent: 'claude', state: 'running', session: 'talk', startedAt: 1 };
  const state = { project, terminalId: 't', segmentId: 's', conductor: true, leadSeat: 'lead', runs: [run],
    roles: [{ id: 'lead', agent: 'codex' }, { id: 'dev', name: '开发', agent: 'claude', access: 'read' }] };
  const launched = [], written = [], revoked = [];
  const api = createRoomSend({ scope: () => structuredClone(state), record: () => true, revoke: (_room, _id, runId) => { revoked.push(runId); },
    async intervene(_pane, callId) { written.push(callId); return { status: 'delivered' }; },
    async launch(_room, _role, request) { launched.push(request); return { runId: 'run-b' }; }, ...overrides });
  const send = (extra = {}) => api.send('p', 't', { text: '看一下', targets: [{ seat: 'dev' }], ...extra }).then(({ deliveries: [item] }) => item);
  return { run, state, launched, written, revoked, api, send };
}

test('a member that ends while the message is on its way is resumed with it once', async () => {
  let tries = 0;
  const f = room({ async intervene() { tries++; f.state.runs[0].state = 'done'; throw ended(); } });
  const item = await f.send();
  assert.deepEqual([item.status, item.runId, tries, f.launched.map(({ previous }) => previous.session)], ['resumed', 'run-b', 1, ['talk']]);
  assert.deepEqual(f.revoked, ['run-a'], 'the ended run may not answer for it');
});

test('a server that refused the message unread for an ended member has it resumed, an answer that may follow a write does not', async () => {
  for (const [receipt, status] of [[{ status: 'rejected', reason: '角色正在结束。', runEnded: true }, 'resumed'], [{ status: 'rejected', reason: '角色结束前未收到消息，请再发一次。' }, 'failed']]) {
    const f = room({ async intervene() { f.state.runs[0].state = 'done'; return receipt; } });
    const item = await f.send();
    assert.deepEqual([item.status, f.launched.length], [status, status === 'resumed' ? 1 : 0]);
  }
});

test('a member still closing is waited for, and one that never ends is not started a second time', async () => {
  for (const over of [true, false]) {
    const waited = [], f = room({ async intervene() { throw ended('角色正在结束，请稍后再发。'); }, awaitEnd: async (_room, run) => { waited.push(run.id); return over; } });
    const item = await f.send();
    assert.deepEqual([waited, item.status, f.launched.length], [['run-a'], over ? 'resumed' : 'failed', over ? 1 : 0]);
    if (!over) assert.equal(item.reason, '角色正在结束，请稍后再发。');
  }
});

test('the message is resumed once only: the run that goes on with the conversation meanwhile ending too gives it back with the reason', async () => {
  const f = room({ async intervene(_pane, callId) { f.written.push(callId); f.state.runs[0].state = 'done'; throw ended(); },
    async launch() { f.launched.push(1); return { busyRun: { id: 'run-c', seat: 'dev', agent: 'claude', state: 'running', session: 'talk' } }; } });
  const item = await f.send();
  assert.deepEqual([item.status, item.reason, f.written, f.launched.length], ['failed', '角色已结束。', ['dispatch:run-a', 'dispatch:run-c'], 1]);
});

test('two messages to a member that ended start one run: the second joins it', async () => {
  const f = room({ async intervene(_pane, callId) {
    if (callId === 'dispatch:run-a') { f.state.runs[0].state = 'done'; throw ended(); }
    f.written.push(callId); return { status: 'delivered' };
  }, async launch() { f.launched.push(1); f.state.runs.push({ ...f.run, id: 'run-b', state: 'running', startedAt: 2 }); return { runId: 'run-b' }; } });
  const items = await Promise.all([f.send(), f.send()]);
  assert.deepEqual([items.map(item => item.runId), f.launched.length, f.written], [['run-b', 'run-b'], 1, ['dispatch:run-b']]);
});

// The run a message was for ends under it, with another run of the seat at work.
function endsBeside(other, overrides) {
  const f = room({ async intervene(_pane, callId) { f.written.push(callId); f.state.runs[0].state = 'done'; throw ended(); }, ...overrides });
  f.state.runs.push({ ...f.run, session: 'other talk', startedAt: 2, ...other });
  return f;
}

test('a plain @ whose member ended goes on in that member’s conversation, never to another copy or run of the seat', async () => {
  for (const other of [{ id: 'copy', seat: 'dev#2' }, { id: 'later', seat: 'dev', startedAt: 0 }]) {
    const f = endsBeside(other), item = await f.send();
    assert.deepEqual([item.status, item.runId, f.written, f.launched.map(({ previous }) => previous.id)], ['resumed', 'run-b', ['dispatch:run-a'], ['run-a']]);
    const busy = endsBeside(other, { launch: async () => ({ busyRun: f.state.runs[1] }) }), back = await busy.send();
    assert.deepEqual([back.status, back.runId, busy.written], ['failed', 'run-a', ['dispatch:run-a']]);
    assert.match(back.reason, /另一项任务/);
  }
});

test('a conversation that cannot go on gives the message back: no fresh run takes it', async () => {
  const f = endsBeside({ id: 'copy', seat: 'dev#2' }, { async launch(_room, _role, { previous }) { f.launched.push(previous?.id); return { resumeUnavailable: true }; } });
  const lost = await f.send();
  assert.deepEqual([lost.status, lost.reason, f.launched], ['failed', '上一段对话已无法继续，请重新 @ 该角色。', ['run-a']]);
  const unknown = endsBeside({ id: 'copy', seat: 'dev#2' });
  unknown.state.runs[0].session = null;
  assert.deepEqual([(await unknown.send()).status, unknown.launched], ['failed', []]);
});

test('a message kept for a member that ended waits for that run’s conversation, also after the app started again', async t => {
  const pendingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'member-kept-'));
  t.after(() => fs.rmSync(pendingDirectory, { recursive: true, force: true }));
  const role = { presence: { state: 'offline', reason: 'ssh' } }, told = [], shared = { pendingDirectory, scheduleTimer: () => ({ unref() {} }) };
  const before = endsBeside({ id: 'copy', seat: 'dev#2' }, shared);
  Object.assign(before.state.roles[1], role);
  assert.equal((await before.send()).status, 'waiting');
  before.api.dispose();
  const after = room({ ...shared, completeTargets: (_room, _entry, deliveries) => { told.push(...deliveries); } });
  t.after(() => after.api.dispose());
  after.state.runs = before.state.runs;
  Object.assign(after.state.roles[1], role);
  await after.api.refreshRoom('p', 't');
  delete after.state.roles[1].presence;
  await after.api.refreshRoom('p', 't');
  assert.deepEqual([after.launched.map(({ previous }) => previous.id), after.written, told.at(-1).status], [['run-a'], [], 'resumed']);
});

test('the run that goes on with an ended one’s conversation is read-only where that one was, and is asked for no more than it had', async () => {
  for (const readOnly of [true, false]) {
    const f = endsBeside({ id: 'copy', seat: 'dev#2' });
    f.state.roles[1].access = 'all';
    f.state.runs[0].readOnly = readOnly;
    await f.send();
    assert.deepEqual(f.launched.map(request => [request.readOnly, request.sameAccess]), [[readOnly, true]]);
  }
});

test('a raw English failure never reaches the owner', async () => {
  const f = room({ async intervene() { throw new Error('EBUSY: resource busy'); } });
  assert.equal((await f.send()).reason, '角色未能收到消息。');
});

test('pictures over a member’s limit go as files its message names, and one that cannot be saved says so in the owner’s words', async () => {
  const inbox = [], saved = [];
  const f = room({ async intervene(_pane, _call, text, _id, images) { inbox.push({ text, images }); return { status: 'delivered' }; },
    async saveFile(_room, run, name, data) { saved.push([run.id, data.length]); return `/files/${name}`; } });
  assert.equal((await f.send({ images: [picture(1.7 * MB)] })).status, 'delivered');
  assert.deepEqual([inbox[0].images, saved], [[], [['run-a', Math.ceil(1.7 * MB / 3) * 3]]]);
  assert.match(inbox[0].text, /第 1 张图片：\/files\/owner-[\da-f-]{36}-picture-1\.png/);
  f.state.runs = [];
  assert.equal((await f.send({ images: Array(3).fill(picture(3.5 * MB)) })).status, 'started');
  assert.equal(f.launched[0].images.length, 3, 'a start gets them all and sorts them itself');
  const full = room({ async saveFile() { throw new Error('ENOSPC: no space left'); } }), item = await full.send({ images: [picture(1.7 * MB)] });
  assert.deepEqual([item.status, item.reason, full.written, full.revoked], ['failed', '角色未能收到消息。', [], ['run-a']]);
});

test('a role stopped while it waited for the computer says so, and one that never started keeps its own words', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  for (const held of [true, false]) {
    const call = { key: 'run', dispatch: true, seat: 'dev', sourceAgent: 'claude', startedAt: 1, unconfirmed: true,
      ...(held && { waitingFor: { kind: 'resources' } }) };
    const asked = Promise.withResolvers(), calls = new Map([['run', call]]), get = calls.get.bind(calls);
    calls.get = key => { asked.resolve(); return get(key); };
    const session = { terminalId: 't', agent: 'codex', calls: { calls } }, project = { id: 'p', kind: 'local', path: 'repo' };
    const host = createRoomHost({ history: { context: () => ({ project, cwd: 'repo', terminalId: 't', segmentId: 's', segmentIds: ['s'], session, lead: { kind: 'agent', role: 'lead' } }) },
      memory: { openProjectMemory: async () => ({ available: true, runs: [], entries: [] }) }, report: assert.fail, send() {}, intervene: assert.fail,
      routing: () => ({ seatsInfo: () => ({ lead: 'lead', conductor: true, effective: { dev: { model: 'sonnet' } },
        roles: [{ id: 'lead', enabled: true }, { id: 'dev', name: '开发', enabled: true }] }) }) });
    const sending = host.send('p', 't', { text: '看一下', targets: [{ seat: 'dev' }] });
    await asked.promise;
    Object.assign(call, { done: true, waitingFor: undefined });
    await host.observe(project, session, call, { type: 'dispatch-end', id: 'run' });
    assert.match((await sending).deliveries[0].reason, held ? /等电脑空出资源.*再发一次/ : /^角色未能确认启动。$/);
    host.dispose();
  }
});

// A real inbox, record and event intake for one local member; `open` is the app started again over the same record.
async function local(t, { pushControl, receipt = async () => null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'member-reasons-'))), cwd = path.join(root, 'repo'), userData = path.join(root, 'profile');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const team = projectTeam(cwd, true), runId = randomUUID(), project = { id: 'project', kind: 'local', path: cwd }, opened = [];
  team.register({ title: '修复', role: '执行', agent: 'codex', model: 'gpt-test', cwd, allow: [] }, runId);
  const inbox = new RunInbox(team, runId);
  await inbox.open();
  t.after(async () => {
    for (const app of opened) await app.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // `gone`: the run is over and nothing tells of it but its files.
  function open({ gone = false } = {}) {
    const memory = createMainMemory({ userData }), pushed = [], findTerminal = id => id === 'pane' ? { project } : null;
    const session = { terminalId: 'pane', sessionId: 'lead', sessionKey: 'key', agent: 'claude', nativeRuntimeSessionId: 'segment', cliProviderId: 'thread' };
    const calls = session.calls = new AgentCalls({ local: false }), sessions = new Map([['pane', session]]);
    // What is still at work once the app is closed finds its folder gone.
    const report = error => { if (!closed) assert.fail(error); }, deps = { sessions, store: { findTerminal }, callsOf: () => calls, report };
    const intake = createDispatchIntake(deps);
    const interventions = createInterventions({ resolve: intake.resolveIntervention, facts: createRunFacts({ memory, projectOf: () => project }),
      pushControl: (...args) => pushControl?.(app, ...args) });
    const host = deps.roomHost = createRoomHost({ memory, report, intervene: interventions.interveneRoom, readReceipt: receipt,
      history: { pendingDirectory: path.join(userData, 'room-pending'), context: () => ({ project, cwd, terminalId: 'pane', segmentId: 'segment', segmentIds: ['segment'],
        session, lead: { kind: 'agent', role: 'lead' } }) },
      routing: () => ({ seatsInfo: () => ({ lead: 'lead', conductor: true, effective: { dev: { model: 'gpt-test' } },
        roles: [{ id: 'lead', enabled: true }, { id: 'dev', name: '开发', enabled: true }] }) }),
      send: (_channel, packet) => pushed.push(...packet.entries) });
    const event = fields => intake.acceptDispatchEvent(session, project, { projectId: 'pane', sessionKey: 'key', id: runId, ...fields });
    const routing = { model: 'gpt-test', effort: 'high', fast: false }, named = { agent: 'codex', role: '执行', title: '修复', cwd, seat: 'dev' };
    if (!gone) event({ type: 'dispatch-declared', helperPid: process.pid, ...named, worktree: cwd, requested: routing, source: 'dispatch', at: 1 });
    if (!gone) event({ type: 'dispatch-start', ...named, brief: '/b', out: '/o', ...routing, sessionId: 'talk', startedAt: 2 });
    let closed;
    const app = { host, memory, pushed, interventions, refuse: (messageId, reason) => event({ type: 'dispatch-receipt', messageId, status: 'rejected', reason }),
      // The end main makes for a run whose helper is gone; `signed` is the one the helper itself sent.
      lose: () => { team.release(runId); event({ type: 'dispatch-end', reason: 'killed', detail: '角色进程已意外退出。', exitCode: null, ...routing, endedAt: 3,
        outputTokens: null, activeMs: null }); return host.refreshRoom('project', 'pane'); },
      signed: () => host.observe(project, session, Object.assign(calls.byId('dispatch:' + runId), { done: true, finishedAt: 3 }), { version: 1, type: 'dispatch-end', id: runId, reason: 'exit' }),
      told: id => pushed.findLast(entry => entry.id === id)?.deliveries?.[0],
      close: () => closed ??= (async () => { calls.dispose(); await host.dispose(); await memory.flush(); intake.disposeDispatchInbox(); })() };
    opened.push(app);
    return app;
  }
  return { runId, project, team, inbox, open, send: app => app.host.send('project', 'pane', { text: '看一下', targets: [{ seat: 'dev' }] }) };
}
// The room is told once the record has it; the event itself returns at once.
async function until(read) {
  const { waitFor } = await import('../scripts/wait.mjs');
  return waitFor(read, 'the room is told', 10_000);
}

for (const restarted of [false, true]) test(`a refusal after 已排队 reaches the room with its reason (app started again: ${restarted})`, async t => {
  const f = await local(t);
  let app = f.open();
  const { messageId, deliveries: [item] } = await f.send(app), [control] = await f.inbox.take();
  assert.equal(item.status, 'queued');
  if (restarted) { await app.close(); app = f.open(); }
  app.refuse(randomUUID(), 'worker_ended_before_read');
  app.refuse(control.id, 'worker_ended_without_resume');
  await until(() => app.told(messageId)?.status === 'failed');
  const told = app.told(messageId);
  assert.deepEqual([told.runId, told.reason], [f.runId, '角色结束前未收到消息，请再发一次。']);
  const stored = await app.memory.openProjectMemory(f.project, 'room-records', { terminalId: 'pane', key: messageId, owner: true });
  assert.equal(stored.entries[0].deliveries[0].status, 'failed', 'and the record keeps it');
  const count = app.pushed.length;
  app.refuse(control.id, 'worker_ended_without_resume');
  await app.host.members('project', 'pane');
  assert.equal(app.pushed.length, count, 'told again, nothing changes');
});

test('a refusal that overtakes the outcome of its own send is not lost', async () => {
  let id;
  const f = room({ async intervene(_pane, _call, _text, messageId) {
    id = messageId;
    await f.api.refuseDelivery('p', 't', messageId, 'run-a', '角色结束前未收到消息，请再发一次。');
    return { status: 'queued' };
  }, latest: () => ({ id, targets: [{ seat: 'dev' }], speaker: { kind: 'owner' } }) });
  const item = await f.send();
  assert.deepEqual([item.status, item.reason], ['failed', '角色结束前未收到消息，请再发一次。']);
});

test('what is in the inbox stays 已排队 when the member’s helper is slow or its wake fails; a stop stays unconfirmed', async t => {
  let push = () => ({ status: 'unknown' });
  const f = await local(t, { pushControl: () => push() }), app = f.open();
  assert.equal((await f.send(app)).deliveries[0].status, 'queued');
  push = () => { throw new Error('control_unavailable'); };
  assert.equal((await f.send(app)).deliveries[0].status, 'queued');
  assert.equal((await f.inbox.take()).length, 2);
  assert.equal((await app.interventions.stopAgent('pane', 'dispatch:' + f.runId)).status, 'unknown');
  push = () => ({ status: 'rejected', reason: 'worker_ended_before_read' });
  assert.deepEqual((await f.send(app)).deliveries.map(({ status, reason }) => [status, reason]), [['failed', '角色结束前未收到消息，请再发一次。']]);
});

test('a closed or full inbox and a control character each say their own reason, without inside words', async t => {
  const f = await local(t), app = f.open(), say = text => app.interventions.interveneRoom('pane', 'dispatch:' + f.runId, text, randomUUID());
  await assert.rejects(say('\x1b[2J'), error => /控制字符/.test(error.message) && !RAW.test(error.message));
  await assert.rejects(say('x'.repeat(4001)), /1 至 4000/);
  const size = fs.statSync(f.inbox.file).size;
  fs.truncateSync(f.inbox.file, 4 * MB);
  await assert.rejects(say('满了'), error => /已满/.test(error.message) && !RAW.test(error.message) && !error.runEnded);
  fs.truncateSync(f.inbox.file, size);
  await f.inbox.close();
  await assert.rejects(say('晚了'), error => error.runEnded === true && /已结束/.test(error.message) && !RAW.test(error.message));
});

// The room's own channel to a server, as remote-connection.cjs tells of a request: written, then answered or lost.
function server(answer) {
  const listeners = { before: new Set(), written: new Set() }, on = name => fn => { listeners[name].add(fn); return { dispose: () => listeners[name].delete(fn) }; };
  return { closed: false, connected: true, onBeforeRequestWrite: on('before'), onRequestWritten: on('written'),
    async request(op, data, options) {
      const write = () => { for (const fn of listeners.written) fn(op, data); };
      return answer({ op, data, options, write });
    } };
}
async function overSsh(answer, { images } = {}) {
  const remote = answer === null ? { closed: true } : server(answer), runId = randomUUID(), callId = 'dispatch:' + runId;
  const call = { key: runId, dispatch: true, title: '修复', cwd: '/repo', sourceAgent: 'codex' }, project = { id: 'p', kind: 'ssh', path: '/repo' };
  const session = { terminalId: 't', sessionId: 'lead', remoteConnection: remote, calls: { byId: id => id === callId ? call : null } };
  const intake = createDispatchIntake({ sessions: new Map([['t', session]]), store: { findTerminal: () => ({ project }) } });
  const interventions = createInterventions({ resolve: intake.resolveIntervention, interveneRemote: intake.interveneRemoteRun });
  const f = room({ intervene: interventions.interveneRoom, current: () => true, uploadRemoteImages: (_room, list) => intake.uploadRemoteImages('t', list) }, project);
  f.api = createRoomSend({ record: () => true, launch: assert.fail, intervene: interventions.interveneRoom, uploadRemoteImages: (_room, list) => intake.uploadRemoteImages('t', list),
    scope: () => ({ ...f.state, session, runs: [{ id: runId, seat: 'dev', agent: 'codex', state: 'running' }] }), checkTarget: value => ({ ...value, session }) });
  return (await f.api.send('p', 't', { text: '看一下', targets: [{ seat: 'dev' }], ...(images && { images }) })).deliveries[0];
}
const lost = () => Object.assign(new Error('Connection reset by peer'), { code: 'ssh_disconnected' });
const outdated = () => Object.assign(new Error('不支持的远程请求。'), { remoteError: true, code: 'ssh_worker_outdated' });
const OUTDATED = '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。', OFFLINE = 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。';

test('over SSH a lost connection, an old server and a server that does not answer each say so', async () => {
  const gone = [await overSsh(null), await overSsh(() => { throw lost(); })];
  assert.deepEqual(gone.map(({ status, reason }) => [status, reason]), [['failed', OFFLINE], ['failed', OFFLINE]]);
  const old = await overSsh(({ write }) => { write(); throw outdated(); });
  assert.deepEqual([old.status, old.reason], ['failed', OUTDATED], 'the server refused it unread: never 送达状态未知');
  for (const [answer, words] of [[({ write }) => { write(); throw lost(); }, /SSH 连接已断开.*再决定是否重发/],
    [({ write }) => { write(); return { status: 'unknown', reason: 'timeout' }; }, /没有及时回应.*再决定是否重发/],
    [({ write, options }) => { write(); throw new Error(options.timeoutMessage); }, /没有及时回应.*再决定是否重发/]]) {
    const item = await overSsh(answer);
    assert.equal(item.status, 'unknown');
    assert.match(item.reason, words);
    assert.doesNotMatch(item.reason, RAW);
  }
});

test('a picture for an old server names the server’s age, and a broken upload stays a broken upload', async () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]).toString('base64');
  assert.equal((await overSsh(() => { throw outdated(); }, { images: [png] })).reason, OUTDATED);
  assert.equal((await overSsh(() => { throw lost(); }, { images: [png] })).reason, '图片上传中断，消息未发出，请重连后再试。');
});

test('a server’s own refusal is never an unknown delivery', async () => {
  const channel = server(({ write }) => { write(); throw Object.assign(new Error('已取消。'), { remoteError: true }); });
  const check = () => ({ session: { remoteConnection: channel } }), data = { runId: 'r', messageId: 'm' };
  assert.deepEqual(await submitRemote(check, 'dispatch-intervene', 'r', 'm', () => channel.request('dispatch-intervene', data, {}), () => {}), { status: 'rejected', reason: '已取消。' });
});

const UNREAD = '角色结束前未收到消息，请再发一次。', UNSURE = /^角色意外结束，不能确定.*再决定是否重发。$/;
for (const restarted of [false, true]) test(`a helper that is gone settles what it left queued by what its inbox proves (app started again: ${restarted})`, async t => {
  const f = await local(t);
  let app = f.open(), lost;
  const read = await f.send(app);
  await f.inbox.take();
  const unread = await f.send(app);
  assert.deepEqual([read, unread].map(({ deliveries: [item] }) => item.status), ['queued', 'queued']);
  if (restarted) {
    await app.close();
    f.team.release(f.runId);
    app = f.open({ gone: true });
    await app.host.refreshRoom('project', 'pane');
  } else lost = app.lose();
  await until(() => app.told(read.messageId)?.status === 'unknown' && app.told(unread.messageId)?.status === 'failed');
  assert.match(app.told(read.messageId).reason, UNSURE);
  assert.equal(app.told(unread.messageId).reason, UNREAD);
  const count = app.pushed.length;
  await lost;
  await app.host.refreshRoom('project', 'pane');
  assert.equal(app.pushed.filter(entry => entry.deliveries).length, app.pushed.slice(0, count).filter(entry => entry.deliveries).length, 'said once');
});

test('a run still at work after a restart keeps its message queued', async t => {
  const f = await local(t, { receipt: async () => ({ started: {} }) });
  let app = f.open();
  await f.send(app);
  await app.close();
  app = f.open({ gone: true });
  await app.host.refreshRoom('project', 'pane');
  assert.deepEqual(app.pushed.filter(entry => entry.deliveries), []);
});

test('a helper that ended its run itself has refused what it did not read, so nothing becomes uncertain', async t => {
  const f = await local(t), app = f.open(), { messageId } = await f.send(app);
  await f.inbox.take();
  await app.signed();
  await app.host.refreshRoom('project', 'pane');
  assert.equal(app.told(messageId).status, 'queued');
});

test('a late delivered word wins over the end of the run, before and after it', async t => {
  for (const first of ['word', 'end']) {
    const late = Promise.withResolvers();
    const f = await local(t, { pushControl: (_app, runId, control) => ({ status: 'unknown',
      late: late.promise.then(() => ({ runId, messageId: control.messageId, status: 'consumed' })) }) }), app = f.open();
    const { messageId } = await f.send(app), told = status => until(() => app.told(messageId)?.status === status);
    await f.inbox.take();
    if (first === 'end') { void app.lose(); await told('unknown'); }
    late.resolve();
    await told('delivered');
    if (first === 'word') await app.lose();
    await app.host.refreshRoom('project', 'pane');
    assert.equal(app.told(messageId).status, 'delivered');
  }
});

test('a start held for the computer is settled as started with its reason, and is never mail to send again', async () => {
  const reason = '电脑内存不足，角色会在有空闲后自动启动，不用重发。', told = [];
  const f = room({ async launch() { f.launched.push(1); return { runId: 'run-b', status: 'waiting', reason }; },
    completeTargets: (_room, _entry, deliveries) => { told.push(...deliveries); } });
  f.state.runs = [];
  const item = await f.send();
  assert.deepEqual(item, { target: { seat: 'dev' }, runId: 'run-b', status: 'started', reason });
  assert.deepEqual([told, f.api.hasWaitingMail('t')], [[item], false]);
  await f.api.refreshRoom('p', 't');
  assert.equal(f.launched.length, 1);
});

test('a start the server may have made before SSH dropped is uncertain, not failed', async () => {
  const reason = 'SSH 连接已断开，无法确认角色是否已启动。请重新连接后查看，再决定是否重发。';
  const f = room({ launch: async () => ({ status: 'unknown', reason }) });
  f.state.runs = [];
  assert.deepEqual(await f.send(), { target: { seat: 'dev' }, runId: null, status: 'unknown', reason });
});

// A real start of a member, held for memory: the helper is a stand-in that only keeps the run's receipt. `open` is the app started (again).
async function heldStart(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'member-held-'))), cwd = path.join(root, 'repo'), userData = path.join(root, 'profile');
  const runtime = path.join(userData, 'runtime-a'), bootstrapFile = path.join(runtime, 'pane.json'), sessionKey = randomUUID(), project = { id: 'project', kind: 'local', path: cwd };
  fs.mkdirSync(cwd);
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  initMemoryTestGit(cwd);
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath: cwd, sessionKey, pipeName: 'fixture' }), { mode: 0o600 });
  const helper = {}, opened = [];
  t.mock.method(dispatch, 'startDetached', async (argv, { store, roleArtifacts, beforeLaunch, onEvent }) => {
    const id = randomUUID();
    t.after(() => fs.rmSync(roleArtifacts.folder, { recursive: true, force: true }));
    store.create({ id, argv, cwd, createdAt: Date.now() });
    Object.assign(helper, { id, update: changes => store.update(id, changes) });
    await beforeLaunch(id, {});
    onEvent({ id, type: 'dispatch.waiting', kind: 'resources', reason: 'memory' });
    return new Promise(() => {});
  });
  t.after(async () => {
    for (const app of opened) await app.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  function open() {
    const memory = createMainMemory({ userData }), pushed = [], calls = new Map();
    const session = { terminalId: 'pane', projectId: 'project', sessionKey, bootstrapFile, agent: 'claude', nativeRuntimeSessionId: 'segment', calls: { calls } };
    const host = createRoomHost({ memory, report: assert.fail, integrationDir: path.resolve(__dirname, '../integration'), intervene: assert.fail,
      history: { pendingDirectory: path.join(userData, 'room-pending'), context: () => ({ project, cwd, terminalId: 'pane', segmentId: 'segment', segmentIds: ['segment'],
        session, lead: { kind: 'agent', role: 'lead' } }) },
      readReceipt: async (_cwd, id) => dispatch.detachedRuns(cwd).readNow(id),
      routing: () => ({ seatsInfo: () => ({ lead: 'lead', conductor: true, effective: { dev: { model: 'sonnet' } },
        roles: [{ id: 'lead', enabled: true }, { id: 'dev', name: '开发', enabled: true }] }) }),
      send: (_channel, packet) => pushed.push(...packet.entries) });
    let closed;
    const app = { host, refresh: () => host.refreshRoom('project', 'pane'), told: id => pushed.findLast(entry => entry.id === id)?.deliveries?.[0],
      send: extra => host.send('project', 'pane', { text: '看一下', targets: [{ seat: 'dev' }], ...extra }),
      // The end of the run as main's own list of calls has it.
      end(failure) {
        const call = { key: helper.id, dispatch: true, seat: 'dev', title: 't', sourceAgent: 'claude', cwd, startedAt: 1, finishedAt: 2, done: true, unconfirmed: true, failure };
        calls.set(helper.id, call);
        return host.observe(project, session, call, { version: 1, type: 'dispatch-end', id: helper.id, ...failure });
      },
      close: () => closed ??= (async () => { await host.dispose(); await memory.flush(); })() };
    opened.push(app);
    return app;
  }
  return { helper, open, begin: () => releasesStart(async () => {})({ runId: helper.id }) };
}
const over = { settled: true, exitCode: 1, waiting: null };

for (const [name, went, expected] of [['Agentrix closed before there was room', async () => {}, ['failed', /Kapelo 已关闭.*没有启动.*再发一次/]],
  ['main had let it go', f => f.begin(), ['unknown', /无法确认.*再决定是否重发/]],
  ['it had begun', async f => { await f.begin(); await f.helper.update({ confirmedAt: 5 }); }, ['started', /内存不足/]]]) {
  test(`a held start found over after a restart is told by what is certain: ${name}`, async t => {
    const f = await heldStart(t);
    let app = f.open();
    const { messageId, deliveries: [item] } = await app.send();
    assert.equal(item.status, 'started');
    await app.refresh();
    assert.equal(app.told(messageId).status, 'started', 'while it is held all stays');
    await went(f);
    await app.close();
    app = f.open();
    await app.refresh();
    assert.equal(app.told(messageId), undefined, 'its helper still waits for Agentrix');
    await f.helper.update(over);
    await app.host.dispose();
    app = f.open();
    await app.refresh();
    const [status, words] = expected, told = app.told(messageId) ?? item;
    assert.equal(told.status, status);
    assert.match(told.reason, words);
    if (status !== 'failed') return;
    const again = await app.send({ resendOf: messageId });
    assert.notEqual(again.messageId, messageId, 'it goes out again');
    assert.equal(again.deliveries[0].status, 'started');
  });
}

test('a held start stopped while Agentrix runs says at once that it got no message', async t => {
  const f = await heldStart(t), app = f.open(), { messageId } = await app.send();
  await app.end({ reason: 'killed', exitCode: 1, stoppedBy: 'owner' });
  await until(() => app.told(messageId)?.status === 'failed');
  assert.equal(app.told(messageId).reason, '角色在等电脑空出资源时被停下，没有收到消息，请再发一次。');
});
