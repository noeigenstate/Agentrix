const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const leadRuns = require('../electron/features/agents/lead-runs.cjs');

// Counted before room-runs.cjs takes its own reference to it.
let leadReads = 0;
const readLeadRolesSync = leadRuns.readLeadRolesSync;
leadRuns.readLeadRolesSync = (...args) => { leadReads++; return readLeadRolesSync(...args); };

const { createRoomPending, OFFLINE_TTL } = require('../electron/app/room-pending.cjs');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { createRoomObservations } = require('../electron/app/room-host.cjs');
const { ownerRunBinding, passThroughBinding } = require('../electron/app/room-runs.cjs');
const { locateTeam } = require('../electron/features/team/team-locate.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const dispatch = require('../integration/dispatch.cjs');
const roleArtifacts = require('../integration/role-artifacts.cjs');

function tempDirectory(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function pendingFixture(t, overrides = {}) {
  const directory = tempDirectory(t, 'room-cleanup-'), gone = new Set(), published = [], reports = [];
  let now = 1000;
  const scope = async (projectId, terminalId) => {
    if (gone.has(terminalId)) throw Object.assign(new Error('项目或窗格已关闭。'), { roomClosed: true });
    return { project: { id: projectId }, terminalId, segmentId: 's', segmentIds: ['s'] };
  };
  const pending = createRoomPending({ directory, scope, closed: (_projectId, terminalId) => gone.has(terminalId),
    retry: async () => null, validate: () => {}, publish: (_room, entry) => published.push(entry), report: error => reports.push(error),
    now: () => now, scheduleTimer: () => ({}), ...overrides });
  const add = (terminalId, delivery) => {
    const entry = { id: randomUUID(), roomId: terminalId, segmentId: 's', at: now, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: 'hi' }] };
    return pending.add({ project: { id: 'p' }, terminalId }, entry, [{ target: { seat: 'docs' }, runId: null, ...delivery }], [], ['seat:docs'])
      .then(() => entry.id);
  };
  const waiting = { status: 'waiting', reason: 'offline', expiresAt: now + OFFLINE_TTL };
  return { directory, gone, published, reports, pending, add, waiting, advance: ms => { now += ms; } };
}

test('mail for a closed pane is dropped with its own file, without an error, and kept when the app only quits', async t => {
  const f = pendingFixture(t);
  const closedId = await f.add('closed', f.waiting), quitId = await f.add('quit', f.waiting), forgottenId = await f.add('forgotten', f.waiting);
  f.gone.add('closed');
  await f.pending.refreshRoom('p', 'closed');
  f.gone.add('forgotten');
  await Promise.all([f.pending.forgetTerminal('forgotten'), f.pending.forgetTerminal('quit')]);
  assert.deepEqual(f.reports, []);
  assert.deepEqual(fs.readdirSync(f.directory), [quitId + '.json'], `${closedId} and ${forgottenId} are removed`);
});

test('mail is kept, without an error, while the workspace is still loading at startup', async t => {
  let loaded = false;
  const f = pendingFixture(t, { scope: async (projectId, terminalId) => {
    if (!loaded) throw Object.assign(new Error('工作区尚未加载。'), { notReady: true });
    return { project: { id: projectId }, terminalId, segmentId: 's', segmentIds: ['s'] };
  } });
  const id = await f.add('pane', f.waiting);
  await f.pending.refreshRoom('p', 'pane');
  assert.deepEqual(f.reports, []);
  assert.deepEqual(fs.readdirSync(f.directory), [id + '.json']);
  loaded = true;
  await f.pending.refreshRoom('p', 'pane');
  assert.deepEqual(fs.readdirSync(f.directory), [id + '.json']);
});

test('a message queued behind a writer fails after 24 hours instead of waiting forever', async t => {
  const f = pendingFixture(t);
  await f.add('pane', { status: 'queued', blockedBy: { seat: 'review', name: '审查' } });
  f.advance(OFFLINE_TTL);
  await f.pending.refreshRoom('p', 'pane');
  assert.deepEqual(f.published.at(-1).deliveries.map(item => [item.status, item.reason]), [['failed', '排队 24 小时仍未送出']]);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('a failed rename after delivery keeps the receipt in memory and never repeats the delivery', async t => {
  let sent = 0;
  const f = pendingFixture(t, { async retry(_room, _item, _record, claim) {
    await claim();
    sent++;
    t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }, { times: 1 });
    return { status: 'delivered', runId: 'run' };
  } });
  const id = await f.add('pane', f.waiting);
  const refresh = () => f.pending.refreshRoom('p', 'pane');
  await assert.rejects(refresh(), { code: 'ENOSPC' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, id + '.json'), 'utf8')).inFlight, 0);
  await Promise.all([refresh(), refresh()]);
  assert.deepEqual([sent, f.published.map(entry => entry.deliveries[0].status), fs.readdirSync(f.directory)], [1, ['waiting', 'delivered'], []]);
});

test('a disposed pending store stops its retry timer and arms no new one', async t => {
  let armed = 0, cancelled = 0;
  const f = pendingFixture(t, { scheduleTimer: () => { armed++; return {}; }, cancelTimer: () => { cancelled++; } });
  await f.add('pane', f.waiting);
  f.pending.dispose();
  await f.add('pane', f.waiting);
  assert.deepEqual([armed, cancelled], [1, 1]);
});

test('a local owner launch that never starts gives its admission back and still ends its artifacts when the writer release fails', async t => {
  const root = tempDirectory(t, 'room-launch-cleanup-'), cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const bootstrapFile = path.join(root, 'dispatch.json');
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1,
    projectId: 'pane', projectPath: cwd, sessionKey: 'fixture-key', pipeName: 'fixture' }), { mode: 0o600 });
  const admitted = [], unadmitted = [], reports = [], stamped = [];
  const launch = createRoomLaunch({ integrationDir: path.resolve(__dirname, '../integration'), tempRoot: root, current: () => true,
    report: error => reports.push(error.message), admit: (_room, run) => { admitted.push(run.id); return true; },
    unadmit: (_room, run) => { unadmitted.push(run.id); } });
  dispatch.detachedRuns(cwd, true);
  const team = await locateTeam(cwd), locked = Object.getPrototypeOf(team).locked;
  let locks = 0;
  t.mock.method(Object.getPrototypeOf(team), 'locked', function (action) {
    return ++locks === 1 ? locked.call(this, action) : Promise.reject(new Error('lock lost'));
  });
  t.mock.method(roleArtifacts, 'stampRoleArtifacts', async (_artifacts, state) => { stamped.push(state); });
  t.mock.method(dispatch, 'startDetached', async (argv, { store, beforeLaunch, onEvent }) => {
    const id = randomUUID();
    store.create({ id, argv, cwd, createdAt: Date.now() });
    await beforeLaunch();
    onEvent({ id, type: 'dispatch.start-failed', message: 'boom' });
  });
  const room = { cwd, runs: [], project: { kind: 'local' }, roles: [], session: { agent: 'codex', bootstrapFile } };
  const result = await launch(room, { id: 'docs', name: '文档', agent: 'codex', model: 'gpt-docs', access: 'all' },
    { messageId: randomUUID(), text: '修改说明' });
  assert.deepEqual(result, { reason: '角色未能启动。boom' });
  assert.deepEqual(unadmitted, admitted);
  assert.equal(admitted.length, 1);
  assert.deepEqual([reports, stamped], [['lock lost'], ['ended']]);
});

test('one event reads the lead run list once for all its questions', async () => {
  const session = { bootstrapFile: path.resolve(__dirname, 'missing-bootstrap.json'), terminalId: 'pane', sessionKey: 'key' };
  leadReads = 0;
  ownerRunBinding(session, 'run');
  passThroughBinding(session, 'run');
  ownerRunBinding(session, 'run');
  assert.equal(leadReads, 1);
  await null;
  passThroughBinding(session, 'run');
  assert.equal(leadReads, 2, 'the next event reads the file again');
});

test('an observed run keeps only the room fields its line is written with, not the pane session', async () => {
  const session = { terminalId: 'pane' }, written = [];
  const room = { project: { id: 'p', kind: 'local' }, terminalId: 'pane', segmentId: 's', segmentIds: ['s'], cwd: '/repo', session,
    lead: { kind: 'agent' }, roles: [] };
  const observations = createRoomObservations({ context: () => room, read: async () => null, write: async () => true,
    feed: { run: async kept => written.push(kept) }, ownerRun: () => null, report: assert.fail, say: () => {} });
  await observations.observe(room.project, session, { key: 'run', dispatch: true, startedAt: 1, title: 'task', seat: 'docs' }, {});
  assert.deepEqual(Object.keys(written[0]).sort(), ['cwd', 'lead', 'project', 'segmentId', 'terminalId']);
});

test('unavailable or throwing room-handback does not cache an empty report or swallow lead notice and retries cleanly', async () => {
  for (const mode of ['unavailable', 'busy']) {
    const session = { terminalId: 'pane' }, written = [], errors = [];
    const room = { project: { id: 'p', kind: 'local' }, terminalId: 'pane', segmentId: 's', segmentIds: ['s'], cwd: '/repo', session,
      lead: { kind: 'agent' }, roles: [] };
    let handbackReads = 0;
    const observations = createRoomObservations({
      context: () => room,
      read: async (_room, op) => {
        if (op !== 'room-handback') return { available: true };
        if (++handbackReads === 1) {
          if (mode === 'busy') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return { available: false };
        }
        return { available: true, run: { answer_text: '完整结论', needs_decision_json: JSON.stringify([{ question: '请拍板' }]) }, files: 1, checks: [] };
      },
      write: async () => true,
      feed: { run: async (_orig, rec) => written.push(rec), message: async () => true },
      ownerRun: () => null, report: err => errors.push(err.message), say: () => {},
    });
    const running = { key: 'run-1', dispatch: true, startedAt: 1, title: 'task', seat: 'docs' };
    await observations.observe(room.project, session, running, { type: 'dispatch-start' });
    const done = { ...running, done: true, finishedAt: 2 };
    const first = await observations.observe(room.project, session, done, { type: 'dispatch-end', needsDecision: true });
    assert.deepEqual(first, { available: false }, mode);
    assert.equal(written.length, 1, 'must not persist an empty handback while unavailable');
    if (mode === 'busy') assert.deepEqual(errors, ['SQLITE_BUSY']);

    // Retry re-reads room-handback and publishes the real report.
    const retry = await observations.observe(room.project, session, done, { type: 'dispatch-end', needsDecision: true });
    assert.equal(retry, undefined);
    assert.equal(handbackReads, 2);
    assert.equal(written.at(-1).handback.summary, '完整结论');
    assert.equal(observations.needsLeadNotice('run-1'), true);

    // Cold completion without a prior running observation also clears cache on unavailable and retries cleanly.
    handbackReads = 0;
    const cold = { key: 'run-2', dispatch: true, startedAt: 3, finishedAt: 4, done: true, title: 'cold', seat: 'docs' };
    assert.deepEqual(await observations.observe(room.project, session, cold, { type: 'dispatch-end', needsDecision: true }), { available: false });
    assert.equal(await observations.observe(room.project, session, cold, { type: 'dispatch-end', needsDecision: true }), undefined);
    assert.equal(observations.needsLeadNotice('run-2'), true);
  }
});

test('already-ended run re-read failure after segment switch preserves state and does not repeat say on recovery', async () => {
  for (const mode of ['unavailable', 'busy']) {
    const session = { terminalId: 'pane' }, said = [], errors = [];
    let segmentId = 'seg-1', failHandback = false;
    let holdGate = null;
    const room = () => ({ project: { id: 'p', kind: 'local' }, terminalId: 'pane', segmentId, segmentIds: ['seg-1', 'seg-2'],
      cwd: '/repo', session, lead: { kind: 'agent', seatName: '总指挥' }, roles: [] });
    const direct = { ownerMessageId: 'msg-1', readOnly: false, segmentId: 'seg-1', seat: 'docs', origin: 'owner' };
    const observations = createRoomObservations({
      context: room,
      read: async (_room, op) => {
        if (op !== 'room-handback') return { available: true };
        if (holdGate) await holdGate.promise;
        if (failHandback) {
          if (mode === 'busy') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return { available: false };
        }
        return { available: true, run: { answer_text: '完整结论', needs_decision_json: JSON.stringify([{ question: '请拍板' }]) }, files: 1, checks: [] };
      },
      write: async () => true,
      load: async () => [{ id: 'msg-1', segmentId: 'seg-1', roomId: 'pane', speaker: { kind: 'owner' } }],
      feed: { run: async () => {}, message: async () => true },
      ownerRun: () => direct,
      report: err => errors.push(err.message),
      say: (_origin, msg, replay) => said.push({ id: msg.id, replay }),
      stageReply: () => {},
    });
    const done = { key: 'run-seg', dispatch: true, startedAt: 1, finishedAt: 2, done: true, title: 'task', seat: 'docs' };

    // 1. Initial finish in seg-1 succeeds and reminds lead once.
    await observations.observe(room().project, session, done, { type: 'dispatch-end', needsDecision: true });
    assert.equal(observations.needsLeadNotice('run-seg'), true);
    assert.equal(said.length, 1);

    // 2. Segment switches to seg-2 and room-handback fails; needsLeadNotice stays true both mid-flight and after failure.
    segmentId = 'seg-2';
    failHandback = true;
    holdGate = Promise.withResolvers();
    const pending = observations.observe(room().project, session, done, { type: 'dispatch-end', needsDecision: true });
    await Promise.resolve();
    assert.equal(observations.needsLeadNotice('run-seg'), true, 'needsLeadNotice stays true while re-read is in flight');
    holdGate.resolve();
    holdGate = null;
    assert.deepEqual(await pending, { available: false }, mode);
    assert.equal(observations.needsLeadNotice('run-seg'), true, 'needsLeadNotice stays true after failed re-read');
    assert.equal(said.length, 1);
    if (mode === 'busy') assert.deepEqual(errors, ['SQLITE_BUSY']);

    // 3. Recovery retry in seg-2 succeeds without calling say a second time.
    failHandback = false;
    assert.equal(await observations.observe(room().project, session, done, { type: 'dispatch-end', needsDecision: true }), undefined);
    assert.equal(observations.needsLeadNotice('run-seg'), true);
    assert.equal(said.length, 1, 'same end must only notify once');
  }
});
