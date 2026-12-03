const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const activeCount = calls => calls.snapshot().reduce((count, group) => count + group.preparing + group.running + (group.starting || 0), 0);
const start = helperPid => ({ type: 'dispatch-start', id: '11111111-1111-4111-8111-111111111111', helperPid, agent: 'codex', model: 'gpt-test', effort: 'high', fast: true,
  role: '执行', title: 'Synthetic worker', sessionId: 'synthetic-thread', cwd: '/synthetic', startedAt: 100 });
function tracker(t, options = {}) {
  const ended = []; const calls = new AgentCalls({ ...options, finished: (call, event) => ended.push(event) });
  calls.feeds.readDispatch = async () => {}; t.after(() => calls.dispose());
  return { calls, ended, async poll() { calls.refresh(start().id); await calls.work; } };
}
test('N6: a forcibly terminated helper without dispatch-end becomes interrupted once, and late end packets cannot resurrect it', async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = once(child, 'close'); t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await closed; });
  const f = tracker(t); f.calls.dispatch(start(child.pid)); await f.poll(); assert.equal(activeCount(f.calls), 1);
  child.kill('SIGKILL'); await closed; await f.poll();
  assert.equal(activeCount(f.calls), 1, 'allow the final pipe packet to arrive before inferring a missing end');
  await new Promise(resolve => setTimeout(resolve, 1050)); await f.poll();
  assert.equal(activeCount(f.calls), 0); assert.equal(f.calls.snapshot()[0].items[0].failure.reason, 'killed'); assert.equal(f.ended.length, 1);
  await f.poll(); assert.equal(f.ended.length, 1);
  assert.equal(f.calls.dispatch({ type: 'dispatch-end', id: start().id, reason: 'exit', exitCode: 0, model: 'gpt-test', endedAt: Date.now() }), false);
});
test('N6: a silent or temporarily disconnected helper that is still alive remains running; unknown evidence never means dead', async t => {
  const f = tracker(t); f.calls.dispatch(start(process.pid)); await f.poll(); await f.poll();
  assert.equal(activeCount(f.calls), 1); assert.equal(f.ended.length, 0);
  const unknown = tracker(t, { dispatchAlive: async () => null }); unknown.calls.dispatch(start()); await unknown.poll(); assert.equal(activeCount(unknown.calls), 1);
});
test('N6: main caches a verified team-board PID, so later board cleanup does not hide a dead helper', async t => {
  let alive = true, reads = 0;
  const s = { terminalId: 't', recordRun() {} }, project = { kind: 'local', path: '/synthetic' };
  const context = { AgentCalls: class extends AgentCalls { static alive() { return alive; } }, path, os: { homedir: () => '/synthetic' }, sessions: new Map([['t', s]]), scheduleState() {}, send() {},
    loadTeamLocator: () => ({ locateTeam: async () => ({ board: '/synthetic/board' }) }),
    fs: { statSync: () => ({ size: 100 }), readFileSync() { reads++; return JSON.stringify({ id: start().id, pid: 123, allow: [], cwd: '/synthetic' }); } },
    process: { kill() { if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } },
  };
  Object.assign(context, createDispatchIntake(context));
  const calls = context.callsOf(s, project); calls.feeds.readDispatch = async () => {}; t.after(() => calls.dispose());
  calls.dispatch(start()); calls.refresh(start().id); await calls.work;
  alive = false; calls.refresh(start().id); await calls.work;
  await new Promise(resolve => setTimeout(resolve, 1050)); calls.refresh(start().id); await calls.work;
  assert.equal(reads, 1); assert.equal(activeCount(calls), 0); assert.equal(calls.snapshot()[0].items[0].failure.reason, 'killed');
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
    sessions: new Map([['t', s]]), scheduleState() {}, send() {}, loadTeamLocator: () => ({ locateTeam: async () => ({ board: '/gone' }) }),
    fs: { statSync() { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } } };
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
