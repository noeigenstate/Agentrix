const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const dispatch = require('../integration/dispatch.cjs');

// Several copies of one role at work (dev, dev#2): what is done to one leaves the others alone.
const roles = [{ id: 'lead', name: '总指挥', agent: 'codex' }, { id: 'dev', name: '开发', agent: 'claude', access: 'read' }];
const run = (id, seat, extra) => ({ id, seat, title: `task ${id}`, state: 'running', startedAt: 1, agent: 'claude', cwd: '/p', session: `s-${id}`, ...extra });
const turns = async () => { for (let turn = 0; turn < 200; turn++) await null; };
function open(runs, { role = {}, ...overrides } = {}) {
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [roles[0], { ...roles[1], ...role }], leadSeat: 'lead', runs, conductor: true, provesTarget: () => true };
  const log = { inbox: [], launched: [], stopped: [], recorded: [] };
  const api = createRoomSend({ scope: () => ({ ...room, runs: room.runs.slice() }),
    record: async (_room, entry) => { log.recorded.push(entry); return true; },
    intervene: async (_t, call, text) => { log.inbox.push([call.slice(9), /：\n(.*)\n/.exec(text)[1]]); return { status: 'delivered' }; },
    launch: async (_room, _role, options) => { log.launched.push(options); return { runId: 'new' }; },
    stop: async (_t, call) => { log.stopped.push(call.slice(9)); return { status: 'queued' }; },
    confirmStop: async prior => { room.runs.find(({ id }) => id === prior.id).state = 'stopped'; return { started: { session: prior.session } }; }, ...overrides });
  const send = (text, target) => api.send('p', 't', { text, targets: [target] }).then(({ deliveries }) => deliveries[0]);
  return { ...log, room, api, send, resume: id => api.stopAndResume('p', 't', id) };
}

test('a stuck copy goes on in its own conversation beside the copy at work, whichever of the two it is', async () => {
  for (const [stuck, seat] of [['one', 'dev'], ['two', 'dev#2']]) {
    // The ended run is a conversation of the role too: it is never taken in place of the stuck one's.
    const f = open([run('one', 'dev'), run('two', 'dev#2'), run('old', 'dev#3', { state: 'done', startedAt: 0 })]);
    await f.resume(stuck);
    assert.deepEqual([f.stopped, f.launched.map(({ previous, stopped }) => [previous.session, stopped])], [[stuck], [[`s-${stuck}`, { id: stuck, seat }]]]);
    assert.deepEqual([f.recorded[0].targets, f.inbox], [[{ runId: stuck }], []], 'the message names the run, never the role its sibling has');
  }
});

test('a copy that cannot go on is refused with words before it is stopped', async () => {
  const two = extra => run('two', 'dev#2', extra), one = run('one', 'dev');
  for (const [runs, options, words] of [
    [[one, two({ session: null })], {}, /找不到可以继续/], [[one, two({ agent: 'codex' })], {}, /找不到可以继续/], [[two({ agent: 'codex' })], {}, /找不到可以继续/],
    [[run('one', 'dev', { session: 's-two' }), two()], {}, /另一项任务/], [[one, two()], { role: { presence: { state: 'offline', reason: 'ssh' } } }, /./]]) {
    const f = open(runs, options);
    await assert.rejects(f.resume('two'), words);
    assert.deepEqual([f.stopped, f.launched, f.recorded], [[], [], []]);
  }
  const off = open([one, two()]); off.room.conductor = false;
  await assert.rejects(off.resume('two'), /指挥家模式已关闭/);
  assert.deepEqual(off.stopped, []);
});

test('while a copy is stopped and continued its sibling has its messages; its own, a second stop and every start of the role are refused', async () => {
  const stopping = Promise.withResolvers(), ended = Promise.withResolvers();
  const f = open([run('one', 'dev'), run('two', 'dev#2'), run('old', 'dev#3', { state: 'done' })], {
    stop: async () => { stopping.resolve(); return { status: 'queued' }; }, confirmStop: () => ended.promise });
  const resumed = f.resume('two');
  await stopping.promise;
  assert.equal((await f.send('to one', { runId: 'one' })).status, 'delivered');
  for (const id of ['two', 'old']) assert.match((await f.send('no', { runId: id })).reason, /正在结束并继续/);
  await assert.rejects(f.resume('one'), /正在结束并继续/);
  f.room.runs[1].state = 'stopped'; ended.resolve({ started: { session: 's-two' } });
  await resumed;
  assert.deepEqual([f.inbox, f.launched.length], [[['one', 'to one']], 1]);
});

function holding(extra) {
  const begun = Promise.withResolvers();
  const f = open([run('one', 'dev'), run('two', 'dev#2', { state: 'starting', waitingFor: { kind: 'resources', reason: 'memory' } })],
    { awaitStart: (_room, id) => id === 'two' ? begun.promise : true, ...extra });
  return { ...f, begun };
}

test('a copy held for resources keeps its own messages in order and nobody else\'s; its sibling can be stopped and continued', async () => {
  const f = holding(), two = [f.send('a', { runId: 'two' }), f.send('b', { runId: 'two' })];
  await turns();
  await f.send('c', { runId: 'one' }); await f.send('d', { seat: 'dev' });
  assert.deepEqual(f.inbox, [['one', 'c'], ['one', 'd']]);
  await f.resume('one');
  assert.deepEqual([f.stopped, f.launched.length], [['one'], 1]);
  f.begun.resolve(true);
  assert.deepEqual((await Promise.all(two)).map(({ status }) => status), ['delivered', 'delivered']);
  assert.deepEqual(f.inbox.slice(2), [['two', 'a'], ['two', 'b']]);
});

test('a message to a copy since continued goes to the one that goes on, before later messages and behind no held sibling', async () => {
  const begun = Promise.withResolvers();
  const f = open([run('one', 'dev', { state: 'starting', waitingFor: { kind: 'resources', reason: 'memory' } }), run('two', 'dev#2')], {
    awaitStart: (_room, id) => id === 'one' ? begun.promise : true,
    launch: async (_room, _role, { previous }) => { f.room.runs.push(run('new', 'dev#2', { startedAt: 9, session: previous.session })); return { runId: 'new' }; } });
  const held = f.send('a', { runId: 'one' });
  await turns(); await f.resume('two');
  const old = f.send('b', { runId: 'two' });
  await turns(); await f.send('c', { runId: 'new' });
  begun.resolve(true); await Promise.all([held, old]);
  assert.deepEqual(f.inbox, [['new', 'b'], ['new', 'c'], ['one', 'a']]);
});

test('a plain mark stays with the copy it waited for, though a copy of the plain name started meanwhile', async () => {
  const f = holding(); f.room.runs.shift();
  const sent = [f.send('a', { seat: 'dev' }), f.send('b', { seat: 'dev' })];
  await turns();
  f.room.runs.push(run('fresh', 'dev', { startedAt: 5 }));
  await f.send('c', { seat: 'dev' });
  f.begun.resolve(true); await Promise.all(sent);
  assert.deepEqual(f.inbox, [['fresh', 'c'], ['two', 'a'], ['two', 'b']]);
});

test('messages whose copies ended under them start the role one after the other: the second joins what the first started', async () => {
  const f = open([run('two', 'dev#2'), run('three', 'dev#3', { startedAt: 2 })], {
    intervene: async (_t, call, text) => { const id = call.slice(9); if (id !== 'new') { f.room.runs.forEach(item => { item.state = 'done'; }); return { runEnded: true }; }
      f.inbox.push(/：\n(.*)\n/.exec(text)[1]); return { status: 'delivered' }; },
    launch: async () => { f.launched.push('start'); await turns(); f.room.runs.push(run('new', 'dev', { startedAt: 9 })); return { runId: 'new' }; } });
  const [first, second] = await Promise.all([f.send('a', { seat: 'dev' }), f.send('b', { seat: 'dev' })]);
  assert.equal(f.launched.length, 1);
  assert.deepEqual([first.status, second.status], ['resumed', 'delivered']);
  assert.deepEqual(f.inbox, ['b'], 'neither came twice');
});

test('after a quit the message that still waited for the held copy is told as not received, the sibling\'s as delivered', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-copy-quit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const options = { pendingDirectory: directory, scheduleTimer: () => ({}) }, f = holding(options), targets = [{ runId: 'one' }, { runId: 'two' }];
  t.after(() => f.begun.resolve(false));
  const saved = () => fs.readdirSync(directory).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')))[0];
  const told = Promise.withResolvers(), { rename } = fs.promises;
  t.mock.method(fs.promises, 'rename', async (...args) => { await rename(...args); if (saved()?.entry.deliveries[0].status === 'delivered') told.resolve(); });
  void f.api.send('p', 't', { text: 'both', targets });
  await told.promise;
  const [entry] = f.recorded; f.api.dispose();
  const said = [], next = open(f.room.runs, { ...options, saved: async () => entry, completeTargets: (_room, _entry, items) => { said.push(items); } });
  t.after(() => next.api.dispose());
  await next.api.refreshRoom('p', 't');
  assert.deepEqual(said.at(-1).map(({ status, reason }) => [status, reason]), [['delivered', undefined], ['failed', '角色未能收到消息。']]);
  assert.deepEqual([f.inbox, next.inbox, next.launched], [[['one', 'both']], [], []]);
});

test('a role of this computer goes on under its own copy number, or the first free one, but never twice in one conversation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-copy-seat-')), cwd = path.join(root, 'repo'), bootstrapFile = path.join(root, 'pane.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(cwd); initMemoryTestGit(cwd);
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 't', projectPath: cwd, sessionKey: 'key', pipeName: 'fixture' }), { mode: 0o600 });
  const seats = [], admitted = [];
  t.mock.method(dispatch, 'startDetached', async (argv, { store, roleArtifacts, beforeLaunch, onEvent }) => {
    const id = randomUUID(); seats.push(argv[argv.indexOf('--seat') + 1]);
    store.create({ id, argv, cwd, out: argv[argv.indexOf('--out') + 1], createdAt: Date.now(), roleArtifacts });
    await beforeLaunch(); onEvent({ id, type: 'dispatch.started' });
  });
  const launch = createRoomLaunch({ integrationDir: path.resolve(__dirname, '../integration'), tempRoot: root, current: () => true, report: assert.fail,
    admit: (_room, item) => { admitted.push(item.seat); return true; } });
  const room = { cwd, roles, runs: [], project: { kind: 'local' }, session: { agent: 'codex', bootstrapFile } };
  const begin = (session, stopped) => launch(room, roles[1], { messageId: randomUUID(), text: 'go on', stopped, previous: { agent: 'claude', cwd, session } });
  const stopped = seat => ({ id: 'stuck', seat });
  await begin('s-1', stopped('dev#2')); await begin('s-2', stopped('dev#2')); await begin('s-3', stopped('dev')); await begin('s-4', stopped('dev'));
  assert.deepEqual([seats, admitted], [['dev', 'dev#2', 'dev#3', 'dev#4'], seats]);
  assert.ok((await begin('s-2', stopped('dev#2'))).busyRun);
  assert.match((await begin('s-5', stopped('dev'))).reason, /已达上限/);
  assert.equal(seats.length, 4);
});

test('on a server the resumed copy starts under its own number, through the room\'s own admission', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-copy-ssh-')), memory = createMainMemory({ userData: path.join(root, 'profile') });
  t.after(async () => { await memory.flush(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const call = (key, seat) => [key, { key, seat, dispatch: true, title: seat, sourceAgent: 'claude', cwd: '/srv/repo', sessionId: `s-${seat.at(-1)}`, startedAt: Date.now() }];
  const one = randomUUID(), two = randomUUID(), calls = new Map([call(one, 'dev'), call(two, 'dev#2')]), launches = [];
  const project = { id: 'ssh', kind: 'ssh', path: '/srv/repo' }, session = { terminalId: 'pane', agent: 'claude', nativeRuntimeSessionId: 'seg', calls: { calls } };
  const seats = { roles: roles.map(role => ({ ...role, enabled: true, definition: { access: 'read' } })), lead: 'lead', conductor: true,
    effective: { dev: { model: 'sonnet' } } };
  const host = createRoomHost({ memory, routing: () => ({ seatsInfo: () => seats }), send() {}, report: assert.fail,
    history: { pendingDirectory: path.join(root, 'pending'), context: () => ({ project, cwd: '/srv/repo', terminalId: 'pane', segmentId: 'seg', segmentIds: ['seg'], session, lead: { agent: 'claude' } }) },
    stop: async () => { calls.get(two).done = true; return { status: 'queued' }; },
    remoteReceipt: async () => ({ settled: true, ended: { reason: 'killed' }, executionExited: true }),
    remoteLaunch: async (_room, payload) => { launches.push([payload.seat, payload.resume]); return { status: 'started', runId: payload.runId }; } });
  t.after(() => host.dispose());
  await host.stopAndResume('ssh', 'pane', two);
  assert.deepEqual(launches, [['dev#2', 's-2']]);
});
