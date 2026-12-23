require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createRoleWaits } = require('../electron/features/role-waits/index.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { createStepTracker } = require('../integration/dispatch.cjs');

const MINUTE = 60_000;
const realTimers = { setTimeout, clearTimeout };
const roles = [{ id: 'builder', fresh: false, enabled: true }];
const route = { model: 'test', effort: null, fast: null };
const mockedTimers = new WeakSet();

function createPipeline(t, { startAt = Date.now() } = {}) {
  if (!mockedTimers.has(t)) { t.mock.timers.enable({ apis: ['setTimeout'] }); mockedTimers.add(t); }
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agx-steps-removed-'));
  const cwd = path.join(root, 'project'), userData = path.join(root, 'profile');
  fs.mkdirSync(cwd, { mode: 0o700 }); fs.mkdirSync(userData, { mode: 0o700 });
  initMemoryTestGit(cwd);
  const id = randomUUID();
  const db = openMemoryDb(path.join(cwd, '.git', 'agentrix', 'memory.db'));
  try {
    createMemoryWriter(db, { spoolDir: null }).createRun({
      run_id: id, title: 'Step removal', description: 'Brief', agent: 'claude',
      seat: 'builder', requested_model: 'test', started_at: startAt,
    });
  } finally { db.close(); }

  let clock = startAt;
  const now = () => clock;
  const waitTimers = new Set(), reminders = [], notices = [], frames = [], pushes = [], journal = new Set();
  const pendingWrites = [];
  const memory = createMainMemory({ userData, report: () => {}, timers: realTimers });
  const project = { id: 'proj-removed', kind: 'local', path: cwd };
  const roleWaits = createRoleWaits({
    now,
    setTimeout(fn, ms) { const timer = { fn, at: clock + ms }; waitTimers.add(timer); return timer; },
    clearTimeout: timer => waitTimers.delete(timer),
    teamOf: () => ({ conductor: true, roles }),
    readRoleReceipt: (dir, runId) => ({ id: runId, roleArtifacts: { folder: `${dir}/${runId}` } }),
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
    send: (channel, payload) => { if (channel === 'run-steps:changed') pushes.push(payload); },
    appendRunSteps(runId, steps, opts) {
      const write = memory.appendRunSteps(runId, steps, opts);
      pendingWrites.push(write);
      return write;
    },
  });
  const send = frame => intake.acceptDispatchEvent(s, project, { ...frame, projectId: s.terminalId, sessionKey: s.sessionKey });
  send({ type: 'dispatch-start', id, agent: 'claude', role: '执行', title: 'Task', seat: 'builder', cwd, brief: 'b', out: 'o', sessionId: 'sess', startedAt: clock, ...route });
  const tracker = createStepTracker({
    id, cwd, env: {}, interval: 500, now,
    send: frame => {
      assert.equal(validDispatch(frame), true, 'valid dispatch-steps frame');
      frames.push(frame);
      assert.equal(send(frame), true, 'intake accepted dispatch-steps frame');
    },
  });
  t.after(async () => {
    tracker.dispose(); intake.disposeDispatchInbox(); calls.dispose();
    await memory.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });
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
    await Promise.all(pendingWrites.splice(0));
  }
  const emit = (itemId, kind, status, content, at = clock) => tracker.accept({
    type: 'item.upsert', itemId, occurredAtMs: at, receivedAtMs: clock, replay: false,
    payload: { kind, status, content },
  });
  const view = async () => (await memory.openProjectMemory(project, 'run-view', { runId: id }, cwd)).view;
  return { id, now, emit, advance, tracker, frames, pushes, reminders, notices, view };
}

test('a running step merged into an earlier step sends removed, clears memory and stops false reminders, while a real 10-minute command still reminds', async t => {
  const p = createPipeline(t);
  p.emit('s1', 'command', 'completed', { command: 'rg first src/', phrase: '搜索代码', exitCode: 0 });
  await p.advance(600);
  const c2At = p.now();
  // Emitted while running with no phrase yet (act: 'run'), so role-waits begins timing it and memory records it running.
  p.emit('c2', 'command', 'in-progress', { command: 'rg second src/', phrase: null, exitCode: null }, c2At);
  await p.advance(600);
  assert.deepEqual((await p.view()).steps.map(step => [step.id, step.act, step.status]), [['s1', 'search', 'done'], ['c2', 'run', 'running']]);

  // Phrase arrives and completes c2 as search, merging it into s1 so id c2 disappears from fold.steps.
  p.emit('c2', 'command', 'completed', { command: 'rg second src/', phrase: '搜索代码', exitCode: 0 }, c2At);
  await p.advance(600);
  assert.deepEqual(p.frames.at(-1).removed, ['c2']);
  const afterMerge = await p.view();
  assert.deepEqual(afterMerge.steps.map(step => [step.id, step.act, step.count, step.status]), [['s1', 'search', 2, 'done']]);

  // A real 10-minute command started afterwards still triggers 5-min and 10-min reminders; c2 never reminds.
  const longAt = p.now();
  p.emit('long-real', 'command', 'in-progress', { command: 'node scripts/slow.cjs', phrase: '运行脚本', exitCode: null }, longAt);
  await p.advance(600);
  await p.advance(10 * MINUTE);
  assert.deepEqual(p.reminders.map(r => r.at), [longAt + 5 * MINUTE]);
  assert.deepEqual(p.notices.map(n => n.at), [longAt + 10 * MINUTE]);
  p.emit('long-real', 'command', 'completed', { command: 'node scripts/slow.cjs', phrase: '运行脚本', exitCode: 0 }, longAt);
  await p.advance(600);
  assert.equal((await p.view()).steps.some(step => step.status === 'running'), false);
});

test('a discarded step sends a removed-only frame and clears memory, including on flush when no steps remain', async t => {
  const p = createPipeline(t);
  p.emit('m1', 'agent-message', 'in-progress', { text: 'Thinking aloud' });
  await p.advance(600);
  assert.deepEqual((await p.view()).steps.map(step => [step.id, step.status]), [['m1', 'running']]);

  // Discarding the only step leaves fold.steps empty; timer must still send a removed-only frame.
  p.emit('m1', 'agent-message', 'completed', { text: '', discarded: true });
  await p.advance(600);
  assert.deepEqual(p.frames.at(-1).steps, []);
  assert.deepEqual(p.frames.at(-1).removed, ['m1']);
  assert.deepEqual((await p.view()).steps, []);

  // Same when flush() fires before the throttle interval elapses.
  p.emit('m2', 'agent-message', 'in-progress', { text: 'Second draft' });
  await p.advance(600);
  p.emit('m2', 'agent-message', 'completed', { text: '', discarded: true });
  p.tracker.flush(p.now());
  await p.advance(0);
  assert.deepEqual(p.frames.at(-1).steps, []);
  assert.deepEqual(p.frames.at(-1).removed, ['m2']);
  assert.deepEqual((await p.view()).steps, []);
  const countAfterFlush = p.frames.length;
  p.tracker.flush(p.now());
  assert.equal(p.frames.length, countAfterFlush, 'repeat flush sends nothing');
});

test('more than 50 removed step ids chunk cleanly within the frame count and byte limits', t => {
  if (!mockedTimers.has(t)) { t.mock.timers.enable({ apis: ['setTimeout'] }); mockedTimers.add(t); }
  let clock = 10_000;
  const id = randomUUID(), frames = [];
  const tracker = createStepTracker({ id, cwd: '/w/proj', env: {}, interval: 500, now: () => clock, send: frame => frames.push(frame) });
  t.after(() => tracker.dispose());
  const emit = (itemId, status, content) => tracker.accept({
    type: 'item.upsert', itemId, occurredAtMs: clock, receivedAtMs: clock, replay: false,
    payload: { kind: 'agent-message', status, content },
  });
  for (let i = 0; i < 65; i++) { clock += 10; emit(`msg-${i}`, 'completed', { text: `Note ${i}` }); }
  t.mock.timers.tick(500);
  const beforeDiscard = frames.length;
  for (let i = 0; i < 65; i++) { clock += 10; emit(`msg-${i}`, 'completed', { text: '', discarded: true }); }
  t.mock.timers.tick(500);
  const removalFrames = frames.slice(beforeDiscard);
  assert.equal(removalFrames.length, 2, '65 removed ids split into 50 + 15');
  assert.deepEqual(removalFrames.map(frame => [frame.steps.length, frame.removed.length]), [[0, 50], [0, 15]]);
  for (const frame of removalFrames) {
    assert.equal(validDispatch(frame), true);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 15_000);
  }
  assert.deepEqual(removalFrames.flatMap(frame => frame.removed), Array.from({ length: 65 }, (_, i) => `msg-${i}`));
});
