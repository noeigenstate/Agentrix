const { createDispatchIntake, readRoleReceipt } = require('../electron/features/agents/dispatch-intake.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { runLiveness } = require('../electron/features/team/run-liveness.cjs');
const { SILENCE_MS, START_MS, END_RECORD_MS } = require('../electron/features/agents/member-stuck.cjs');
const activeCount = calls => calls.snapshot().reduce((count, group) => count + group.preparing + group.running + (group.starting || 0), 0);
const start = helperPid => ({ type: 'dispatch-start', id: '11111111-1111-4111-8111-111111111111', helperPid, agent: 'codex', model: 'gpt-test', effort: 'high', fast: true,
  role: '执行', title: 'Synthetic worker', sessionId: 'synthetic-thread', cwd: '/synthetic', startedAt: 100 });
function tracker(t, options = {}) {
  const ended = []; const calls = new AgentCalls({ ...options, finished: (call, event) => ended.push(event) });
  calls.feeds.readDispatch = async () => {}; t.after(() => calls.dispose());
  return { calls, ended, async poll() { calls.refresh(start().id); await calls.work; } };
}

test('the call snapshot flags missing start and end records and silence, and clears on activity or end', async t => {
  const id = start().id, createdAt = 100;
  let now = createdAt, alive = true;
  const receipt = { createdAt, activity: {} };
  const f = tracker(t, { now: () => now, readDispatchReceipt: async () => receipt, dispatchAlive: () => alive, workerAlive: () => alive });
  f.calls.dispatch({ ...start(), type: 'dispatch-declared', at: now, requested: { model: 'gpt-test' } });
  const stuck = () => f.calls.snapshot()[0].items[0].stuck;
  await f.poll(); assert.equal(stuck(), undefined);
  now += START_MS;
  await f.poll(); assert.deepEqual(stuck(), { runId: id, reason: 'start_failed', since: createdAt });
  const intake = createDispatchIntake({ sessions: new Map([['pane', { calls: f.calls }]]),
    store: { findTerminal: () => ({ project: { id: 'project' } }) } });
  assert.throws(() => intake.waitStuckRole('another', id), /已经变了/);
  assert.equal(intake.waitStuckRole('project', id), undefined);
  await f.poll(); assert.equal(stuck(), undefined);
  now += START_MS;
  await f.poll(); assert.equal(stuck().reason, 'start_failed');

  f.calls.dispatch(start());
  receipt.activity = { confirmedAt: now, lastMessageAt: now, workerPid: 71, commandRunning: true };
  now += SILENCE_MS;
  await f.poll(); assert.equal(stuck(), undefined);
  receipt.activity.commandRunning = false;
  await f.poll(); assert.equal(stuck().reason, 'silent');
  Object.assign(receipt.activity, { lastMessageAt: now });
  await f.poll(); assert.equal(stuck(), undefined);

  receipt.activity.turnEndedAt = now;
  now += END_RECORD_MS - 1;
  await f.poll(); assert.equal(stuck(), undefined);
  now++;
  await f.poll(); assert.equal(stuck().reason, 'not_ending');
  f.calls.dispatch({ ...start(), type: 'dispatch-end', endedAt: now, exitCode: 0, reason: 'exit', outputTokens: null, activeMs: null });
  assert.equal(stuck(), undefined);
});

for (const delayed of [false, true]) test(`an owner wait is not silence, including the first refresh after approval (delayed start event=${delayed})`, async t => {
  let now = 100, waiting = 'owner';
  const activity = { confirmedAt: now, lastMessageAt: now, workerPid: 71, commandRunning: false };
  const f = tracker(t, { now: () => now, dispatchAlive: () => true, workerAlive: () => true,
    readDispatchReceipt: () => ({ activity }), readDispatchWaiting: () => waiting });
  f.calls.dispatch(delayed ? { ...start(123), type: 'dispatch-declared', at: now, requested: { model: 'gpt-test' } } : start(123));
  const status = async () => {
    await f.poll();
    const { awaiting, stuck } = f.calls.snapshot()[0].items[0];
    return [awaiting, stuck?.reason];
  };
  await f.poll();
  now += SILENCE_MS;
  const held = await status();
  waiting = null;
  assert.deepEqual([held, await status()], [['owner', undefined], [undefined, undefined]]);
  now += SILENCE_MS;
  const silent = await status();
  waiting = 'owner';
  activity.processExitedAt = now;
  now += END_RECORD_MS;
  assert.deepEqual([silent, await status()], [[undefined, 'silent'], ['owner', 'not_ending']]);
});

test('approval does not restart the deadline for a missing end after worker exit', async t => {
  const processExitedAt = 200;
  let now = processExitedAt + END_RECORD_MS - 1, waiting = 'owner';
  const f = tracker(t, { now: () => now, dispatchAlive: () => true, readDispatchWaiting: () => waiting,
    readDispatchReceipt: () => ({ activity: { confirmedAt: 100, processExitedAt } }) });
  f.calls.dispatch(start(123));
  await f.poll();
  assert.equal(f.calls.snapshot()[0].items[0].stuck, undefined);
  now++;
  waiting = null;
  await f.poll();
  assert.deepEqual(f.calls.snapshot()[0].items[0].stuck, { runId: start().id, reason: 'not_ending', since: processExitedAt });
});

test('worker exit before start is evidence even while the helper remains alive', async t => {
  const now = 200, receipt = { activity: { processExitedAt: now } };
  const f = tracker(t, { now: () => now, readDispatchReceipt: () => receipt, dispatchAlive: () => true });
  f.calls.dispatch({ ...start(), type: 'dispatch-declared', at: 100, requested: { model: 'gpt-test' } });
  await f.poll();
  assert.equal(f.calls.snapshot()[0].items[0].stuck.reason, 'start_failed');
});

test('board liveness distinguishes dead, missing and temporarily unverifiable registrations', () => {
  const id = start().id;
  let fault, value = JSON.stringify({ id, pid: 123 });
  const files = { lstatSync() {
    if (fault) throw Object.assign(new Error('fixture file unavailable'), { code: fault });
    return { size: value.length, isFile: () => true };
  }, readFileSync: () => value };
  const live = isAlive => runLiveness('/synthetic/board', id, { files, isAlive });
  assert.equal(live(pid => pid === 123), true);
  assert.equal(live(() => false), false);
  assert.equal(live(() => null), null);
  value = '{';
  assert.equal(live(assert.fail), null);
  fault = 'EPERM';
  assert.equal(live(assert.fail), null);
  fault = 'ENOENT';
  assert.equal(live(assert.fail), false);
});
test('N6: a forcibly terminated helper without dispatch-end becomes interrupted once, and late end packets cannot resurrect it', async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = once(child, 'close'); t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await closed; });
  let now = 100;
  const f = tracker(t, { now: () => now }); f.calls.dispatch(start(child.pid)); await f.poll(); assert.equal(activeCount(f.calls), 1);
  child.kill('SIGKILL'); await closed; await f.poll();
  assert.equal(activeCount(f.calls), 1, 'allow the final pipe packet to arrive before inferring a missing end');
  now += 1050; await f.poll();
  assert.equal(activeCount(f.calls), 0); assert.equal(f.calls.snapshot()[0].items[0].failure.reason, 'killed'); assert.equal(f.ended.length, 1);
  await f.poll(); assert.equal(f.ended.length, 1);
  assert.equal(f.calls.dispatch({ type: 'dispatch-end', id: start().id, reason: 'exit', exitCode: 0, model: 'gpt-test', endedAt: Date.now() }), false);
});
test('N6: a silent or temporarily disconnected helper that is still alive remains running; unknown evidence never means dead', async t => {
  const f = tracker(t); f.calls.dispatch(start(process.pid)); await f.poll(); await f.poll();
  assert.equal(activeCount(f.calls), 1); assert.equal(f.ended.length, 0);
  const unknown = tracker(t, { dispatchAlive: async () => null }); unknown.calls.dispatch(start()); await unknown.poll(); assert.equal(activeCount(unknown.calls), 1);
});
test('a confirmed run with recorded activity ends once only after its helper stays gone', async t => {
  let now = 100, alive = true;
  const receipt = { started: { type: 'started' }, activity: { confirmedAt: now, lastMessageAt: now, commandRunning: false, workerPid: 71 } };
  const f = tracker(t, { now: () => now, dispatchAlive: () => alive, workerAlive: () => true, readDispatchReceipt: () => receipt });
  f.calls.dispatch(start(123));
  for (const state of [true, null]) {
    alive = false; await f.poll();
    now += SILENCE_MS; alive = state; await f.poll();
    assert.equal(activeCount(f.calls), 1, 'a live or unverifiable helper breaks the streak of missing observations');
  }
  alive = false; await f.poll();
  now += 999; await f.poll(); assert.equal(activeCount(f.calls), 1);
  now++; await f.poll(); await f.poll();
  assert.equal(activeCount(f.calls), 0);
  assert.deepEqual(f.ended.map(event => event.reason), ['killed']);
});
test('N6: main reads the current team-board PID and a removed registration exposes a dead helper', async t => {
  let registered = true, reads = 0, now = 100;
  const s = { terminalId: 't', recordRun() {} }, project = { kind: 'local', path: '/synthetic' };
  const context = { AgentCalls: class extends AgentCalls { static alive(pid) { assert.equal(pid, 123); return true; } },
    path, os: { homedir: () => '/synthetic' }, sessions: new Map([['t', s]]), scheduleState() {}, send() {},
    loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'found', team: { board: '/synthetic/board' } }) }),
    fs: { lstatSync() {
      if (!registered) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return { size: 100, isFile: () => true };
    }, readFileSync() { reads++; return JSON.stringify({ id: start().id, pid: 123, allow: [], cwd: '/synthetic' }); } },
  };
  Object.assign(context, createDispatchIntake(context));
  const calls = context.callsOf(s, project); calls.feeds.readDispatch = async () => {}; t.after(() => calls.dispose());
  calls.now = () => now;
  calls.dispatch(start(456)); calls.refresh(start().id); await calls.work;
  assert.ok(reads > 0);
  registered = false; calls.refresh(start().id); await calls.work;
  now += 1000; calls.refresh(start().id); await calls.work;
  assert.equal(activeCount(calls), 0); assert.equal(calls.snapshot()[0].items[0].failure.reason, 'killed');
});

test('F20 a normal end arriving after the first dead-PID observation wins over inferred interruption', async t => {
  let now = 100;
  const f = tracker(t, { dispatchAlive: () => false, now: () => now }); f.calls.dispatch(start(123)); await f.poll();
  assert.equal(activeCount(f.calls), 1);
  f.calls.dispatch({ type: 'dispatch-end', id: start().id, reason: 'exit', exitCode: 0, model: 'gpt-test', endedAt: now, outputTokens: null, activeMs: null });
  now += 2000; await f.poll();
  assert.equal(f.calls.snapshot()[0].items[0].failure, null); assert.equal(f.ended.length, 1);
});

test('an ended helper with a reused live PID retires when its run board is gone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = { terminalId: 't', projectId: 'p' }, project = { id: 'p', path: '/synthetic' };
  const context = { AgentCalls: class extends AgentCalls { static alive() { return true; } }, path, os: { homedir: () => '/synthetic' },
    sessions: new Map([['t', s]]), scheduleState() {}, send() {}, loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'found', team: { board: '/gone' } }) }),
    fs: { lstatSync() { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } } };
  Object.assign(context, createDispatchIntake(context));
  const calls = context.callsOf(s, project); calls.feeds.readDispatch = async () => {}; t.after(() => calls.dispose());
  const launch = start(123); calls.dispatch(launch);
  calls.dispatch({ type: 'dispatch-end', id: launch.id, reason: 'exit', exitCode: 0, model: 'gpt-test', outputTokens: null, activeMs: null });
  t.mock.timers.tick(3000); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.snapshot()[0].items.map(({ state, hidden }) => [state, hidden]), [['done', true]], 'retired from the live list, kept for 最近完成');
});

test('dispatch start keeps taskId and dispatch end keeps valid stoppedBy on killed failures', t => {
  const f = tracker(t);
  const ownerRun = '22222222-2222-4222-8222-222222222222', leadRun = '33333333-3333-4333-8333-333333333333';
  const legacyRun = '44444444-4444-4444-8444-444444444444';
  const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  f.calls.dispatch({ ...start(123), id: ownerRun, taskId });
  assert.equal(f.calls.byId(`dispatch:${ownerRun}`).taskId, taskId);
  f.calls.dispatch({ type: 'dispatch-end', id: ownerRun, reason: 'killed', stoppedBy: 'owner', exitCode: null, model: 'gpt-test', endedAt: 200, outputTokens: null, activeMs: null });
  assert.equal(f.calls.byId(`dispatch:${ownerRun}`).failure.stoppedBy, 'owner');

  f.calls.dispatch({ type: 'dispatch-declared', id: leadRun, agent: 'codex', role: '执行', title: 'Declared', cwd: '/synthetic', worktree: '/synthetic',
    requested: { model: 'gpt-test', effort: 'high', fast: false }, helperPid: 124, source: 'dispatch', at: 210, taskId });
  f.calls.dispatch({ ...start(124), id: leadRun });
  assert.equal(f.calls.byId(`dispatch:${leadRun}`).taskId, taskId, 'dispatch-start retains declared taskId when absent');
  f.calls.dispatch({ type: 'dispatch-end', id: leadRun, reason: 'killed', stoppedBy: 'lead', exitCode: null, model: 'gpt-test', endedAt: 260, outputTokens: null, activeMs: null });
  assert.equal(f.calls.byId(`dispatch:${leadRun}`).failure.stoppedBy, 'lead');

  f.calls.dispatch({ ...start(125), id: legacyRun });
  assert.equal(f.calls.byId(`dispatch:${legacyRun}`).taskId, null);
  f.calls.dispatch({ type: 'dispatch-end', id: legacyRun, reason: 'killed', stoppedBy: 'system', exitCode: null, model: 'gpt-test', endedAt: 300, outputTokens: null, activeMs: null });
  assert.equal('stoppedBy' in f.calls.byId(`dispatch:${legacyRun}`).failure, false);
});

test('a role stopped before it confirmed its start ends as 未能启动 once its helper is gone, though its receipt has no end', async t => {
  let now = 100;
  const declared = { type: 'dispatch-declared', id: start().id, helperPid: 123, agent: 'agy', role: '校对', title: 'Synthetic proofreading', cwd: '/synthetic',
    requested: { model: 'gemini-test', effort: null, fast: null }, at: now };
  // The launcher's receipt: created with its activity, then settled with the start failure, and never given an end.
  const receipt = { id: start().id, activity: {}, settled: true, exitCode: 1, startFailed: { type: 'start-failed', code: 'timeout', message: 'admission not confirmed within 60 s' } };
  const f = tracker(t, { now: () => now, dispatchAlive: async () => false, readDispatchReceipt: async () => receipt });
  f.calls.dispatch(declared); await f.poll();
  assert.equal(activeCount(f.calls), 1, 'a missing helper is given a moment for its last packet');
  now += 1050; await f.poll();
  assert.equal(activeCount(f.calls), 0);
  assert.deepEqual(f.calls.snapshot()[0].items[0].failure, { reason: 'unconfirmed', exitCode: null, detail: '没有在限定时间内确认启动，已被结束。' });
  // A receipt that is only settled because the run still starts elsewhere, or whose helper lives, never ends the card.
  const alive = tracker(t, { now: () => now, dispatchAlive: async () => true, readDispatchReceipt: async () => receipt });
  alive.calls.dispatch({ ...declared, at: now }); await alive.poll(); now += 2000; await alive.poll();
  assert.equal(activeCount(alive.calls), 1);
});

test('over SSH a role card asks the server for its helper and receipt, and ends as the desktop check would', async t => {
  let now = 100;
  const declared = { type: 'dispatch-declared', id: start().id, helperPid: 123, agent: 'agy', role: '校对', title: 'Synthetic proofreading', cwd: '/srv/project',
    requested: { model: 'gemini-test', effort: null, fast: null }, at: now };
  const receipt = { settled: true, startFailed: { type: 'start-failed', code: 'timeout', message: 'admission not confirmed within 60 s' } };
  const asked = [];
  const f = tracker(t, { local: false, now: () => now, remoteDispatch: async call => { asked.push([call.key, call.cwd]); return { alive: false, receipt }; } });
  f.calls.dispatch(declared);
  assert.equal(f.calls.follows(f.calls.byId(`dispatch:${start().id}`)), true, 'an SSH role card is followed while it runs');
  await f.poll(); now += 3000; await f.poll();
  assert.equal(activeCount(f.calls), 1, 'a helper gone for less than the wait keeps its card: its end may still be on the channel');
  now += 2100; await f.poll();
  assert.deepEqual(asked.at(-1), [start().id, '/srv/project']);
  assert.equal(activeCount(f.calls), 0);
  assert.deepEqual(f.calls.snapshot()[0].items[0].failure, { reason: 'unconfirmed', exitCode: null, detail: '没有在限定时间内确认启动，已被结束。' });
  assert.equal(f.calls.follows(f.calls.byId(`dispatch:${start().id}`)), false, 'an ended card is no longer asked about');

  // A living helper, an unknown answer, or a failed request never ends the card; a receipt's own end gives the reason.
  for (const answer of [() => ({ alive: true, receipt }), () => ({ alive: null, receipt: null }), () => { throw new Error('closed'); }]) {
    const kept = tracker(t, { local: false, now: () => now, remoteDispatch: async () => answer() });
    kept.calls.dispatch({ ...declared, at: now }); await kept.poll(); now += 6000; await kept.poll();
    assert.equal(activeCount(kept.calls), 1);
  }
  const ended = { agent: 'agy', reason: 'lost', exitCode: 1, detail: 'The registered worker is gone.', at: 400 };
  const lost = tracker(t, { local: false, now: () => now, remoteDispatch: async () => ({ alive: false, receipt: { settled: true, ended, endedAt: 450 } }) });
  lost.calls.dispatch({ ...declared, at: now }); await lost.poll(); now += 6000; await lost.poll();
  assert.deepEqual(lost.calls.snapshot()[0].items[0].failure, { reason: 'lost', exitCode: 1, detail: 'The registered worker is gone.' });
  // A helper gone without settling its receipt crashed.
  const crashed = tracker(t, { local: false, now: () => now, remoteDispatch: async () => ({ alive: false, receipt: null }) });
  crashed.calls.dispatch({ ...declared, at: now }); await crashed.poll(); now += 6000; await crashed.poll();
  assert.deepEqual(crashed.calls.snapshot()[0].items[0].failure, { reason: 'killed', exitCode: null, detail: '角色进程在启动确认前意外退出。' });
});

test('an admitted role whose helper died before it began ends once, though its receipt holds only an empty activity record', async t => {
  let now = 100, alive = false;
  const declared = { type: 'dispatch-declared', id: start().id, helperPid: 123, agent: 'agy', role: '后端', title: 'Synthetic backend', cwd: '/synthetic',
    requested: { model: 'gemini-test', effort: null, fast: null }, at: now };
  const receipt = { id: start().id, createdAt: now, admitted: true, activity: {} };
  const f = tracker(t, { now: () => now, dispatchAlive: async () => alive, readDispatchReceipt: async () => receipt });
  f.calls.dispatch(declared); await f.poll(); now += 1050; await f.poll(); await f.poll();
  assert.equal(activeCount(f.calls), 0);
  assert.equal(f.calls.snapshot()[0].items[0].failure.reason, 'unconfirmed');
  assert.equal(f.ended.length, 1);
  // A confirmed run whose helper lives is never ended, with or without recorded activity.
  alive = true; Object.assign(receipt, { started: { type: 'started' } });
  const live = tracker(t, { now: () => now, dispatchAlive: async () => alive, readDispatchReceipt: async () => receipt });
  live.calls.dispatch(start(123)); await live.poll(); now += 5000; await live.poll();
  assert.equal(activeCount(live.calls), 1); assert.equal(live.ended.length, 0);
});

test('on Windows a team-board registration whose drive letter differs only in case still proves the helper dead or alive', { skip: process.platform !== 'win32' }, async t => {
  for (const [pidAlive, active] of [[false, 0], [true, 1]]) {
    let now = 100;
    const s = { terminalId: 't', recordRun() {} }, project = { kind: 'local', path: 'C:\\repo' };
    const context = { AgentCalls: class extends AgentCalls { static alive() { return pidAlive; } }, path, os: { homedir: () => 'C:\\home' },
      sessions: new Map([['t', s]]), scheduleState() {}, send() {},
      loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'found', team: { board: 'C:\\repo\\board' } }) }),
      fs: { lstatSync: () => ({ size: 100, isFile: () => true }), readFileSync: () => JSON.stringify({ id: start().id, pid: 123, cwd: 'c:\\repo' }) } };
    Object.assign(context, createDispatchIntake(context));
    const calls = context.callsOf(s, project); calls.feeds.readDispatch = async () => {}; t.after(() => calls.dispose());
    calls.now = () => now;
    calls.dispatch({ ...start(123), cwd: 'C:\\repo' }); calls.refresh(start().id); await calls.work;
    now += 1050; calls.refresh(start().id); await calls.work;
    assert.equal(activeCount(calls), active);
  }
});

test('the pane\'s read reconciles an admitted, unbegun run only once its helper is gone', async t => {
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true, stdio: 'ignore' }); await once(child, 'close');
  const reconciled = [];
  const read = receipt => readRoleReceipt({ locateTeam: async () => ({ status: 'found', team: {} }), dispatch: {
    detachedRuns: () => ({ read: () => receipt, isEnded: () => false }),
    readDetachedRun: (_runs, id) => { reconciled.push(id); return { ...receipt, ended: { agent: 'agy', reason: 'lost' } }; } } },
  '/synthetic', start().id, path.join('/runtime', 'pane.json'));
  assert.equal((await read({ admitted: true, activity: {}, helperPid: child.pid })).ended.reason, 'lost');
  const live = { admitted: true, activity: {}, helperPid: process.pid };
  assert.equal(await read(live), live);
  assert.equal(reconciled.length, 1);
});

test('readModels polls dispatched roles with bounded concurrency so one slow remote request does not block peers', async t => {
  let active = 0, peak = 0;
  const slow = Promise.withResolvers(), peersDone = Promise.withResolvers(), completed = [];
  const ids = [1, 2, 3, 4, 5, 6].map(n => `11111111-1111-4111-8111-11111111111${n}`);
  const f = tracker(t, {
    local: false,
    remoteDispatch: async call => {
      active++; peak = Math.max(peak, active);
      try {
        if (call.key === ids[0]) await slow.promise;
        else {
          completed.push(call.key);
          if (completed.length === ids.length - 1) peersDone.resolve();
        }
        return { alive: true, receipt: null };
      } finally { active--; }
    },
  });
  for (const id of ids) {
    f.calls.dispatch({ ...start(), id, type: 'dispatch-declared', cwd: '/srv/project', requested: { model: 'gpt-test' }, at: 100 });
  }
  const poll = f.calls.readModels(null, new Set(ids), f.calls.calls);
  await peersDone.promise;
  assert.equal(completed.length, 5, 'all five peers finish while the first remote request is still pending');
  assert.ok(peak > 1 && peak <= 4, `bounded concurrency stays between 2 and 4 (peak=${peak})`);
  slow.resolve();
  await poll;
});
