const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { DashboardRecords } = require('../electron/features/dashboard/records.cjs');

const at = seconds => Date.parse('2026-01-01T00:00:00Z') + seconds * 1000;
const items = calls => calls.snapshot().flatMap(group => group.items);
const active = calls => items(calls).filter(item => ['starting', 'preparing', 'running'].includes(item.state));
const signal = (kind, agentId = 'child', seconds = 0, extra = {}) => ({ kind, terminalId: 't', agentId,
  agentType: 'general-purpose', transcriptPath: null, toolUseId: null, at: at(seconds), ...extra });
const use = (id = 'toolu_child', input = {}) => ({ type: 'assistant', timestamp: new Date(at(0)).toISOString(),
  message: { model: 'claude-parent', content: [{ type: 'tool_use', name: 'Agent', id, input: { description: 'Inspect parser', ...input } }] } });
const result = (seconds = 4) => ({ type: 'user', timestamp: new Date(at(seconds)).toISOString(), toolUseResult: { agentId: 'child' },
  message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_child', content: 'Done' }] } });
function tracker(t, options = {}) {
  const calls = new AgentCalls({ terminalId: 't', since: 0, now: () => at(30), local: false, ...options });
  t.after(() => calls.dispose());
  return calls;
}
function hooks(t, { local = false, ...options } = {}) {
  const calls = tracker(t, { local, ...options }), stateEvents = [], s = { terminalId: 't', projectId: 'p', agent: 'claude', cliActive: true,
    claudeSessionId: 'parent', activitySince: at(0), activityMonitor: { poll: async () => {} } };
  const project = { id: 'p', kind: local ? 'local' : 'ssh', path: '/project' };
  const deps = { sessions: new Map([['t', s]]), store: { projects: [project] }, callsOf: () => calls,
    claudeActivity: (...args) => stateEvents.push(args), followClaude() {} };
  const activity = createClaudeActivity(deps);
  let clock = at(1);
  const ingest = createHookIngest({ keyOf: () => 'key', now: () => clock, deliver: activity.claudeHook });
  return { calls, s, stateEvents, take(event, payload = {}, seconds = 1) {
    clock = at(seconds); ingest.take('t', event, JSON.stringify({ session_id: 'parent', ...payload }));
  } };
}

test('hook and transcript identities deduplicate in either order and late transcript results cannot end a signal-held row', t => {
  for (const first of ['hook', 'transcript']) {
    const calls = tracker(t);
    if (first === 'hook') calls.subagent(signal('start'));
    calls.apply(use());
    if (first === 'transcript') calls.subagent(signal('start'));
    calls.apply(result(-1));
    assert.equal(items(calls).length, 1);
    assert.equal(active(calls).length, 1);
    calls.subagent(signal('stop', 'child', 5));
    calls.apply(result(6));
    assert.equal(items(calls).length, 1);
    assert.equal(active(calls).length, 0);
  }
});

test('Claude workers from every project terminal remain visible across terminal selection and both lead modes', t => {
  const scope = new Map();
  for (const mode of ['terminal', 'native']) {
    for (const terminalId of [`${mode}-1`, `${mode}-2`]) {
      const calls = AgentCalls.forTerminal(scope, terminalId, () => tracker(t, { terminalId }));
      calls.subagent(signal('start', `child-${terminalId}`, 1, { terminalId }));
    }
  }
  for (const selected of ['terminal-1', 'native-2', 'terminal-2']) {
    const projectItems = ['terminal-1', 'terminal-2', 'native-1', 'native-2'].flatMap(id => items(AgentCalls.forTerminal(scope, id)));
    assert.equal(projectItems.length, 4, selected);
    assert.equal(new Set(projectItems.map(item => item.id)).size, 4);
  }
});

test('duplicate and stale lifecycle signals cannot revive a stopped run or double-account a continuation', t => {
  const finished = [], calls = tracker(t, { finished: (_call, event) => finished.push(event) });
  calls.subagent(signal('start', 'child', 1, { toolUseId: 'toolu_child' }));
  calls.subagent(signal('stop', 'child', 2));
  calls.subagent(signal('stop', 'child', 2));
  calls.subagent(signal('start', 'child', 1));
  assert.equal(active(calls).length, 0);
  assert.equal(finished.length, 1);
  calls.subagent(signal('continue', 'child', 3, { toolUseId: 'continue-1' }));
  calls.subagent(signal('start', 'child', 4));
  calls.subagent(signal('continue', 'child', 3, { toolUseId: 'continue-1' }));
  calls.subagent(signal('stop', 'child', 5));
  calls.subagent(signal('stop', 'child', 5));
  calls.subagent(signal('continue', 'child', 6, { toolUseId: 'continue-1' }));
  assert.equal(active(calls).length, 0, 'replayed continuation identity cannot reopen the run');
  assert.equal(finished.length, 2);
  assert.equal(new Set(finished.map(event => event.id)).size, 2);
  assert.equal(items(calls).length, 1);
});

test('a continuation cancels the previous retirement timer and retains its open feed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = tracker(t);
  calls.subagent(signal('start'));
  calls.subagent(signal('stop', 'child', 1));
  t.mock.timers.tick(2000);
  calls.subagent(signal('continue', 'child', 2, { toolUseId: 'continue-1' }));
  t.mock.timers.tick(30000);
  assert.equal(items(calls)[0].hidden, false);
  assert.equal(active(calls).length, 1);
  const call = calls.calls.values().next().value;
  assert.equal(calls.feeds.owned(call).completedAt, undefined);
});

test('SSH toolUseId binds a foreground child before its result and temporary partial flags recover without resetting history', async t => {
  const calls = tracker(t), records = (await fs.readFile(path.join(__dirname, 'fixtures/claude-subagent-ssh.compact.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  calls.apply(use());
  calls.remoteRecords({ child: { toolUseId: 'toolu_child', records: records.slice(0, 3), reset: true, partial: false, behind: true } });
  assert.deepEqual(calls.remoteSubagents(), ['child']);
  assert.equal(calls.snapshot()[0].rate.outputTokens, 45);
  calls.remoteRecords({ child: { toolUseId: 'toolu_child', records: [], reset: false, partial: true, behind: true } });
  assert.equal(calls.snapshot()[0].rate.partial, true);
  calls.remoteRecords({ child: { toolUseId: 'toolu_child', records: records.slice(3), reset: false, partial: false, behind: false } });
  assert.equal(calls.snapshot()[0].rate.partial, false);
  assert.equal(calls.snapshot()[0].rate.outputTokens, 75);
});

test('a temporary SSH partial flag changes each poll without losing earlier response samples', async t => {
  const calls = tracker(t), records = (await fs.readFile(path.join(__dirname, 'fixtures/claude-subagent-ssh.compact.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  calls.apply(use('toolu_child', { run_in_background: true })); calls.apply(result(1));
  calls.remoteRecords({ child: { records: records.slice(0, 3), reset: true, partial: false, behind: true } });
  calls.remoteRecords({ child: { records: [], reset: false, partial: true, behind: true } });
  assert.equal(calls.snapshot()[0].rate.partial, true);
  calls.remoteRecords({ child: { records: records.slice(3), reset: false, partial: false, behind: false } });
  assert.equal(calls.snapshot()[0].rate.partial, false);
  assert.equal(calls.snapshot()[0].rate.outputTokens, 75);
});

test('a continued child accounts each run from its own response samples exactly once', async t => {
  const finished = [], calls = tracker(t, { finished: (_call, event) => finished.push(event) });
  const records = (await fs.readFile(path.join(__dirname, 'fixtures/claude-subagent-ssh.compact.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  calls.subagent(signal('start', 'child', 0, { toolUseId: 'toolu_child' }));
  calls.remoteRecords({ child: { records, reset: true, partial: false, behind: false } });
  calls.subagent(signal('stop', 'child', 9));
  calls.subagent(signal('continue', 'child', 10, { toolUseId: 'continue-1' }));
  const continued = records.map(record => ({ ...record, timestamp: new Date(Date.parse(record.timestamp) + 10000).toISOString() }));
  calls.remoteRecords({ child: { records: [...records, ...continued], reset: false, partial: false, behind: false } });
  calls.subagent(signal('stop', 'child', 19));
  assert.deepEqual(finished.map(event => event.outputTokens), [75, 75]);
  assert.equal(new Set(finished.map(event => event.id)).size, 2);
});

test('transcript history reset retains a signal-held row while parent exit clears it', t => {
  const calls = tracker(t);
  calls.subagent(signal('start'));
  const id = items(calls)[0].id;
  calls.reset(true);
  assert.equal(active(calls).length, 1);
  assert.equal(items(calls)[0].id, id);
  calls.endSession();
  assert.deepEqual(items(calls), []);
});

test('local metadata joins a hook-first row to the tool identity before the foreground result', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-d3a-meta-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const calls = tracker(t, { local: true });
  calls.setFolder(folder); calls.subagent(signal('start'));
  const id = items(calls)[0].id;
  await fs.writeFile(path.join(folder, 'agent-child.meta.json'), JSON.stringify({ toolUseId: 'toolu_child' }));
  calls.apply(use()); await calls.work;
  assert.equal(items(calls).length, 1);
  assert.equal(items(calls)[0].id, id);
  assert.equal(active(calls).length, 1);
});

test('a local child transcript supplies its own rate without inheriting the parent settings', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-d3a-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const calls = tracker(t, { local: true });
  calls.setFolder(folder);
  calls.subagent(signal('start'));
  await calls.work;
  assert.equal(items(calls).length, 1);
  assert.equal(items(calls)[0].viewable, false);
  const records = await fs.readFile(path.join(__dirname, 'fixtures/claude-subagent-ssh.jsonl'), 'utf8');
  await fs.writeFile(path.join(folder, 'agent-child.jsonl'), records);
  const call = calls.calls.values().next().value;
  calls.refresh(call.key); await calls.work;
  assert.equal(calls.snapshot()[0].model, 'claude-opus-5-5');
  assert.equal(calls.snapshot()[0].rate.outputTokens, 75);
  assert.equal(items(calls)[0].viewable, true);
  assert.equal(active(calls).length, 1);
});

test('an intercepted declaration preserves source through starting, running and ended AgentCall items', t => {
  const calls = tracker(t), id = 'dispatch-worker';
  calls.dispatch({ type: 'dispatch-declared', id, source: 'intercepted', agent: 'claude', role: 'execution', title: 'Inspect parser', cwd: '/project',
    requested: { model: 'sonnet', effort: 'high', fast: false }, at: at(0) });
  assert.equal(items(calls)[0].source, 'intercepted');
  calls.dispatch({ type: 'dispatch-start', id, agent: 'claude', role: 'execution', title: 'Inspect parser', cwd: '/project',
    model: 'claude-sonnet', effort: 'high', fast: false, startedAt: at(1) });
  assert.equal(items(calls)[0].source, 'intercepted');
  calls.dispatch({ type: 'dispatch-end', id, endedAt: at(2), reason: 'error', exitCode: 1, outputTokens: null, activeMs: null });
  assert.equal(items(calls)[0].source, 'intercepted');
});

test('a tool-first row merge keeps the held run reader, samples and accounting and deduplicates both finished ids', async t => {
  const records = (await fs.readFile(path.join(__dirname, 'fixtures/claude-subagent-ssh.compact.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const finished = [], calls = tracker(t, { finished: (_call, event) => finished.push(event) });
  calls.apply(use()); calls.subagent(signal('start', 'child', 1));
  calls.remoteRecords({ child: { records: records.slice(0, 3), reset: true, partial: false, behind: true } });
  const held = [...calls.calls.values()].find(call => call.agentId === 'child'), meter = held.meter;
  calls.subagent(signal('stop', 'child', 9));
  assert.equal(finished.length, 0);
  calls.remoteRecords({ child: { toolUseId: 'toolu_child', records: records.slice(3), reset: false, partial: false, behind: false } });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].outputTokens, 75);
  assert.equal(calls.toolCall('toolu_child'), held, 'keep the object captured by the child reader callbacks');
  assert.equal(held.meter, meter);
  assert.equal(items(calls).length, 1);
  const recorded = [], duplicate = tracker(t, { finished: (_call, event) => recorded.push(event) });
  duplicate.apply(use()); duplicate.subagent(signal('start', 'child', 1)); duplicate.subagent(signal('stop', 'child', 2));
  const ids = [...duplicate.calls.values()].map(call => call.id);
  duplicate.remoteRecords({ child: { toolUseId: 'toolu_child', records: [], reset: false, partial: false, behind: false } });
  assert.equal(recorded.length, 1);
  assert.ok(ids.every(id => duplicate.finishedIds.has(id)));
});

test('SendMessage results cannot replace a known Agent or Task identity or complete its continued child', t => {
  for (const name of ['Agent', 'Task']) {
    const calls = tracker(t), launch = use(); launch.message.content[0].name = name;
    calls.subagent(signal('start', 'child', 1)); calls.apply(launch); calls.apply(result(0));
    calls.subagent(signal('stop', 'child', 2));
    const child = calls.toolCall('toolu_child');
    calls.subagent(signal('continue', 'child', 3, { toolUseId: 'send-message' }));
    calls.apply({ type: 'assistant', timestamp: new Date(at(3)).toISOString(), message: { content:
      [{ type: 'tool_use', name: 'SendMessage', id: 'send-message', input: { to: 'child' } }] } });
    const receipt = result(4); receipt.message.content[0].tool_use_id = 'send-message';
    calls.apply(receipt);
    assert.equal(active(calls).length, 1, name);
    assert.equal(child.toolUseId, 'toolu_child');
    assert.equal(calls.toolCall('toolu_child'), child);
    assert.equal(calls.toolCall('send-message'), null);
    assert.equal(child.toolGeneration, 0);
  }
});

test('only an explicit killed stop outcome records a killed child and every other outcome remains completed', t => {
  for (const outcome of ['killed', undefined, 'failed', 'completed', null, true, { reason: 'killed' }]) {
    const finished = [], calls = tracker(t, { finished: (_call, event) => finished.push(event) });
    calls.subagent(signal('start', 'child', 1));
    calls.subagent(signal('stop', 'child', 2, { outcome }));
    const killed = outcome === 'killed';
    assert.equal(items(calls)[0].failure?.reason, killed ? 'killed' : undefined);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].reason, killed ? 'killed' : 'exit');
    assert.equal(finished[0].exitCode, killed ? null : 0);
    calls.subagent(signal('stop', 'child', 2, { outcome }));
    assert.equal(finished.length, 1);
    assert.equal(active(calls).length, 0);
  }
});

test('a matching transcript error rolls back continuation when no failure hook arrives', t => {
  const finished = [], calls = tracker(t, { finished: (_call, event) => finished.push(event) });
  calls.subagent(signal('start', 'child', 1)); calls.subagent(signal('stop', 'child', 2));
  const id = items(calls)[0].id;
  calls.subagent(signal('continue', 'child', 3, { toolUseId: 'denied-message' }));
  const error = { type: 'user', timestamp: new Date(at(4)).toISOString(), message: { content:
    [{ type: 'tool_result', tool_use_id: 'unrelated', is_error: true, content: 'Not allowed' }] } };
  calls.apply(error); assert.equal(active(calls).length, 1);
  error.message.content[0].tool_use_id = 'denied-message'; calls.apply(error);
  assert.equal(active(calls).length, 0);
  assert.equal(items(calls)[0].id, id);
  assert.equal(items(calls)[0].endedAt, at(2));
  assert.equal(items(calls)[0].resumed, undefined);
  assert.equal(finished.length, 1, 'a denied revival creates no additional completed run');
});


test("outside conductor mode the lead's own sub-agents stay tracked but are not listed as members", t => {
  let conductor = false;
  const calls = tracker(t, { conductor: () => conductor });
  calls.subagent(signal('start', 'child', 1, { toolUseId: 'toolu_child' }));
  assert.deepEqual(items(calls), []);
  assert.equal(calls.calls.size, 1, 'it is tracked');
  // A switch to conductor mode does not make a native step a temporary member.
  conductor = true;
  assert.deepEqual(items(calls), []);
  calls.subagent(signal('stop', 'child', 5));
  assert.deepEqual(items(calls), []);
  // One started in conductor mode is listed while the project stays there.
  calls.subagent(signal('start', 'other', 6, { toolUseId: 'toolu_other' }));
  assert.equal(active(calls).length, 1);
  calls.subagent(signal('stop', 'other', 9));
  assert.equal(items(calls).length, 1);
  conductor = false;
  assert.deepEqual(items(calls), [], 'a finished sub-agent leaves 「最近完成」 too');
});
