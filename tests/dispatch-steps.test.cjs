require('./fixtures/team-isolation.cjs');
const { writeBootstrap } = require('./helpers/fake-claude-role.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createEventServer } = require('../electron/events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { acceptDispatch, admitDispatch, dispatchDirectory, validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { itemPayload } = require('../electron/features/codex-app-server/events.cjs');
const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
const { progressOf } = require('../electron/features/run-steps/run-steps.mjs');
const { run, runtimeFiles, dispatchCompanions, createStepTracker } = require('../integration/dispatch.cjs');

const ROOT = path.resolve(__dirname, '..');
const SCENARIO = [
  ['read', 'learn', 'done', 2, null],
  ['edit', 'edit', 'done', 1, null],
  ['check', 'check', 'failed', 1, [2, 1]],
  ['edit', 'edit', 'done', 1, null],
  ['check', 'check', 'ok', 1, [3, 0]],
  ['say', null, 'done', 1, null],
  ['report', 'report', 'done', 1, null],
];
const stepShape = steps => steps.map(step => [step.act, step.phase, step.status, step.count, step.check && [step.check.passed, step.check.failed]]);

function agyEvents() {
  let now = Date.parse('2026-12-01T10:00:00Z');
  const events = [], stream = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => events.push(event), () => now += 250);
  const turn = turnItems(stream, 'turn-1');
  const call = (id, name, rawInput, done = 'completed', rawOutput) => {
    turn.update({ sessionUpdate: 'tool_call', toolCallId: id, name, rawInput, status: 'pending' });
    turn.update({ sessionUpdate: 'tool_call_update', toolCallId: id, name, rawInput, status: done, ...(rawOutput && { rawOutput }) });
  };
  call('a1', 'view_file', { AbsolutePath: '/w/proj/src/x/a.ts' });
  call('a2', 'view_file', { AbsolutePath: '/w/proj/src/x/b.ts' });
  call('a3', 'replace_file_content', { TargetFile: '/w/proj/src/x/a.ts' });
  call('a4', 'run_command', { CommandLine: 'node --test tests/a.test.cjs', Cwd: '/w/proj' }, 'failed', 'ℹ pass 2\nℹ fail 1');
  call('a5', 'replace_file_content', { TargetFile: '/w/proj/src/x/a.ts' });
  call('a6', 'run_command', { CommandLine: 'node --test tests/a.test.cjs', Cwd: '/w/proj' }, 'completed', 'ℹ pass 3\nℹ fail 0');
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The tests ' } });
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pass now.' } });
  call('a7', 'mcp_agentrix_role_finish_role', { answer: 'Fixed a.ts.' });
  turn.finish('completed');
  return events;
}

function claudeEvents() {
  let time = Date.parse('2026-12-01T10:00:00Z'), received = time;
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({
    type, payload, itemId: extra?.itemId ?? null, occurredAtMs: extra?.occurredAtMs ?? null, receivedAtMs: received += 5, replay: !!extra?.replay,
  }));
  const stamp = () => new Date(time += 1000).toISOString();
  const use = (id, name, input) => normalize({ type: 'assistant', uuid: `u-${id}`, timestamp: stamp(), message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id, content, error = false) => normalize({
    type: 'user', uuid: `r-${id}`, timestamp: stamp(), message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: error }] },
  });
  use('t1', 'Read', { file_path: '/w/proj/src/x/a.ts' });
  use('t2', 'Read', { file_path: '/w/proj/src/x/b.ts' });
  result('t1', 'a'); result('t2', 'b');
  use('t3', 'Edit', { file_path: '/w/proj/src/x/a.ts', old_string: 'a', new_string: 'b' }); result('t3', 'ok');
  use('t4', 'Bash', { command: 'node --test tests/a.test.cjs' }); result('t4', 'ℹ pass 2\nℹ fail 1', true);
  use('t5', 'Edit', { file_path: '/w/proj/src/x/a.ts', old_string: 'b', new_string: 'c' }); result('t5', 'ok');
  use('t6', 'Bash', { command: 'node --test tests/a.test.cjs' }); result('t6', 'ℹ pass 3\nℹ fail 0');
  normalize({ type: 'assistant', uuid: 'u-say', timestamp: stamp(), message: { id: 'm-say', content: [{ type: 'text', text: 'The tests pass now.' }] } });
  use('t7', 'mcp__agentrix_role__finish_role', { answer: 'Fixed a.ts.' }); result('t7', 'saved');
  return events;
}

function codexEvents() {
  let received = Date.parse('2026-12-01T10:00:00Z');
  const events = [], emit = (item, completed) => events.push({
    type: 'item.upsert', itemId: item.id, payload: itemPayload(item, completed), occurredAtMs: null, receivedAtMs: received += 500, replay: false,
  });
  const both = item => { emit({ ...item, status: 'inProgress', exitCode: null, aggregatedOutput: '' }, false); emit(item, true); };
  both({ type: 'commandExecution', id: 'c1', command: 'sed -n 1,80p src/x/a.ts', cwd: '/w/proj', status: 'completed', exitCode: 0, aggregatedOutput: 'a' });
  both({ type: 'commandExecution', id: 'c2', command: 'cat src/x/b.ts', cwd: '/w/proj', status: 'completed', exitCode: 0, aggregatedOutput: 'b' });
  emit({ type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: '/w/proj/src/x/a.ts', kind: { type: 'update' }, diff: '-a\n+b' }] }, true);
  both({ type: 'commandExecution', id: 'c3', command: 'node --test tests/a.test.cjs', cwd: '/w/proj', status: 'failed', exitCode: 1, aggregatedOutput: 'ℹ pass 2\nℹ fail 1' });
  emit({ type: 'fileChange', id: 'f2', status: 'completed', changes: [{ path: '/w/proj/src/x/a.ts', kind: { type: 'update' }, diff: '-b\n+c' }] }, true);
  both({ type: 'commandExecution', id: 'c4', command: 'node --test tests/a.test.cjs', cwd: '/w/proj', status: 'completed', exitCode: 0, aggregatedOutput: 'ℹ pass 3\nℹ fail 0' });
  emit({ type: 'agentMessage', id: 'm1', text: 'The tests pass now.', phase: null }, true);
  emit({ type: 'mcpToolCall', id: 'r1', tool: 'finish_role', server: 'agentrix_role', status: 'completed', result: { content: [{ type: 'text', text: 'saved' }] } }, true);
  return events;
}

function stepStore() {
  const byRun = new Map(), revisions = new Map(), calls = [];
  return {
    calls,
    stepsOf: runId => [...(byRun.get(runId)?.values() ?? [])].sort((a, b) => a.at - b.at),
    appendRunSteps(runId, steps) {
      calls.push({ runId, steps: structuredClone(steps) });
      const map = byRun.get(runId) ?? new Map();
      byRun.set(runId, map);
      for (const step of steps) map.set(step.id, step);
      const revision = (revisions.get(runId) ?? 0) + 1;
      revisions.set(runId, revision);
      const ordered = [...map.values()].sort((a, b) => a.at - b.at);
      return { revision, current: progressOf(ordered, { live: true, failed: false }).current };
    },
  };
}

function step(patch = {}) {
  return {
    id: 's1', at: 1000, endedAt: 1100, act: 'read', phase: 'learn', status: 'done', count: 1,
    area: 'agents', phrase: null, check: null, items: ['a.ts'], said: null, detail: null, ...patch,
  };
}

test('an Antigravity run folds steps through dispatch, records them and pushes run-steps:changed with current phase', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-steps-agy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  const bootstrap = path.join(root, 'terminal.json'), sessionKey = 'test-steps-key', capability = 'test-steps-cap';
  fs.mkdirSync(cwd); fs.writeFileSync(brief, 'Fix a.ts and verify.');
  const store = stepStore(), pushes = [], seen = [];
  let doneResolve;
  const done = new Promise(resolve => { doneResolve = resolve; });
  const calls = new AgentCalls({ local: true, changed() {} });
  t.after(() => calls.dispose());
  const project = { id: 'proj-1', kind: 'local', path: cwd };
  const s = { terminalId: 'term-1', projectId: project.id, sessionKey, calls };
  const context = {
    sessions: new Map([[s.terminalId, s]]),
    store: { projects: [project], findTerminal: id => id === s.terminalId ? { project } : null },
    broadcast() {},
    send: (channel, payload) => pushes.push({ channel, payload }),
    appendRunSteps: store.appendRunSteps,
    roleEnded: (_s, _p, event) => { seen.push(event.type); doneResolve(); },
    callsOf: () => calls,
  };
  Object.assign(context, createDispatchIntake(context));
  t.after(() => context.disposeDispatchInbox(s.terminalId));
  const eventServer = await createEventServer(createShellEvents(context).onEvent);
  t.after(() => eventServer.close());
  const control = createDispatchControl({
    resolveRun: reg => ({ runId: reg.runId, projectId: reg.projectId, cwd: reg.cwd, allow: reg.allow, agent: reg.agent, local: true, leadMode: 'native-independent' }),
  });
  control.onRequest('agy-acp.run', async (_run, _payload, stream) => {
    stream.emit({ type: 'turn.started', turnId: 'turn-1', providerSessionId: 'agy-sess-1', payload: { clientMessageId: null } });
    stream.emit({ type: 'routing.updated', providerSessionId: 'agy-sess-1', payload: { observed: { model: 'gemini-3-flash', effort: 'medium', fast: null } } });
    for (const event of agyEvents()) stream.emit({ ...event, providerSessionId: 'agy-sess-1' });
    stream.emit({ type: 'turn.completed', turnId: 'turn-1', providerSessionId: 'agy-sess-1', payload: { status: 'completed' } });
    return { status: 'completed' };
  });
  const { address: controlAddress } = await control.listen();
  t.after(() => control.close());
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: eventServer.address, projectId: s.terminalId, sessionKey, controlAddress, controlCapability: capability }));

  const code = await run(['agy', '--role', 'exec', '--title', 'Fix a.ts', '--model', 'gemini-3-flash', '--effort', 'medium', '--cwd', cwd, '--brief', brief, '--out', out], {
    env: { ...process.env, AGENTRIX_BOOTSTRAP: bootstrap },
    stdout: null,
    launch: () => assert.fail('broker run should not spawn CLI directly'),
    locate: () => assert.fail('unexpected codex locate'),
    openMemory: () => ({ available: false, reason: 'memory_db_missing' }),
  });
  assert.equal(code, 0);
  await done;
  await context.bindDispatchInbox(s, project).sweep();

  assert.deepEqual(seen, ['dispatch-end']);
  assert.equal(store.calls.length > 0, true);
  const runId = store.calls[0].runId;
  const stored = store.stepsOf(runId);
  assert.deepEqual(stepShape(stored), SCENARIO);
  assert.equal(stored[5].said, 'The tests pass now.');
  const stepPushes = pushes.filter(item => item.channel === 'run-steps:changed');
  assert.ok(stepPushes.length >= 1);
  assert.equal(stepPushes.at(-1).payload.runId, runId);
  assert.equal(stepPushes.at(-1).payload.revision, store.calls.length);
  assert.equal(stepPushes.at(-1).payload.current, 'report');
});

test('Claude Code, Codex and Antigravity event streams fold to the same dispatch-steps shape', t => {
  const streams = { claude: claudeEvents(), codex: codexEvents(), agy: agyEvents() };
  const results = {};
  for (const [name, events] of Object.entries(streams)) {
    const id = randomUUID(), frames = [], store = stepStore(), pushes = [];
    const calls = new AgentCalls({ local: true });
    t.after(() => calls.dispose());
    const project = { id: 'p', kind: 'local', path: '/w/proj' };
    const s = { terminalId: 'term', sessionKey: 'k', calls };
    const intake = createDispatchIntake({
      sessions: new Map([['term', s]]), broadcast() {}, send: (channel, payload) => pushes.push({ channel, payload }),
      appendRunSteps: store.appendRunSteps, callsOf: () => calls,
    });
    intake.acceptDispatchEvent(s, project, {
      type: 'dispatch-declared', id, projectId: 'term', sessionKey: 'k', helperPid: process.pid,
      agent: name, role: '执行', title: 'Task', cwd: '/w/proj', worktree: '/w/proj',
      requested: { model: 'm', effort: 'high', fast: false }, source: 'dispatch', parentId: null, at: 100,
    });
    const tracker = createStepTracker({ id, cwd: '/w/proj', env: {}, send: frame => frames.push(frame), interval: 500 });
    for (const event of events) tracker.accept(event);
    tracker.flush(Date.parse('2026-12-01T10:05:00Z'));
    assert.ok(frames.length >= 1, name);
    for (const frame of frames) {
      assert.equal(validDispatch(frame), true, `${name}: valid dispatch-steps frame`);
      intake.acceptDispatchEvent(s, project, { ...frame, projectId: 'term', sessionKey: 'k' });
    }
    results[name] = store.stepsOf(id);
    assert.deepEqual(stepShape(results[name]), SCENARIO, name);
    assert.equal(pushes.at(-1).channel, 'run-steps:changed');
    assert.equal(pushes.at(-1).payload.current, 'report');
  }
  for (const name of ['codex', 'agy']) {
    assert.deepEqual(results[name].map(item => Object.keys(item)), results.claude.map(item => Object.keys(item)));
  }
});

test('malformed, forged, oversized and late dispatch-steps frames are rejected', t => {
  const id = randomUUID(), base = { type: 'dispatch-steps', id, at: 2000, steps: [step()] };
  assert.equal(validDispatch(base), true);
  const badFrames = [
    { ...base, id: 'not-a-uuid' },
    { ...base, at: -1 },
    { ...base, steps: [] },
    { ...base, steps: 'bad' },
    { ...base, steps: Array.from({ length: 51 }, (_, i) => step({ id: `s${i}` })) },
    { ...base, steps: [step({ id: 'dup' }), step({ id: 'dup' })] },
    { ...base, steps: [step({ act: 'ask', phase: 'ask' })] },
    { ...base, steps: [step({ act: 'invented', phase: 'learn' })] },
    { ...base, steps: [step({ act: 'read', phase: 'edit' })] },
    { ...base, steps: [step({ act: 'read', phase: 'learn', status: 'ok' })] },
    { ...base, steps: [step({ status: 'running', endedAt: 1100 })] },
    { ...base, steps: [step({ status: 'done', endedAt: null })] },
    { ...base, steps: [step({ status: 'done', at: 2000, endedAt: 1999 })] },
    { ...base, steps: [step({ count: 0 })] },
    { ...base, steps: [step({ count: 51 })] },
    { ...base, steps: [step({ items: Array.from({ length: 21 }, (_, i) => `f${i}.ts`) })] },
    { ...base, steps: [step({ area: 'x'.repeat(241) })] },
    { ...base, steps: [step({ said: 'line1\nline2' })] },
    { ...base, steps: [step({ check: { key: 'k', passed: 1, failed: 0 } })] },
    { ...base, steps: [step({ act: 'check', phase: 'check', status: 'ok', check: null })] },
    { ...base, steps: [step({ act: 'check', phase: 'check', status: 'ok', check: { key: 'k', passed: -1, failed: 0 } })] },
    { ...base, steps: [step({ extra: true })] },
    { ...base, steps: Array.from({ length: 40 }, (_, i) => step({ id: `big-${i}`, said: 'a'.repeat(240), detail: 'b'.repeat(240) })) },
  ];
  for (const frame of badFrames) assert.equal(validDispatch(frame), false, JSON.stringify(frame).slice(0, 120));

  const calls = new AgentCalls({ local: true });
  t.after(() => calls.dispose());
  const s = { terminalId: 'term', sessionKey: 'k' };
  const wire = { ...base, projectId: 'term', sessionKey: 'k' };
  let observed = 0;
  assert.equal(acceptDispatch(s, wire, calls, () => { observed++; return true; }), false, 'unknown run rejected');
  calls.dispatch({
    type: 'dispatch-declared', id, helperPid: process.pid, agent: 'codex', role: '执行', title: 'T',
    cwd: '/p', worktree: '/p', requested: { model: 'm', effort: 'high', fast: false }, source: 'dispatch', at: 100,
  });
  assert.equal(acceptDispatch(s, { ...wire, sessionKey: 'wrong' }, calls, () => { observed++; return true; }), false);
  assert.equal(acceptDispatch(s, { ...wire, projectId: 'other' }, calls, () => { observed++; return true; }), false);
  assert.equal(acceptDispatch(s, wire, calls, () => { observed++; return true; }), true);
  assert.equal(observed, 1);
  calls.dispatch({ type: 'dispatch-end', id, model: 'm', effort: 'high', fast: false, exitCode: 0, reason: 'exit', outputTokens: null, activeMs: null, endedAt: 3000 });
  assert.equal(acceptDispatch(s, wire, calls, () => { observed++; return true; }), false, 'late frame after end rejected');
  assert.equal(observed, 1);
});

test('dispatch step admission drops invalid memory alone and still rejects invalid required fields', () => {
  const tool = step({ id: 'tool', act: 'tool', phase: 'command' });
  const memory = { call: 'remember', key: 'release-notes', summary: '📝'.repeat(240), updated: false };
  const valid = { ...tool, memory };
  const frame = { type: 'dispatch-steps', id: randomUUID(), at: 2000, steps: [step(), valid] };
  assert.equal(validDispatch(frame), true);

  const invalid = [null, { ...memory, updated: 'true' }, { ...memory, text: 'full body' }, { call: 'remember', key: memory.key, updated: true },
    { call: 'recall', key: 'a'.repeat(81) }, { ...memory, summary: '📝'.repeat(241) }, { ...memory, summary: 'a\nb' }, { ...memory, summary: ' ' }];
  const bad = [...invalid.map(note => ({ ...tool, id: 'bad', memory: note })), step({ id: 'bad', memory })];
  for (const candidate of bad) {
    const { memory: dropped, ...bare } = candidate;
    const event = { ...frame, steps: [...frame.steps, candidate] };
    assert.equal(validDispatch(event), false);
    assert.deepEqual(admitDispatch(event), { event: { ...event, steps: [...frame.steps, bare] }, dropped: ['steps.2.memory'] });
  }
  const requiredInvalid = { ...tool, at: -1, memory: null };
  assert.equal(admitDispatch({ ...frame, steps: [requiredInvalid] }), null);
});

test('dispatch-steps validates optional removed ids, allows removed-only frames, and drops invalid optional removed', () => {
  const id = randomUUID(), base = { type: 'dispatch-steps', id, at: 2000, steps: [step({ id: 's1' })] };
  assert.equal(validDispatch(base), true, 'legacy frame without removed still passes');
  assert.equal(validDispatch({ ...base, removed: ['s2'] }), true);
  assert.equal(validDispatch({ ...base, steps: [], removed: ['s2'] }), true, 'removed-only frame passes');

  const badRemoved = [
    { ...base, steps: [], removed: [] },
    { ...base, removed: 's2' },
    { ...base, removed: null },
    { ...base, removed: [123] },
    { ...base, removed: [''] },
    { ...base, removed: ['bad\nid'] },
    { ...base, removed: ['x'.repeat(201)] },
    { ...base, removed: ['dup', 'dup'] },
    { ...base, removed: ['s1'] },
    { ...base, removed: Array.from({ length: 51 }, (_, i) => `r${i}`) },
  ];
  for (const frame of badRemoved) assert.equal(validDispatch(frame), false, JSON.stringify(frame).slice(0, 120));

  // Invalid optional removed is dropped when valid steps remain, and rejected when steps is empty.
  assert.deepEqual(admitDispatch({ ...base, removed: ['bad\nid'] }), { event: base, dropped: ['removed'] });
  assert.deepEqual(admitDispatch({ ...base, removed: ['s1'] }), { event: base, dropped: ['removed'] });
  assert.equal(admitDispatch({ ...base, steps: [], removed: ['bad\nid'] }), null);

  // Partially invalid removed keeps the valid entries and drops only the bad ones.
  assert.deepEqual(admitDispatch({ ...base, removed: ['keep', 's1', 'bad\nid', 'keep'] }), {
    event: { ...base, removed: ['keep'] }, dropped: ['removed.1', 'removed.2', 'removed.3'],
  });
  assert.deepEqual(admitDispatch({ ...base, steps: [], removed: ['keep', 'bad\nid'] }), {
    event: { ...base, steps: [], removed: ['keep'] }, dropped: ['removed.1'],
  });

  // Optional commandAt is valid on running command steps and dropped when malformed.
  const runningCmd = step({ id: 'rc', act: 'read', phase: 'learn', status: 'running', endedAt: null, commandAt: 1000 });
  assert.equal(validDispatch({ ...base, steps: [runningCmd] }), true);
  assert.equal(validDispatch({ ...base, steps: [{ ...runningCmd, commandAt: 999 }] }), false);
  const badCommandAt = step({ id: 'done', commandAt: 1000 });
  assert.deepEqual(admitDispatch({ ...base, steps: [badCommandAt] }), {
    event: { ...base, steps: [step({ id: 'done' })] }, dropped: ['steps.0.commandAt'],
  });
});

test('DispatchOutbox.shrink keeps removed on dispatch-steps frames so removed-only frames stay valid', t => {
  const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-outbox-steps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = randomUUID(), outbox = new DispatchOutbox({ directory: dir, id, projectId: 'p', sessionKey: 'k', recover: true });
  const f1 = outbox.append({ type: 'dispatch-steps', id, at: 1000, steps: [], removed: ['gone-1'] });
  const f2 = outbox.append({ type: 'dispatch-steps', id, at: 1001, steps: [step({ id: 's1' }), step({ id: 's2' })], removed: ['gone-2'] });
  outbox.shrink(f1.seq);
  outbox.shrink(f2.seq);
  const s1 = JSON.parse(outbox.replay.get('1.json')), s2 = JSON.parse(outbox.replay.get('2.json'));
  assert.deepEqual([validDispatch(s1), s1.removed], [true, ['gone-1']]);
  assert.deepEqual([validDispatch(s2), s2.steps.map(x => x.id), s2.removed], [true, ['s2'], ['gone-2']]);
});

test('steps are throttled at 500ms, idle leaves no timer, and pending steps flush at run end within 16 KiB', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 10000;
  const id = randomUUID(), frames = [];
  const tracker = createStepTracker({ id, cwd: '/w/proj', env: {}, send: frame => frames.push(frame), interval: 500, now: () => clock });
  t.after(() => tracker.dispose());
  const emit = (itemId, kind, status, content) => tracker.accept({
    type: 'item.upsert', itemId, occurredAtMs: clock, receivedAtMs: clock, replay: false, payload: { kind, status, content },
  });

  emit('r1', 'tool', 'completed', { name: 'Read', path: '/w/proj/src/a/one.ts' });
  clock += 50;
  emit('r2', 'tool', 'completed', { name: 'Read', path: '/w/proj/src/a/two.ts' });
  t.mock.timers.tick(499);
  assert.equal(frames.length, 0, 'nothing sent before 500ms throttle elapses');
  t.mock.timers.tick(1);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].steps.map(item => [item.id, item.count, item.items]), [['r1', 2, ['one.ts', 'two.ts']]]);

  // Idle: advancing time triggers no further frames.
  t.mock.timers.tick(10000);
  assert.equal(frames.length, 1);

  // Steps added inside a throttle window flush on run end, settling running items and promoting last say to report.
  clock += 100;
  emit('c1', 'command', 'in-progress', { command: 'node scripts/a.cjs', phrase: '运行脚本' });
  clock += 100;
  emit('m1', 'agent-message', 'completed', { text: 'Finished the task.' });
  t.mock.timers.tick(200);
  assert.equal(frames.length, 1, 'still inside throttle window');
  clock += 300;
  tracker.flush(clock);
  assert.equal(frames.length, 2, 'flush sends remaining steps immediately');
  assert.deepEqual(frames[1].steps.map(item => [item.id, item.act, item.status, item.endedAt]), [
    ['c1', 'run', 'interrupted', clock],
    ['m1', 'report', 'done', clock - 300],
  ]);
  t.mock.timers.tick(5000);
  assert.equal(frames.length, 2, 'no timer fires after flush');

  // Many large steps chunk cleanly so every frame stays below 16 KiB and valid.
  const bigFrames = [];
  const big = createStepTracker({ id, cwd: '/w/proj', env: {}, send: frame => bigFrames.push(frame), interval: 500, now: () => clock += 10 });
  for (let i = 0; i < 40; i++) {
    big.accept({ type: 'item.upsert', itemId: `m-${i}`, occurredAtMs: clock += 10, receivedAtMs: clock, replay: false,
      payload: { kind: 'agent-message', status: 'completed', content: { text: `note ${i} ` + 'x'.repeat(230) } } });
  }
  big.flush(clock + 10);
  assert.ok(bigFrames.length >= 2, 'split into multiple frames');
  for (const frame of bigFrames) {
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 15000);
    assert.equal(validDispatch(frame), true);
  }
});

test('remote SSH runs neither send steps nor fail without local run-steps modules, and SSH intake ignores steps', async t => {
  const install = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-steps-ssh-'));
  t.after(() => fs.rmSync(install, { recursive: true, force: true }));
  const cwd = path.join(install, 'project'), brief = path.join(install, 'brief.md'), out = path.join(install, 'out.md');
  const remoteHelper = path.join(install, 'dispatch.cjs'), codexHome = path.join(install, 'codex-home');
  fs.mkdirSync(cwd); fs.mkdirSync(codexHome); fs.writeFileSync(brief, 'Remote check.');
  fs.writeFileSync(remoteHelper, fs.readFileSync(path.join(ROOT, 'integration/dispatch.cjs')));
  for (const file of dispatchCompanions) fs.writeFileSync(path.join(install, file), fs.readFileSync(path.join(ROOT, 'integration', file)));
  const carried = JSON.parse(JSON.stringify(runtimeFiles()));
  assert.ok(!Object.keys(carried).some(name => name.startsWith('features/run-steps/')), 'SSH bundle omits run-steps');
  for (const [name, content] of Object.entries(carried)) {
    const target = path.join(install, 'electron', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const remote = require(remoteHelper), bootstrap = writeBootstrap(path.join(install, 'bootstrap.json'), { controlAddress: undefined });
  const code = await remote.run(['codex', '--role', 'review', '--title', 'Remote task', '--model', 'gpt-6.1-sol', '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out, '--to-owner'], {
    env: { ...process.env, AGENTRIX_REMOTE_ROLE_TOOLS: '1', CODEX_HOME: codexHome, AGENTRIX_BOOTSTRAP: bootstrap },
    stdout: null,
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
  });
  assert.equal(code, 0);
  const outbox = path.join(dispatchDirectory(bootstrap), fs.readdirSync(dispatchDirectory(bootstrap))[0]);
  const sent = fs.readdirSync(outbox).filter(name => /^\d+\.json$/.test(name)).map(name => JSON.parse(fs.readFileSync(path.join(outbox, name), 'utf8')));
  assert.equal(sent.some(event => event.type === 'dispatch-steps'), false, 'SSH helper sends no dispatch-steps');
  assert.equal(sent.find(event => event.type === 'dispatch-declared')?.toOwner, true, 'an SSH run passed through to the owner says so to main');
  assert.ok(sent.find(event => event.type === 'dispatch-end')?.answer?.trim(), 'an SSH run’s end brings the role’s words for its card in the group chat');

  // SSH project in dispatch-intake ignores dispatch-steps.
  const store = stepStore(), pushes = [];
  const sshProject = { id: 'p-ssh', kind: 'ssh', path: '/remote/proj' };
  const s = { terminalId: 'term-ssh', sessionKey: 'k' };
  const context = {
    AgentCalls, sessions: new Map([['term-ssh', s]]), scheduleState() {}, broadcast() {},
    send: (channel, payload) => pushes.push({ channel, payload }),
    appendRunSteps: store.appendRunSteps, os, claudeConfigDir: () => os.tmpdir(), sameDirectory: (a, b) => a === b,
  };
  Object.assign(context, createDispatchIntake(context));
  const calls = context.callsOf(s, sshProject);
  t.after(() => calls.dispose());
  const id = randomUUID();
  context.acceptDispatchEvent(s, sshProject, {
    type: 'dispatch-declared', id, projectId: 'term-ssh', sessionKey: 'k', helperPid: process.pid,
    agent: 'claude', role: '执行', title: 'Remote', cwd: '/remote/proj', worktree: '/remote/proj',
    requested: { model: 'claude-sonnet-5-5', effort: 'high', fast: false }, source: 'dispatch', at: 100,
  });
  context.acceptDispatchEvent(s, sshProject, { type: 'dispatch-steps', id, projectId: 'term-ssh', sessionKey: 'k', at: 200, steps: [step()] });
  assert.equal(store.calls.length, 0);
  assert.equal(pushes.filter(item => item.channel === 'run-steps:changed').length, 0);
});
