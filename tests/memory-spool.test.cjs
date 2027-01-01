require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');

// A helper's connection to a record another program has locked, on Windows, where the rename of a queue file is refused `times` times.
function lockedHelper(t, times) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-memory-spool-')), file = path.join(dir, 'memory.db');
  const other = openMemoryDb(file), helper = openMemoryDb(file, { drain: false, waitForLock: false });
  t.after(() => { for (const db of [other, helper]) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  createMemoryWriter(other).createRun({ run_id: 'run-a', title: 'Synthetic', started_at: 10 });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'), rename = fs.renameSync, seen = { tries: 0 };
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(path.dirname(to)) === 'pending-writes' && ++seen.tries <= times) throw Object.assign(new Error('Sharing violation'), { code: 'EPERM', syscall: 'rename' });
    return rename(from, to);
  });
  other.exec('BEGIN IMMEDIATE');
  const end = createMemoryWriter(helper).finalizeRun({ run_id: 'run-a', reason: 'exit', answer_text: 'Done.', ended_at: 20 });
  other.exec('ROLLBACK');
  return { end, file, seen, queue: fs.readdirSync(path.join(dir, 'pending-writes')) };
}

test('the end of a run is queued once when the record is locked and Windows briefly refuses the queue file', t => {
  const { end, file, queue } = lockedHelper(t, 2);
  assert.deepEqual([end.spooled, queue.length, queue[0]?.endsWith('.json')], [true, 1, true]);
  const db = openMemoryDb(file);
  try {
    assert.deepEqual({ ...db.prepare("SELECT ended_at,answer_text FROM runs WHERE id='run-a'").get() }, { ended_at: 20, answer_text: 'Done.' });
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_events WHERE run_id='run-a' AND evidence_kind='worker_exit'").get().n, 1);
  } finally { db.close(); }
});

test('a queue file that stays refused is given up after five tries, with its cause and nothing left behind', t => {
  const { end, seen, queue } = lockedHelper(t, Infinity);
  assert.deepEqual([end.spooled, end.reason, end.error.code, seen.tries, queue], [false, 'memory_spool_failed', 'EPERM', 5, []]);
});

const step = (id, at) => ({ id, at, endedAt: at + 1, act: 'run', phase: 'command', status: 'ok', count: 1, area: null, phrase: null, check: null,
  items: [], said: null, detail: null });

// The desktop's memory host behind main's dispatch intake, over projects whose records another connection can lock.
function desktop(t, names) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-memory-late-')), pushes = [], dbs = [], windows = new EventEmitter();
  const memory = createMainMemory({ userData: path.join(root, 'app'), report() {} });
  t.after(async () => { await memory.flush(); for (const db of dbs) if (db.isOpen) db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const projects = names.map(name => {
    const cwd = path.join(root, name), project = { id: name, kind: 'local', path: cwd }, calls = new AgentCalls({ local: true });
    fs.mkdirSync(cwd, { mode: 0o700 });
    initMemoryTestGit(cwd);
    const db = openMemoryDb(path.join(cwd, '.git', 'agentrix', 'memory.db')), runId = randomUUID(), s = { terminalId: name, sessionKey: 'k', calls };
    dbs.push(db);
    createMemoryWriter(db).createRun({ run_id: runId, title: 'Synthetic', started_at: 10 });
    const intake = createDispatchIntake({ sessions: new Map([[name, s]]), broadcast() {}, callsOf: () => calls, appendRunSteps: memory.appendRunSteps,
      send: (channel, change) => { if (channel === 'run-steps:changed') { pushes.push(change); windows.emit('told'); } } });
    t.after(() => { intake.disposeDispatchInbox(); calls.dispose(); });
    const send = event => intake.acceptDispatchEvent(s, project, { ...event, id: runId, projectId: name, sessionKey: 'k' });
    send({ type: 'dispatch-declared', helperPid: process.pid, agent: 'codex', role: '执行', title: 'Synthetic', cwd, worktree: cwd,
      requested: { model: 'synthetic', effort: 'high', fast: false }, source: 'dispatch', at: 10 });
    return { project, runId, cwd, lock: () => db.exec('BEGIN IMMEDIATE'), unlock: () => db.exec('ROLLBACK'), close: () => db.close(),
      show: item => send({ type: 'dispatch-steps', at: item.at + 2, steps: [item] }),
      add: item => memory.appendRunSteps(runId, [item], { project, cwd }),
      steps: () => db.prepare('SELECT id FROM run_steps WHERE run_id=? ORDER BY at').all(runId).map(row => row.id).join() };
  });
  const told = async count => { while (pushes.length < count) await once(windows, 'told', { signal: AbortSignal.timeout(10_000) }); };
  return { memory, projects, pushes, told };
}

test('an open window hears once of steps a locked record took later, as of an ordinary batch', async t => {
  const { memory, projects: [p], pushes, told } = desktop(t, ['p']);
  p.show(step('a', 20));
  await told(1);
  p.lock();
  p.show(step('b', 30));
  p.show(step('c', 40));
  assert.equal(await p.add(step('d', 50)), null);
  assert.equal(pushes.length, 1, 'nothing is told before it is written');
  p.unlock();
  await told(2);
  await memory.flush();
  assert.deepEqual([p.steps(), pushes], ['a,b,c,d', [1, 2].map(revision => ({ runId: p.runId, revision, current: 'command' }))]);
});

test('at the quit locked projects share one wait, and the steps of every other project are written', { timeout: 30000 }, async t => {
  const { memory, projects } = desktop(t, ['l1', 'l2', 'l3', 'l4', 'brief', 'free']), free = projects.at(-1), brief = projects.at(-2);
  for (const p of projects) await p.add(step('a', 20));
  for (const p of projects) { p.lock(); assert.equal(await p.add(step('b', 30)), null); }
  free.unlock();
  setTimeout(brief.unlock, 150);
  await memory.flush(1900); // Less than four waits of 500 ms in turn.
  for (const p of projects.slice(0, 4)) { assert.equal(p.steps(), 'a'); p.unlock(); }
  assert.deepEqual([free.steps(), brief.steps()], ['a,b', 'a,b']);
});

test('steps kept for a project removed while its record was locked are written at the quit, and a deleted folder is not made again', async t => {
  const { memory, projects: [kept, gone] } = desktop(t, ['kept', 'gone']);
  for (const p of [kept, gone]) { p.lock(); assert.equal(await p.add(step('a', 20)), null); await memory.releaseProject(p.project); p.unlock(); }
  gone.close();
  fs.rmSync(gone.cwd, { recursive: true });
  await memory.flush();
  assert.deepEqual([kept.steps(), fs.existsSync(gone.cwd)], ['a', false]);
});
