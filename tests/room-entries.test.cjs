const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { roomRecord, roomTargetRecord } = require('../electron/features/memory/room-records.cjs');

// Windows may keep a file of an ended Git process for a moment.
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };
const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥' };
const review = { kind: 'agent', role: 'role', seatId: 'review', seatName: '审查', runId: 'run-a' };
const docs = { kind: 'agent', role: 'role', seatId: 'docs', seatName: '文档', runId: 'run-b' };
const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', lead };

function setup() {
  const entries = new Map(), pushed = [];
  const room = createRoomEntries({
    save: async (roomScope, entry) => { entries.set(entry.id, entry); return true; },
    load: async (_room, { key } = {}) => [...entries.values()].filter(entry => !key || entry.id === key || entry.id.endsWith(`:room:${key}`)),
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

test('a run stopped midway records the change of task with the files it left, never an empty handback; a run that ended still hands back', async () => {
  const terminalId = 'pane', project = { id: 'project', path: 'unused' }, sent = [], reads = [];
  const roles = [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'review', name: '审查', enabled: true }];
  const session = { terminalId, agent: 'claude', calls: { calls: new Map() } };
  const context = () => ({ project, terminalId, segmentId: 'segment', segmentIds: ['segment'], session, lead });
  const memory = { openProjectMemory: async (_project, op, data) => {
    if (op !== 'room-handback') return { available: true, rows: [] };
    reads.push(data.runId);
    return { available: true, run: { answer_text: data.runId === 'run-done' ? '结论' : '' }, files: 2, checks: [] };
  } };
  const host = createRoomHost({ history: { context }, memory, routing: () => ({ seatsInfo: () => ({ roles, lead: 'lead', conductor: true, effective: {} }) }),
    send: (channel, packet) => channel === 'room:entries' && sent.push(...packet.entries), report: assert.fail });
  const call = (key, failure) => ({ dispatch: true, key, seat: 'review', title: '检查', sourceAgent: 'claude', model: 'sonnet', startedAt: 100,
    finishedAt: 144, done: true, failure });
  await host.observe(project, session, call('run-stop', { reason: 'killed', exitCode: null }), { type: 'dispatch-end', filesChangedCount: 0 });
  await host.observe(project, session, call('run-done', null), { type: 'dispatch-end' });
  const blocks = sent.map(entry => [entry.id, entry.blocks[0]]);
  assert.deepEqual(blocks.filter(([id]) => id.includes('run-stop')).map(([id, block]) => [id, block.kind, block.state ?? block.changedFiles]),
    [['segment:room:dispatch:run-stop', 'dispatch', 'stopped'], ['segment:room:stop:run-stop', 'run-stop', 2]], 'the stop and its files, no handback');
  assert.deepEqual(blocks.find(([id]) => id === 'segment:room:stop:run-stop')[1],
    { kind: 'run-stop', runId: 'run-stop', seat: 'review', title: '检查', startedAt: 100, endedAt: 144, changedFiles: 2 });
  assert.equal(host.needsLeadNotice('run-stop'), true, 'files a stopped run left still reach the lead');
  assert.deepEqual(blocks.filter(([id]) => id.includes('run-done')).map(([, block]) => block.kind), ['dispatch', 'handback']);
  assert.deepEqual(reads, ['run-stop', 'run-done']);
});

test('handback keeps summaries over 600 chars intact, safely caps extreme outputs, and keeps reply excerpts at 240 chars', async () => {
  const { room, entries } = setup();
  const baseRun = { seat: 'review', title: '检查', startedAt: 100, speaker: review };
  const medium = `${'已完成完整检查，'.repeat(90)}结果含 \`keep_intact\` 结尾。`;
  assert.ok(medium.length > 600 && medium.length < 16000);
  await room.run(scope, { ...baseRun, id: 'run-medium', state: 'done', endedAt: 120, handback: { summary: medium } });
  const mediumSummary = entries.get('segment:room:handback:run-medium').blocks[0].summary;
  assert.equal(mediumSummary, medium);

  const prefix = `${'line ok\n'.repeat(1998)}before `;
  const backtickCrossing = `${prefix}\`crossing_identifier_token\` trailing words`;
  assert.ok(prefix.length < 16000 && backtickCrossing.length > 16000);
  await room.run(scope, { ...baseRun, id: 'run-tick', state: 'done', endedAt: 130, handback: { summary: backtickCrossing } });
  const tickSummary = entries.get('segment:room:handback:run-tick').blocks[0].summary;
  assert.ok(tickSummary.length <= 16000);
  assert.equal((tickSummary.match(/`/g) ?? []).length % 2, 0);
  assert.ok(!tickSummary.includes('crossing_identifier'));
  assert.ok(tickSummary.endsWith('line ok'));

  const wordLine = `${'word '.repeat(3198)}supercalifragilisticexpialidocious tail`;
  assert.ok(wordLine.length > 16000);
  await room.run(scope, { ...baseRun, id: 'run-word', state: 'done', endedAt: 140, handback: { summary: wordLine } });
  const wordSummary = entries.get('segment:room:handback:run-word').blocks[0].summary;
  assert.ok(wordSummary.length <= 16000);
  assert.ok(wordSummary.endsWith('word'));
  assert.ok(!wordSummary.includes('supercali'));

  const ownerEntry = { id: 'segment:room:owner-1', roomId: 'pane', segmentId: 'segment', turnId: null, at: 150,
    speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '主'.repeat(300) }] };
  await room.put(scope, ownerEntry);
  const provedScope = { ...scope, provesTarget: async () => true };
  assert.equal(await room.message(provedScope,
    { id: 'reply-1', kind: 'owner-reply', at: 160, replyTo: 'segment:room:owner-1', text: '收到' }, review, { kind: 'owner' }), true);
  assert.equal(entries.get('segment:room:reply:segment:room:owner-1:run-a').replyTo.excerpt.length, 240);
});

test('a settled delivery excludes stale proofs from an earlier run of the same seat', async () => {
  const { room } = setup(), target = { seat: 'review' };
  await room.put(scope, { id: 'asked', speaker: { kind: 'owner' }, segmentId: 'segment', blocks: [{ kind: 'text', text: '复查' }],
    deliveries: [{ target, status: 'delivered', runId: 'replacement' }] });
  const reply = runId => room.message({ ...scope, provesTarget: () => true },
    { id: runId, kind: 'owner-reply', text: '收到', replyTo: 'asked' }, { ...review, runId }, { kind: 'owner' });
  assert.deepEqual([await reply(review.runId), await reply('replacement')], [false, true]);
});

test('an unknown recipient, an inactive run or malformed details cannot be turned into a reply by an old proof', async () => {
  const { room } = setup(), target = { seat: 'review' };
  for (const deliveries of [[{ target, status: 'unknown', runId: null }], [{ target, status: 'withdrawn', runId: review.runId }], [], [null], {}]) {
    await room.put(scope, { id: 'question', speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '请看' }], deliveries });
    const reply = { id: 'answer', kind: 'owner-reply', text: '已看', replyTo: 'question' };
    assert.equal(await room.message({ ...scope, provesTarget: () => true }, reply, review, { kind: 'owner' }), false);
  }
});

test('roles do not talk to each other: a role question or a role answer is never saved', async () => {
  const { room, entries, pushed } = setup();
  assert.equal(await room.message(scope, { id: 'ask', kind: 'role-ask', at: 100, text: '引用哪里？' }, review, docs), false);
  assert.equal(await room.message(scope, { id: 'answer', kind: 'role-reply', at: 104, replyTo: 'ask', text: '手册' }, docs, review), false);
  assert.equal(entries.size, 0);
  assert.equal(pushed.length, 0);
});

test('replies update the conversation without notifying, and lead notes hide credentials only', async () => {
  const terminalId = 'pane', project = { id: 'project', path: 'unused' };
  const roles = [{ id: 'lead', name: '总指挥', enabled: true }, { id: 'review', name: '审查', enabled: true }, { id: 'docs', name: '文档', enabled: true }];
  const model = 'sonnet';
  const calls = new Map([review, docs].map(speaker => [speaker.runId, { dispatch: true, key: speaker.runId, seat: speaker.seatId,
    title: speaker.seatName, sourceAgent: 'claude', model, startedAt: 100 }]));
  const session = { terminalId, agent: 'claude', calls: { calls } };
  const context = () => ({ project, terminalId, segmentId: 'segment', segmentIds: ['segment'], session, lead });
  const notices = [];
  const host = createRoomHost({ history: { context }, memory: { openProjectMemory: async () => ({ available: true }) },
    routing: () => ({ seatsInfo: () => ({ roles, lead: 'lead', conductor: true, effective: { lead: { model }, review: { model }, docs: { model } } }) }),
    send() {}, intervene: async () => ({ status: 'delivered' }), notify: (room, id) => notices.push(id), report: assert.fail });
  const { messageId, deliveries } = await host.send(project.id, terminalId,
    { text: '请都回答 password="fixture-pass" /repo/a example.test', targets: [{ seat: 'review' }, { seat: 'docs' }] });
  assert.deepEqual(deliveries.map(item => item.status), ['delivered', 'delivered'], JSON.stringify(deliveries));
  const reply = (speaker, id, at) => host.message(project, session, { id, kind: 'owner-reply', at, runId: speaker.runId,
    from: { runId: speaker.runId, seat: speaker.seatId }, to: { kind: 'owner' }, replyTo: messageId, text: '收到 token="fixture-token"' });
  assert.equal(await reply(review, 'first', Date.now()), true);
  assert.deepEqual(notices, []);
  assert.equal(await reply(docs, 'second', Date.now()), true);
  await reply(docs, 'another', Date.now());
  assert.deepEqual(notices, []);
  const { text } = host.claimNote(project.id, terminalId);
  assert.match(text, /主人 对 审查、文档：请都回答 password="<secret>" \/repo\/a example\.test/);
  assert.match(text, /文档 对 主人：收到 token="<secret>"/);
  assert.doesNotMatch(text, /fixture-pass|fixture-token/);
  assert.equal(host.claimNote(project.id, terminalId), null);
});

test('isolated Git project records recover owner messages, delivery proof and the newest dispatch projection', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-record-'));
  t.after(() => fs.promises.rm(root, REMOVE));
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
    assert.deepEqual((await history.history(project.id, 'pane')).activeEntries, [ask, done].map(entry => ({ ...entry, conversation: 'segment' })));
  } finally { await memory.flush(); }
});

test('a team change keeps one entry while its state changes, and a restart reads the newest state', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'room-team-'));
  initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd }, sent = [], memory = createMainMemory({ userData: path.join(cwd, '.test-profile') });
  t.after(async () => { await memory.flush(); await fs.promises.rm(cwd, REMOVE); });
  let segmentId = null;
  const context = () => ({ project, cwd, terminalId: 'pane', segmentId, segmentIds: ['segment', segmentId], session: { terminalId: 'pane' }, lead });
  const open = () => createRoomHost({ history: { context }, memory, report: assert.fail, routing: () => ({ seatsInfo: () => null }),
    send: (channel, packet) => channel === 'room:entries' && sent.push(...packet.entries) });
  const block = { kind: 'team-change', changeId: 'c1', action: 'create', seat: 'x-role-1', name: '翻译', model: 'sonnet', access: 'all' };
  const host = open();
  assert.equal(host.teamOrigin('project', 'pane'), null);
  segmentId = 'segment';
  const origin = host.teamOrigin('project', 'pane');
  assert.equal(await host.teamChange('project', 'pane', { ...origin, at: 100, block: { ...block, state: 'asking' } }), true);
  const again = open();
  segmentId = 'later';
  assert.equal(await again.teamChange('project', 'pane', { ...origin, at: 100, block: { ...block, state: 'done', undoable: true } }), true);
  assert.deepEqual(sent.map(entry => [entry.id, entry.at, entry.speaker, entry.blocks[0].state]),
    [['segment:room:team:c1', 100, lead, 'asking'], ['segment:room:team:c1', 100, lead, 'done']]);
  const { rows } = await memory.openProjectMemory(project, 'room-records', { terminalId: 'pane', segmentId: 'segment' });
  assert.deepEqual(rows.map(row => row.entry.blocks[0]), [{ ...block, state: 'done', undoable: true }]);
});

test('the project record marks an undelivered owner message and a retry has only one delivered revision', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'room-retry-'));
  initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd }, terminalId = 'pane';
  const session = { terminalId, agent: 'claude', calls: { calls: new Map([['run-a', {
    dispatch: true, key: 'run-a', seat: 'review', sourceAgent: 'claude', model: 'sonnet', startedAt: 100,
  }]]) } };
  const context = () => ({ project, cwd, terminalId, segmentId: 'segment', segmentIds: ['segment'], session, lead });
  const memory = createMainMemory({ userData: path.join(cwd, '.test-profile') });
  t.after(async () => {
    await memory.flush();
    await fs.promises.rm(cwd, REMOVE);
  });
  const roles = [{ id: 'review', name: '审查', enabled: true }];
  let released = false;
  const host = createRoomHost({ history: { context }, memory, send() {}, report: assert.fail,
    routing: () => ({ seatsInfo: () => ({ roles, lead: 'lead', conductor: true, effective: { review: { model: 'sonnet' } } }) }),
    intervene: async () => ({ status: released ? 'delivered' : 'rejected' }) });
  const images = ['data:image/png;base64,AQID'];
  const send = () => host.send(project.id, terminalId, { text: '请复查', images, targets: [{ seat: 'review' }] });
  const first = await send();
  assert.equal(first.deliveries[0].status, 'failed');
  assert.equal(host.claimNote(project.id, terminalId), null);
  released = true;
  const retry = await send();
  assert.equal(retry.deliveries[0].status, 'delivered');
  const { rows } = await memory.openProjectMemory(project, 'room-records', { terminalId, segmentId: 'segment' });
  const entries = new Map(rows.map(({ entry }) => [entry.id, entry]));
  assert.equal(entries.size, 2);
  assert.equal(entries.get(first.messageId).delivery, 'failed');
  assert.equal(entries.get(first.messageId).blocks[0].text, '请复查');
  assert.equal(entries.get(retry.messageId).blocks[0].text, '请复查');
  for (const result of [first, retry]) {
    const entry = entries.get(result.messageId);
    assert.deepEqual(entry.blocks[1].items, [{ status: 'ready', src: images[0] }]);
    assert.deepEqual(entry.deliveries, result.deliveries);
  }
  // Sent to the lead as well: the lead read it itself, so no note of it waits for the lead's next input, and the record says so.
  host.claimNote(project.id, terminalId);
  const both = await host.send(project.id, terminalId, { text: '目前还有遗留问题吗', targets: [{ seat: 'review' }], withLead: true });
  assert.equal(both.deliveries[0].status, 'delivered');
  assert.equal(host.claimNote(project.id, terminalId), null);
  const saved = await memory.openProjectMemory(project, 'room-records', { terminalId, segmentId: 'segment' });
  assert.equal(saved.rows.find(({ entry }) => entry.id === both.messageId).entry.withLead, true);
});
