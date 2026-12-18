require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../scripts/wait.mjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { standaloneReceiptDirectory } = require('../electron/session-files.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory, ORPHAN_END_REASON } = require('../electron/features/memory/ipc.cjs');

const memoryModule = require.resolve('../electron/features/memory/ipc.cjs');

// A helper lists its run on the team board with its process ID, as the dispatch helper does.
function board(teamDir, runId, pid) {
  fs.mkdirSync(path.join(teamDir, 'board'), { recursive: true });
  fs.writeFileSync(path.join(teamDir, 'board', runId + '.json'), JSON.stringify({ id: runId, pid, format: 'agentrix.board', version: 1 }));
}

function seed(dbPath, now) {
  const db = openMemoryDb(dbPath);
  const writer = createMemoryWriter(db, { spoolDir: null });
  for (const id of ['live-run', 'dead-helper', 'never-listed']) {
    const { task_id } = writer.planTask({ title: 'Task ' + id, description: id });
    writer.createRun({ run_id: id, task_id, seat: 'backend', agent: 'codex', started_at: now - 60_000 });
  }
  return db;
}

const nudge = id => ({ entries: [{ id, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', body: id, provenance: 'native_event' }] });

for (const git of [true, false]) test(`opening a ${git ? 'Git' : 'standalone'} project settles receipts without closing a living helper`, async t => {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-ended-runs-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  if (git) initMemoryTestGit(cwd);
  const { dbPath, teamDir } = resolveDbPath(cwd, { create: true });
  const dir = git ? path.join(teamDir, 'detached') : standaloneReceiptDirectory(cwd, { create: true });
  if (git) fs.mkdirSync(dir);
  else t.after(() => { fs.rmSync(dir, { recursive: true }); fs.rmdirSync(path.dirname(dir)); });
  using db = openMemoryDb(dbPath);
  const writer = createMemoryWriter(db, { spoolDir: null });
  const ended = id => ({ type: 'dispatch.ended', id, at: 20, reason: 'killed', stoppedBy: 'owner', exitCode: 1 });
  const seedRun = (id, receipt, pid) => {
    const { task_id } = writer.createRun({ run_id: id, title: id, cwd, helper_pid: pid, started_at: 10 });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, ...receipt }), { mode: 0o600 });
    return task_id;
  };
  const task = seedRun('done', { ended: ended('done') });
  writer.saveRunHandback({ run_id: 'done', task_id: task, calls: 1, answer: 'Kept' });
  seedRun('timeout', { settled: true, startFailed: { type: 'dispatch.start-failed', id: 'timeout', code: 'timeout', at: 21, message: 'Late' }, endedAt: 22 });
  seedRun('alive', { argv: [], ended: ended('alive') }, process.pid);
  seedRun('invalid', { argv: [], endedAt: 20, ended: ended('other') });
  seedRun('pending', { argv: [], settled: false, startFailed: { id: 'pending', type: 'dispatch.start-failed', code: 'timeout' } });
  if (git) {
    board(teamDir, 'registered', process.pid);
    seedRun('registered', { argv: [], settled: true, endedAt: 20, startFailed: { id: 'registered', type: 'dispatch.start-failed', code: 'spawn' } });
  }
  const memory = createMainMemory({ userData: path.join(cwd, 'app'), report: assert.ifError });
  try { await memory.openProjectMemory({ kind: 'local', path: cwd }, 'handoff', {}); }
  finally { await memory.flush(2000); }
  const closed = db.prepare('SELECT id,ended_at,end_reason,stopped_by,answer_text,end_detail FROM runs WHERE ended_at IS NOT NULL ORDER BY id').all();
  assert.deepEqual(closed.map(Object.values), [['done', 20, 'killed', 'owner', 'Kept', null], ['timeout', 22, 'unconfirmed', null, null, 'Late']]);
  assert.equal(writer.createRun({ run_id: 'retry', task_id: task }).task_id, task);
});

test('startup uses the registered process of a standalone local role when its receipt directory is gone', async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-standalone-role-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const location = resolveDbPath(dir);
  assert.equal(location.isGit, false);
  assert.equal(location.dir, path.join(dir, '.agentrix'));
  const db = openMemoryDb(resolveDbPath(dir, { create: true }).dbPath), writer = createMemoryWriter(db, { spoolDir: null });
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  const memory = createMainMemory({ userData: path.join(dir, 'app'), report: assert.ifError });
  try {
    for (const [id, pid] of [['standalone-dead', dead], ['standalone-live', process.pid]]) {
      writer.createRun({ run_id: id, title: id, seat: 'backend', agent: 'codex', cwd: dir, helper_pid: pid, started_at: 1 });
    }
    await memory.openProjectMemory({ kind: 'local', path: dir }, 'handoff', {});
    const status = db.prepare('SELECT end_reason FROM runs WHERE id=?');
    assert.equal(status.get('standalone-dead').end_reason, 'restart-interrupted');
    assert.equal(status.get('standalone-live').end_reason, null);
  } finally { await memory.flush(2000); db.close(); }
});

test('an open run row whose helper is gone is closed when found; the idle check keeps asking while a helper lives and closes its row once it is gone', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-live-runs-'));
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const gone = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  initMemoryTestGit(dir);
  const { dbPath, teamDir } = resolveDbPath(dir, { create: true });
  const seededAt = Date.now();
  const db = seed(dbPath, seededAt);
  const dead = db.prepare('SELECT task_id FROM runs WHERE id=?').get('dead-helper');
  createMemoryWriter(db, { spoolDir: null }).saveRunHandback({ run_id: 'dead-helper', task_id: dead.task_id, calls: 1, answer: 'Saved before exit' });
  board(teamDir, 'live-run', helper.pid);
  board(teamDir, 'dead-helper', gone);
  const ticks = [], userData = path.join(dir, 'app');
  const memory = createMainMemory({
    userData, report: () => {},
    startWorker: requestSignal => {
      const thread = new Worker(memoryModule, { workerData: { memoryHost: true, userData, requestSignal, idleCheckMs: 30, notifyIdleTick: true } });
      thread.on('message', msg => { if (msg?.type === 'memory_idle_tick') ticks.push(msg); });
      return thread;
    },
  });
  const run = id => ({ ...db.prepare('SELECT ended_at,end_reason FROM runs WHERE id=?').get(id) });
  const project = { kind: 'local', path: dir };
  t.after(async () => {
    helper.kill();
    await memory.flush(2000);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await memory.openProjectMemory(project, 'handoff', {});
  const opened = Date.now();
  for (const id of ['dead-helper', 'never-listed']) {
    const row = run(id);
    assert.equal(row.end_reason, 'restart-interrupted');
    assert.ok(row.ended_at >= seededAt && row.ended_at <= opened, 'ended at the time it was found');
  }
  assert.equal(run('live-run').ended_at, null);
  assert.equal(db.prepare('SELECT answer_text FROM runs WHERE id=?').get('dead-helper').answer_text, 'Saved before exit');

  await memory.openProjectMemory(project, 'write', nudge('nudge-1'));
  await waitFor(() => ticks.filter(tick => tick.roleRunning).length >= 3, 'the idle check keeps asking while the helper lives', 5000);
  assert.equal(run('live-run').ended_at, null);

  helper.kill();
  await new Promise(resolve => helper.once('exit', resolve));
  await waitFor(() => run('live-run').end_reason === ORPHAN_END_REASON, 'the next idle check closes the row of the helper that is gone', 5000);
  await waitFor(() => ticks.at(-1).roleRunning === false, 'the idle check reports that no role runs', 5000);
  // A project without a living role waits for its next write: that write is asked about once, and nothing in between.
  const settled = ticks.length;
  await memory.openProjectMemory(project, 'write', nudge('nudge-2'));
  await waitFor(() => ticks.length > settled, 'the idle check after the next write', 5000);
  assert.deepEqual(ticks.slice(settled), [{ type: 'memory_idle_tick', roleRunning: false }]);
  assert.deepEqual(ticks.map(tick => Object.keys(tick).sort().join()), ticks.map(() => 'roleRunning,type'));
});
