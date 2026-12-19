const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { readRoomRecords, roomRecord, roomTargetRecord } = require('../electron/features/memory/room-records.cjs');

function senderFixture(t, context, memory) {
  t.mock.method(require('../electron/app/room-send.cjs'), 'createRoomSend', deps => deps);
  const { createRoomHost } = require('../electron/app/room-host.cjs');
  return () => createRoomHost({ history: { context }, memory, send() {}, routing: () => null, report: assert.fail });
}

test('sent checks exact owner IDs throughout the project after restart while originals and proofs stay in the pane', async t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db);
  const id = randomUUID(), other = randomUUID(), input = { projectId: 'project', terminalId: 'pane' };
  const entry = { id: id.toUpperCase(), roomId: 'pane', segmentId: 's', at: 10, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '原文' }] };
  const context = (projectId, terminalId) => ({ project: { id: projectId }, terminalId, segmentId: 's', segmentIds: ['s'] });
  const memory = { openProjectMemory: (_project, op, data) => op === 'write' ? { spooled: true } : readRoomRecords(db, data) };
  const boot = senderFixture(t, context, memory);
  const live = boot();
  await live.record(context('project', 'pane'), entry);
  assert.equal(await live.sent({ ...input, terminalId: 'another' }, id), true);
  assert.equal(await live.sent({ ...input, projectId: 'other' }, id), false);

  writer.appendTimeline(roomRecord('pane', entry));
  writer.appendTimeline(roomRecord('pane', { ...entry, id: 's:room:' + other }));
  writer.appendTimeline(roomRecord('pane', { ...entry, id: other, speaker: { kind: 'agent', role: 'role' } }));
  writer.createRun({ id: 'run', seat: 'backend', title: '检查', started_at: 1 });
  writer.appendTimeline(roomTargetRecord('pane', 's', entry.id, 'run', entry.at));
  const restarted = boot(), another = { ...input, terminalId: 'another' };
  assert.deepEqual(await Promise.all([restarted.sent(another, id), restarted.sent(input, other)]), [true, false]);
  assert.deepEqual([await restarted.saved('project', 'pane', id), await restarted.saved('project', 'another', id),
    await restarted.saved('project', 'pane', other)], [entry, null, null]);
  assert.equal(await restarted.authorize(context('project', 'another'), id, 'run'), false);
  const proved = (terminalId, messageId, at) => readRoomRecords(db, { terminalId, segmentId: 's', target: { messageId, runId: 'run', at } }).proved;
  assert.deepEqual([proved('pane', id, 10), proved('pane', entry.id, 11), proved('another', id, 10)], [true, false, false]);
});

test('unavailable owner records cannot clear a message ID or count as missing mail', async t => {
  const input = { projectId: 'project', terminalId: 'pane' }, id = randomUUID();
  const memory = {}, context = () => ({ project: { id: input.projectId }, terminalId: input.terminalId });
  const host = senderFixture(t, context, memory)();
  for (const result of [{ available: false, exists: false, entries: [] }, null]) {
    memory.openProjectMemory = () => result;
    await assert.rejects(host.sent(input, id), { message: '项目记录暂时读不了，这条留言没有发出，请稍后再试。' });
    await assert.rejects(host.saved(input.projectId, input.terminalId, id), Error);
  }
  memory.openProjectMemory = () => ({ available: true, exists: false, entries: [] });
  assert.deepEqual([await host.sent(input, id), await host.saved(input.projectId, input.terminalId, id)], [false, null]);
});

test('revoking one broadcast proof blocks replies before batch completion and after restart', async t => {
  const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db);
  t.after(() => db.close());
  const project = { id: 'project' }, session = { terminalId: 'pane', calls: { calls: new Map() } };
  const room = { project, terminalId: session.terminalId, segmentId: 's', segmentIds: ['s'], session };
  const boot = senderFixture(t, () => room, { openProjectMemory(_project, op, data) {
    if (op !== 'write') return readRoomRecords(db, data);
    writer.appendTimeline(data.entries[0]);
    return { available: true };
  } });
  const host = boot(), id = randomUUID();
  await host.record(room, { id, roomId: session.terminalId, segmentId: 's', at: 10, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '群发' }] });
  for (const runId of ['docs', 'review']) {
    session.calls.calls.set(runId, { key: runId, dispatch: true, seat: runId, sourceAgent: 'claude', startedAt: 1 });
    writer.createRun({ id: runId, seat: runId, title: '检查', started_at: 1 });
    const proof = await host.authorize(room, id, runId, { retry: false });
    assert.equal(await proof.write(), true);
    const proved = () => readRoomRecords(db, { terminalId: room.terminalId, segmentId: 's', target: { messageId: id, runId, at: 10 } }).proved;
    assert.equal(proved(), false, 'a crash after the reservation must not enable a direct reply');
    await proof.activate();
    assert.equal(proved(), true, 'handoff survives a crash before the batch receipt');
  }
  host.revoke(room, id.toUpperCase(), 'docs');
  host.revoke(room, id, 'docs');
  assert.equal(await host.authorize(room, id, 'docs'), false);
  const reply = (app, runId) => app.message(project, session, { kind: 'owner-reply', id: randomUUID(), replyTo: id, at: 11,
    from: { seat: runId, runId }, to: { kind: 'owner' }, text: '收到' });
  const restarted = boot();
  assert.deepEqual([await reply(host, 'docs'), await reply(restarted, 'docs'), await reply(restarted, 'review')], [false, false, true]);
});

test('legacy reservations with delivery details require a matching recipient and cannot override refusals', t => {
  const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db);
  t.after(() => db.close());
  writer.createRun({ id: 'run', seat: 'docs', title: '检查', started_at: 1 });
  const target = { seat: 'docs' };
  for (const requiresReceipt of [false, true]) {
    for (const [item, expected] of [[{ status: 'unknown', runId: null }, false], [{ status: 'queued', blockedBy: { seat: 'review' } }, false],
      [{ status: 'waiting' }, false], [{ status: 'withdrawn' }, false], [{ status: 'failed' }, false], [{ status: 'delivered', runId: 'other' }, false],
      [{ status: 'queued' }, true], [{ status: 'unknown' }, true], [{ status: 'delivered' }, true]]) {
      const id = randomUUID();
      writer.appendTimeline(roomTargetRecord('pane', 's', id, 'run', 10, requiresReceipt));
      writer.appendTimeline(roomRecord('pane', { id, roomId: 'pane', segmentId: 's', at: 10, speaker: { kind: 'owner' },
        blocks: [{ kind: 'text', text: '原文' }], targets: [target], deliveries: [{ target, runId: 'run', ...item }] }));
      const read = at => readRoomRecords(db, { terminalId: 'pane', segmentId: 's', target: { messageId: id, runId: 'run', at } }).proved;
      assert.deepEqual([read(10), read(11)], [expected, false]);
    }
  }
});
