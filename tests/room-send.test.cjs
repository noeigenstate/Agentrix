const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomLaunch, blockedByOf } = require('../electron/app/room-launch.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createImageTools } = require('../electron/app/images.cjs');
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
  const runs = [{ id: runId, cwd: '/project', title: '复查', seat: 'review', agent: 'claude', state: 'running', session: 'earlier-conversation' }];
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
  await assert.rejects(api.stopAndResume('project', 'pane', runId), /这项任务的状态已经变了/);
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

test('a recorded message ID is refused before storage or delivery, including after restart', async () => {
  const messageId = randomUUID(), payload = { messageId, text: '原文', targets: [{ seat: 'review' }] };
  let recorded;
  const sent = ({ projectId, terminalId }, id) => projectId === 'project' && terminalId === 'pane' && id === recorded;
  const first = setup([], { sent });
  recorded = (await first.send('project', 'pane', payload)).messageId;
  await assert.rejects(first.send('project', 'pane', payload), /留言编号重复。/);
  const reopened = setup([], { sent: async (...args) => sent(...args) });
  await assert.rejects(reopened.send('project', 'pane', { ...payload, targets: [{ seat: 'docs' }] }), /留言编号重复。/);
  assert.deepEqual([first.stored.length, first.launched.length, reopened.stored.length, reopened.launched.length], [1, 1, 0, 0]);
});

test('a send binds its conversation before the pending directory loads', async t => {
  const files = Promise.withResolvers();
  t.mock.method(fs.promises, 'readdir', () => files.promise, { times: 1 });
  const room = { project: { id: 'p' }, segmentId: 'old', roles, conductor: true, runs: [] };
  const api = setup([], { pendingDirectory: path.join(os.tmpdir(), randomUUID()), scope: () => room });
  const sending = api.send('p', 't', { text: '旧对话', targets: [{ seat: 'review' }] });
  room.segmentId = 'new';
  files.resolve([]);
  await assert.rejects(sending, /这里已经换成新的对话/);
  assert.deepEqual([api.stored.length, api.sent.length, api.launched.length], [0, 0, 0]);
});

test('a lead switch during submission keeps the conversation and uses the new roster', async () => {
  const room = { project: { id: 'p' }, segmentId: 'old', roles, conductor: true, runs: [] };
  const api = setup([], { scope: () => room, current: snapshot => snapshot.segmentId === room.segmentId,
    sent() { Object.assign(room, { segmentId: 'middle', segmentIds: ['old', 'middle'] }); return false; },
    previewImage(src) {
      Object.assign(room, { segmentId: 'new', segmentIds: ['old', 'middle', 'new'], leadSeat: 'docs', runs: [{ id: runId, seat: 'review', state: 'running' }] });
      return src;
    } });
  const result = await api.send('p', 't', { text: '原对话', images: ['data:image/png;base64,AQID'], targets: [{ seat: 'review' }] });
  assert.deepEqual([api.stored[0].segmentId, result.deliveries[0].status, api.sent[0][1]], ['new', 'delivered', `dispatch:${runId}`]);
});

for (const kind of ['local', 'ssh']) for (const change of ['reconnect', 'switch']) {
  test(`a slow first preview keeps submission order through a ${kind} ${change}`, async () => {
    const preview = Promise.withResolvers(), release = Promise.withResolvers(), checked = Promise.withResolvers();
    const room = { project: { id: 'p', kind }, roles, conductor: true, segmentId: 'a', runs: [], leadSeat: 'lead' };
    const targets = [{ seat: 'docs' }], first = randomUUID(), second = randomUUID(), starts = [];
    const api = setup([], { scope: () => structuredClone(room), current: saved => saved.segmentId === room.segmentId,
      sent(_input, id) { if (id === second) checked.resolve(); },
      previewImage(src) { preview.resolve(); return release.promise.then(() => src); },
      uploadRemoteImages: () => ({ status: 'ok', imageIds: ['image'] }),
      launch(_room, role, { messageId }) {
        starts.push(messageId);
        room.runs.push({ id: runId, seat: role.id, state: 'running' });
        return { runId };
      } });
    const one = api.send('p', 't', { targets, text: '图', messageId: first, images: ['data:image/webp;base64,UklGRiQAAABXRUJQ'] });
    await preview.promise;
    Object.assign(room, { segmentId: 'b', segmentIds: ['a', 'b'], leadSeat: change === 'switch' ? 'review' : 'lead' });
    const two = api.send('p', 't', { targets, text: '补充', messageId: second });
    await checked.promise;
    release.resolve();
    await Promise.all([one, two]);
    assert.deepEqual(api.stored.map(entry => entry.id), [first, second]);
    assert.deepEqual([starts, api.sent.map(args => args[3])], [[first], [second]]);
  });
}

for (const change of ['timeout', 'close', 'new conversation']) test(`a stuck WebP preview releases queued mail on ${change}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const decoding = Promise.withResolvers();
  const empty = () => ({ isEmpty: () => true });
  const { roomPreview } = createImageTools({ nativeImage: { createFromDataURL: empty, createFromBuffer: empty },
    previewResources: { hasUrl: () => false }, BrowserWindow: { fromWebContents: webContents => ({ webContents }) } });
  const image = 'data:image/webp;base64,' + fs.readFileSync(path.join(__dirname, '../docs/images/demo.webp'), 'base64');
  const runs = ['docs', 'review'].map(seat => ({ seat, id: seat, state: 'running' }));
  const room = { project: { id: 'p' }, roles, conductor: true, runs, segmentId: 'old' };
  const api = setup([], { scope: () => room,
    previewImage: src => roomPreview({ executeJavaScript() { decoding.resolve(); return new Promise(() => {}); } }, src) });
  const send = (text, seat = 'docs', images) => api.send('p', 't', { text, targets: [{ seat }], images });
  const first = send('图', 'docs', [image]);
  await decoding.promise;
  const results = Promise.allSettled([first, send('同'), send('另', 'review')]);
  if (change === 'timeout') {
    t.mock.timers.tick(10_000);
    const entries = (await results).map(result => result.value?.messageId);
    assert.deepEqual([api.stored.map(entry => entry.id), api.sent.map(args => args[3])], [entries, entries]);
    assert.deepEqual([api.stored[0].blocks[1], api.sent[0][4]], [{ kind: 'images', items: [], count: 1, omitted: true }, [image]]);
    return;
  }
  if (change === 'close') await api.forgetTerminal('t');
  room.segmentId = 'new';
  const fresh = send('新');
  const error = change === 'close' ? '项目或窗格已关闭。' : '这里已经换成新的对话，消息没有发出。';
  assert.deepEqual((await results).map(result => result.reason?.message), [error, error, error]);
  assert.deepEqual([(await fresh).deliveries[0].status, api.stored.map(entry => entry.segmentId), api.sent.length], ['delivered', ['new'], 1]);
});

test('an authorized refusal revokes only that run while another broadcast receipt is pending', async () => {
  const slow = Promise.withResolvers(), refused = Promise.withResolvers(), revoked = [], messageId = randomUUID();
  const api = setup([{ id: runId, seat: 'review', state: 'running' }, { id: 'docs', seat: 'docs', state: 'running' }], {
    revoke: (room, id, run) => revoked.push([room.terminalId, id, run]),
    intervene(_pane, call, _text, id) {
      if (call === `dispatch:${runId}`) return slow.promise;
      if (id !== messageId) return { status: 'unknown' };
      refused.resolve();
      return { status: 'rejected' };
    } });
  const targets = [{ seat: 'docs' }, { seat: 'review' }];
  const sending = api.send('project', 'pane', { text: '群发', targets, messageId });
  await refused.promise;
  // The refusal takes effect while review is still busy.
  await api.send('project', 'pane', { text: '补充', targets: [targets[0]] });
  assert.deepEqual(revoked, [['pane', messageId, 'docs']]);
  slow.resolve({ status: 'delivered' });
  assert.deepEqual((await sending).deliveries.map(item => item.status), ['failed', 'delivered']);
});

test('late rejection after SSH queuing publishes the original quote, targets and picture count even with a partial read', async () => {
  const late = Promise.withResolvers(), revised = Promise.withResolvers();
  const targets = [{ seat: 'review' }], text = '> **审查**：\n> 上次的问题\n\n请看截图';
  const room = { project: { id: 'p', kind: 'ssh' }, roles, conductor: true, segmentId: 's', runs: [{ id: runId, seat: 'review', state: 'running' }] };
  const api = setup([], { scope: () => room, previewImage: () => 'thumbnail',
    intervene: () => ({ status: 'queued', late: late.promise }),
    latest: () => ({ id: sent.messageId, deliveries: sent.deliveries }),
    completeTargets(_room, entry, deliveries) { if (deliveries[0].status === 'failed') revised.resolve({ ...entry, deliveries }); },
  });
  const sent = await api.send('p', 't', { text, images: ['data:image/png;base64,iVBORw0KGgoA'], targets });
  late.resolve({ status: 'rejected', reason: '拒收' });
  const result = await revised.promise;
  assert.deepEqual([sent.deliveries[0].status, result.id, result.targets, result.deliveries[0].reason], ['queued', sent.messageId, targets, '拒收']);
  assert.deepEqual(result.blocks, [{ kind: 'text', text }, { kind: 'images', items: [{ status: 'ready', src: 'thumbnail' }], count: 1 }]);
});

test('startup and inbox failures revoke only after authorization', async () => {
  const revoked = [];
  for (const state of ['denied', 'starting', 'failed', 'throw']) {
    const api = setup([{ id: runId, seat: 'review', state: state === 'starting' ? 'starting' : 'running' }], {
      authorize: () => state !== 'denied', awaitStart: () => false, revoke: () => revoked.push(state),
      intervene() { if (state === 'throw') throw new Error('inbox'); return { status: 'failed' }; } });
    const result = await api.send('project', 'pane', { text: '请看', targets: [{ runId }] });
    assert.equal(result.deliveries[0].status, 'failed');
  }
  assert.deepEqual(revoked, ['starting', 'failed', 'throw']);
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

for (const change of ['permissions', 'removed', 'lead', 'disabled', 'start failed']) {
  test(`a send behind another rechecks the seat and run when its turn comes: ${change}`, async () => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), saved = Promise.withResolvers();
    const role = { ...roles[1], access: 'all' }, calls = [];
    const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [role], runs: [], conductor: true };
    const api = setup([], { scope: () => structuredClone(room), awaitStart: () => false,
      record(_room, entry) { if (entry.blocks[0].text === 'two') saved.resolve(); return true; },
      launch(_room, member, request) {
        calls.push([member.model, request.readOnly]);
        if (calls.length > 1) return { runId };
        if (change === 'start failed') room.runs.push({ seat: role.id, id: runId, state: 'starting' });
        entered.resolve();
        return release.promise;
      } });
    const send = text => api.send('p', 't', { targets: [{ seat: role.id }], text });
    const first = send('one');
    await entered.promise;
    const second = send('two');
    await saved.promise;
    room.runs = [];
    if (change === 'permissions') Object.assign(role, { model: 'replacement', access: 'read' });
    if (change === 'removed') room.roles = [];
    if (change === 'lead') room.leadSeat = role.id;
    if (change === 'disabled') room.conductor = false;
    release.resolve({ reason: 'ended' });
    await first;
    const allowed = change === 'permissions' || change === 'start failed';
    assert.equal((await second).deliveries[0].status, allowed ? 'started' : change === 'disabled' ? 'waiting' : 'failed', change);
    assert.deepEqual(calls.slice(1), allowed ? [[role.model, role.access !== 'all']] : [], change);
    api.dispose();
  });
}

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
      assert.deepEqual(again.busyRun, { id: result.runId, seat: role.id, title: `${role.name} · 回答主人`, state: 'starting', ...(session && { session }) });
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

function offlineQueue(t) {
  const pendingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-pending-'));
  t.after(() => fs.rmSync(pendingDirectory, { recursive: true, force: true }));
  const role = { ...roles[2], presence: { state: 'offline' } }, updates = new Map(), reports = [];
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [role, roles[1]], runs: [], conductor: true };
  const open = overrides => setup([], { pendingDirectory, scheduleTimer: () => ({}), scope: () => room,
    completeTargets: (_room, entry, items) => updates.set(entry.id, items), report: error => reports.push(error), ...overrides });
  const api = open();
  const add = async () => (await api.send('p', 't', { targets: [{ seat: role.id }], text: '请看' })).messageId;
  const file = id => path.join(pendingDirectory, id + '.json');
  return { api, add, open, file, role, room, pendingDirectory, updates, reports };
}

test('startup leaves another instance free to rename its pending mail', async t => {
  const f = offlineQueue(t), messageId = randomUUID(), rename = fs.promises.rename;
  let renamed = false;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (renamed || JSON.parse(fs.readFileSync(from)).entry.deliveries[0].status !== 'waiting') return rename(from, to);
    const second = f.open();
    await second.hasPending(messageId);
    second.dispose();
    await rename(from, to);
    renamed = true;
  });
  const result = await f.api.send('p', 't', { messageId, targets: [{ seat: f.role.id }], text: '请看' });
  assert.equal(result.deliveries[0].status, 'waiting');
  assert.deepEqual([renamed, fs.existsSync(f.file(messageId))], [true, true]);
});

test('startup removes only stale incomplete replacements of pending mail', async t => {
  const f = offlineQueue(t), id = await f.add(), file = f.file(id);
  f.api.dispose();
  const temporary = file + '.' + randomUUID(), other = file + '.part', archived = temporary + '.corrupt';
  for (const name of [temporary, other, archived]) fs.writeFileSync(name, '{"projectId":', { mode: 0o600 });
  const stale = new Date(Date.now() - 120_000);
  fs.utimesSync(temporary, stale, stale);
  const api = f.open({ saved: () => null });
  await api.refreshRoom('p', 't');
  assert.deepEqual([temporary, file, other, archived].map(name => fs.existsSync(name)), [false, true, true, true]);
});

test('a crash during a first broadcast distinguishes startup from an interrupted inbox', async t => {
  const f = offlineQueue(t), waiting = Promise.withResolvers(), contacted = Promise.withResolvers(), held = Promise.withResolvers();
  const targets = [{ seat: 'docs' }, { seat: 'review' }, { runId }];
  const runs = [{ id: 'starting', seat: 'docs', state: 'starting' }, { id: runId, seat: 'review', state: 'running' }];
  const scope = () => ({ project: { id: 'p' }, terminalId: 't', segmentId: 's', roles, conductor: true, runs });
  const first = f.open({ scope, awaitStart() { waiting.resolve(); return held.promise; },
    async intervene() { contacted.resolve(); await held.promise; return { status: 'delivered' }; } });
  const messageId = randomUUID();
  const sending = first.send('p', 't', { text: '群发', targets, messageId });
  await Promise.all([waiting.promise, contacted.promise]);
  const recovered = f.open({ scope, saved: () => first.stored[0] });
  await Promise.all([recovered.refreshRoom('p', 't'), recovered.refreshRoom('p', 't')]);
  const receipts = f.updates.get(messageId);
  held.resolve(false);
  await sending;
  assert.deepEqual(receipts?.map(item => item.status), ['failed', 'unknown', 'unknown']);
  assert.deepEqual([recovered.launched, recovered.sent], [[], []]);
});

for (const timer of [false, true]) test(`reopened mail reaches a seat in submission order despite a slow first read (timer=${timer})`, async t => {
  const f = offlineQueue(t), ids = ['f', 'a'].map(prefix => prefix + runId.slice(1));
  let at = Date.now(), tick;
  const laterRead = Promise.withResolvers();
  const first = f.open({ now: () => at });
  for (const messageId of ids) {
    await first.send('p', 't', { messageId, targets: [{ seat: f.role.id }], text: messageId });
    if (!timer) {
      const job = JSON.parse(fs.readFileSync(f.file(messageId)));
      delete job.order;
      fs.writeFileSync(f.file(messageId), JSON.stringify(job));
      at++;
    }
  }
  first.dispose();
  f.room.runs.push({ seat: f.role.id, id: runId, state: 'running' });
  const next = f.open({ scheduleTimer(fn) { tick = fn; return {}; },
    async saved(_project, _pane, id) {
      if (id === ids[0]) await laterRead.promise;
      else laterRead.resolve();
      return first.stored.find(entry => entry.id === id);
    } });
  await next.hasPending(ids[0]);
  if (timer) tick();
  await Promise.all([next.refreshRoom('p', 't'), next.refreshRoom('p', 't')]);
  assert.deepEqual(next.sent.map(args => args[3]), ids);
  next.dispose();
});

for (const readable of [true, false]) test(`a direct send before the first refresh returns its own receipt (readable=${readable})`, async t => {
  const f = offlineQueue(t), first = await f.add();
  f.api.dispose();
  f.room.runs.push({ seat: f.role.id, id: runId, state: 'running' });
  const next = f.open({ saved: () => readable ? f.api.stored[0] : null });
  const second = await next.send('p', 't', { targets: [{ runId }], text: 'Second' });
  const sent = next.sent.map(args => args[3]);
  await next.refreshRoom('p', 't');
  assert.deepEqual([sent, second.deliveries[0].status], [readable ? [first, second.messageId] : [second.messageId], 'delivered']);
  assert.deepEqual([next.sent.length, f.updates.get(first)[0].status], [sent.length, readable ? 'delivered' : 'waiting']);
  next.dispose();
});

test('a broadcast releases each recipient before the other receipt arrives', async t => {
  const f = offlineQueue(t), busy = Promise.withResolvers(), release = Promise.withResolvers();
  f.room.roles.push({ ...f.role, id: 'qa' });
  const docs = { seat: f.role.id }, qa = { seat: 'qa' };
  const { messageId: a } = await f.api.send('p', 't', { targets: [docs, qa], text: 'a' });
  const { messageId: follow } = await f.api.send('p', 't', { targets: [docs], text: 'f' });
  f.api.dispose();
  f.room.runs.push({ ...docs, id: runId, state: 'running' }, { ...qa, id: 'qa-run', state: 'running' });
  const received = [];
  const next = f.open({ saved: (_project, _pane, id) => f.api.stored.find(entry => entry.id === id),
    intervene(_pane, call, _text, id) {
      if (call === 'dispatch:qa-run') { busy.resolve(); return release.promise; }
      received.push(id);
      return { status: 'delivered' };
    } });
  const refreshing = next.refreshRoom('p', 't');
  await busy.promise;
  const { messageId: direct } = await next.send('p', 't', { targets: [docs], text: 'd' });
  const beforeRelease = received.slice();
  release.resolve({ status: 'delivered' });
  await refreshing;
  assert.deepEqual(beforeRelease, [a, follow, direct]);
  assert.deepEqual(received, beforeRelease);
});

async function offlineBroadcast(t) {
  const f = offlineQueue(t), targets = [{ seat: 'docs' }, { seat: 'qa' }];
  f.room.roles.push({ ...f.role, id: 'qa' });
  const { deliveries } = await f.api.send('p', 't', { targets, text: '群发' });
  f.api.dispose();
  f.room.runs.push({ seat: 'docs', id: 'docs-run', state: 'running' }, { seat: 'qa', id: 'qa-run', state: 'running' });
  return { ...f, original: { ...f.api.stored[0], deliveries } };
}

test('disposing during the first broadcast receipt write keeps the other inbox claimed on restart', async t => {
  const f = await offlineBroadcast(t), { id } = f.original, file = f.file(id);
  const job = JSON.parse(fs.readFileSync(file));
  delete job.order; // Waiting mail from beta.18 had no submission order.
  fs.writeFileSync(file, JSON.stringify(job));
  const inbox = [], entered = Promise.withResolvers(), receipts = Promise.withResolvers();
  f.room.provesTarget = (key, run) => key === id && inbox.includes('dispatch:' + run);
  const open = () => f.open({ saved: () => f.original, intervene(_pane, call, _text, key) {
    if (key === id) inbox.push(call);
    if (inbox.length === 2) entered.resolve();
    return receipts.promise;
  } });
  const first = open(), refreshing = first.refreshRoom('p', 't');
  await entered.promise;
  const saving = Promise.withResolvers(), release = Promise.withResolvers(), mkdir = fs.promises.mkdir;
  t.mock.method(fs.promises, 'mkdir', async (...args) => {
    saving.resolve();
    await release.promise;
    return mkdir(...args);
  }, { times: 1 });
  receipts.resolve({ status: 'delivered' });
  await saving.promise;
  first.dispose();
  release.resolve();
  await refreshing;
  const next = open();
  for (let i = 0; i < 2; i++) await next.refreshRoom('p', 't');
  next.dispose();
  assert.deepEqual(inbox.sort(), ['dispatch:docs-run', 'dispatch:qa-run']);
  assert.deepEqual(f.updates.get(id).map(item => item.status).sort(), ['delivered', 'unknown']);
});

test('a full refresh joining a direct retry before expiry delivers the whole broadcast once', async t => {
  const f = await offlineBroadcast(t), { id, targets, deliveries } = f.original;
  const reading = Promise.withResolvers(), release = Promise.withResolvers();
  let now = deliveries[0].expiresAt - 500, tick;
  const api = f.open({ now: () => now, scheduleTimer(fn) { tick = fn; return {}; },
    saved() { reading.resolve(); return release.promise; } });
  const direct = api.send('p', 't', { targets: [targets[0]], text: '直发' });
  await reading.promise;
  tick();
  const refreshing = api.refreshRoom('p', 't');
  release.resolve(f.original);
  await Promise.all([direct, refreshing]);
  const statuses = () => f.updates.get(id).map(item => item.status);
  const beforeExpiry = statuses();
  now += 5000;
  await api.refreshRoom('p', 't');
  api.dispose();
  assert.deepEqual([beforeExpiry, statuses()], [['delivered', 'delivered'], ['delivered', 'delivered']]);
  assert.deepEqual(api.sent.filter(args => args[3] === id).map(args => args[1]).sort(), ['dispatch:docs-run', 'dispatch:qa-run']);
});

test('the last timer tick before expiry skips an unreadable original and delivers the next message', async t => {
  const f = offlineQueue(t);
  let now = 100, tick;
  const sender = f.open({ now: () => now });
  const send = text => sender.send('p', 't', { targets: [{ seat: f.role.id }], text });
  const first = await send('First');
  now += 2000;
  const second = await send('Second');
  sender.dispose();
  f.room.runs.push({ seat: f.role.id, id: runId, state: 'running' });
  const next = f.open({ now: () => now, scheduleTimer(fn) { tick = fn; return {}; },
    saved: (_project, _pane, id) => id === first.messageId ? null : sender.stored[1] });
  await next.hasPending(first.messageId);
  now = first.deliveries[0].expiresAt - 500;
  tick();
  await next.refreshRoom('p', 't');
  const beforeExpiry = f.updates.get(second.messageId)[0].status;
  now += 5000;
  tick();
  await next.refreshRoom('p', 't');
  assert.deepEqual([beforeExpiry, next.sent.map(args => args[3]), f.updates.get(second.messageId)[0].status], ['delivered', [second.messageId], 'delivered']);
  next.dispose();
});

test('an unreadable earlier message leaves every recipient free on restart', async t => {
  const f = offlineQueue(t), ids = [await f.add(), await f.add()];
  f.room.roles.push({ ...f.role, id: 'qa' });
  const other = await f.api.send('p', 't', { targets: [{ seat: 'qa' }], text: '另一个角色' });
  f.api.dispose();
  f.room.runs.push({ seat: f.role.id, id: runId, state: 'running' }, { seat: 'qa', id: 'qa-run', state: 'running' });
  let missing = true;
  const next = f.open({ saved: (_project, _pane, id) => missing && id === ids[0] ? null : f.api.stored.find(entry => entry.id === id) });
  await next.refreshRoom('p', 't');
  const received = [ids[1], other.messageId].sort();
  assert.deepEqual(next.sent.map(args => args[3]).sort(), received);
  missing = false;
  await next.refreshRoom('p', 't');
  assert.deepEqual(next.sent.map(args => args[3]).sort(), [...received, ids[0]].sort());
  next.dispose();
});

test('only the pending message at the front of a seat is in flight on disk', async t => {
  const f = offlineQueue(t), ids = [await f.add(), await f.add()];
  f.api.dispose();
  f.role.presence.state = 'online';
  // Both writes take the same number of steps, independent of the order of filesystem callbacks.
  for (const name of ['mkdir', 'writeFile', 'rename']) t.mock.method(fs.promises, name, async (...args) => fs[name + 'Sync'](...args));
  let claimed;
  const launches = [];
  const api = f.open({ launch(_room, _role, { messageId }) {
    claimed ??= ids.filter(id => JSON.parse(fs.readFileSync(f.file(id), 'utf8')).inFlight === 0);
    launches.push(messageId);
    return { runId };
  } });
  await api.refreshRoom('p', 't');
  assert.deepEqual(claimed, [launches[0]]);
  assert.deepEqual(launches.sort(), ids.sort());
});

test('the second retry starts while the first receipt is being saved', async t => {
  const f = offlineQueue(t), ids = [await f.add(), await f.add()], held = Promise.withResolvers(), release = Promise.withResolvers();
  f.api.dispose();
  const second = Promise.withResolvers(), sent = [], rename = fs.promises.rename;
  f.room.runs.push({ id: runId, seat: 'docs', state: 'running' });
  const api = f.open({ intervene(_pane, _call, _text, id) {
    sent.push(id);
    if (id === ids[1]) second.resolve();
    return { status: 'delivered' };
  } });
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === f.file(ids[0]) && JSON.parse(fs.readFileSync(from)).inFlight === null) { held.resolve(); await release.promise; }
    await rename(from, to);
  });
  const refreshing = api.refreshRoom('p', 't');
  await Promise.all([held.promise, second.promise]);
  release.resolve();
  await refreshing;
  assert.deepEqual(sent, ids);
});

for (const stalled of ['original read', 'first broadcast recipient', 'inbox receipt']) test(`a stalled ${stalled} leaves direct delivery and the timer running`, async t => {
  const f = offlineQueue(t), entered = Promise.withResolvers(), release = Promise.withResolvers(), received = [], timers = [];
  const docs = { seat: 'docs' }, qa = { seat: 'qa' }, broadcast = stalled === 'first broadcast recipient';
  f.room.roles.push({ ...f.role, id: qa.seat });
  const first = await f.api.send('p', 't', { targets: broadcast ? [qa, docs] : [docs], text: 'First' });
  f.api.dispose();
  f.room.runs.push({ ...docs, id: runId, state: 'running' }, { ...qa, id: 'qa-run', state: 'running' });
  const next = f.open({
    scheduleTimer(fn) { timers.push(fn); return {}; },
    async saved() {
      if (stalled === 'original read') { entered.resolve(); await release.promise; }
      return f.api.stored[0];
    },
    async intervene(_pane, call, _text, id) {
      if (call === 'dispatch:' + runId) received.push(id);
      if (call === 'dispatch:qa-run' || stalled === 'inbox receipt' && id === first.messageId) { entered.resolve(); await release.promise; }
      return { status: 'delivered' };
    },
  });
  await next.hasPending(first.messageId);
  timers.shift()();
  await entered.promise;
  assert.equal(timers.length, 1);
  timers.shift()();
  const second = await next.send('p', 't', { targets: [docs], text: 'Second' });
  const beforeRelease = received.slice();
  release.resolve();
  await next.refreshRoom('p', 't');
  next.dispose();
  const ids = stalled === 'original read' ? [second.messageId, first.messageId] : [first.messageId, second.messageId];
  assert.deepEqual([second.deliveries[0].status, beforeRelease, received], ['delivered', stalled === 'original read' ? ids.slice(0, 1) : ids, ids]);
});

test('damaged pending records keep their original targets uncertain without launching', async t => {
  const f = offlineQueue(t);
  for (const corrupt of [job => { job.entry.deliveries[0].target.seat = 'review'; }, job => { delete job.entry.deliveries[0].status; },
    job => { delete job.entry.deliveries; }, job => { job.inFlight = '0'; }, job => { job.inFlight = 1; }]) {
    const id = await f.add(), file = f.file(id), job = JSON.parse(fs.readFileSync(file, 'utf8'));
    corrupt(job);
    fs.writeFileSync(file, JSON.stringify(job));
  }
  f.api.dispose();
  f.role.presence.state = 'online';
  const api = f.open();
  await api.refreshRoom('p', 't');
  assert.equal(api.launched.length, 0);
  for (const items of f.updates.values()) assert.deepEqual(items, [
    { target: { seat: 'docs' }, runId: null, status: 'unknown', reason: '待送留言文件已损坏，无法继续投递。' },
  ]);
  assert.deepEqual(fs.readdirSync(f.pendingDirectory), []);
});

test('unreadable pending files are preserved and reported once', async t => {
  const f = offlineQueue(t), unreadable = await f.add();
  fs.writeFileSync(f.file(unreadable), '{"projectId":');
  f.api.dispose();
  for (let i = 0; i < 2; i++) {
    const api = f.open();
    await api.refreshRoom('p', 't');
    assert.equal(api.launched.length, 0);
    api.dispose();
  }
  const files = fs.readdirSync(f.pendingDirectory);
  assert.deepEqual([files.length, files[0].startsWith(unreadable), files[0].endsWith('.json'), f.reports.length], [1, true, false, 1]);
  assert.equal(fs.readFileSync(path.join(f.pendingDirectory, files[0]), 'utf8'), '{"projectId":');
});

test('recovered mail waits for a readable owner record and never delivers without one', async t => {
  const f = offlineQueue(t), id = await f.add();
  await f.add();
  f.api.dispose();
  f.role.presence.state = 'online';
  const { entry } = JSON.parse(fs.readFileSync(f.file(id), 'utf8'));
  let readable = false;
  const api = f.open({ async saved(_project, _pane, key) {
    if (!readable) throw new Error('read failed');
    return key === id ? entry : null;
  } });
  await assert.rejects(api.withdraw('p', 't', id, entry.targets[0]), /read failed/);
  readable = true;
  await api.refreshRoom('p', 't');
  assert.deepEqual(api.launched.map(item => item.options.messageId), [id]);
});

test('an intact pending file waits unchanged across restarts until its original returns', async t => {
  const f = offlineQueue(t), id = await f.add(), file = f.file(id), bytes = fs.readFileSync(file);
  f.api.dispose();
  f.role.presence.state = 'online';
  let original = null;
  const open = () => f.open({ saved: () => original });
  const first = open();
  await first.refreshRoom('p', 't');
  assert.deepEqual([first.launched, fs.readdirSync(f.pendingDirectory), fs.readFileSync(file)], [[], [id + '.json'], bytes]);
  first.dispose();
  const next = open();
  await next.refreshRoom('p', 't');
  original = JSON.parse(bytes).entry;
  await Promise.all([next.refreshRoom('p', 't'), next.refreshRoom('p', 't')]);
  assert.deepEqual([next.launched.map(item => item.options.messageId), fs.readdirSync(f.pendingDirectory)], [[id], []]);
});

test('a saved final receipt wins over both waiting and interrupted files, per broadcast recipient', async t => {
  const f = offlineQueue(t);
  for (const status of ['failed', 'delivered', 'withdrawn']) {
    const id = await f.add(), file = f.file(id), record = JSON.parse(fs.readFileSync(file));
    const target = { seat: 'review' };
    record.entry.targets.push(target);
    record.entry.deliveries.push({ target, status: 'waiting' });
    const receipt = { target: record.entry.targets[0], runId, status, reason: '保存的结果' };
    const original = structuredClone(record.entry);
    original.deliveries[0] = receipt;
    record.entry.blocks[0].text = '旧内容';
    if (status !== 'withdrawn') Object.assign(record, { inFlight: 0, inboxRunId: runId });
    fs.writeFileSync(file, JSON.stringify(record));
    const api = f.open({ saved: () => original });
    await Promise.all([api.refreshRoom('p', 't'), api.refreshRoom('p', 't')]);
    assert.deepEqual(f.updates.get(id), [receipt, { target, runId, status: 'started' }]);
    assert.deepEqual(api.launched.map(x => [x.role.id, x.options.text.includes('请看')]), [['review', true]]);
    api.dispose();
  }
});

test('an interrupted inbox stays untouched without the original and a reservation alone cannot supply the run', async t => {
  const f = offlineQueue(t), id = await f.add(), file = f.file(id), record = JSON.parse(fs.readFileSync(file));
  f.api.dispose();
  const bytes = JSON.stringify({ ...record, inFlight: 0, candidateRunId: runId });
  fs.writeFileSync(file, bytes);
  f.role.presence.state = 'online';
  let original = null;
  for (let i = 0; i < 2; i++) {
    const api = f.open({ saved: () => original });
    await Promise.all([api.refreshRoom('p', 't'), api.refreshRoom('p', 't')]);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    if (i) {
      original = record.entry;
      await api.refreshRoom('p', 't');
      const [item] = f.updates.get(id);
      assert.deepEqual([item.status, item.runId, fs.existsSync(file)], ['unknown', null, false]);
    }
    assert.deepEqual(api.launched, []);
    api.dispose();
  }
});

test('a local launch interrupted after handoff keeps its proven run and never starts a replacement', async t => {
  const f = offlineQueue(t), id = await f.add(), record = JSON.parse(fs.readFileSync(f.file(id)));
  f.api.dispose();
  fs.writeFileSync(f.file(id), JSON.stringify({ ...record, inFlight: 0, candidateRunId: runId }));
  f.role.presence.state = 'online';
  const api = f.open({ saved: () => record.entry, scope: () => ({
    project: { id: 'p', kind: 'local' }, terminalId: 't', segmentId: 's', roles: [f.role], runs: [], conductor: true,
    provesTarget: (key, run) => key === id && run === runId,
  }) });
  await Promise.all([api.refreshRoom('p', 't'), api.refreshRoom('p', 't')]);
  const [item] = f.updates.get(id);
  assert.deepEqual([item.status, item.runId, api.launched], ['unknown', runId, []]);
});

test('a waiting message is claimed on disk before a live run gets proof', async t => {
  const f = offlineQueue(t), id = await f.add(), claims = [];
  f.api.dispose();
  const api = f.open({
    scope: () => ({ project: { id: 'p' }, terminalId: 't', segmentId: 's', roles, conductor: true, runs: [{ id: runId, seat: 'docs', state: 'running' }] }),
    authorize() { claims.push(JSON.parse(fs.readFileSync(f.file(id))).inFlight); return true; },
  });
  await api.refreshRoom('p', 't');
  assert.deepEqual([claims, api.sent.length], [[0], 1]);
});

test('a crash after claiming a seat only stops retries once inbox delivery has begun', async t => {
  for (const sent of [false, true]) {
    const f = offlineQueue(t), id = await f.add(), file = f.file(id);
    f.api.dispose();
    const runs = [{ id: runId, seat: 'docs', state: 'running' }];
    const scope = () => ({ project: { id: 'p' }, terminalId: 't', segmentId: 's', roles, conductor: true, runs });
    let snapshot;
    const first = f.open({ scope,
      authorize() { if (!sent) snapshot = fs.readFileSync(file); return true; },
      intervene() { if (sent) snapshot = fs.readFileSync(file); return { status: 'delivered' }; },
    });
    await first.refreshRoom('p', 't');
    first.dispose();
    fs.writeFileSync(file, snapshot, { mode: 0o600 });
    runs[0].state = 'done';
    runs.push({ id: 'replacement', seat: 'docs', state: 'running' });
    const next = f.open({ scope });
    await Promise.all([next.refreshRoom('p', 't'), next.refreshRoom('p', 't')]);
    assert.deepEqual(next.sent.map(args => args[1]), sent ? [] : ['dispatch:replacement']);
    assert.equal(f.updates.get(id)[0].status, sent ? 'unknown' : 'delivered');
  }
});

for (const damage of ['truncated', 'redirected']) {
  test(`a ${damage} pending file settles the saved recipients once across restarts`, async t => {
    const f = offlineQueue(t), id = await f.add(), file = f.file(id), job = JSON.parse(fs.readFileSync(file, 'utf8'));
    f.api.dispose();
    const delivered = { target: { seat: 'review' }, runId, status: 'delivered' };
    const queued = { target: { seat: 'writer' }, runId: null, status: 'queued', blockedBy: { seat: 'review' } };
    job.entry.targets.push(queued.target, delivered.target);
    job.entry.deliveries.push(queued, delivered);
    let original = structuredClone(job.entry);
    job.entry.targets[0].seat = job.entry.deliveries[0].target.seat = 'review';
    fs.writeFileSync(file, damage === 'truncated' ? '' : JSON.stringify(job));
    const claim = path.join(f.pendingDirectory, id + '.claimed');
    fs.writeFileSync(claim, '["seat:review"]', { mode: 0o600 });
    f.role.presence.state = 'online';
    const changes = [], launches = [];
    const open = () => f.open({
      saved: async (project, pane, key) => project === 'p' && pane === 't' && key === id ? original : null,
      launch: (_room, role) => { launches.push(role.id); return { runId }; },
      completeTargets(_room, entry, deliveries) { original = { ...entry, deliveries }; changes.push(original); },
    });
    for (let i = 0; i < 2; i++) {
      const api = open();
      await api.refreshRoom('p', 'other');
      await Promise.all([api.refreshRoom('p', 't'), api.refreshRoom('p', 't')]);
      api.dispose();
    }
    const unknown = seat => ({ target: { seat }, runId: null, status: 'unknown', reason: '待送留言文件已损坏，无法继续投递。' });
    assert.deepEqual([launches, changes.length, original.targets], [[], 1, [{ seat: 'docs' }, queued.target, delivered.target]]);
    assert.deepEqual(original.deliveries, [unknown('docs'), unknown('writer'), delivered]);
    assert.equal(fs.existsSync(claim), false);
  });
}

async function reopenPending(f, job, original) {
  f.api.dispose();
  f.updates.clear();
  fs.writeFileSync(f.file(job.entry.id), JSON.stringify(job), { mode: 0o600 });
  const api = f.open({ saved: () => original });
  await Promise.all([api.refreshRoom('p', 't'), api.refreshRoom('p', 't')]);
  return api;
}

test('legacy groups missing all or the last alias still deliver once to the original run', async t => {
  for (const missing of ['all', 'last']) {
    const f = offlineQueue(t), run = { id: runId, seat: 'docs', state: 'ended' };
    f.room.runs.push(run);
    const { messageId } = await f.api.send('p', 't', { targets: [{ seat: 'docs' }, { runId }], text: '请看' });
    const job = JSON.parse(fs.readFileSync(f.file(messageId)));
    if (missing === 'all') delete job.groups;
    else job.groups.pop();
    run.state = 'running';
    const api = await reopenPending(f, job, job.entry);
    assert.deepEqual([api.sent.length, f.updates.get(messageId)?.map(item => item.status), f.reports], [1, ['delivered', 'delivered'], []]);
  }
});

for (const kind of ['local', 'ssh']) test(`a late picture-only receipt survives a failed project write without keeping the original images (${kind})`, async t => {
  const f = offlineQueue(t), late = Promise.withResolvers(), persisted = Promise.withResolvers();
  f.room.project.kind = kind;
  f.room.runs.push({ id: runId, seat: 'docs', state: 'running' });
  const first = f.open({ intervene: () => ({ status: 'queued', late: late.promise }), latest: () => original,
    completeTargets(_room, _entry, items) { if (items[0].status === 'delivered') throw new Error('write failed'); },
    scheduleTimer() { persisted.resolve(); return {}; } });
  const { messageId, deliveries } = await first.send('p', 't', { targets: [{ runId }], text: '', images: ['data:image/png;base64,iVBORw0KGgoA'] });
  const original = { ...first.stored[0], deliveries };
  assert.equal(deliveries[0].status, 'queued');
  late.resolve({ status: 'consumed' });
  await persisted.promise;
  first.dispose();
  const next = f.open({ saved: () => original });
  await next.refreshRoom('p', 't');
  assert.deepEqual([f.updates.get(messageId)?.[0].status, next.sent, fs.readdirSync(f.pendingDirectory)], ['delivered', [], []]);
});

function assertArchived(f, job) {
  const [name] = fs.readdirSync(f.pendingDirectory);
  assert.match(name ?? '', /\.corrupt$/);
  assert.equal(fs.readFileSync(path.join(f.pendingDirectory, name), 'utf8'), JSON.stringify(job));
}

for (const match of [true, false]) test(`a damaged candidate receipt checks handoff proof only for the original message (match=${match})`, async t => {
  const f = offlineQueue(t), messageId = randomUUID(), checks = [];
  f.room.runs.push({ id: runId, seat: 'docs', state: 'running' });
  let job;
  const first = f.open({ intervene() { job = JSON.parse(fs.readFileSync(f.file(messageId))); return { status: 'unknown' }; } });
  await first.send('p', 't', { messageId, targets: [{ seat: 'docs' }], text: '请看' });
  first.dispose();
  job.entry.deliveries[0].status = 'failed';
  if (!match) job.entry.blocks[0].text = '不同的原文';
  f.room.provesTarget = (id, run) => { checks.push([id, run]); return true; };
  const api = await reopenPending(f, job, first.stored[0]);
  const [item] = f.updates.get(messageId);
  assert.deepEqual([checks, item.status, item.runId, api.sent], [match ? [[messageId, runId]] : [], 'unknown', match ? runId : null, []]);
  assertArchived(f, job);
});

test('a damaged image-only message without its image block cannot restore a blank owner entry', async t => {
  const f = offlineQueue(t);
  let job;
  const first = f.open({ record(_room, entry) { job = JSON.parse(fs.readFileSync(f.file(entry.id))); return true; } });
  await first.send('p', 't', { targets: [{ seat: 'docs' }], text: '', images: ['data:image/png;base64,AQID'] });
  first.dispose();
  job.entry.blocks.pop();
  const api = await reopenPending(f, job, null);
  assert.deepEqual([f.updates.size, api.launched, api.sent], [0, [], []]);
  assertArchived(f, job);
});

test('a damaged group list cannot deliver again to a run through its seat alias', async t => {
  const f = offlineQueue(t), run = { id: randomUUID(), seat: 'docs', state: 'ended' };
  f.room.runs.push(run);
  const targets = [{ seat: 'docs' }, { runId: run.id }, { seat: 'review' }];
  const { messageId } = await f.api.send('p', 't', { targets, text: '请看' });
  const job = JSON.parse(fs.readFileSync(f.file(messageId)));
  job.groups.splice(1, 1);
  run.state = 'running';
  const api = await reopenPending(f, job, job.entry);
  assert.deepEqual([api.sent, api.launched, f.updates.get(messageId).map(item => item.status)], [[], [], ['unknown', 'unknown', 'started']]);
  assertArchived(f, job);
});

test('damaged files without a stored receipt are preserved and settled once for the original recipient', async t => {
  const f = offlineQueue(t), originals = new Map(), raw = new Map(), changes = [];
  for (const damage of ['truncated', 'redirected', 'invalid receipt']) {
    const id = await f.add(), job = JSON.parse(fs.readFileSync(f.file(id), 'utf8'));
    const entry = structuredClone(job.entry);
    delete entry.deliveries;
    originals.set(id, entry);
    if (damage === 'redirected') job.entry.targets[0].seat = job.entry.deliveries[0].target.seat = 'review';
    if (damage === 'invalid receipt') job.entry.deliveries[0].target.seat = 'review';
    raw.set(id, damage === 'truncated' ? '{"projectId":' : JSON.stringify(job));
    fs.writeFileSync(f.file(id), raw.get(id));
  }
  f.api.dispose();
  f.role.presence.state = 'online';
  for (let i = 0; i < 2; i++) {
    const api = f.open({ saved: (_project, _pane, id) => originals.get(id),
      completeTargets(_room, entry, deliveries) { originals.set(entry.id, { ...entry, deliveries }); changes.push(entry.id); } });
    await Promise.all([...originals.keys()].map(id => assert.rejects(api.withdraw('p', 't', id, { seat: 'docs' }), /撤回/)).concat(api.refreshRoom('p', 't')));
    assert.deepEqual([api.launched.length, changes.toSorted()], [0, [...raw.keys()].sort()]);
    api.dispose();
  }
  for (const [id, entry] of originals) {
    const file = fs.readdirSync(f.pendingDirectory).find(name => name.startsWith(id));
    assert.deepEqual(entry.deliveries.map(item => [item.target.seat, item.status]), [['docs', 'unknown']]);
    assert.equal(fs.readFileSync(path.join(f.pendingDirectory, file), 'utf8'), raw.get(id));
  }
});

test('pending mail expiring during a writer check never starts a role', async () => {
  const role = { ...roles[2], access: 'all' };
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', roles: [role], runs: [], conductor: true };
  let now = 0, latest, launches = 0;
  const api = setup([], { scope: () => room, now: () => now, blockedWriter: async () => { now++; return null; },
    launch: () => ++launches === 1 ? { blockedBy: { seat: 'review', name: '审查' } } : { runId },
    completeTargets: (_room, _entry, items) => { latest = items[0]; } });
  await api.send('p', 't', { text: '等候', targets: [{ seat: role.id }] });
  now = 86400000 - 1;
  await api.refreshRoom('p', 't');
  assert.deepEqual([launches, latest.status, latest.reason], [1, 'failed', '排队 24 小时仍未送出']);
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

test('retry hitting conductorOff mid-delivery returns null and keeps pending mail without re-publishing', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-conductor-off-retry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const team = roles.map(role => ({ ...role, access: 'read', presence: { state: 'offline', reason: 'not_logged_in' } }));
  const room = { project: { id: 'p', kind: 'local' }, terminalId: 't', segmentId: 's', runs: [], roles: team, leadSeat: 'lead', conductor: true };
  const published = [];
  const api = createRoomSend({
    scope: () => room, record: async () => true, intervene: async () => ({ status: 'delivered' }),
    launch: async () => { throw Object.assign(new Error('指挥家模式已关闭'), { conductorOff: true }); },
    stop: async () => ({}), confirmStop: async () => null, pendingDirectory: directory,
    scheduleTimer: () => ({}), report: assert.fail,
    completeTargets: (_room, entry, deliveries) => published.push({ id: entry.id, deliveries }),
  });
  t.after(() => api.dispose());
  const sent = await api.send('p', 't', { text: '等上线再发', targets: [{ seat: 'review' }] });
  assert.equal(published.length, 1);
  // Role comes online, retry runs, and conductor mode flips off inside launch -> must return null and not re-publish.
  team[1].presence = { state: 'online' };
  await api.refreshRoom('p', 't');
  assert.equal(published.length, 1, 'conductorOff during retry must not re-persist or re-publish pending delivery');
  assert.equal(await api.hasPending(sent.messageId), true, 'pending mail stays queued while conductor mode is off');
});
