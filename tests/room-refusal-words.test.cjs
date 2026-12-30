'use strict';
// A refused message says in everyday words what happened to it and what helps, one sentence for each case.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const roomQueue = require('node:diagnostics_channel').channel('agentrix.room.intervention');

const OFF = '这个角色已停用或不在团队里了。请先在团队里启用它，再发一次。';
const IS_LEAD = '这个角色现在是总指挥。直接发消息给它就行，不用 @。';
const ENDED = '接收这条消息的任务已经结束，消息没有送到，请再发一次。';
const LOST = '找不到接收这条消息的任务，它可能已经结束。请重新 @ 角色再发。';
const NO_LEAD = '总指挥没在运行，消息没有发出。请先启动总指挥，再发一次。';
const NOT_BEGUN = '这里还没有开始对话。请先启动总指挥，再发消息。';
const CLOSED = '这个对话已经关闭，消息没有发出。';
const UNREAD = '暂时读不到团队信息，消息没有发出，请稍后再发。';

function room(overrides = {}) {
  const run = { id: 'run-a', seat: 'dev', agent: 'claude', state: 'running', session: 'talk', startedAt: 1 };
  const state = { project: { id: 'p' }, terminalId: 't', segmentId: 's', conductor: true, leadSeat: 'lead', runs: [run],
    roles: [{ id: 'lead', agent: 'codex' }, { id: 'dev', name: '开发', agent: 'claude', access: 'read' }] };
  const written = [];
  const api = createRoomSend({ scope: () => structuredClone(state), record: () => true,
    intervene: async (_pane, callId) => { written.push(callId); return { status: 'delivered' }; },
    launch: async () => ({ resumeUnavailable: true }), ...overrides });
  const send = target => api.send('p', 't', { text: '看一下', targets: [target] }).then(({ deliveries: [item] }) => item);
  return { state, written, send };
}

test('a member that is off, the lead itself and a task nobody knows are each told apart', async () => {
  const f = room();
  for (const [target, reason] of [[{ seat: 'ghost' }, OFF], [{ seat: 'lead' }, IS_LEAD], [{ runId: 'run-x' }, LOST]]) {
    const item = await f.send(target);
    assert.deepEqual([item.status, item.reason], ['failed', reason]);
  }
  f.state.roles.pop();
  assert.equal((await f.send({ runId: 'run-a' })).reason, OFF, 'its task is at work, the member is not in the team');
  assert.deepEqual(f.written, []);
});

test('a team that cannot be read and a conversation closed meanwhile are told apart', async () => {
  for (const [error, reason] of [[Object.assign(new Error('gone'), { roomClosed: true }), CLOSED], [new Error('EBUSY'), UNREAD]]) {
    let recorded = false;
    const f = room({ record: () => recorded = true, scope: () => { if (recorded) throw error; return structuredClone(f.state); } });
    const item = await f.send({ seat: 'dev' });
    assert.deepEqual([item.status, item.reason, f.written], ['failed', reason, []]);
  }
});

test('a task that ends or vanishes as the lead changes says which of the two it was', async () => {
  for (const [change, reason] of [[run => [{ ...run, state: 'done' }], ENDED], [() => [], LOST]]) {
    let same = true;
    const reads = [], f = room({ current: () => same || !(same = true), awaitEnd: () => false,
      scope: () => structuredClone({ ...f.state, runs: reads.shift() ?? f.state.runs }),
      authorize: () => { same = false; reads.push(change(f.state.runs[0])); return { write: () => true }; } });
    const item = await f.send({ seat: 'dev' });
    assert.deepEqual([item.status, item.reason, f.written], ['failed', reason, []]);
  }
});

// The whole host, whose pane changes after the message was accepted and before it is written.
async function refusedBy(change, { kind = 'ssh', segmentId = 's' } = {}) {
  const call = { key: 'run', dispatch: true, seat: 'dev', sourceAgent: 'claude', startedAt: 1, sessionId: 'talk' };
  const project = { id: 'p', kind, path: 'repo' }, roles = [{ id: 'lead', enabled: true }, { id: 'dev', name: '开发', enabled: true }];
  const pane = { session: { terminalId: 't', agent: 'codex', calls: { calls: new Map([['run', call]]) } }, info: { lead: 'lead', roles } }, checked = [];
  const intervene = async (terminalId, callId, _text, ownerMessageId) => {
    const request = { terminalId, callId, ownerMessageId };
    roomQueue.publish(request);
    change(pane, call);
    try { request.checkTarget(); } catch (error) { checked.push([error.message, error.runEnded]); throw error; }
  };
  const host = createRoomHost({ memory: { openProjectMemory: async () => ({ available: true, runs: [], entries: [] }) }, report: assert.fail, send() {}, intervene,
    history: { context: () => ({ project, cwd: 'repo', terminalId: 't', segmentId, segmentIds: [segmentId], session: pane.session, lead: { kind: 'agent', role: 'lead' } }) },
    routing: () => ({ seatsInfo: () => ({ conductor: true, effective: { dev: { model: 'sonnet' }, lead: { model: 'opus' } }, ...pane.info }) }) });
  try { await host.send('p', 't', { text: '看一下', targets: [{ seat: 'dev' }] }); } finally { host.dispose(); }
  return checked[0];
}

test('the last check before the write names the case, and only an ended task may be resumed with the message', async () => {
  for (const [change, expected] of [
    [pane => { pane.info.roles = pane.info.roles.slice(0, 1); }, [OFF, false]],
    [pane => { pane.info.lead = 'dev'; }, [IS_LEAD, false]],
    [pane => { pane.session = null; }, [NO_LEAD, false]],
    [pane => { pane.session.calls.calls.clear(); }, [LOST, false]],
    [(_pane, call) => { call.done = true; }, [ENDED, true]],
  ]) assert.deepEqual(await refusedBy(change), expected);
  await assert.rejects(refusedBy(() => {}, { kind: 'local', segmentId: null }), { message: NOT_BEGUN });
});
