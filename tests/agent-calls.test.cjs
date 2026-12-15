const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { UsageMeter } = require('../electron/features/agents/agent-usage.cjs');
const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const builtinRoles = require('./fixtures/team-seats.json').seats.map(id => ({ id, enabled: true }));

const use = (id, name = 'Agent', input = {}) => ({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, toolUseResult = {}, is_error = false) => ({ type: 'user', toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'placeholder', is_error }] } });
const notice = (id, status = 'completed', array = false) => {
  const body = `<task-notification><task-id>task</task-id><tool-use-id>${id}</tool-use-id><status>${status}</status><summary>Placeholder</summary></task-notification>`;
  return { type: 'user', promptSource: 'system', turnOrigin: 'task_notification', message: { content: array ? [{ type: 'text', text: body }] : body } };
};
const stop = (timestamp = '2026-10-23T02:32:55.157Z') => ({ type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookInfos: [{ command: 'claude-hook.ps1 -Kind stop', durationMs: 399 }], hookErrors: [], preventedContinuation: false, timestamp });
// The groups with a live row; a finished call main has retired stays in the snapshot as a hidden `done` row for 最近完成.
const live = calls => calls.snapshot().filter(group => group.items.some(item => !item.hidden));
const retiredRows = calls => calls.snapshot().flatMap(group => group.items).filter(item => item.hidden).map(({ id, state }) => [id, state]);
const states = calls => live(calls).map(({ preparing, running, reviewing }) => [preparing, running, reviewing]);

async function fixture(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-calls-'));
  const calls = new AgentCalls(); calls.setFolder(folder);
  t.after(async () => { calls.reset(); await fs.rm(folder, { recursive: true, force: true }); });
  return { folder, calls };
}

function finishDispatch(calls, id, reason, exitCode = 1) {
  const route = { model: 'gpt-6.1-terra', effort: 'max', fast: true };
  const start = { type: 'dispatch-start', id, agent: 'codex', role: '审查', title: id, ...route,
    sessionId: reason === 'unconfirmed' ? null : 'session', startedAt: 1000 };
  const end = { type: 'dispatch-end', id, ...route, reason, exitCode, outputTokens: null, activeMs: null, endedAt: 5000 };
  assert.equal(calls.dispatch(start), true); assert.equal(calls.dispatch(end), true);
  return { start, end };
}

test('pasted completion tags cannot end a running Agent but a system notification can', async t => {
  const { calls } = await fixture(t);
  calls.apply(use('background', 'Agent', { run_in_background: true }));
  calls.apply(result('background', { agentId: 'child', isAsync: true }));
  const receipt = notice('background');
  calls.apply({ type: 'user', promptSource: 'human', message: receipt.message });
  assert.equal(calls.snapshot()[0].items[0].state, 'preparing');
  calls.apply(receipt);
  assert.equal(calls.snapshot()[0].items[0].state, 'reviewing');
});

test('ended dispatches hide after three or thirty seconds without acknowledging failures or reviving duplicates', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let changes = 0;
  const calls = new AgentCalls({ local: false, changed: () => changes++ }); t.after(() => calls.reset());
  const failed = finishDispatch(calls, 'unconfirmed', 'unconfirmed', null);
  finishDispatch(calls, 'success', 'exit', 0);
  for (const reason of ['capacity', 'scope', 'error', 'killed', 'exit']) finishDispatch(calls, reason, reason);
  const rows = () => (calls.snapshot()[0]?.items || []).filter(item => !item.hidden);
  assert.deepEqual(rows().find(item => item.title === 'unconfirmed').failure, { reason: 'unconfirmed', exitCode: null });
  assert.equal(rows().find(item => item.title === 'success').state, 'done');
  t.mock.timers.tick(2999); assert.equal(rows().length, 7); assert.equal(changes, 0);
  t.mock.timers.tick(1); assert.equal(rows().length, 6); assert.equal(changes, 1);
  t.mock.timers.tick(26999); assert.equal(rows().find(item => item.title === 'unconfirmed').state, 'reviewing');
  t.mock.timers.tick(1);
  assert.deepEqual(rows(), []);
  assert.equal(calls.calls.get(failed.start.id).pendingReview, true);
  assert.equal(calls.calls.get(failed.start.id).reviewed, undefined);
  assert.equal(changes, 7);
  assert.equal(calls.dispatch(failed.start), false);
  assert.equal(calls.dispatch(failed.end), false);
  assert.equal(calls.dispatch({ type: 'dispatch-rate', id: failed.start.id, outputTokens: 1, activeMs: 1 }), false);
  assert.equal(calls.review(6000, true), true);
  assert.deepEqual(rows(), []);
});

test('display retirement waits for a live process and never repeats completion or review', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let alive = true, completions = 0;
  const calls = new AgentCalls({ dispatchAlive: async () => alive, finished: () => completions++ }); t.after(() => calls.reset());
  finishDispatch(calls, 'retained-live-helper', 'error');
  t.mock.timers.tick(30000); await Promise.resolve();
  assert.equal(calls.snapshot()[0].items[0].hidden, false); assert.equal(completions, 1);
  alive = false; t.mock.timers.tick(1000); await Promise.resolve();
  assert.equal(calls.snapshot()[0].items[0].hidden, true); assert.equal(completions, 1);
  assert.equal(calls.calls.get('retained-live-helper').pendingReview, true);
  assert.equal(calls.calls.get('retained-live-helper').reviewed, undefined);
});

test('a helper still alive after its end is asked less and less often and its row retires at the ten-minute limit', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked = 0, completions = 0;
  const calls = new AgentCalls({ dispatchAlive: () => { asked++; return true; }, finished: () => completions++ }); t.after(() => calls.reset());
  finishDispatch(calls, 'lingering-helper', 'exit', 0);
  t.mock.timers.tick(3000); t.mock.timers.tick(999); assert.equal(asked, 1);
  t.mock.timers.tick(1); t.mock.timers.tick(2000); assert.equal(asked, 3, 'the second wait doubles the first');
  for (let second = 0; second < 600; second++) t.mock.timers.tick(1000);
  assert.equal(calls.calls.get('lingering-helper').hidden, true, 'taken as gone at the limit');
  assert.equal(asked, 25, 'waits double up to thirty seconds');
  t.mock.timers.tick(600_000); assert.equal(asked, 25); assert.equal(completions, 1);
});

test('background Agent completion retires its display without deleting its receipt', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = new AgentCalls({ local: false }); t.after(() => calls.reset());
  calls.apply(use('background', 'Agent', { description: 'Background work', run_in_background: true }));
  calls.apply(result('background', { agentId: 'child', isAsync: true }));
  assert.equal(calls.snapshot()[0].items[0].hidden, false);
  calls.apply(notice('background'));
  t.mock.timers.tick(3000);
  assert.equal(calls.snapshot()[0].items[0].hidden, true);
  assert.equal(calls.calls.has('background'), true);
  assert.equal(calls.apply(use('background')), false, 'a replayed start cannot revive a hidden child');
});

test('an unconfirmed dispatch reviewed before expiry does not publish a second change', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let changes = 0;
  const calls = new AgentCalls({ local: false, changed: () => changes++ }); t.after(() => calls.reset());
  const failed = finishDispatch(calls, 'early-review', 'unconfirmed', null);
  assert.equal(calls.review(6000, true), true);
  assert.deepEqual(calls.snapshot(), []);
  t.mock.timers.tick(5000);
  assert.equal(changes, 0); assert.equal(calls.dispatch(failed.start), false);
});

test('display expiry survives a preserving reset but not a full reset', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let changes = 0;
  const calls = new AgentCalls({ local: false, changed: () => changes++ }); t.after(() => calls.reset());
  const kept = finishDispatch(calls, 'kept', 'unconfirmed', null);
  t.mock.timers.tick(2000); calls.reset(true); calls.setFolder('synthetic-folder');
  t.mock.timers.tick(27999); assert.equal(calls.snapshot()[0].items[0].hidden, false);
  t.mock.timers.tick(1); assert.equal(calls.snapshot()[0].items[0].hidden, true); assert.equal(changes, 1);
  assert.equal(calls.dispatch(kept.start), false);
  const cleared = finishDispatch(calls, 'cleared', 'unconfirmed', null);
  t.mock.timers.tick(2000); calls.reset();
  assert.equal(calls.dispatch(cleared.start), true);
  t.mock.timers.tick(3000);
  assert.equal(calls.snapshot()[0].items[0].state, 'running'); assert.equal(changes, 1);
});

test('unconfirmed dispatch expiry is unrefed and cleared on reset', t => {
  const calls = new AgentCalls({ local: false }); t.after(() => calls.reset());
  const clear = t.mock.method(global, 'clearTimeout');
  finishDispatch(calls, 'unconfirmed', 'unconfirmed', null);
  const expiry = calls.calls.get('unconfirmed').expiry;
  assert.equal(expiry.hasRef(), false);
  calls.reset(); assert.ok(clear.mock.calls.some(call => call.arguments[0] === expiry));
});

test('unconfirmed starts stay in the declared model group while actual routing remains unreported', t => {
  const calls = new AgentCalls({ local: false }); t.after(() => calls.reset());
  const declared = { model: 'gpt-6.1-sol', effort: 'max', fast: true };
  const start = { type: 'dispatch-start', id: 'not-started', agent: 'codex', role: '执行', title: 'Failed worker',
    model: 'unreported', effort: null, fast: null, declared, unconfirmed: true, startedAt: 1000 };
  const end = { type: 'dispatch-end', id: start.id, model: 'unreported', effort: null, fast: null,
    reason: 'unconfirmed', exitCode: 1, endedAt: 5000, outputTokens: null, activeMs: null };
  calls.dispatch(start); calls.dispatch(end);
  const group = calls.snapshot()[0];
  assert.equal(group.model, declared.model); assert.equal(group.effort, declared.effort); assert.equal(group.fast, declared.fast);
  assert.equal(group.items[0].failure.reason, 'unconfirmed');
  assert.equal(calls.calls.get(start.id).model, 'unreported'); assert.equal(calls.calls.get(start.id).unconfirmed, true);
});

test('Claude Agent calls keep their own effort and leave unrecorded effort and speed unknown', () => {
  const calls = new AgentCalls({ local: false });
  for (const [id, effort] of [['high', 'high'], ['max', 'max'], ['missing', undefined]]) calls.apply(use(id, 'Agent', { model: 'opus', effort }));
  assert.deepEqual(calls.snapshot().map(({ agent, model, effort, fast }) => ({ agent, model, effort, fast })), [
    { agent: 'Claude Code', model: 'opus', effort: 'high', fast: null },
    { agent: 'Claude Code', model: 'opus', effort: 'max', fast: null },
    { agent: 'Claude Code', model: 'opus', effort: null, fast: null },
  ]);
});

test('Claude worker replies refine only their own effort and speed, and transcript resets restore launch records', async t => {
  const { folder, calls } = await fixture(t);
  const filename = path.join(folder, 'agent-own-settings.jsonl');
  await fs.writeFile(path.join(folder, 'agent-own-settings.meta.json'), JSON.stringify({ toolUseId: 'own-settings', model: 'opus' }));
  const reply = { type: 'assistant', isSidechain: true, effort: 'high', perTurnEffort: 'xhigh', message: { model: 'claude-opus-5-5', usage: { speed: 'fast' }, content: [] } };
  await fs.writeFile(filename, JSON.stringify(reply) + '\n');
  calls.apply(use('own-settings', 'Agent', { model: 'opus', effort: 'medium' })); await calls.work;
  await fs.writeFile(path.join(folder, 'agent-unrelated.meta.json'), JSON.stringify({ toolUseId: 'unrelated', model: 'sonnet', effort: 'low' }));
  await fs.writeFile(path.join(folder, 'agent-unrelated.jsonl'), '{}\n');
  calls.apply(use('unrelated', 'Agent', { model: 'sonnet' })); await calls.work;
  assert.deepEqual(calls.snapshot().map(({ model, effort, fast }) => [model, effort, fast]), [['claude-opus-5-5', 'xhigh', true], ['sonnet', 'low', null]]);
  let changes = 0; calls.changed = () => changes++;
  await fs.appendFile(filename, JSON.stringify({ ...reply, perTurnEffort: 'max', message: { ...reply.message, usage: { speed: 'standard' } } }) + '\n');
  calls.refresh('own-settings'); await calls.work;
  assert.deepEqual([calls.snapshot()[0].effort, calls.snapshot()[0].fast], ['max', false]);
  assert.equal(changes, 1, 'setting-only changes publish even when the model and rate stay the same');
  await fs.writeFile(filename, '\n');
  calls.refresh('own-settings'); await calls.work;
  assert.deepEqual([calls.snapshot()[0].effort, calls.snapshot()[0].fast], ['medium', null], 'a replaced transcript cannot retain another run’s settings');
});

test('background Agent runs finish once on queue enqueue for each terminal status', () => {
  for (const status of ['completed', 'failed', 'killed']) {
    const calls = new AgentCalls();
    calls.apply(use('a', 'Agent', { model: 'sonnet', run_in_background: true }));
    calls.apply(result('a', { isAsync: true, status: 'async_launched', agentId: 'child' }));
    const queued = {
      type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-17T00:47:36.711Z', sessionId: '<session>',
      content: notice('a', status).message.content,
    };
    assert.equal(calls.snapshot()[0].running, 1);
    assert.equal(calls.apply(queued), true);
    assert.deepEqual(states(calls), [[0, 0, 1]]);
    assert.equal(calls.apply(queued), false);
    assert.equal(calls.apply(notice('a', status, true)), false);
    for (const operation of ['dequeue', 'remove']) assert.equal(calls.apply({ ...queued, operation }), false);
    assert.deepEqual(states(calls), [[0, 0, 1]]);
  }
});

test('BashOutput and TaskOutput only finish their matching background call on a successful terminal receipt', () => {
  for (const name of ['BashOutput', 'TaskOutput']) {
    for (const status of ['completed', 'failed', 'killed']) {
      const calls = new AgentCalls();
      for (const id of ['worker', 'other']) {
        calls.apply(use(id, 'Agent', { run_in_background: true }));
        calls.apply(result(id, { backgroundTaskId: `task-${id}` }));
      }
      const poll = (id, task, status, error = false) => {
        calls.apply(use(id, name, name === 'BashOutput' ? { bash_id: task } : { task_id: task }));
        return calls.apply(result(id, name === 'BashOutput' ? { status } : { task: { task_id: task, status } }, error));
      };
      assert.equal(poll('running', 'task-worker', 'running'), false);
      assert.equal(poll('error', 'task-worker', status, true), false);
      assert.equal(poll('unknown', 'unrelated', status), false);
      assert.deepEqual(states(calls), [[0, 2, 0]]);
      assert.equal(poll('done', 'task-worker', status), true);
      assert.deepEqual(states(calls), [[0, 1, 1]]);
      assert.equal(poll('duplicate', 'task-worker', status), false);
      calls.apply(stop());
      assert.deepEqual(states(calls), [[0, 1, 0]], 'only the completed worker leaves after review');
      assert.equal(poll('late', 'task-worker', status), false);
    }
  }
});

test('TaskStop and KillShell finish only their matching worker after a successful receipt', () => {
  for (const name of ['TaskStop', 'KillShell']) {
    for (const agent of ['Claude Code']) {
      const calls = new AgentCalls({ local: false });
      for (const id of ['worker', 'other']) {
        calls.apply(use(id, 'Agent', { run_in_background: true }));
        calls.apply(result(id, { isAsync: true, agentId: `task-${id}` }));
      }
      const cancel = (id, task, error = false) => {
        calls.apply(use(id, name, name === 'TaskStop' ? { task_id: task } : { shell_id: task }));
        assert.deepEqual(states(calls), [[0, 2, 0]], 'a stop request alone does not end the worker');
        return calls.apply(result(id, { task_id: task, task_type: 'local_bash', message: 'Task stopped.' }, error));
      };
      assert.equal(cancel('failed', 'task-worker', true), false);
      assert.equal(cancel('unknown', 'unrelated'), false);
      assert.equal(cancel('success', 'task-worker'), true);
      assert.deepEqual(states(calls), [[0, 1, 1]]);
      assert.equal(calls.apply(result('success', { task_id: 'task-worker' })), false);
      calls.apply(stop());
      assert.deepEqual(states(calls), [[0, 1, 0]], 'only the stopped worker leaves after review');
      calls.apply(notice('worker'));
      assert.deepEqual(states(calls), [[0, 1, 0]], 'a late notification cannot reopen the stopped worker');
    }
  }
});

test('Claude groups keep the latest five tasks and inherit the current provider', () => {
  const meter = new UsageMeter('claude', { provider: 'relay.example' });
  for (let i = 0; i < 7; i++) {
    meter.apply(use(`a${i}`, 'Agent', { model: 'claude-sonnet-5-5', description: `Task ${i}` }));
    if (i < 6) meter.apply(result(`a${i}`));
  }
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `agent:a${6 - i}`, state: i ? 'reviewing' : 'running', role: '通用',
    title: `Task ${6 - i}`, startedAt: null, endedAt: null, viewable: false, hidden: false, expected: null, seat: 'developer', seatSource: 'inferred' }));
  assert.deepEqual(meter.snapshot().calls[0], { agent: 'Claude Code', provider: 'relay.example', model: 'claude-sonnet-5-5', effort: null, fast: null,
    preparing: 0, running: 1, reviewing: 6, tasks: ['Task 2', 'Task 3', 'Task 4', 'Task 5', 'Task 6'], items, rate: null });
  meter.provider = 'Anthropic';
  assert.equal(meter.snapshot().calls[0].provider, 'Anthropic');
  meter.apply(stop());
  assert.deepEqual(meter.snapshot().calls[0].tasks, ['Task 6'], 'reviewed tasks leave the hover text too');
});

test('small meta matches toolUseId and incremental subagent reads resolve the model while continuing checks', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-calls-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let changes = 0;
  const meter = new UsageMeter('claude', { provider: 'Anthropic', changed: () => changes++ });
  t.after(() => meter.reset());
  meter.calls.setFolder(folder);
  await fs.writeFile(path.join(folder, 'agent-child.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Placeholder', toolUseId: 'a', model: 'sonnet' }));
  const reply = model => JSON.stringify({ type: 'assistant', isSidechain: true, message: { model } }) + '\n';
  const file = path.join(folder, 'agent-child.jsonl');
  // A huge first line straddles the tail boundary; only complete tail records can be considered.
  await fs.writeFile(file, JSON.stringify({ type: 'user', message: { content: 'x'.repeat(300 * 1024) } }) + '\n' + reply('claude-sonnet-5-5') + reply('<synthetic>'));
  meter.apply(use('a', 'Agent', { model: 'sonnet', run_in_background: true }));
  await meter.calls.work;
  assert.equal(meter.snapshot().calls[0].model, 'claude-sonnet-5-5');
  assert.equal(changes, 1);
  assert.ok(meter.calls.timer);
  await fs.appendFile(file, reply('claude-haiku-5-5'));
  assert.equal(meter.snapshot().calls[0].model, 'claude-sonnet-5-5', 'no read until another related record arrives');
  meter.apply(notice('a'));
  await meter.calls.work;
  assert.equal(meter.snapshot().calls[0].model, 'claude-haiku-5-5');
  assert.equal(meter.snapshot().calls[0].running, 0);
  assert.equal(changes, 2);
});

test('late metadata, missing tails, result agentId fallback, and reset during a read are safe', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-calls-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const calls = new AgentCalls(); calls.setFolder(folder);
  calls.apply(use('a', 'Agent', { model: 'sonnet', run_in_background: true }));
  await calls.work;
  await fs.writeFile(path.join(folder, 'agent-late.meta.json'), JSON.stringify({ toolUseId: 'a', model: 'claude-sonnet-5-5' }));
  calls.apply(result('a', { isAsync: true })); await calls.work;
  assert.equal(calls.snapshot()[0].model, 'claude-sonnet-5-5');
  await fs.writeFile(path.join(folder, 'agent-fallback.jsonl'), JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5' } }) + '\n');
  calls.apply(use('b', 'Agent', { model: 'haiku' }));
  calls.apply(result('b', { agentId: 'fallback' })); await calls.work;
  assert.equal(calls.snapshot()[1].model, 'claude-haiku-5-5');
  await fs.writeFile(path.join(folder, 'agent-inherited.meta.json'), JSON.stringify({ toolUseId: 'inherited', model: 'sonnet' }));
  calls.apply(use('inherited')); await calls.work;
  assert.equal(calls.snapshot()[2].model, 'sonnet', 'an inherited parent model yields to the subagent metadata');
  calls.apply(result('inherited', { resolvedModel: 'claude-sonnet-5-5' })); await calls.work;
  assert.equal(calls.snapshot()[0].reviewing + calls.snapshot()[0].preparing, 2, 'the resolved model merges into its route instead of reverting to the alias');
  assert.equal(calls.snapshot().length, 2);
  calls.apply(use('c')); const pending = calls.work; calls.reset(); await pending;
  assert.deepEqual(calls.snapshot(), []);
});

test('subagent items keep every role and full description newest first, including repeated tasks', () => {
  const calls = new AgentCalls();
  const roles = [['Explore', '搜索'], ['Plan', '规划'], ['general-purpose', '通用'], ['claude', '通用'], [undefined, '通用'], ['none', '通用'], ['fork', '分身'], ['custom-worker', 'custom-worker'], ['constructor', 'constructor']];
  for (const [i, [subagent_type]] of roles.entries()) calls.apply(use(`role-${i}`, 'Agent', { subagent_type, description: 'Inspect ' + 'the parser '.repeat(30) }));
  calls.apply(result('role-0'));
  assert.deepEqual(calls.snapshot()[0].items, roles.map(([, role], i) => ({ id: `agent:role-${i}`, state: i ? 'running' : 'reviewing', role,
    title: 'Inspect ' + 'the parser '.repeat(30).trim(), startedAt: null, endedAt: null, viewable: false, hidden: false,
    seat: i < 2 ? 'architect' : 'developer', seatSource: 'inferred', expected: null })).reverse());
  assert.equal(calls.snapshot()[0].tasks.length, 1, 'hover tasks still deduplicate while rows keep each call');
  assert.equal(calls.snapshot()[0].tasks[0].length, 240, 'existing hover task length stays bounded');
  calls.apply(stop());
  assert.equal(calls.snapshot()[0].items.filter(item => !item.hidden).length, roles.length - 1);
  assert.deepEqual(retiredRows(calls), [['agent:role-0', 'done']], 'the reviewed call is kept for 最近完成');
});

test('a seat prefix survives hook-first delivery, and unlabeled calls use the evidence in priority order', t => {
  const calls = new AgentCalls({ terminalId: 't', local: false, roles: () => builtinRoles }); t.after(() => calls.dispose());
  calls.subagent({ kind: 'start', terminalId: 't', agentId: 'child', toolUseId: 'tool', agentType: 'Explore', at: 1000 });
  calls.apply({ ...use('tool', 'Agent', { description: '[designer] Sketch the team view' }), cwd: '/work' });
  calls.apply(use('unknown', 'Agent', { description: '[new-role/api] Look up the CLI', subagent_type: 'Explore' }));
  calls.apply(use('haiku', 'Agent', { model: 'claude-haiku-5-5', subagent_type: 'Plan' }));
  const expected = [
    ['审查', 'ui-check', 'haiku', undefined, 'reviewer'],
    ['执行', 'review', 'haiku', undefined, 'reviewer'],
    ['调查', 'test', 'haiku', undefined, 'qa'],
    ['执行', 'ui-check', 'sonnet', undefined, 'qa'],
    ['执行', 'investigate', 'sonnet', undefined, 'architect'],
    ['调查', 'small', 'sonnet', undefined, 'architect'],
    ['圆桌', 'roundtable', 'sonnet', undefined, 'developer'],
    ['圆桌', 'roundtable', 'sonnet', 'developer/frontend', 'developer'],
  ];
  for (const [index, [role, kind, model, seat]] of expected.entries()) {
    assert.equal(calls.dispatch({ type: 'dispatch-start', id: String(index), agent: 'claude', role, kind, title: 'Fixture', model,
      effort: 'high', fast: false, seat, startedAt: 1000, sessionId: 'provider', cwd: '/worktree' }), true);
  }
  const rows = new Map(calls.snapshot().flatMap(group => group.items.map(item => [item.id, item])));
  const { title, seat, seatSource, worktree } = rows.get('agent:tool');
  assert.deepEqual({ title, seat, seatSource, worktree }, { title: 'Sketch the team view', seat: 'designer', seatSource: 'declared', worktree: '/work' });
  assert.equal(rows.get('agent:haiku').seat, 'architect');
  const unknown = rows.get('agent:unknown');
  assert.equal(unknown.title, '[new-role/api] Look up the CLI');
  assert.equal(unknown.seat, 'architect'); assert.equal(unknown.seatSource, 'inferred'); assert.equal(unknown.specialty, undefined);
  for (const [index, [,,, declared, inferred]] of expected.entries()) {
    const row = rows.get(`dispatch:${index}`);
    assert.equal(row.seat, inferred); assert.equal(row.seatSource, declared ? 'declared' : 'inferred'); assert.equal(row.worktree, '/worktree');
  }
  assert.equal(rows.get('dispatch:7').specialty, 'frontend');
});

test('a declared run keeps its dispatch time through the start confirmation, so its clock never restarts', t => {
  const calls = new AgentCalls({ terminalId: 't', local: false, now: () => 9000 });
  t.after(() => calls.dispose());
  const event = { id: 'worker', agent: 'claude', seat: 'developer', cwd: '/worktree', title: 'Check the UI', role: 'exec' };
  assert.equal(calls.dispatch({ ...event, type: 'dispatch-declared', at: 1000, requested: { model: 'sonnet' } }), true);
  const row = () => calls.snapshot().flatMap(group => group.items).find(item => item.id === 'dispatch:worker');
  assert.equal(row().startedAt, 1000);
  assert.equal(calls.dispatch({ ...event, type: 'dispatch-start', model: 'sonnet', effort: 'high', startedAt: 8000, sessionId: 'provider' }), true);
  assert.equal(row().state, 'running');
  assert.equal(row().startedAt, 1000);
  // A run that was never declared starts its clock at its start event.
  assert.equal(calls.dispatch({ ...event, id: 'direct', type: 'dispatch-start', model: 'sonnet', effort: 'high', startedAt: 8000, sessionId: 'p2' }), true);
  assert.equal(calls.snapshot().flatMap(group => group.items).find(item => item.id === 'dispatch:direct').startedAt, 8000);
});

test('calls retain the declared role name and membership across routing saves and terminal reuse', t => {
  let roles = [{ id: 'frontend', name: 'Frontend', enabled: true }, { id: 'x-mobile', name: 'Mobile', enabled: true },
    { id: 'developer', name: 'Developer', enabled: false }, { id: 'qa', name: 'QA', enabled: false }];
  const calls = new AgentCalls({ terminalId: 't', local: false, roles: () => roles });
  t.after(() => calls.dispose());
  calls.subagent({ kind: 'start', terminalId: 't', agentId: 'child', toolUseId: 'mobile', agentType: 'Explore', at: 1000 });
  calls.apply(use('mobile', 'Task', { description: '[x-mobile] Check the client' }));
  calls.apply(use('qa', 'Agent', { description: '[qa] Check the client' }));
  calls.apply(use('legacy', 'Agent', { description: '[developer/backend] Check the server' }));

  const event = { id: 'frontend', agent: 'claude', seat: 'developer/frontend', cwd: '/worktree', title: 'Check the UI', at: 1000,
    role: 'exec', requested: { model: 'sonnet' }, expected: { model: 'sonnet', effort: 'high', fast: false } };
  assert.equal(calls.dispatch({ ...event, type: 'dispatch-declared' }), true);
  const start = { ...event, type: 'dispatch-start', model: 'sonnet', effort: 'high', startedAt: 1000, sessionId: 'provider' };
  roles = [{ id: 'frontend', name: 'Web', enabled: false }, { id: 'x-mobile', name: 'Client', enabled: true }];
  assert.equal(calls.dispatch({ ...start, seat: 'x-mobile' }), false);
  assert.equal(calls.dispatch(start), true);
  assert.equal(calls.dispatch({ ...start, id: 'mobile-worker', seat: 'x-mobile' }), true);
  roles = null;

  const labels = id => {
    const { seat, seatName, seatSource, offTeam, specialty, expected } = calls.snapshot().flatMap(group => group.items).find(row => row.id === id);
    assert.deepEqual(expected, id === 'dispatch:frontend' ? event.expected : null);
    return [seat, seatName, seatSource, offTeam, specialty];
  };
  assert.deepEqual(labels('agent:mobile'), ['x-mobile', 'Mobile', 'declared', undefined, undefined]);
  assert.deepEqual(labels('agent:qa'), ['qa', 'QA', 'declared', true, undefined]);
  assert.deepEqual(labels('agent:legacy'), ['developer', 'Developer', 'declared', true, 'backend']);
  assert.deepEqual(labels('dispatch:frontend'), ['frontend', 'Frontend', 'declared', undefined, undefined]);
  assert.deepEqual(labels('dispatch:mobile-worker'), ['x-mobile', 'Client', 'declared', undefined, undefined]);
  calls.endSession();
  assert.deepEqual(labels('dispatch:frontend'), ['frontend', 'Frontend', 'declared', undefined, undefined]);
});

test('brief and log reads use only the authenticated call paths and cap UTF-8 text at 256 KiB', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-call-files-'));
  const target = path.join(folder, 'target'), alias = path.join(folder, 'alias');
  await fs.mkdir(target); await fs.symlink(target, alias, 'junction');
  const brief = path.join(alias, 'brief.md'), out = path.join(alias, 'answer.md'), log = out + '.log';
  const local = new AgentCalls({ roles: () => builtinRoles }), remote = new AgentCalls({ local: false }); t.after(async () => {
    local.dispose(); remote.dispose(); await fs.rm(folder, { recursive: true, force: true });
  });
  await fs.writeFile(brief, 'The recorded brief');
  const prefix = 'x'.repeat(256 * 1024 - 1);
  await fs.writeFile(out, 'A separate answer');
  const id = '11111111-1111-4111-8111-111111111111', callId = 'dispatch:' + id;
  const session = { terminalId: 't', sessionKey: 'fixture-key' };
  const start = { type: 'dispatch-start', projectId: 't', sessionKey: 'fixture-key', id, agent: 'codex', role: '执行',
    title: 'Worker', model: 'gpt-6.2-sol', effort: 'high', fast: false, sessionId: 'thread', startedAt: Date.now(),
    cwd: folder, brief, log, out, seat: 'developer/backend' };
  assert.equal(acceptDispatch(session, { ...start, sessionKey: 'wrong' }, local), false);
  assert.deepEqual(await local.callFile(callId, 'brief'), { ok: false, code: 'unavailable' });
  for (const calls of [local, remote]) assert.equal(acceptDispatch(session, start, calls), true);
  await fs.writeFile(log, prefix + '中tail');
  const item = local.snapshot()[0].items[0];
  assert.deepEqual([item.brief, item.log, item.seat, item.specialty], [true, true, 'developer', 'backend']);
  assert.doesNotMatch(JSON.stringify(item), /brief\.md|answer\.md/);
  assert.deepEqual(await local.callFile(callId, 'brief'), { ok: true, text: 'The recorded brief', truncated: false });
  assert.deepEqual(await local.callFile(callId, 'log'), { ok: true, text: prefix, truncated: true });
  assert.deepEqual(await remote.callFile(callId, 'log'), { ok: false, code: 'unavailable' });
  assert.deepEqual(await local.callFile(callId, out), { ok: false, code: 'refused' });
  await fs.unlink(brief);
  assert.deepEqual(await local.callFile(callId, 'brief'), { ok: false, code: 'missing' });
  await fs.symlink(folder, brief, 'junction');
  assert.deepEqual(await local.callFile(callId, 'brief'), { ok: false, code: 'refused' });
});

test('brief identity and artifact link counts are checked on every read', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-call-identity-'));
  const calls = new AgentCalls(); t.after(async () => { calls.dispose(); await fs.rm(folder, { recursive: true, force: true }); });
  const brief = path.join(folder, 'brief.md'), out = path.join(folder, 'answer.md'), log = out + '.log';
  await fs.writeFile(brief, 'Original'); await fs.writeFile(log, 'Log');
  const id = '22222222-2222-4222-8222-222222222222', callId = 'dispatch:' + id;
  const start = { type: 'dispatch-start', id, agent: 'codex', model: 'gpt-6.2-sol', cwd: folder, brief, out, log };
  assert.equal(calls.dispatch(start), true);
  const link = path.join(folder, 'other-link');
  for (const [kind, file] of [['brief', brief], ['log', log]]) {
    await fs.link(file, link);
    assert.deepEqual(await calls.callFile(callId, kind), { ok: false, code: 'refused' });
    await fs.unlink(link);
  }
  await fs.rename(brief, path.join(folder, 'original-brief.md'));
  await fs.writeFile(brief, 'Replacement');
  assert.deepEqual(await calls.callFile(callId, 'brief'), { ok: false, code: 'refused' });
});

test('Windows call artifacts reject UNC or namespace paths and alternate data streams', { skip: process.platform !== 'win32' }, async t => {
  const calls = new AgentCalls(); t.after(() => calls.dispose());
  const cwd = os.tmpdir(), file = path.join(cwd, 'agentrix-unsupported-artifact'), id = '33333333-3333-4333-8333-333333333333';
  const out = file + ':fixture';
  assert.equal(calls.dispatch({ type: 'dispatch-start', id, agent: 'codex', model: 'gpt-6.2-sol', cwd,
    brief: path.toNamespacedPath(file), out, log: out + '.log' }), true);
  for (const kind of ['brief', 'log']) assert.deepEqual(await calls.callFile('dispatch:' + id, kind), { ok: false, code: 'refused' });
});

test('background and foreground subagents start at their first assistant record and leave after review', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { folder, calls } = await fixture(t);
  for (const [background, status] of [[true, 'completed'], [true, 'failed'], [true, 'killed'], [false, 'completed']]) {
    const id = `${background ? 'background' : 'foreground'}-${status}`, file = path.join(folder, `agent-${id}.jsonl`);
    await fs.writeFile(path.join(folder, `agent-${id}.meta.json`), JSON.stringify({ toolUseId: id, model: 'sonnet' }));
    await fs.writeFile(file, JSON.stringify({ type: 'user', isSidechain: true, message: { content: 'Check the work.' } }) + '\n');
    calls.apply(use(id, 'Agent', { model: 'sonnet', run_in_background: background }));
    if (background) calls.apply(result(id, { isAsync: true, status: 'async_launched', agentId: id }));
    await calls.work;
    assert.deepEqual(states(calls), [[1, 0, 0]]);
    // The worker can start with a tool call, without a text block.
    await fs.appendFile(file, JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', name: 'Read', id: 'inspect', input: { file_path: 'AGENTS.md' } }] } }) + '\n');
    t.mock.timers.tick(2500); await calls.work;
    assert.deepEqual(states(calls), [[0, 1, 0]]);
    assert.equal(calls.snapshot()[0].model, 'claude-sonnet-5-5'); assert.ok(calls.timer);
    calls.apply(background ? notice(id, status, true) : result(id, { agentId: id, resolvedModel: 'claude-sonnet-5-5' }));
    await calls.work;
    assert.deepEqual(states(calls), [[0, 0, 1]]); assert.equal(calls.timer, null);
    calls.apply(stop()); assert.deepEqual(live(calls), []);
    assert.deepEqual(retiredRows(calls).find(([row]) => row === `agent:${id}`), [`agent:${id}`, 'done'], 'kept for 最近完成');
  }
});

test('failed launches stop preparing immediately and a new user prompt removes only the reviewed calls', async t => {
  const { calls } = await fixture(t);
  calls.apply(use('failed', 'Agent', { model: 'sonnet', run_in_background: true, description: 'Failed launch' }));
  await calls.work;
  assert.deepEqual(states(calls), [[1, 0, 0]]); assert.equal(calls.timer.hasRef(), false);
  calls.apply(result('failed', {}, true)); await calls.work;
  assert.deepEqual(states(calls), [[0, 0, 1]]); assert.equal(calls.timer, null);
  calls.apply(use('working', 'Agent', { model: 'haiku', description: 'Keep working' })); await calls.work;
  calls.apply({ type: 'user', message: { content: 'Check another file.' } });
  assert.equal(live(calls).length, 1);
  assert.deepEqual(live(calls)[0].tasks, ['Keep working']); assert.deepEqual(states(calls), [[1, 0, 0]]);
});

test('failed and killed background workers enter review and leave on Stop, including absorbed reports', () => {
  for (const status of ['failed', 'killed']) {
    const calls = new AgentCalls();
    calls.apply(use(status, 'Agent', { run_in_background: true }));
    calls.apply(result(status, { backgroundTaskId: status }));
    const completion = notice(status, status);
    calls.apply({ type: 'queue-operation', operation: 'enqueue', content: completion.message.content });
    assert.deepEqual(states(calls), [[0, 0, 1]]);
    calls.apply({ type: 'queue-operation', operation: 'remove', content: completion.message.content });
    calls.apply(stop()); assert.deepEqual(live(calls), []); assert.deepEqual(retiredRows(calls), [[`agent:${status}`, 'done']]);
  }
});

test('a dispatched role carries its task’s owner wait while it runs, read on each refresh, and drops it at its end', async t => {
  let waiting = 'owner', changes = 0;
  const calls = new AgentCalls({ dispatchAlive: () => true, readDispatchWaiting: call => call.taskId === 'task-1' ? waiting : null, changed: () => changes++ });
  t.after(() => calls.reset());
  const start = { type: 'dispatch-start', id: 'wait', agent: 'codex', role: '执行', title: 'wait', model: 'gpt-test', effort: null, fast: null,
    sessionId: 's', startedAt: 1000, taskId: 'task-1' };
  assert.equal(calls.dispatch(start), true);
  const item = () => calls.snapshot()[0].items[0];
  calls.refresh('wait'); await calls.work;
  assert.deepEqual([item().state, item().awaiting, changes], ['running', 'owner', 1], 'the task’s waiting status reaches the row');
  waiting = null; calls.refresh('wait'); await calls.work;
  assert.equal('awaiting' in item(), false, 'a task that went on clears it');
  assert.deepEqual([calls.setWaiting('wait', true), calls.setWaiting('wait', true), item().awaiting], [true, false, true]);
  calls.dispatch({ type: 'dispatch-end', id: 'wait', model: 'gpt-test', effort: null, fast: null, reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, endedAt: 2000 });
  assert.deepEqual(['awaiting' in item(), calls.setWaiting('wait', 'owner')], [false, false], 'an ended run is never waiting');
});
