require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
const { createRoleWaits } = require('../electron/features/role-waits/index.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createStepTracker } = require('../integration/dispatch.cjs');

const MINUTE = 60_000;
const project = { id: 'proj-steps', kind: 'local', path: '/w/proj' };
const roles = [{ id: 'builder', fresh: false, enabled: true }];
const route = { model: 'test', effort: null, fast: null };
const mockedTimers = new WeakSet();

function createPipeline(t, { agent = 'claude', startAt = 1_000_000 } = {}) {
  if (!mockedTimers.has(t)) { t.mock.timers.enable({ apis: ['setTimeout'] }); mockedTimers.add(t); }
  let clock = startAt;
  const now = () => clock;
  const waitTimers = new Set(), reminders = [], notices = [], frames = [], stored = new Map(), journal = new Set();
  const roleWaits = createRoleWaits({
    now,
    setTimeout(fn, ms) { const timer = { fn, at: clock + ms }; waitTimers.add(timer); return timer; },
    clearTimeout: timer => waitTimers.delete(timer),
    teamOf: () => ({ conductor: true, roles }),
    readRoleReceipt: (cwd, id) => ({ id, roleArtifacts: { folder: `${cwd}/${id}` } }),
    readRoleWaits: () => [],
    fileSize: () => 0,
    processAlive: () => true,
    remindRole: (terminal, call, text) => { reminders.push({ terminal, call, text, at: clock }); return { status: 'queued' }; },
    wakeLead: (terminal, proj, notice) => { notices.push({ terminal, project: proj, ...notice, at: clock }); journal.add(notice.key); },
    hasRoleNotice: (_, key) => journal.has(key.id),
    markRoleNotice: (_, key) => journal.add(key.id),
  });
  const calls = new AgentCalls({ local: false, roles: () => roles, now });
  const s = { terminalId: 'pane', sessionKey: 'key', calls };
  const intake = createDispatchIntake({
    callsOf: () => calls,
    roleWaits,
    broadcast() {},
    rememberClaudeSource() {},
    appendRunSteps(_runId, steps) {
      for (const step of steps) stored.set(step.id, step);
      return { revision: frames.length, current: null };
    },
  });
  const id = randomUUID();
  const send = frame => intake.acceptDispatchEvent(s, project, { ...frame, projectId: s.terminalId, sessionKey: s.sessionKey });
  send({ type: 'dispatch-start', id, agent, role: '执行', title: 'Task', seat: 'builder', cwd: project.path, brief: 'b', out: 'o', sessionId: 'sess', startedAt: clock, ...route });
  const tracker = createStepTracker({
    id, cwd: project.path, env: {}, interval: 500, now,
    send: frame => {
      assert.equal(validDispatch(frame), true, 'valid dispatch-steps frame');
      frames.push(frame);
      send(frame);
    },
  });
  t.after(() => { tracker.dispose(); intake.disposeDispatchInbox(); calls.dispose(); });
  async function advance(ms) {
    const target = clock + ms;
    for (;;) {
      const next = [...waitTimers].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > target) {
        if (target > clock) { const delta = target - clock; clock = target; t.mock.timers.tick(delta); }
        break;
      }
      if (next.at > clock) { const delta = next.at - clock; clock = next.at; t.mock.timers.tick(delta); }
      waitTimers.delete(next);
      await next.fn();
    }
  }
  const steps = () => [...stored.values()].sort((a, b) => a.at - b.at);
  const runningSteps = () => steps().filter(step => step.status === 'running');
  return { id, now, advance, tracker, frames, stored, steps, runningSteps, reminders, notices };
}

function claudeDriver(pipeline) {
  let seq = 0;
  const normalize = createNormalizer((type, payload, extra) => {
    pipeline.tracker.accept({
      type, payload, itemId: extra?.itemId ?? null,
      occurredAtMs: extra?.occurredAtMs ?? pipeline.now(), receivedAtMs: pipeline.now(), replay: !!extra?.replay,
    });
  });
  const stamp = () => new Date(pipeline.now()).toISOString();
  const startMsg = msgId => normalize({ type: 'stream_event', timestamp: stamp(), event: { type: 'message_start', message: { id: msgId } } });
  const startTool = (index, id, name, input = {}) => normalize({
    type: 'stream_event', timestamp: stamp(), event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input } },
  });
  const assistant = (msgId, tools) => normalize({
    type: 'assistant', uuid: `a-${++seq}`, timestamp: stamp(),
    message: { id: msgId, content: tools.map(([id, name, input]) => ({ type: 'tool_use', id, name, input })) },
  });
  const result = (id, content = 'ok', error = false) => normalize({
    type: 'user', uuid: `u-${++seq}`, timestamp: stamp(),
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: error }] },
  });
  return { startMsg, startTool, assistant, result };
}

test('9 parallel search commands across 500ms leave no running steps and trigger no false reminders', async t => {
  const p = createPipeline(t);
  const c = claudeDriver(p);
  c.startMsg('m1');
  for (let i = 0; i < 9; i++) c.startTool(i, `s${i}`, 'Bash', {});
  await p.advance(600);
  assert.deepEqual(p.runningSteps(), [], 'empty commands are not emitted while waiting for arguments');
  c.assistant('m1', Array.from({ length: 9 }, (_, i) => [`s${i}`, 'Bash', { command: `rg pattern${i} src/` }]));
  await p.advance(600);
  assert.deepEqual(p.steps().map(step => [step.id, step.act, step.count, step.status]), [['s0', 'search', 9, 'running']]);
  for (let i = 0; i < 9; i++) c.result(`s${i}`, `match ${i}`);
  await p.advance(600);
  await p.advance(12 * MINUTE);
  assert.deepEqual(p.runningSteps(), []);
  assert.deepEqual(p.steps().map(step => [step.id, step.act, step.count, step.status]), [['s0', 'search', 9, 'done']]);
  assert.deepEqual([p.reminders, p.notices], [[], []]);
});

test('git status followed by git diff merges cleanly with no leftover running step or false reminder', async t => {
  const p = createPipeline(t);
  const c = claudeDriver(p);
  c.startMsg('m1');
  c.startTool(0, 'g1', 'Bash', {});
  c.assistant('m1', [['g1', 'Bash', { command: 'git status' }]]);
  c.result('g1', 'clean');
  await p.advance(600);
  c.startMsg('m2');
  c.startTool(0, 'g2', 'Bash', {});
  await p.advance(600);
  c.assistant('m2', [['g2', 'Bash', { command: 'git diff' }]]);
  c.result('g2', '');
  await p.advance(600);
  await p.advance(12 * MINUTE);
  assert.deepEqual(p.runningSteps(), []);
  assert.deepEqual(p.steps().map(step => [step.id, step.act, step.count, step.status]), [['g1', 'list', 2, 'done']]);
  assert.deepEqual([p.reminders, p.notices], [[], []]);
});

test('reading a root file followed by cat merges cleanly with no leftover running step or false reminder', async t => {
  const p = createPipeline(t);
  const c = claudeDriver(p);
  c.startMsg('m1');
  c.assistant('m1', [['r1', 'Read', { file_path: 'package.json' }]]);
  c.result('r1', '{}');
  await p.advance(600);
  c.startMsg('m2');
  c.startTool(0, 'c1', 'Bash', {});
  await p.advance(600);
  c.assistant('m2', [['c1', 'Bash', { command: 'cat README.md' }]]);
  c.result('c1', '# Readme');
  await p.advance(600);
  await p.advance(12 * MINUTE);
  assert.deepEqual(p.runningSteps(), []);
  assert.deepEqual(p.steps().map(step => [step.id, step.act, step.count, step.status]), [['r1', 'read', 2, 'done']]);
  assert.deepEqual([p.reminders, p.notices], [[], []]);
});

test('Antigravity empty command args filled later merge cleanly, while a real long command still reminds at 5 and 10 min', async t => {
  const p = createPipeline(t, { agent: 'agy' });
  const stream = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => p.tracker.accept(event), p.now);
  const turn = turnItems(stream, 'turn-1');
  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'a1', name: 'run_command', rawInput: { CommandLine: 'git status', Cwd: '/w/proj' }, status: 'pending' });
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a1', name: 'run_command', status: 'completed', rawOutput: 'ok' });
  await p.advance(600);
  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'a2', name: 'run_command', rawInput: {}, status: 'pending' });
  await p.advance(600);
  assert.deepEqual(p.runningSteps(), [], 'empty Antigravity command is hidden before arguments arrive');
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a2', name: 'run_command', rawInput: { CommandLine: 'git diff', Cwd: '/w/proj' }, status: 'in_progress' });
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a2', name: 'run_command', status: 'completed', rawOutput: '' });
  await p.advance(600);
  await p.advance(12 * MINUTE);
  assert.deepEqual(p.runningSteps(), []);
  assert.deepEqual(p.steps().map(step => [step.id, step.act, step.count, step.status]), [['a1', 'list', 2, 'done']]);
  assert.deepEqual([p.reminders, p.notices], [[], []]);

  // Same-millisecond fill-in for a real long command shows promptly and still reminds at 5 and 10 min.
  const started = p.now();
  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'a3', name: 'run_command', rawInput: {}, status: 'pending' });
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a3', name: 'run_command', rawInput: { CommandLine: 'npm run build', Cwd: '/w/proj' }, status: 'in_progress' });
  await p.advance(600);
  assert.deepEqual(p.runningSteps().map(step => [step.id, step.act, step.phrase]), [['a3', 'check', '构建项目']]);
  await p.advance(10 * MINUTE);
  assert.deepEqual(p.reminders.map(r => r.at), [started + 5 * MINUTE]);
  assert.deepEqual(p.notices.map(n => n.at), [started + 10 * MINUTE]);
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a3', name: 'run_command', status: 'completed', rawOutput: 'done' });
  await p.advance(600);
  assert.deepEqual(p.runningSteps(), []);
});

test('empty commands that end, fail or are abandoned without arguments never leave running steps or false reminders', async t => {
  const claude = createPipeline(t, { agent: 'claude' });
  const c = claudeDriver(claude);
  c.startMsg('m1');
  c.startTool(0, 'e1', 'Bash', {});
  c.startTool(1, 'e2', 'Bash', {});
  c.startTool(2, 'e3', 'Bash', {});
  await claude.advance(600);
  assert.deepEqual(claude.runningSteps(), []);
  c.result('e1', 'Permission denied', true);
  c.result('e2', '', false);
  c.startMsg('m2'); // abandons unmatched e3 as interrupted + discarded
  await claude.advance(600);
  await claude.advance(12 * MINUTE);
  assert.deepEqual([claude.steps(), claude.runningSteps(), claude.reminders, claude.notices], [[], [], [], []]);

  const agy = createPipeline(t, { agent: 'agy' });
  const stream = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => agy.tracker.accept(event), agy.now);
  const turn = turnItems(stream, 'turn-1');
  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'ae1', name: 'run_command', rawInput: {}, status: 'pending' });
  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'ae2', name: 'run_command', rawInput: {}, status: 'pending' });
  await agy.advance(600);
  assert.deepEqual(agy.runningSteps(), []);
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'ae1', name: 'run_command', status: 'failed', rawOutput: 'denied' });
  turn.finish('completed');
  await agy.advance(600);
  await agy.advance(12 * MINUTE);
  assert.deepEqual([agy.steps(), agy.runningSteps(), agy.reminders, agy.notices], [[], [], [], []]);
});

test('a command still running past 300 steps is not evicted and closes cleanly without false reminders', async t => {
  const p = createPipeline(t);
  const started = p.now();
  const emit = (itemId, status, content, at = p.now()) => p.tracker.accept({
    type: 'item.upsert', itemId, occurredAtMs: at, receivedAtMs: p.now(), replay: false,
    payload: { kind: 'command', status, content },
  });
  emit('long-cmd', 'in-progress', { command: 'node scripts/build.cjs', phrase: '运行脚本', exitCode: null }, started);
  await p.advance(600);
  assert.deepEqual(p.runningSteps().map(step => step.id), ['long-cmd']);
  for (let i = 0; i < 305; i++) {
    await p.advance(100);
    emit(`k${i}`, 'completed', { command: `node scripts/step-${i}.cjs`, phrase: '运行脚本', exitCode: 0 });
  }
  await p.advance(600);
  assert.deepEqual(p.runningSteps().map(step => step.id), ['long-cmd'], 'running command survives past 300 steps');

  // Complete long-cmd using its original start timestamp, then add another step within the same 500ms window.
  await p.advance(2 * MINUTE);
  emit('long-cmd', 'completed', { command: 'node scripts/build.cjs', phrase: '运行脚本', exitCode: 0 }, started);
  await p.advance(10);
  emit('k305', 'completed', { command: 'node scripts/step-305.cjs', phrase: '运行脚本', exitCode: 0 });
  await p.advance(600);
  await p.advance(12 * MINUTE);
  assert.equal(p.stored.get('long-cmd')?.status, 'ok');
  assert.deepEqual(p.runningSteps(), []);
  assert.deepEqual([p.reminders, p.notices], [[], []]);
});

test('a real long command past 300 steps still triggers 5-minute and 10-minute reminders', async t => {
  const p = createPipeline(t);
  const started = p.now();
  const emit = (itemId, status, content, at = p.now()) => p.tracker.accept({
    type: 'item.upsert', itemId, occurredAtMs: at, receivedAtMs: p.now(), replay: false,
    payload: { kind: 'command', status, content },
  });
  emit('slow-cmd', 'in-progress', { command: 'node scripts/slow.cjs', phrase: '运行脚本', exitCode: null }, started);
  await p.advance(600);
  for (let i = 0; i < 305; i++) {
    await p.advance(100);
    emit(`w${i}`, 'completed', { command: `node scripts/w-${i}.cjs`, phrase: '运行脚本', exitCode: 0 });
  }
  await p.advance(10 * MINUTE);
  assert.deepEqual(p.reminders.map(r => r.at), [started + 5 * MINUTE]);
  assert.deepEqual(p.notices.map(n => n.at), [started + 10 * MINUTE]);
  emit('slow-cmd', 'completed', { command: 'node scripts/slow.cjs', phrase: '运行脚本', exitCode: 0 }, started);
  await p.advance(600);
  assert.deepEqual(p.runningSteps(), []);
});

test('cat/curl long commands and clock-skewed empty-then-filled commands still trigger 5-minute and 10-minute reminders', async t => {
  const p = createPipeline(t);
  const started = p.now();
  const emit = (itemId, status, content, at = p.now(), received = p.now()) => p.tracker.accept({
    type: 'item.upsert', itemId, occurredAtMs: at, receivedAtMs: received, replay: false,
    payload: { kind: 'command', status, content },
  });
  emit('cat-long', 'in-progress', { command: 'cat foo.txt && sleep 700', phrase: '读取文件', exitCode: null }, started);
  emit('curl-long', 'in-progress', { command: 'curl https://example.com/slow', phrase: '访问网络', exitCode: null }, started);
  // Empty Bash arrived with a future timestamp, then filled with local timestamp.
  emit('skew-long', 'in-progress', { name: 'Bash', input: '{}' }, started + 5000, started);
  emit('skew-long', 'in-progress', { name: 'Bash', command: 'sleep 700', phrase: '等待' }, started + 500, started + 500);
  await p.advance(600);
  assert.deepEqual(p.runningSteps().map(s => [s.id, s.act]), [['cat-long', 'read'], ['curl-long', 'web'], ['skew-long', 'run']]);
  await p.advance(11 * MINUTE);
  assert.equal(p.reminders.length, 3);
  assert.equal(p.notices.length, 3);
});
