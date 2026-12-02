require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sqlite = require('node:sqlite');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');

const T = Date.now();
const step = (id, at, act, phase) => ({ id, at, endedAt: at + 10, act, phase, status: 'done', count: 1, area: 'agents',
  phrase: null, check: null, items: ['a.ts'], said: null, detail: null });

// The desktop's own memory host (a real worker thread) behind main's dispatch intake, over a project with one declared run.
function seam(t) {
  // Owner-only folders, as on macOS and Linux the memory host refuses others (code-standard-agentrix 11).
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agx-steps-memory-'));
  const cwd = path.join(root, 'project'), userData = path.join(root, 'profile');
  fs.mkdirSync(cwd, { mode: 0o700 }); fs.mkdirSync(userData, { mode: 0o700 });
  initMemoryTestGit(cwd);
  const id = randomUUID();
  const db = openMemoryDb(path.join(cwd, '.git', 'agentrix', 'memory.db'));
  try {
    createMemoryWriter(db, { spoolDir: null }).createRun({ run_id: id, title: 'Member window', description: 'Brief', agent: 'codex',
      seat: 'frontend', requested_model: 'model-a', started_at: T - 1000 });
  } finally { db.close(); }
  const memory = createMainMemory({ userData, report: () => {} });
  const calls = new AgentCalls({ local: true });
  t.after(async () => { calls.dispose(); await memory.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p', kind: 'local', path: cwd }, s = { terminalId: 'term', sessionKey: 'k', calls };
  const pushes = [], waiters = [];
  const intake = createDispatchIntake({
    sessions: new Map([['term', s]]), broadcast() {}, callsOf: () => calls, appendRunSteps: memory.appendRunSteps,
    send: (channel, payload) => {
      if (channel !== 'run-steps:changed') return;
      pushes.push(payload);
      for (const waiter of waiters.splice(0)) waiter();
    },
  });
  intake.acceptDispatchEvent(s, project, {
    type: 'dispatch-declared', id, projectId: 'term', sessionKey: 'k', helperPid: process.pid, agent: 'codex', role: '执行',
    title: 'Member window', cwd, worktree: cwd, requested: { model: 'model-a', effort: 'high', fast: false }, source: 'dispatch', at: T - 1000,
  });
  const send = steps => {
    const frame = { type: 'dispatch-steps', id, at: steps.at(-1).at + 20, steps };
    assert.equal(validDispatch(frame), true);
    return intake.acceptDispatchEvent(s, project, { ...frame, projectId: 'term', sessionKey: 'k' });
  };
  const pushed = async count => {
    while (pushes.length < count) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`only ${pushes.length} of ${count} step notices arrived`)), 10_000);
      waiters.push(() => { clearTimeout(timer); resolve(); });
    });
  };
  return { id, memory, project, cwd, pushes, send, pushed };
}

test('steps from the helper reach the project record through the memory thread, the window hears revision and phase, and the run reads them back', async t => {
  const { id, memory, project, cwd, pushes, send, pushed } = seam(t);
  const read = step('s1', T, 'read', 'learn'), edit = step('s2', T + 100, 'edit', 'edit');
  assert.equal(send([read]), true);
  assert.equal(send([edit]), true);
  await pushed(2);
  assert.deepEqual(pushes, [{ runId: id, revision: 1, current: 'learn' }, { runId: id, revision: 2, current: 'edit' }],
    'batches are written in the order they arrived');
  const { view } = await memory.openProjectMemory(project, 'run-view', { runId: id }, cwd);
  assert.deepEqual(view.steps, [read, edit]);
  assert.deepEqual([view.revision, view.progress.current], [2, 'edit']);
});

test('while steps are written the main thread opens no database and runs no SQL; the memory thread does the writing', async t => {
  const { id, memory, project, cwd, pushes, send, pushed } = seam(t);
  const original = sqlite.DatabaseSync, { prepare, exec } = original.prototype, used = [];
  // node:sqlite is per thread: these counters see the main thread only.
  sqlite.DatabaseSync = class extends original { constructor(...args) { used.push('open'); super(...args); } };
  original.prototype.prepare = function (...args) { used.push('prepare'); return prepare.apply(this, args); };
  original.prototype.exec = function (...args) { used.push('exec'); return exec.apply(this, args); };
  try {
    for (let batch = 0; batch < 3; batch++) send([step('b' + batch, T + batch * 100, 'read', 'learn')]);
    await pushed(3);
  } finally {
    Object.assign(original.prototype, { prepare, exec });
    sqlite.DatabaseSync = original;
  }
  assert.deepEqual(used, []);
  assert.equal(pushes.at(-1).revision, 3);
  const { view } = await memory.openProjectMemory(project, 'run-view', { runId: id }, cwd);
  assert.deepEqual(view.steps.map(item => item.id), ['b0', 'b1', 'b2']);
});
