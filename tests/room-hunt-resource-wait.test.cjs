// A role held until the computer has room only waits: its member says so, and an owner message to it does not fail over the wait.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');

const waitingFor = { kind: 'resources', reason: 'memory', freePercent: 6 };

test('a member carries the wait of its held run, and none once a run of it works or the run ended', async () => {
  const run = { id: 'held', seat: 'dev', title: '修复', state: 'starting', startedAt: 2, waitingFor };
  const member = async runs => {
    const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', runs, leadSeat: 'lead', conductor: true,
      roles: [{ id: 'lead', agent: 'codex' }, { id: 'dev', name: '开发', agent: 'claude' }] };
    return (await createRoomSend({ scope: () => room }).members('p', 't')).find(item => item.seat === 'dev');
  };
  assert.deepEqual((await member([run])).waitingFor, waitingFor);
  assert.equal('waitingFor' in await member([{ ...run, waitingFor: undefined }]), false);
  assert.equal('waitingFor' in await member([{ ...run, state: 'stopped' }]), false);
  assert.equal('waitingFor' in await member([run, { ...run, id: 'works', state: 'running', waitingFor: undefined }]), false);
});

// The host's own start limit, seen through a message to a role whose start is not confirmed yet.
async function sending(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const call = { key: 'run', dispatch: true, seat: 'backend', sourceAgent: 'claude', title: '修复', startedAt: 1, starting: true, unconfirmed: true };
  const calls = new Map([['run', call]]), asked = Promise.withResolvers(), delivered = [];
  const session = { terminalId: 't', agent: 'codex', calls: { calls } }, project = { id: 'p', kind: 'local', path: 'repo' };
  const context = () => ({ project, cwd: 'repo', terminalId: 't', segmentId: 's', segmentIds: ['s'], session, lead: { kind: 'agent', role: 'lead' } });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = schedule(fn, ms, ...args);
    if (ms === 60_000) asked.resolve();
    return timer;
  });
  const memory = { openProjectMemory: async () => ({ available: true, runs: [], entries: [] }) };
  const host = createRoomHost({ history: { context }, memory, report: assert.fail, send() {},
    routing: () => ({ seatsInfo: () => ({ lead: 'lead', conductor: true, effective: { backend: { model: 'sonnet' } },
      roles: [{ id: 'lead', enabled: true }, { id: 'backend', name: '后端', enabled: true }] }) }),
    intervene: async () => { delivered.push(Date.now()); return { status: 'delivered' }; } });
  t.after(() => host.dispose());
  const result = host.send('p', 't', { text: '顺便看下日志', targets: [{ seat: 'backend' }] }).then(({ deliveries: [item] }) => item);
  await Promise.race([asked.promise, result]);
  return { call, host, session, project, result, delivered, pass: ms => t.mock.timers.tick(ms) };
}

test('the time a role is held is no part of its start limit: the owner message reaches it once it starts', async t => {
  const f = await sending(t);
  f.pass(30_000);
  f.call.waitingFor = waitingFor;
  for (let minutes = 0; minutes < 10; minutes++) f.pass(60_000);
  // Its room is free: the whole limit runs from here (AgentCalls.noteResources).
  delete f.call.waitingFor;
  f.call.heldUntil = Date.now();
  f.pass(59_000);
  f.call.unconfirmed = false;
  await f.host.observe(f.project, f.session, f.call, { type: 'dispatch-start', id: 'run', sessionId: 'worker' });
  assert.equal((await f.result).status, 'delivered');
  assert.equal(f.delivered.length, 1);
});

for (const held of [false, true]) test(`a role that never confirms its start still fails the message 60 s after ${held ? 'its wait ended' : 'the send'}`, async t => {
  const f = await sending(t);
  if (held) {
    f.call.waitingFor = waitingFor;
    f.pass(100_000);
    delete f.call.waitingFor;
    f.call.heldUntil = Date.now();
  }
  f.pass(60_000);
  assert.deepEqual([(await f.result).reason, f.delivered], ['角色未能确认启动。', []]);
});

test('closing the pane ends the wait of a message to a held role', async t => {
  const f = await sending(t);
  f.call.waitingFor = waitingFor;
  f.pass(120_000);
  f.host.forgetTerminal('t');
  assert.equal((await f.result).reason, '角色未能确认启动。');
});
