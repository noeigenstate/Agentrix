const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomLaunch, blockedByOf } = require('../electron/app/room-launch.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { confirmRoleStop } = require('../electron/app/room-host.cjs');
const { rosterRuns, reconcileRoster } = require('../electron/app/room-runs.cjs');
const dispatch = require('../integration/dispatch.cjs');

const runId = '9eaf2aae-3cb6-4149-b9c8-a071df424bd7';
const roles = [
  { id: 'lead', name: '总指挥', agent: 'codex', model: 'gpt-lead' },
  { id: 'review', name: '审查', agent: 'claude', model: 'claude-review' },
  { id: 'docs', name: '文档', agent: 'codex', model: 'gpt-docs' },
];

function setup(runs = [], overrides = {}) {
  const sent = [], stored = [], launched = [];
  const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles, leadSeat: 'lead', runs, conductor: true };
  const api = createRoomSend({
    scope: async () => scope,
    record: async (room, entry) => { stored.push(entry); return true; },
    intervene: async (...args) => { sent.push(args); return { status: 'delivered' }; },
    launch: async (room, role, options) => { launched.push({ role, options }); return { runId }; },
    ...overrides,
  });
  return { ...api, sent, stored, launched };
}

test('with conductor mode off the room lists no member and refuses a message to a role', async () => {
  const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles, leadSeat: 'lead', runs: [], conductor: false };
  const api = setup([], { scope: async () => scope });
  assert.deepEqual(await api.members('project', 'pane'), []);
  await assert.rejects(api.send('project', 'pane', { text: '看一下', targets: [{ seat: 'review' }] }), /指挥家模式已关闭/);
  assert.deepEqual([api.stored.length, api.sent.length, api.launched.length], [0, 0, 0], 'nothing was recorded, sent or started');
  scope.conductor = true;
  assert.deepEqual((await api.members('project', 'pane')).map(member => member.seat), ['lead', 'review', 'docs']);
});

test('members put the lead first and derive active and last run from this pane', async () => {
  const stuck = { runId, reason: 'silent', since: 25 };
  const api = setup([{ id: runId, seat: 'review', title: '复查', state: 'waiting', startedAt: 30, stuck }]);
  const members = await api.members('project', 'pane');
  assert.deepEqual(members.map(member => member.seat), ['lead', 'review', 'docs']);
  assert.deepEqual(members[1].running, [{ runId, title: '复查' }]);
  assert.equal(members[1].lastRunId, runId);
  assert.equal(members[2].lastRunId, null);
  assert.deepEqual({ awaiting: members[1].awaiting, stuck: members[1].stuck, presence: members[1].presence },
    { awaiting: true, stuck, presence: { state: 'online' } });
});

test('stop and resume waits for exact exit proof and resumes the same conversation once', async () => {
  const confirmation = Promise.withResolvers(), requested = Promise.withResolvers();
  const runs = [{ id: runId, cwd: '/project', title: '复查', seat: 'review', agent: 'claude', state: 'running' }];
  const api = setup(runs, {
    async stop(terminalId, callId) { requested.resolve([terminalId, callId]); return { status: 'queued' }; },
    async confirmStop(run) { assert.equal(run.id, runId); return confirmation.promise; },
  });
  const result = api.stopAndResume('project', 'pane', runId);
  assert.deepEqual(await requested.promise, ['pane', `dispatch:${runId}`]);
  assert.equal(api.launched.length, 0);
  await assert.rejects(api.stopAndResume('project', 'pane', runId), /正在结束并继续/);
  runs[0].state = 'stopped';
  confirmation.resolve({ started: { session: 'old-conversation' } });
  await result;
  assert.deepEqual(api.launched.map(({ options }) => options.previous.session), ['old-conversation']);
  await assert.rejects(api.stopAndResume('project', 'pane', runId), /运行已变化/);
});

test('a pending or unproved stop leaves the previous conversation alone', async () => {
  const run = { id: runId, cwd: '/project', seat: 'review', agent: 'claude', state: 'running', session: 'old-conversation' };
  const api = setup([run], { stop: async () => ({ status: 'delivered' }),
    confirmStop: (run, current) => confirmRoleStop(run, current, async () => ({ settled: true, ended: { reason: 'killed' } })) });
  await assert.rejects(api.stopAndResume('project', 'pane', runId), /未能确认/);
  assert.equal(api.launched.length, 0);
  let clock = 0, reads = 0;
  const proved = { settled: true, ended: { reason: 'killed' }, executionExited: true };
  assert.equal(await confirmRoleStop(run, () => true, async () => ++reads === 1 ? { ended: proved.ended } : proved,
    { now: () => clock, pause: async elapsed => { clock += elapsed; } }), proved);
});

test('records the original owner text and targets before delivering a marked follow-up', async () => {
  const api = setup([{ id: runId, seat: 'review', state: 'running' }]);
  const targets = [{ runId }, { seat: 'missing' }], messageId = randomUUID();
  const result = await api.send('project', 'pane', { text: '请看进度', targets, messageId });
  assert.equal(result.messageId, messageId);
  assert.equal(api.stored[0].speaker.kind, 'owner');
  assert.equal(api.stored[0].blocks[0].text, '请看进度');
  assert.deepEqual(api.stored[0].targets, targets);
  assert.equal(api.stored[0].id, result.messageId);
  assert.equal(api.sent[0][3], result.messageId);
  assert.match(api.sent[0][2], new RegExp(`^\\[Agentrix\\] 主人 @你（message_id=${result.messageId}）：\\n`));
  assert.deepEqual(result.deliveries.map(item => item.status), ['delivered', 'failed']);
  assert.ok(result.deliveries[1].reason);
});

test('invalid message IDs are rejected before recording or delivering', async () => {
  const api = setup();
  for (const messageId of [undefined, null, [runId], '', runId.slice(1), runId.toUpperCase(), `../${runId}`, `..\\${runId}`]) {
    await assert.rejects(api.send('project', 'pane', { messageId, text: '请复查', targets: [{ seat: 'review' }] }), /留言编号格式无效/);
  }
  assert.deepEqual([api.stored.length, api.launched.length], [0, 0]);
});

test('a concurrent send cannot reuse an ID until the first call settles', async () => {
  const saved = Promise.withResolvers(), messageId = randomUUID();
  let writes = 0;
  const api = setup([], { record: () => ++writes === 1 ? saved.promise : true });
  const send = () => api.send('project', 'pane', { messageId, text: '请复查', targets: [{ seat: 'review' }] });
  const first = send();
  await assert.rejects(send(), /留言编号重复/);
  saved.resolve(false);
  await assert.rejects(first, /无法保存消息/);
  assert.deepEqual([writes, api.launched.length], [1, 0]);
  assert.equal((await send()).messageId, messageId);
});

test('running and newly launched roles receive the validated room attachments', async () => {
  const images = ['data:image/png;base64,aGVsbG8='];
  const api = setup([{ id: runId, seat: 'review', state: 'running' }]);
  const result = await api.send('project', 'pane', { text: '', images, targets: [{ seat: 'docs' }, { seat: 'review' }] });
  assert.deepEqual(result.deliveries.map(item => item.status), ['started', 'delivered']);
  assert.deepEqual(api.launched[0].options.images, images);
  assert.deepEqual(api.sent[0][4], images);
  await assert.rejects(api.send('project', 'pane', { text: '', images: ['C:/outside.png'], targets: [{ seat: 'docs' }] }));
});

test('image refusal keeps the owner text and picture, and SSH validates image format and tool support', async () => {
  const payload = { text: '保留原文', images: ['data:image/png;base64,AQID'], targets: [{ seat: 'docs' }] };
  const room = { project: { id: 'p' }, roles, conductor: true, runs: [{ id: runId, seat: 'docs', state: 'running', agent: 'unregistered' }] };
  const api = setup([], { scope: () => room });
  const { deliveries } = await api.send('p', 'pane', payload);
  assert.match(deliveries[0].reason, /这个角色收不了图片.*工具/);
  assert.deepEqual(api.stored[0].blocks[0], { kind: 'text', text: payload.text });
  assert.equal(api.stored[0].blocks[1].items[0].src, payload.images[0]);
  assert.equal(api.sent.length, 0);
  room.project.kind = 'ssh';
  await assert.rejects(api.send('p', 'pane', payload), /只支持发送 PNG、JPEG 或 WebP 格式的图片/);
  const validPng = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64');
  const sshRefusal = await api.send('p', 'pane', { ...payload, images: [validPng] });
  assert.match(sshRefusal.deliveries[0].reason, /这个角色收不了图片.*工具/);
});

test('resumes a finished role and falls back to a new read-only run only on explicit resume failure', async () => {
  let attempts = 0;
  const options = [];
  const api = setup([{ id: runId, seat: 'review', state: 'done', session: 'old-session' }], {
    launch: async (room, role, request) => {
      options.push(request);
      if (++attempts === 1) return { resumeUnavailable: true };
      return { runId };
    },
  });
  const result = await api.send('project', 'pane', { text: '继续', targets: [{ seat: 'review' }] });
  assert.equal(options[0].previous.session, 'old-session');
  assert.equal(options[1].previous, null);
  assert.equal(options[1].includeBackground, true);
  assert.ok(options.every(item => item.readOnly));
  assert.equal(result.deliveries[0].status, 'started');
});

test('an ended role with a stale active row wakes in its last session when addressed', async () => {
  const prior = { id: runId, seat: 'review', agent: 'claude', session: 'previous-session', state: 'running', startedAt: 100 };
  const runs = rosterRuns({ segmentId: 'segment' }, [prior], [prior], new Map(),
    [{ ...prior, endedAt: 150, reason: 'exit', exitCode: 0 }]);
  const api = setup(runs);
  assert.deepEqual((await api.members('project', 'pane'))[1].running, []);
  const { deliveries } = await api.send('project', 'pane', { text: '接着看', targets: [{ seat: 'review' }] });
  assert.equal(deliveries[0].status, 'resumed');
  assert.equal(api.launched[0].options.previous.session, 'previous-session');
  assert.equal(api.sent.length, 0);
});

test('an unconfirmed run holds the owner input until startup is confirmed', async () => {
  const confirmation = Promise.withResolvers(), waiting = Promise.withResolvers();
  const api = setup([{ id: runId, seat: 'review', state: 'starting' }], {
    awaitStart: (_room, id) => { waiting.resolve(id); return confirmation.promise; },
  });
  const sending = api.send('project', 'pane', { text: '启动后继续', targets: [{ seat: 'review' }] });
  assert.equal(await waiting.promise, runId);
  assert.equal(api.stored.length, 1);
  assert.equal(api.sent.length, 0);
  confirmation.resolve(true);
  assert.equal((await sending).deliveries[0].status, 'delivered');
  assert.equal(api.sent.length, 1);
  assert.equal(api.launched.length, 0);
});

test('the room wakes a role when its board and receipt show the old worker has gone', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-room-gone-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initMemoryTestGit(root);
  const store = dispatch.detachedRuns(root, true);
  const started = dispatch.dispatchEvent('started', runId, { agent: 'claude', model: 'claude-review', effort: 'high', fast: false,
    routing: { verdict: 'unverified', unverified: [], fallback: false }, pid: 'broker', session: 'old-thread' });
  store.create({ id: runId, cwd: root, createdAt: Date.now(), started });
  const runs = await reconcileRoster([{ id: runId, seat: 'review', state: 'running', agent: 'claude', cwd: root }], {
    readRun: run => dispatch.readDetachedRun(store, run.id, { env: {} }),
  });
  const api = setup(runs);
  const { deliveries } = await api.send('project', 'pane', { text: '接着看', targets: [{ seat: 'review' }] });
  assert.equal(deliveries[0].status, 'resumed');
  assert.equal(api.launched[0].options.previous.session, 'old-thread');
  assert.equal(store.read(runId, { fresh: true }).ended.reason, 'lost');
});

test('direct roles follow their access tier and reserve the writer', async t => {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'room-launch-')), cwd = path.join(root, 'repo');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const terminalId = 'pane', bootstrapFile = path.join(root, 'dispatch.json');
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1,
    projectId: terminalId, projectPath: cwd, sessionKey: 'fixture-key', pipeName: 'fixture' }), { mode: 0o600 });
  fs.writeFileSync(bootstrapFile + '.seats', JSON.stringify({
    docs: { model: 'gpt-5.4', effort: 'high' }, review: { model: 'sonnet', effort: 'high' },
  }));
  const launch = createRoomLaunch({ integrationDir: path.resolve(__dirname, '../integration'), tempRoot: root,
    current: () => true, report: assert.fail, admit(_room, run) {
      assert.equal(run.origin, 'owner');
      assert.deepEqual(run.allow, run.readOnly ? [] : ['**']);
      return true;
    } });
  const room = { cwd, roles, runs: [], project: { kind: 'local' }, conductor: true, session: { agent: 'codex', bootstrapFile } };
  const parsed = [];
  let receipts;
  t.mock.method(dispatch, 'startDetached', async (argv, { env, store, roleArtifacts, beforeLaunch, onEvent }) => {
    receipts = store;
    const options = dispatch.argumentsOf(argv, env), id = randomUUID();
    const images = await require('../electron/features/agents/dispatch-memory.cjs').roomImages(roleArtifacts.folder);
    parsed.push({ agent: options.agent, readOnly: options.readOnly, allow: options.allow, resume: options.resume, images });
    store.create({ id, argv, cwd, out: options.out, createdAt: Date.now(), roleArtifacts });
    await beforeLaunch();
    onEvent({ id, type: 'dispatch.started' });
  });
  for (const role of roles.slice(1)) {
    for (const session of [undefined, 'previous-session']) {
      const images = ['data:image/png;base64,AQID'];
      const result = await launch(room, role, { messageId: randomUUID(), text: '请复查', images,
        previous: session && { agent: role.agent, cwd, session, readOnly: false, allow: ['src/**'] } });
      assert.match(result.runId ?? '', /^[\da-f-]{36}$/, result.reason);
      assert.deepEqual(parsed.at(-1), { agent: role.agent, readOnly: true, allow: [], resume: session, images });
      // One task per role: while the run lives a new message joins it; once its receipt settles the seat is free.
      const again = await launch(room, role, { messageId: randomUUID(), text: '再看', images: [] });
      assert.deepEqual(again.busyRun, { id: result.runId, seat: role.id, title: `${role.name} · 回答主人`, state: 'starting' });
      await receipts.update(result.runId, { settled: true, exitCode: 0 });
    }
  }
  const writer = { ...roles[2], access: 'all' }, request = { messageId: randomUUID(), text: '修改说明' };
  const answer = await launch(room, writer, request);
  assert.ok(answer.runId);
  assert.deepEqual(parsed.at(-1).allow, ['**']);
  assert.equal(parsed.at(-1).readOnly, false);
  const blocked = await launch(room, { ...roles[1], access: 'all' }, request);
  assert.deepEqual(blocked.blockedBy, { seat: 'docs', name: '文档' });
  // The writer's own seat joins its run instead of queueing behind it.
  assert.equal((await launch(room, writer, request)).busyRun?.id, answer.runId);
});

test('offline mail keeps its reason and original image through recovery; expiry and withdrawal affect only their target', async t => {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'room-pending-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = 100;
  const team = roles.map(role => ({ ...role, access: 'scoped', presence: { state: 'offline', reason: 'not_logged_in' } }));
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', runs: [], roles: team, leadSeat: 'lead', conductor: true };
  const changes = [], images = ['data:image/png;base64,AQID'];
  const options = { scope: () => room, now: () => now, pendingDirectory: directory, scheduleTimer: () => ({}), previewImage: () => 'thumbnail',
    completeTargets: (_room, entry, deliveries) => changes.push({ id: entry.id, deliveries }) };
  const sender = setup([], options), targets = [{ seat: 'docs' }, { seat: 'review' }];
  const result = await sender.send('p', 't', { targets, text: '看原图', images });
  assert.deepEqual(result.deliveries.map(item => [item.status, item.reason, item.expiresAt]), Array(2).fill(['waiting', '它用的命令行工具没登录', 86400100]));
  team[2].presence = { state: 'online' };
  const recovered = setup([], options);
  for (const api of [recovered, sender]) {
    await assert.rejects(api.send('p', 't', { messageId: result.messageId, targets, text: '不能覆盖原文' }), /留言编号重复/);
    assert.deepEqual([api.stored.length, api.launched.length, changes.length], [api === sender ? 1 : 0, 0, 1]);
  }
  await assert.rejects(recovered.withdraw('wrong', 't', result.messageId, targets[0]));
  await recovered.withdraw('p', 't', result.messageId, targets[1]);
  await Promise.all([recovered.refreshRoom('p', 't'), recovered.refreshRoom('p', 't')]);
  assert.deepEqual(recovered.launched.map(item => [item.options.images, item.options.readOnly]), [[images, true]]);
  assert.equal(changes.at(-1).id, result.messageId);
  assert.deepEqual(changes.at(-1).deliveries.map(item => [item.status, item.accessNote]), [['started', 'scope_required'], ['withdrawn', undefined]]);
  const expiring = await recovered.send('p', 't', { targets: [targets[1]], text: '是否上线' });
  now += 86400000;
  await recovered.refreshRoom('p', 't');
  assert.deepEqual(changes.at(-1), { id: expiring.messageId, deliveries: [{ target: targets[1], runId: null, status: 'failed', reason: '等了 24 小时仍未上线' }] });
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('a recovered uppercase message ID reserves its lowercase ID through withdrawal and restart', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pending-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const team = roles.map(role => ({ ...role, presence: { state: 'offline' } }));
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: team, runs: [], conductor: true };
  const options = { scope: () => room, pendingDirectory: directory, scheduleTimer: () => ({}) };
  const targets = [{ seat: 'review' }, { seat: 'docs' }];
  const sender = setup([], options);
  await sender.send('p', 't', { messageId: runId, text: '原文', targets });
  sender.dispose();
  const file = path.join(directory, runId + '.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.unlinkSync(file);
  record.entry.id = runId.toUpperCase();
  fs.writeFileSync(path.join(directory, record.entry.id + '.json'), JSON.stringify(record), { mode: 0o600 });
  for (const target of targets) {
    const recovered = setup([], options);
    await assert.rejects(recovered.send('p', 't', { messageId: runId, text: '不能覆盖原文', targets }), /留言编号重复/);
    await recovered.withdraw('p', 't', runId, target);
    recovered.dispose();
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('offline retries during SSH image upload and launch keep the first 24-hour deadline', async () => {
  const role = { ...roles[2], presence: { state: 'offline', reason: 'not_logged_in' } };
  const room = { project: { id: 'p', kind: 'ssh' }, terminalId: 't', segmentId: 's', roles: [role], runs: [], conductor: true };
  let now = 100, latest, uploaded = false;
  const api = setup([], { scope: () => room, now: () => now,
    uploadRemoteImages: () => uploaded ? { status: 'ok', imageIds: ['image'] } : { status: 'offline', reason: 'ssh' },
    launch: () => ({ offline: 'not_logged_in' }), completeTargets: (_room, _entry, items) => { latest = items[0]; } });
  const { deliveries: [waiting] } = await api.send('p', 't', { text: '看图', images: ['data:image/png;base64,iVBORw0KGgoA'], targets: [{ seat: role.id }] });
  role.presence.state = 'online';
  now = waiting.expiresAt - 2;
  await api.refreshRoom('p', 't');
  assert.deepEqual(latest, { ...waiting, reason: '远程电脑连不上' });
  uploaded = true;
  now++;
  await api.refreshRoom('p', 't');
  assert.deepEqual(latest, waiting);
  now++;
  await api.refreshRoom('p', 't');
  assert.deepEqual([latest.status, latest.reason], ['failed', '等了 24 小时仍未上线']);
});

test('reopened offline mail resolves seat and run aliases once, including an interrupted delivery', async t => {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'room-alias-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const role = { ...roles[2], presence: { state: 'offline' } };
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [role], conductor: true, runs: [{ id: runId, seat: role.id, state: 'ended' }] };
  let latest;
  const options = { scope: () => room, pendingDirectory: directory, scheduleTimer: () => ({}), completeTargets: (_room, _entry, items) => { latest = items; } };
  const targets = [{ seat: role.id }, { runId }];
  for (const interrupted of [false, true]) {
    role.presence = { state: 'offline' };
    const sender = setup([], options);
    const { messageId, deliveries } = await sender.send('p', 't', { targets, text: '请回复' });
    assert.deepEqual(deliveries.map(item => item.status), ['waiting', 'waiting']);
    if (interrupted) {
      const file = path.join(directory, messageId + '.json');
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...record, inFlight: 0 }));
    }
    role.presence = { state: 'online' };
    const recovered = setup([], options);
    await recovered.refreshRoom('p', 't');
    assert.equal(recovered.launched.length, interrupted ? 0 : 1);
    assert.deepEqual(latest.map(item => item.target), targets);
    assert.deepEqual(latest.map(item => item.status), Array(2).fill(interrupted ? 'unknown' : 'started'));
    if (interrupted) assert.equal(latest[0].reason, '上次投递中断，无法确认是否送达。');
    assert.deepEqual(fs.readdirSync(directory), []);
  }
});

test('a queued owner writer starts automatically after the registered writer ends', async () => {
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [{ ...roles[2], access: 'all' }], runs: [], conductor: true };
  let blocker = { seat: 'review', name: '审查' }, starts = 0, latest;
  const api = setup([], { scope: () => room, blockedWriter: () => blocker, completeTargets: (_room, _entry, items) => { latest = items[0]; },
    launch(_room, _role, request) {
      if (blocker) return { blockedBy: blocker };
      assert.equal(request.readOnly, false); starts++; return { runId };
    } });
  await api.send('p', 't', { targets: [{ seat: 'docs' }], text: '更新' });
  assert.deepEqual(latest.blockedBy, blocker);
  assert.equal(latest.reason, '审查正在改文件');
  await api.refreshRoom('p', 't');
  assert.equal(starts, 0);
  blocker = null;
  await api.refreshRoom('p', 't');
  assert.equal(starts, 1);
  assert.deepEqual(latest, { target: { seat: 'docs' }, runId, status: 'started' });
});

// The owner marked the lead and two roles at once: the lead got the words its own way, so the room records one owner message, as the lead's too,
// with both roles as its targets, and each role gets it once. The window draws that message only in the lead's conversation.
test('one send to the lead and two roles is one owner record with every target, and each role receives it once', async () => {
  const api = setup([{ id: runId, seat: 'review', state: 'running' }]);
  const result = await api.send('project', 'pane', { text: '目前还有遗留问题吗', targets: [{ seat: 'review' }, { seat: 'docs' }], withLead: true });
  assert.deepEqual(api.stored.map(entry => [entry.speaker.kind, entry.blocks[0].text, entry.targets, entry.withLead]),
    [['owner', '目前还有遗留问题吗', [{ seat: 'review' }, { seat: 'docs' }], true]]);
  assert.deepEqual([api.sent.map(args => args[1]), api.launched.map(item => item.role.id)], [[`dispatch:${runId}`], ['docs']], 'each role once, the lead never');
  assert.deepEqual(result.deliveries.map(item => item.status), ['delivered', 'started']);
  const plain = setup();
  await plain.send('project', 'pane', { text: '只给文档', targets: [{ seat: 'docs' }] });
  assert.equal('withLead' in plain.stored[0], false, 'a message to roles alone is the room’s own');
  await assert.rejects(plain.send('project', 'pane', { text: 'x', targets: [{ seat: 'docs' }], withLead: 'yes' }), /无效/);
});

test('does not deliver when the project record and queue both reject the owner message', async () => {
  const api = setup([], { record: async () => false });
  await assert.rejects(api.send('project', 'pane', { text: '保留内容', targets: [{ seat: 'docs' }] }), /记录/);
  assert.equal(api.launched.length, 0);
});

test('a failed queue write fails only unsaved recipients and leaves no work for refresh or restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pendingDirectory = path.join(root, 'pending'), published = [];
  const docs = { ...roles[2], presence: { state: 'offline' } };
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [roles[1], docs, { ...docs, id: 'writer', presence: null }],
    conductor: true, runs: [{ id: runId, seat: 'review', state: 'running' }] };
  let writable = false;
  const options = { scope: () => room, pendingDirectory, scheduleTimer: () => ({}),
    completeTargets(_room, _entry, items) {
      if (!writable) throw new Error('receipt unavailable');
      published.push(items);
    } };
  const api = setup([], { ...options, launch: () => ({ blockedBy: { seat: 'review', name: '审查' } }) });
  await api.refreshRoom('p', 't');
  fs.writeFileSync(pendingDirectory, '');
  const send = (...targets) => api.send('p', 't', { text: '请复查', targets });
  const failed = seat => ({ target: { seat }, runId: null, status: 'failed', reason: '没能存下待投递留言。' });
  assert.deepEqual((await send({ seat: 'docs' })).deliveries, [failed('docs')]);
  writable = true;
  await api.refreshRoom('p', 't');
  assert.deepEqual(published, [[failed('docs')]]);
  const result = await send({ seat: 'review' }, { seat: 'docs' }, { seat: 'writer' });
  assert.deepEqual(result.deliveries, [{ target: { seat: 'review' }, runId, status: 'delivered' }, failed('docs'), failed('writer')]);
  assert.deepEqual(published.at(-1), result.deliveries);
  fs.unlinkSync(pendingDirectory);
  docs.presence.state = 'online';
  await api.refreshRoom('p', 't');
  api.dispose();
  const reopened = setup([], options);
  await reopened.refreshRoom('p', 't');
  assert.deepEqual([api.sent.length, published.length, reopened.launched.length], [1, 2, 0]);
});

test('a seat with an older running role and newer completed role uses the running role', async () => {
  const api = setup([{ id: runId, seat: 'review', state: 'running', startedAt: 10 },
    { id: 'newer', seat: 'review', state: 'done', startedAt: 20 }]);
  const result = await api.send('project', 'pane', { text: '请报告', targets: [{ seat: 'review' }, { runId }] });
  assert.deepEqual(result.deliveries.map(item => item.runId), [runId, runId]);
  assert.equal(api.sent.length, 1);
  assert.equal(api.launched.length, 0);
});

test('delivers a single message to more than three targets while rejecting empty or malformed targets', async () => {
  const team = [
    ...roles,
    { id: 'backend', name: '后端', agent: 'codex', model: 'gpt-backend' },
    { id: 'frontend', name: '前端', agent: 'claude', model: 'claude-frontend' },
    { id: 'qa', name: '测试', agent: 'codex', model: 'gpt-qa' },
  ];
  const runs = [
    { id: runId, seat: 'review', state: 'running', startedAt: 10 },
    { id: 'run-backend', seat: 'backend', state: 'waiting', startedAt: 20 },
  ];
  const launched = [];
  const api = setup(runs, {
    scope: async () => ({ project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles: team, leadSeat: 'lead', runs, conductor: true }),
    launch: async (room, role, options) => { launched.push({ role, options }); return { runId: `started-${role.id}` }; },
  });
  const targets = [{ seat: 'review' }, { seat: 'docs' }, { runId: 'run-backend' }, { seat: 'frontend' }, { seat: 'qa' }];
  const result = await api.send('project', 'pane', { text: '同步进度', targets });
  assert.deepEqual(api.stored[0].targets, targets);
  assert.deepEqual(result.deliveries.map(item => [item.status, item.runId]), [
    ['delivered', runId],
    ['started', 'started-docs'],
    ['delivered', 'run-backend'],
    ['started', 'started-frontend'],
    ['started', 'started-qa'],
  ]);
  assert.equal(api.sent.length, 2);
  assert.deepEqual(launched.map(item => item.role.id), ['docs', 'frontend', 'qa']);

  const invalid = [undefined, null, 'review', [], [null], [{}], [{ seat: '' }], [{ seat: 'bad target!' }], [{ seat: 'review', runId }], [{ other: 'review' }]];
  for (const badTargets of invalid) {
    await assert.rejects(api.send('project', 'pane', { text: '同步进度', targets: badTargets }), /请至少选择 1 个角色/);
  }
  assert.equal(api.stored.length, 1);
  assert.equal(api.sent.length, 2);
  assert.equal(launched.length, 3);
});

test('blockedByOf falls back to seat when worker title is null, empty or whitespace', () => {
  const room = { roles, runs: [] };
  assert.deepEqual(blockedByOf({ id: runId, seat: 'ops', title: '' }, room), { seat: 'ops', name: 'ops' });
  assert.deepEqual(blockedByOf({ id: runId, seat: 'ops', title: '   ' }, room), { seat: 'ops', name: 'ops' });
  assert.deepEqual(blockedByOf({ id: runId, seat: 'ops', title: null }, room), { seat: 'ops', name: 'ops' });
  assert.deepEqual(blockedByOf({ id: runId, seat: 'ops', title: '部署任务' }, room), { seat: 'ops', name: '部署任务' });
  assert.deepEqual(blockedByOf({ id: runId, seat: 'review', title: '' }, room), { seat: 'review', name: '审查' });
});
