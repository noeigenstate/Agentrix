// "End it and let it carry on": the member goes on with the task it was ended in, with that task's rights, or nothing is ended at all.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createRoomLaunch, createCarryOnCheck } = require('../electron/app/room-launch.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { readLeadRolesSync } = require('../electron/features/agents/lead-runs.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createRoleBatches } = require('../electron/features/native-session/role-batches.cjs');
const { roleEndText, isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const dispatch = require('../integration/dispatch.cjs');

const integrationDir = path.resolve(__dirname, '../integration');
const lead = { id: 'lead', name: '总指挥', agent: 'codex' };
const dev = { id: 'dev', name: '开发', agent: 'claude', model: 'sonnet', access: 'scoped' };
const working = extra => ({ id: randomUUID(), seat: 'dev', title: '修登录页', state: 'running', startedAt: 2, agent: 'claude', cwd: '/p', session: 'talk', ...extra });

function room(t, runs, overrides = {}) {
  const pendingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-resume-')), role = { ...dev };
  const state = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [lead, role], leadSeat: 'lead', runs, conductor: true, provesTarget: () => true };
  const log = { stopped: [], launched: [], inbox: [], recorded: [], settled: [] };
  const open = () => createRoomSend({ scope: () => ({ ...state, runs: state.runs.slice() }), pendingDirectory, scheduleTimer: () => ({}), report: assert.fail,
    record: async (_room, entry) => { log.recorded.push(entry); return true; },
    completeTargets: (_room, _entry, [item]) => { log.settled.push(item); },
    intervene: async (...args) => { log.inbox.push(args); return { status: 'delivered' }; },
    launch: async (_room, _role, request) => { log.launched.push(request); return { runId: 'new' }; },
    stop: async (_t, call) => { log.stopped.push(call.slice(9)); return { status: 'queued' }; },
    confirmStop: async run => { state.runs.find(({ id }) => id === run.id).state = 'stopped'; return { started: { session: run.session } }; }, ...overrides });
  const api = open();
  t.after(() => { api.dispose(); fs.rmSync(pendingDirectory, { recursive: true, force: true }); });
  return { ...log, state, role, api, open, resume: ({ id }) => api.stopAndResume('p', 't', id) };
}

test('the ended run goes on as itself, and asks for the access it had', async t => {
  const run = working({ taskId: randomUUID(), readOnly: false }), f = room(t, [run]);
  await f.resume(run);
  const [{ previous, sameAccess, readOnly, stopped }] = f.launched;
  assert.deepEqual([previous.id, previous.title, previous.taskId, sameAccess, readOnly, stopped], [run.id, run.title, run.taskId, true, false, { id: run.id, seat: 'dev' }]);
  assert.deepEqual(f.recorded[0].targets, [{ runId: run.id }], 'sent again, it is still for that run');
  assert.equal(f.settled[0].accessNote, undefined, 'it was given the files it had');
});

test('without a conversation to go on with nothing is ended, and no earlier task of the member is taken for it', async t => {
  const old = working({ state: 'done', startedAt: 1, session: 'old-talk' });
  for (const [run, words] of [[working({ state: 'starting', session: null }), /还没有开始做/], [working({ session: null }), /找不到可以继续/]]) {
    const f = room(t, [run, old]);
    await assert.rejects(f.resume(run), words);
    assert.deepEqual([f.stopped, f.launched, f.recorded], [[], [], []]);
  }
  const run = working(), held = room(t, [run], { carryOnScope: async (_room, role, { id }) => ({ reason: `${role.id} ${id === run.id}` }) });
  await assert.rejects(held.resume(run), /dev true/);
  assert.deepEqual([held.stopped, held.recorded], [[], []]);
});

test('a researcher on another CLI than its seat’s goes on as itself, also while the seat’s own CLI is signed out; its seat’s later message does not', async t => {
  const route = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, run = working({ agent: 'codex', route, readOnly: true }), f = room(t, [run]);
  f.role.presence = { state: 'offline', reason: 'not_logged_in' };
  await f.resume(run);
  assert.deepEqual([f.stopped, f.launched[0].previous.route, f.launched[0].sameAccess], [[run.id], route, true]);
  f.role.presence = undefined;
  await f.api.send('p', 't', { text: 'Next', targets: [{ seat: 'dev' }] });
  assert.equal(f.launched[1].sameAccess, undefined, 'started as the seat is set');
  const stray = working({ agent: 'codex' }), g = room(t, [stray]);
  await assert.rejects(g.resume(stray), /找不到可以继续/);
  assert.deepEqual(g.stopped, []);
});

test('a carry-on message that cannot start fails at once and never waits for another task, also after a restart', async t => {
  const blocked = { launch: async () => ({ blockedBy: { seat: 'qa', name: '测试' } }) }, offline = { launch: async () => ({ offline: 'ssh' }) };
  for (const [overrides, words] of [[blocked, /测试正在改同样的文件/], [offline, /./], [null, /./]]) {
    const run = working(), f = room(t, [run], overrides ?? { async confirmStop() {
      run.state = 'stopped';
      f.role.presence = { state: 'offline', reason: 'not_logged_in' };
      return { started: { session: 'talk' } };
    } });
    await assert.rejects(f.resume(run), words);
    assert.deepEqual([f.settled[0].status, f.api.hasWaitingMail('t')], ['failed', false]);
    f.api.dispose();
    delete f.role.presence;
    f.state.runs.push(working({ title: '别的任务', session: 'other' }));
    const restarted = f.open();
    await restarted.refreshRoom('p', 't');
    restarted.dispose();
    assert.deepEqual(f.inbox, []);
  }
});

function computer(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resume-scope-'))), cwd = path.join(root, 'repo'), bootstrapFile = path.join(root, 'pane.json');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.mkdirSync(cwd); initMemoryTestGit(cwd);
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 't', projectPath: cwd, sessionKey: 'key', pipeName: 'fixture' }), { mode: 0o600 });
  const started = [], team = projectTeam(cwd, true);
  t.mock.method(dispatch, 'startDetached', async (argv, { store, roleArtifacts, beforeLaunch, onEvent }) => {
    const id = randomUUID(); started.push(argv);
    store.create({ id, argv, cwd, out: argv[argv.indexOf('--out') + 1], createdAt: Date.now(), roleArtifacts });
    await beforeLaunch(id, { roleAccess: 'scoped' }); onEvent({ id, type: 'dispatch.started' });
  });
  const scope = { cwd, roles: [lead, dev], runs: [], project: { kind: 'local' }, session: { agent: 'codex', bootstrapFile } };
  const ended = argv => {
    const run = working({ cwd, readOnly: false, taskId: randomUUID() });
    dispatch.detachedRuns(cwd, true).create({ id: run.id, argv: ['claude', ...argv], cwd, createdAt: 1, settled: true });
    return run;
  };
  const writes = (seat, allow) => { const id = randomUUID(); team.register({ title: seat, role: '执行', agent: 'codex', model: 'm', seat, cwd, allow }, id); return () => team.release(id); };
  const launch = createRoomLaunch({ integrationDir, tempRoot: root, current: () => true, report: assert.fail, admit: () => true, leadTask: () => true });
  // What the helper wrote on the team board as the run began: the files it may really change.
  const release = id => team.release(id), atWork = (run, allow) => {
    team.register({ title: run.title, role: '执行', agent: 'claude', model: 'm', seat: 'dev', cwd, allow }, run.id);
  };
  const check = createCarryOnCheck({ integrationDir, tempRoot: root });
  const start = (run, allow, role = dev) => launch(scope, role,
    { messageId: randomUUID(), text: '接着做', sameAccess: true, readOnly: false, previous: run, stopped: { id: run.id, seat: 'dev', allow } });
  const values = (argv, flag) => argv.filter((_, i) => argv[i - 1] === flag);
  return { cwd, scope, started, ended, atWork, release, writes, start, values, check, bootstrapFile };
}
const SCOPED = ['--role', 'exec', '--allow', 'src/a.txt', '--allow', 'tests/a*.cjs', '--no-auto-tests'];

test('it goes on with the very files, folder, name and task of the ended run, beside a member that writes other files', async t => {
  const f = computer(t), run = f.ended(SCOPED);
  f.writes('qa', ['src/b.txt', 'tests/b*.cjs']);
  const { allow } = await f.check(f.scope, dev, run);
  assert.ok((await f.start(run, allow)).runId);
  const [argv] = f.started;
  assert.deepEqual(['--allow', '--cwd', '--title', '--task-id', '--resume', '--role'].map(flag => f.values(argv, flag)),
    [['src/a.txt', 'tests/a*.cjs'], [f.cwd], [run.title], [run.taskId], ['talk'], ['exec']]);
  assert.ok(argv.includes('--no-auto-tests'));
  const [listed] = readLeadRolesSync(f.bootstrapFile, { terminalId: 't', sessionKey: 'key' });
  assert.deepEqual([listed.origin, listed.ownerMessageId, listed.allow], ['lead', undefined, ['src/a.txt', 'tests/a*.cjs']], 'the lead has it as its own member');
});

test('it gets the files it really had, neither a test it was refused nor without one it was given', async t => {
  const f = computer(t), asked = ['--role', 'exec', '--allow', 'src/x.js'];
  for (const had of [['src/x.js'], ['src/x.js', 'tests/x.test.cjs']]) {
    const run = f.ended(asked);
    f.atWork(run, had);
    const { allow } = await f.check(f.scope, dev, run);
    f.release(run.id);
    f.release((await f.start({ ...run, session: `talk-${had.length}` }, allow)).runId);
    const argv = f.started.pop();
    assert.deepEqual([f.values(argv, '--allow'), argv.includes('--no-auto-tests')], [had, true]);
  }
  const run = f.ended(asked), release = f.writes('qa', ['tests/x.test.cjs']);
  f.atWork(run, ['src/x.js', 'tests/x.test.cjs']);
  assert.equal((await f.check(f.scope, dev, run)).blockedBy?.seat, 'qa', 'the test file it was given counts as its own');
  release();
  assert.match((await f.check(f.scope, dev, f.ended(asked))).reason, /没法按原来的文件范围/, 'what was asked for is not what it got');
});

test('files another member writes now are not given again: that is said before the run is ended and once more at the start', async t => {
  const f = computer(t), run = f.ended(SCOPED), allow = ['src/a.txt', 'tests/a*.cjs'];
  f.writes('dev#2', ['tests/**']);
  assert.deepEqual(await f.check(f.scope, dev, run), { blockedBy: { seat: 'dev#2', name: '开发 #2' } });
  assert.equal((await f.start(run, allow)).blockedBy.seat, 'dev#2');
  assert.deepEqual(f.started, []);
  const unknown = { ...run, id: randomUUID() };
  assert.match((await f.check(f.scope, dev, unknown)).reason, /没法按原来的文件范围/);
  assert.match((await f.check(f.scope, dev, { ...run, cwd: path.join(f.cwd, 'gone') })).reason, /已无法继续/);
});

test('a member that may only read by now is not ended, and never goes on with less than it had', async t => {
  const f = computer(t), run = f.ended(SCOPED), reader = { ...dev, access: 'read' };
  assert.match((await f.check(f.scope, reader, run)).reason, /已改成只读.*没有结束它/);
  assert.match((await f.start(run, ['src/a.txt'], reader)).reason, /已改成只读/);
  assert.deepEqual(f.started, []);
  assert.deepEqual(await f.check(f.scope, reader, { ...run, readOnly: true }), { allow: [] }, 'a run that only read goes on');
  const ssh = { ...f.scope, project: { kind: 'ssh' }, session: { calls: { calls: new Map([[run.id, { readOnly: false }]]) } } };
  assert.match((await f.check(ssh, reader, run)).reason, /已改成只读/);
});

test('a restart that failed says the task is over; until it is known whether the work goes on nobody is told', async t => {
  for (const [launch, runId] of [[async () => ({ runId: 'new' }), 'new'], [async () => ({ reason: '角色未能启动，请重试。' }), null]]) {
    const run = working(), f = room(t, [run], { launch, carryOnScope: async () => ({ allow: ['src/a.txt'] }) });
    assert.equal(f.api.carryOnOf(run.id), undefined);
    const resumed = f.resume(run);
    if (runId) await resumed;
    else await assert.rejects(resumed, { message: '这次任务已经结束，但没有接着做：角色未能启动，请重试。' });
    assert.deepEqual(await f.api.carryOnOf(run.id), { runId });
  }
  const run = working(), f = room(t, [run], { confirmStop: async () => null });
  await assert.rejects(f.resume(run), { message: '未能确认角色已经停止，请稍后重试。' });
  assert.equal(await f.api.carryOnOf(run.id), null, 'a run not known to have ended is told of as any other');
});

test('the lead’s one notice of the ended run says what became of its work, and other endings read as before', async t => {
  const project = { id: 'p', kind: 'local', path: os.tmpdir() }, outcomes = new Map(), sent = [], sessions = new Map(), next = randomUUID();
  const s = { terminalId: 'pane', projectId: 'p', sessionKey: 'key', bootstrapFile: 'boot', nativeSpec: { leadScope: 'lead' } };
  sessions.set('pane', s);
  let batch = null, asked, told;
  const batches = createRoleBatches({ readBatch: async () => batch, told: () => false, bootstrapOf: () => 'boot', now: () => 0, every: () => () => {} },
    (_id, notice) => { sent.push([...(notice.members ?? [notice]).map(({ event }) => roleEndText(event)), notice.note].filter(Boolean).join('\n\n')); told.resolve(); });
  const deps = { AgentCalls, sessions, os, sameDirectory: (a, b) => a === b, claudeConfigDir: () => os.tmpdir(), broadcast() {}, scheduleState() {}, send() {}, report: assert.ifError,
    roomHost: { isOwnerRun: () => false, observe: async () => ({ available: true }), carryOnOf: id => { asked.resolve(); return outcomes.get(id)?.promise; } },
    async roleEnded(lead, project, event, release) { if (!await batches.hold(lead, { project, event, release })) { sent.push(roleEndText(event)); told.resolve(); } } };
  const intake = Object.assign(deps, createDispatchIntake(deps)), calls = intake.callsOf(s, project);
  t.after(() => { calls.dispose(); batches.close(); intake.disposeDispatchInbox(); });
  intake.bindDispatchInbox(s, project);
  const end = async (id, stoppedBy) => {
    asked = Promise.withResolvers(); told = Promise.withResolvers();
    const event = { projectId: 'pane', sessionKey: 'key', id };
    intake.acceptDispatchEvent(s, project, { ...event, type: 'dispatch-declared', helperPid: 1, agent: 'claude', role: '执行', title: 'T', cwd: project.path,
      worktree: project.path, requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1 });
    intake.acceptDispatchEvent(s, project, { ...event, type: 'dispatch-end', model: 'opus', effort: 'high', fast: false, reason: 'killed', stoppedBy,
      exitCode: 1, outputTokens: null, activeMs: null, endedAt: 2 });
    await asked.promise;
  };
  const goesOn = /was carried on in run (\S+), whose end follows/;
  for (const [inBatch, runId, words] of [[false, next, goesOn], [true, next, goesOn], [true, null, /ended and was not carried on/]]) {
    const id = randomUUID(), outcome = Promise.withResolvers();
    batch = inBatch ? { id: 'b' + id, members: [{ id, cwd: '/work' }] } : null;
    outcomes.set(id, outcome);
    await end(id, 'owner');
    assert.deepEqual([sent.length, await intake.awaitingRoleVerification('pane', id)], [0, true], 'it waits for the restart');
    outcome.resolve({ runId });
    await told.promise;
    assert.equal(sent.length, 1);
    const [text] = sent.splice(0);
    assert.match(text, words);
    if (runId) assert.equal(words.exec(text)[1], next);
    assert.ok(text.includes(`Role run ${id} has ended`) && isNoticeText(text), 'read back from a transcript it is Agentrix’s own');
  }
  batch = null;
  const plain = randomUUID();
  await end(plain, 'owner'); await told.promise;
  assert.deepEqual(sent, [roleEndText({ id: plain, reason: 'killed', stoppedBy: 'owner', exitCode: 1 })]);
});

test('the lead hears of a carried-on run of its own as of any member, once, also after a restart; one of the owner stays the owner’s', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-lead-')), memory = createMainMemory({ userData: path.join(root, 'profile') }), hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.dispose();
    await memory.flush();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const allowDigest = createHash('sha256').update('["**"]').digest('hex'), calls = new Map(), launches = [];
  const call = (key, extra) => ({ key, seat: 'dev', dispatch: true, title: '修登录页', sourceAgent: 'claude', cwd: '/srv',
    sessionId: 'talk', startedAt: Date.now(), readOnly: false, allowDigest, ...extra });
  const project = { id: 'ssh', kind: 'ssh', path: '/srv' }, session = { terminalId: 'pane', agent: 'claude', nativeRuntimeSessionId: 'seg', calls: { calls } };
  const seats = { lead: 'lead', conductor: true, effective: { dev: { model: 'sonnet' } },
    roles: [{ ...lead, enabled: true }, { ...dev, enabled: true, definition: { access: 'all' } }] };
  const context = () => ({ project, cwd: '/srv', terminalId: 'pane', segmentId: 'seg', segmentIds: ['seg'], session, lead: { kind: 'agent', role: 'lead', agent: 'claude' } });
  let writers = [];
  const open = () => {
    const host = createRoomHost({ memory, routing: () => ({ seatsInfo: () => seats }), send() {}, report: assert.fail,
      history: { pendingDirectory: path.join(root, 'pending'), context },
      stop: async (_t, id) => { calls.get(id.slice(9)).done = true; return { status: 'queued' }; }, remoteWriters: async () => ({ writers }),
      remoteReceipt: async () => ({ settled: true, ended: { reason: 'killed' }, executionExited: true }),
      remoteLaunch: async (_room, payload) => { launches.push(payload); return { status: 'started', runId: payload.runId }; } });
    hosts.push(host);
    return host;
  };
  const host = open(), first = randomUUID();
  calls.set(first, call(first));
  writers = [{ id: first, seat: 'dev' }, { id: randomUUID(), seat: 'qa', title: '测试' }];
  await assert.rejects(host.stopAndResume('ssh', 'pane', first), /正在改同样的文件/);
  assert.equal(calls.get(first).done, undefined, 'the run is still at work');
  writers = [writers[0]];
  await host.stopAndResume('ssh', 'pane', first);
  const [{ runId, title, readOnly }] = launches;
  assert.deepEqual([title, readOnly, host.isOwnerRun(runId, session)], ['修登录页', false, false]);
  calls.set(runId, call(runId, { done: true, finishedAt: Date.now() }));
  await host.observe(project, session, calls.get(runId), { type: 'dispatch-end', id: runId, answer: '登录页修好了' });
  assert.doesNotMatch(host.claimNote('ssh', 'pane')?.text ?? '', /登录页修好了/, 'its end notice is the one word of it');
  assert.equal(open().isOwnerRun(runId, session), false);

  writers = [];
  const { deliveries: [own] } = await host.send('ssh', 'pane', { text: '看一下', targets: [{ seat: 'dev' }] });
  assert.equal(host.isOwnerRun(own.runId, session), true);
  calls.set(own.runId, call(own.runId));
  await host.stopAndResume('ssh', 'pane', own.runId);
  assert.equal(host.isOwnerRun(launches.at(-1).runId, session), true);
});
