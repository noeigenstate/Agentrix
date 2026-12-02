const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const dispatch = require('../integration/dispatch.cjs');

const runId = '9eaf2aae-3cb6-4149-b9c8-a071df424bd7';
const roles = [
  { id: 'lead', name: '总指挥', agent: 'codex', model: 'gpt-lead' },
  { id: 'review', name: '审查', agent: 'claude', model: 'claude-review' },
  { id: 'docs', name: '文档', agent: 'codex', model: 'gpt-docs' },
];

function setup(runs = [], overrides = {}) {
  const sent = [], stored = [], launched = [];
  const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles, leadSeat: 'lead', runs };
  const api = createRoomSend({
    scope: async () => scope,
    record: async (room, entry) => { stored.push(entry); return true; },
    intervene: async (...args) => { sent.push(args); return { status: 'delivered' }; },
    launch: async (room, role, options) => { launched.push({ role, options }); return { runId }; },
    ...overrides,
  });
  return { ...api, sent, stored, launched };
}

test('members put the lead first and derive active and last run from this pane', async () => {
  const api = setup([{ id: runId, seat: 'review', title: '复查', state: 'running', startedAt: 30 }]);
  const members = await api.members('project', 'pane');
  assert.deepEqual(members.map(member => member.seat), ['lead', 'review', 'docs']);
  assert.deepEqual(members[1].running, [{ runId, title: '复查' }]);
  assert.equal(members[1].lastRunId, runId);
  assert.equal(members[2].lastRunId, null);
});

test('records the original owner text and targets before delivering a marked follow-up', async () => {
  const api = setup([{ id: runId, seat: 'review', state: 'running' }]);
  const targets = [{ runId }, { seat: 'missing' }];
  const result = await api.send('project', 'pane', { text: '请看进度', targets });
  assert.equal(api.stored[0].speaker.kind, 'owner');
  assert.equal(api.stored[0].blocks[0].text, '请看进度');
  assert.deepEqual(api.stored[0].targets, targets);
  assert.equal(api.stored[0].id, result.messageId);
  assert.equal(api.sent[0][3], result.messageId);
  assert.match(api.sent[0][2], new RegExp(`^\\[Agentrix\\] 主人 @你（message_id=${result.messageId}）：\\n`));
  assert.deepEqual(result.deliveries.map(item => item.status), ['delivered', 'failed']);
  assert.ok(result.deliveries[1].reason);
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

test('room launches and resumes pass read-only arguments and an empty write scope to dispatch', async t => {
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
      assert.equal(run.readOnly, true);
      assert.deepEqual(run.allow, []);
      return true;
    } });
  const room = { cwd, project: { kind: 'local' }, conductor: true, session: { agent: 'codex', bootstrapFile } };
  const parsed = [];
  t.mock.method(dispatch, 'startDetached', async (argv, { env, store, roleArtifacts, beforeLaunch, onEvent }) => {
    const options = dispatch.argumentsOf(argv, env), id = randomUUID();
    parsed.push({ agent: options.agent, readOnly: options.readOnly, allow: options.allow, resume: options.resume });
    store.create({ id, argv, cwd, out: options.out, createdAt: Date.now(), roleArtifacts });
    await beforeLaunch();
    onEvent({ id, type: 'dispatch.started' });
  });
  for (const role of roles.slice(1)) {
    for (const session of [undefined, 'previous-session']) {
      const result = await launch(room, role, { messageId: randomUUID(), text: '请复查',
        previous: session && { agent: role.agent, cwd, session, readOnly: false, allow: ['src/**'] } });
      assert.match(result.runId ?? '', /^[\da-f-]{36}$/, result.reason);
      assert.deepEqual(parsed.at(-1), { agent: role.agent, readOnly: true, allow: [], resume: session });
    }
  }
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
    scope: async () => ({ project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', roles: team, leadSeat: 'lead', runs }),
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
