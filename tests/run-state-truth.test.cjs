// A run's record and its card say the same of a killed run: stopped only where someone stopped it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { stoppedEnd } = require('../src/features/agents/member-window.ts');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

const LOST = '角色进程已意外退出。';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-run-state-'));
  initMemoryTestGit(dir);
  const db = openMemoryDb(path.join(dir, 'memory.db')), writer = createMemoryWriter(db, { spoolDir: null });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, killed(end) {
    const id = randomUUID();
    writer.createRun({ run_id: id, title: 'Task', description: 'Brief', agent: 'claude', seat: 'developer', requested_model: 'm', started_at: 100 });
    writer.confirmRun(id, { at: 101, model: 'm' });
    writer.finalizeRun({ run_id: id, reason: 'killed', ended_at: 200, ...end });
    return id;
  } };
}

test('a killed run reads the same in its record and on its card', t => {
  const { db, killed } = fixture(t), reader = createMemoryReader(db);
  for (const [detail, stoppedBy, state] of [[LOST, undefined, 'failed'], [LOST, 'owner', 'stopped'], ['x', 'lead', 'stopped'], [undefined, undefined, 'stopped']]) {
    const id = killed({ ...(detail && { end_detail: detail }), ...(stoppedBy && { stopped_by: stoppedBy }) }), view = reader.runView(id);
    assert.deepEqual([view.state, reader.runState(id).state], [state, state], `${detail} ${stoppedBy}`);
    assert.deepEqual(view.failure, state === 'failed' ? { reason: 'killed', detail: LOST } : null);
    const calls = new AgentCalls({ terminalId: 'p' }), base = { id, agent: 'claude', cwd: '/p', seat: 'developer', role: '执行', title: 'Task' };
    t.after(() => calls.dispose());
    calls.dispatch({ type: 'dispatch-declared', ...base, requested: {}, at: 100 });
    calls.dispatch({ type: 'dispatch-start', ...base, model: 'm', sessionId: 's', startedAt: 100 });
    calls.dispatch({ type: 'dispatch-end', id, model: 'm', reason: 'killed', detail, stoppedBy, exitCode: null, outputTokens: null, activeMs: null, endedAt: 200 });
    assert.equal(stoppedEnd(calls.calls.get(id).failure) ? 'stopped' : 'failed', state);
  }
});

test('a record from before a run kept who stopped it is still read', t => {
  const { db, killed } = fixture(t), id = killed({});
  db.exec('ALTER TABLE runs DROP COLUMN stopped_by');
  db.exec('ALTER TABLE runs DROP COLUMN end_detail');
  const reader = createMemoryReader(db);
  assert.deepEqual([reader.runState(id).state, reader.runView(id).state], ['stopped', 'stopped']);
});
