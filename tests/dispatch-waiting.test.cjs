require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');

test('the poll of a working member marks its owner wait from the narrow read and never asks for the whole run', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-waiting-'))), cwd = path.join(root, 'workspace'), id = randomUUID();
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const memory = createMainMemory({ userData: root, report() {} }), asked = [];
  t.after(async () => { await memory.flush(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const withDb = action => { const db = openMemoryDb(path.join(cwd, '.git', 'agentrix', 'memory.db')); try { action(db); } finally { db.close(); } };
  const project = { id: 'project', kind: 'local', path: cwd }, at = Date.now();
  withDb(db => {
    const writer = createMemoryWriter(db, { spoolDir: null });
    writer.createRun({ run_id: id, title: 'Task', description: 'Brief', agent: 'claude', seat: 'backend', requested_model: 'opus', started_at: at });
    writer.confirmRun(id, { at: at + 1, model: 'opus' });
  });
  const setTask = status => withDb(db => db.prepare('UPDATE tasks SET status=? WHERE id=(SELECT task_id FROM runs WHERE id=?)').run(status, id));
  const read = op => (...args) => { asked.push(op); return memory.openProjectMemory(args[0], op, { runId: args[1] }, args[2]); };
  const intake = createDispatchIntake({ AgentCalls, sessions: new Map(), os, scheduleState() {}, send() {}, claudeConfigDir: () => root,
    loadTeamLocator: () => ({ locateTeam: async () => null }), readRunState: read('run-state'), readRunView: read('run-view') });
  const calls = intake.callsOf({ terminalId: 'pane' }, project);
  t.after(() => calls.dispose());
  calls.dispatch({ type: 'dispatch-start', id, agent: 'claude', role: '执行', title: 'Task', model: 'opus', effort: null, fast: null, pid: process.pid,
    helperPid: process.pid, cwd, worktree: cwd, source: 'dispatch', startedAt: at });
  const poll = async () => { calls.refresh(id); await calls.work; return calls.byId(`dispatch:${id}`).awaiting; };
  setTask('waiting');
  assert.equal(await poll(), 'owner');
  setTask('running');
  assert.equal(await poll(), undefined);
  assert.ok(asked.length >= 2);
  assert.deepEqual([...new Set(asked)], ['run-state']);
});
