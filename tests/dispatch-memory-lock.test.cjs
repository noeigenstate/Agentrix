const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { MEMORY_ADMISSION_FAILURES, openDispatchMemory, startMemoryRun } = require('../electron/features/agents/dispatch-memory.cjs');

function fixture(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-lock-'))), env = dispatchEnvironment();
  initMemoryTestGit(cwd);
  const memory = openDispatchMemory(cwd, { env });
  t.after(async () => { memory.close(); await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); });
  const dependency = memory.writer.createRun({ title: 'First part', description: 'Still at work' });
  let opens = 0;
  // Starts a role; `beforeOpen` sees the number of each attempt to open the records.
  const start = (dependsOn, { beforeOpen = () => {}, ...input } = {}) => {
    const id = randomUUID(), started = startMemoryRun({ id, env, head: null, brief: Buffer.from('Second part'), fingerprint: () => null,
      openMemory: (...args) => { beforeOpen(++opens); return openDispatchMemory(...args); },
      options: { cwd, title: 'Second part', role: 'exec', agent: 'claude', allow: [], dependsOn }, ...input });
    started.memory.close();
    return { id, ...started };
  };
  const pending = path.join(memory.dir, 'pending-writes');
  return { memory, dependency, start, opens: () => opens, queued: () => fs.existsSync(pending) ? fs.readdirSync(pending) : [],
    runs: () => memory.db.prepare('SELECT id FROM runs WHERE id<>?').all(dependency.run_id).map(row => row.id) };
}
const releaseAt = (memory, attempt) => ({ beforeOpen: n => { if (n === attempt) memory.db.exec('ROLLBACK'); } });

test('a role with depends_on waits for a short lock and then gets the check: refused while the dependency runs, admitted after it', t => {
  const f = fixture(t), on = [f.dependency.task_id];
  f.memory.db.exec('BEGIN IMMEDIATE');
  assert.throws(() => f.start(on, releaseAt(f.memory, 3)), { code: 'memory.unmet_dependency' });
  assert.deepEqual([f.opens(), f.runs(), f.queued()], [3, [], []]);
  f.memory.writer.finalizeRun({ run_id: f.dependency.run_id, reason: 'exit' });
  f.memory.db.exec('BEGIN IMMEDIATE');
  const started = f.start(on, releaseAt(f.memory, 5));
  assert.deepEqual([f.runs(), f.queued()], [[started.id], []]);
});

test('a check of depends_on that cannot run refuses the start with the reason and leaves nothing queued', t => {
  const f = fixture(t), on = [f.dependency.task_id];
  f.memory.db.exec('BEGIN IMMEDIATE');
  assert.throws(() => f.start(on, { dependencyWait: 150 }), { code: 'memory.dependency_check_locked' });
  f.memory.db.exec('ROLLBACK');
  assert.ok(f.opens() > 1);
  const unreadable = () => ({ available: false, reason: 'memory_db_corrupt', close() {} });
  assert.throws(() => f.start(on, { openMemory: unreadable }), { code: 'memory.dependency_check_unavailable' });
  assert.deepEqual([f.runs(), f.queued()], [[], []]);
  for (const cause of ['locked', 'unavailable']) assert.match(MEMORY_ADMISSION_FAILURES.get('memory.dependency_check_' + cause), /depends_on could not be checked/);
});

test('a role without depends_on starts at once under a lock and its record is queued', t => {
  const f = fixture(t);
  f.memory.db.exec('BEGIN IMMEDIATE');
  const { memoryRun } = f.start(undefined);
  f.memory.db.exec('ROLLBACK');
  assert.deepEqual([!!memoryRun, f.opens(), f.queued().length], [true, 1, 1]);
});
