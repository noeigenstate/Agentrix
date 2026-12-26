// A role held until the computer has room shows that wait on its call and room run: read from its receipt, and never a warning of its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { START_MS, END_RECORD_MS } = require('../electron/features/agents/member-stuck.cjs');
const { callRun, reconcileRoster, rosterRuns } = require('../electron/app/room-runs.cjs');

const id = '11111111-1111-4111-8111-111111111111', NOTICE_MS = 15_000;
const base = { id, helperPid: 7, agent: 'codex', role: '执行', title: 'Synthetic', cwd: '/synthetic' };
const declared = { ...base, type: 'dispatch-declared', at: 100, requested: { model: 'gpt-test' } };
const started = { ...base, type: 'dispatch-start', model: 'gpt-test', effort: null, fast: null, sessionId: 's', startedAt: 100 };
const end = { type: 'dispatch-end', id, model: 'gpt-test', effort: null, fast: null, reason: 'killed', stoppedBy: 'owner', exitCode: null,
  outputTokens: null, activeMs: null, endedAt: 200 };
const waiting = (reason, freePercent) => ({ type: 'dispatch.waiting', id, kind: 'resources', message: 'waiting', reason, freePercent });
const shown = (reason, freePercent) => ({ kind: 'resources', reason, freePercent });

function held(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
  const f = { receipt: { createdAt: 100, activity: {}, waiting: waiting('memory', 7) }, changes: 0, ended: 0, alive: true };
  f.calls = new AgentCalls({ dispatchAlive: () => f.alive, workerAlive: () => null, readDispatchReceipt: async () => f.receipt,
    changed: () => f.changes++, finished: () => f.ended++, ...options });
  f.calls.feeds.readDispatch = async () => {};
  t.after(() => f.calls.dispose());
  f.item = () => f.calls.snapshot()[0].items[0];
  f.poll = async () => { f.calls.refresh(id); await f.calls.work; };
  f.later = async ms => { t.mock.timers.tick(ms); await f.calls.work; await f.poll(); };
  f.calls.dispatch(declared);
  return f;
}

test('the wait reaches the call item, each new reading is a change, and it is neither the owner’s wait nor a warning', async t => {
  const f = held(t);
  await f.poll();
  assert.deepEqual([f.item().waitingFor, f.item().state, f.changes], [shown('memory', 7), 'starting', 1]);
  await f.poll();
  assert.equal(f.changes, 1, 'the same reading changes nothing');
  f.receipt = { ...f.receipt, waiting: waiting('cpu', 4) };
  await f.poll();
  assert.deepEqual([f.item().waitingFor, f.changes], [shown('cpu', 4), 2]);
  await f.later(START_MS * 5);
  assert.deepEqual(['awaiting', 'stuck', 'notice'].filter(key => key in f.item()), []);
  assert.deepEqual([f.changes, f.ended], [2, 0]);
});

test('the start clocks run from the end of the wait, also when only its end was seen after a restart', async t => {
  const f = held(t);
  await f.poll(); await f.later(START_MS * 2);
  f.receipt = { ...f.receipt, waiting: null };
  await f.poll();
  assert.equal('waitingFor' in f.item(), false);
  assert.equal(f.item().startedAt, 100 + START_MS * 2, 'its clock tells the work, not the wait');
  await f.later(NOTICE_MS - 1);
  assert.equal('notice' in f.item(), false);
  await f.later(1);
  assert.equal(f.item().notice, 'unconfirmed', 'a start that hangs after its wait is still told');
  await f.later(START_MS - NOTICE_MS - 1);
  assert.equal('stuck' in f.item(), false);
  await f.later(1);
  assert.equal(f.item().stuck.reason, 'start_failed');
  const again = new AgentCalls({ now: () => 100 + START_MS * 9, dispatchAlive: () => true, readDispatchReceipt: async () => f.receipt });
  again.feeds.readDispatch = async () => {};
  t.after(() => again.dispose());
  again.dispatch(declared); again.refresh(id); await again.work;
  assert.equal('stuck' in again.snapshot()[0].items[0], false);
});

test('a confirmed role held again before it goes on is not told as one that does not end', async t => {
  const f = held(t);
  f.calls.dispatch(started);
  f.receipt = { ...f.receipt, started: { session: 's' }, activity: { confirmedAt: 100, turnEndedAt: 100, processExitedAt: 100 } };
  await f.poll(); await f.later(END_RECORD_MS * 2);
  assert.deepEqual([f.item().state, f.item().waitingFor, 'stuck' in f.item()], ['running', shown('memory', 7), false]);
  f.receipt = { ...f.receipt, waiting: null };
  await f.poll(); await f.later(END_RECORD_MS - 1);
  assert.equal('stuck' in f.item(), false);
  await f.later(1);
  assert.equal(f.item().stuck.reason, 'not_ending');
});

test('a start, a stop, a failed start and a lost helper each clear the wait; a read that began before the start does not bring it back', async t => {
  const f = held(t);
  await f.poll();
  const read = Promise.withResolvers();
  f.calls.readDispatchReceipt = () => read.promise;
  const polled = f.poll();
  await Promise.resolve();
  f.calls.dispatch(started);
  assert.equal('waitingFor' in f.item(), false);
  read.resolve(f.receipt); await polled;
  assert.equal('waitingFor' in f.item(), false);
  f.calls.readDispatchReceipt = async () => f.receipt;
  await f.poll();
  f.calls.dispatch(end);
  assert.deepEqual(['waitingFor' in f.item(), 'waitingFor' in f.calls.byId(`dispatch:${id}`)], [false, false]);
  for (const over of [{ startFailed: { code: 'timeout' } }, { settled: true }, { ended: { reason: 'killed' } }, { alive: false }]) {
    const { alive = true, ...receipt } = over;
    const calls = new AgentCalls({ dispatchAlive: () => f.alive, readDispatchReceipt: async () => f.receipt });
    calls.feeds.readDispatch = async () => {};
    t.after(() => calls.dispose());
    f.alive = true; f.receipt = { activity: {}, waiting: waiting('memory', 7) };
    calls.dispatch(declared); calls.refresh(id); await calls.work;
    const item = () => calls.snapshot()[0].items[0];
    assert.deepEqual(item().waitingFor, shown('memory', 7));
    f.alive = alive; f.receipt = { ...f.receipt, ...receipt };
    calls.refresh(id); await calls.work;
    assert.equal('waitingFor' in item(), false, JSON.stringify(over));
  }
});

test('another kind of wait and an unreadable receipt say nothing of resources; a bad reading keeps no number', async t => {
  const f = held(t);
  f.receipt.waiting = { ...waiting('memory', 7), kind: 'sandbox' };
  await f.poll();
  assert.equal('waitingFor' in f.item(), false);
  f.receipt = { ...f.receipt, waiting: waiting('memory', null) };
  await f.poll();
  const kept = f.receipt; f.receipt = undefined;
  await f.poll();
  assert.deepEqual(f.item().waitingFor, shown('memory', null), 'no fresh evidence leaves it');
  f.receipt = { ...kept, waiting: waiting('disk', 5) };
  await f.poll();
  assert.equal('waitingFor' in f.item(), false);
});

test('a terminal with dispatched roles alone publishes the wait', async t => {
  const f = held(t);
  await f.poll();
  const intake = createDispatchIntake({ sessions: new Map() });
  assert.deepEqual(intake.dispatchedOnly({ calls: f.calls }).calls[0].items[0].waitingFor, shown('memory', 7));
});

test('the room run carries the wait beside its own state, takes it from the receipt again after a restart, and never from a saved record', async () => {
  const room = { segmentId: 'segment', roles: [] }, wait = shown('memory', 7);
  const call = { dispatch: true, key: id, sourceAgent: 'codex', starting: true, startedAt: 100, waitingFor: wait };
  assert.deepEqual([callRun(room, call).state, callRun(room, call).waitingFor], ['starting', wait]);
  assert.equal('waitingFor' in callRun(room, { ...call, done: true }), false);
  const saved = { id, state: 'starting', cwd: 'x', waitingFor: shown('cpu', 1) };
  const [row] = rosterRuns({ ...room, session: null }, [saved], [], new Map());
  assert.equal('waitingFor' in row, false);
  const reconciled = async receipt => (await reconcileRoster([{ ...saved }], { readRun: async () => receipt }))[0];
  const again = await reconciled({ waiting: waiting('memory', 7) });
  assert.deepEqual([again.state, again.waitingFor], ['starting', wait]);
  assert.equal((await reconciled({ waiting: null, started: { session: 's' } })).waitingFor, undefined);
  assert.equal((await reconciled({ waiting: waiting('memory', 7), ended: { reason: 'killed' } })).waitingFor, undefined);
});
