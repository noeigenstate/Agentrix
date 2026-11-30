const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { roomRecord, roomTargetRecord } = require('../electron/features/memory/room-records.cjs');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥' };
const review = { kind: 'agent', role: 'role', seatId: 'review', seatName: '审查', runId: 'run-a' };
const docs = { kind: 'agent', role: 'role', seatId: 'docs', seatName: '文档', runId: 'run-b' };
const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', lead };

function setup() {
  const entries = new Map(), pushed = [];
  const room = createRoomEntries({
    save: async (roomScope, entry) => { entries.set(entry.id, entry); return true; },
    load: async () => [...entries.values()],
    publish: packet => pushed.push(packet),
  });
  return { room, entries, pushed };
}

test('dispatch updates keep their id and handback contains the actual reported counts', async () => {
  const { room, entries, pushed } = setup();
  const run = { id: 'run-a', seat: 'review', title: '检查', startedAt: 100, speaker: review };
  await room.run(scope, { ...run, state: 'running' });
  await room.run(scope, { ...run, state: 'waiting', question: { text: '是否继续？', awaiting: 'owner' } });
  await room.run(scope, { ...run, state: 'done', endedAt: 120, handback: { summary: '结论', changedFiles: 2, checks: { passed: 3, failed: 1 }, needsDecision: 1 } });
  const dispatches = pushed.flatMap(packet => packet.entries).filter(entry => entry.blocks[0].kind === 'dispatch');
  assert.equal(new Set(dispatches.map(entry => entry.id)).size, 1);
  assert.deepEqual(dispatches.map(entry => entry.blocks[0].state), ['running', 'waiting', 'done']);
  assert.ok([...entries.values()].some(entry => entry.blocks[0].kind === 'role-question'));
  assert.deepEqual([...entries.values()].find(entry => entry.blocks[0].kind === 'handback').blocks[0],
    { kind: 'handback', runId: 'run-a', summary: '结论', changedFiles: 2, checks: { passed: 3, failed: 1 }, needsDecision: 1 });
});

test('role messages join only through the proved sender, recipient and reply identity', async () => {
  const { room, entries, pushed } = setup();
  await room.message(scope, { id: 'ask', kind: 'role-ask', at: 100, text: '引用哪里？' }, review, docs);
  await room.message(scope, { id: 'bad', kind: 'role-reply', at: 102, replyTo: 'ask', text: '冒名' }, review, docs);
  assert.equal(pushed.length, 1);
  await room.message(scope, { id: 'answer', kind: 'role-reply', at: 104, replyTo: 'ask', text: '手册' }, docs, review);
  assert.equal(entries.size, 1);
  assert.equal(pushed.at(-1).entries[0].blocks[0].answer, '手册');
  assert.equal(pushed[0].entries[0].id, pushed.at(-1).entries[0].id);
});

test('role speech takes no completion credit and one owner send completes after all reached roles answer', async () => {
  const terminalId = 'pane', project = { id: 'project', path: 'unused' };
  const roles = [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'review', name: '审查', enabled: true }, { id: 'docs', name: '文档', enabled: true }];
  const model = 'sonnet';
  const calls = new Map([review, docs].map(speaker => [speaker.runId, { dispatch: true, key: speaker.runId, seat: speaker.seatId,
    title: speaker.seatName, sourceAgent: 'claude', model, startedAt: 100 }]));
  const session = { terminalId, agent: 'claude', calls: { calls } };
  const context = () => ({ project, terminalId, segmentId: 'segment', segmentIds: ['segment'], session, lead });
  const notices = [];
  const host = createRoomHost({ history: { context }, memory: { openProjectMemory: async () => ({ available: true }) },
    routing: () => ({ seatsInfo: () => ({ roles, lead: 'lead', effective: { lead: { model }, review: { model }, docs: { model } } }) }),
    send() {}, intervene: async () => ({ status: 'delivered' }), notify: (room, id) => notices.push(id), report: assert.fail });
  const { messageId, deliveries } = await host.send(project.id, terminalId, { text: '请都回答', targets: [{ seat: 'review' }, { seat: 'docs' }] });
  assert.deepEqual(deliveries.map(item => item.status), ['delivered', 'delivered'], JSON.stringify(deliveries));
  const reply = (speaker, id, at) => host.message(project, session, { id, kind: 'owner-reply', at, runId: speaker.runId,
    from: { runId: speaker.runId, seat: speaker.seatId }, to: { kind: 'owner' }, replyTo: messageId, text: '收到' });
  assert.equal(await reply(review, 'first', Date.now()), true);
  assert.deepEqual(notices, []);
  assert.equal(await reply(docs, 'second', Date.now()), true);
  await reply(docs, 'another', Date.now());
  assert.deepEqual(notices, [messageId]);
  const note = host.takeNote(project.id, terminalId);
  assert.match(note, /主人 对 审查、文档：请都回答/);
  assert.match(note, /文档 对 主人：收到/);
  assert.equal(host.takeNote(project.id, terminalId), null);
});

test('isolated Git project records recover owner messages, delivery proof and the newest dispatch projection', async t => {
  const base = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'room-record-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd };
  const userData = path.join(root, 'profile'), memory = createMainMemory({ userData });
  try {
    const entry = (key, speaker, at, block) => ({ id: `segment:room:${key}`, roomId: 'pane', segmentId: 'segment', turnId: null, at, speaker, blocks: [block] });
    const ask = entry('message', { kind: 'owner' }, 100, { kind: 'text', text: '请回答' });
    const dispatch = entry('dispatch:run', lead, 110, { kind: 'dispatch', title: '审查', state: 'running' });
    const done = { ...dispatch, blocks: [{ ...dispatch.blocks[0], state: 'done' }] };
    const rows = [roomRecord('pane', ask), roomTargetRecord('pane', 'segment', 'message', 'run', 100),
      roomRecord('pane', dispatch), roomRecord('pane', done)];
    assert.equal((await memory.openProjectMemory(project, 'write', { entries: rows })).available, true);
    const read = query => memory.openProjectMemory(project, 'room-records', { terminalId: 'pane', segmentId: 'segment', ...query });
    assert.deepEqual((await read({})).rows.map(row => row.entry), [done, ask]);
    assert.deepEqual((await read({ key: 'message' })).entries, [ask]);
    assert.equal((await read({ target: { messageId: 'message', runId: 'run' } })).proved, true);
    assert.equal((await read({ terminalId: 'another' })).rows.length, 0);
    const history = createRoomHistory({ userData, memory, findTerminal: id => id === 'pane' ? { project } : null,
      getSession: () => ({ nativeRuntimeSessionId: 'segment', cliProviderId: 'thread', agent: 'codex' }),
      readRoomRecords: (project, filter) => memory.openProjectMemory(project, 'room-records', filter) });
    assert.deepEqual((await history.history(project.id, 'pane')).activeEntries, [ask, done]);
  } finally { await memory.flush(); }
});
