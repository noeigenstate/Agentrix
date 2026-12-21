require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createMemoryOperations } = require('../electron/features/memory/ipc.cjs');

const backlog = dir => fs.readdirSync(path.join(dir, 'pending-writes')).filter(name => name.endsWith('.json'));
const reply = id => ({ id, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude',
  provider_session_id: 'fixture-session', provenance: 'transcript_backfill', body: 'A saved reply' });

test('the retry looks only at projects opened since its last look, drains a failed replay each second and then stops', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), root = fs.mkdtempSync(path.join(base, 'agentrix-memory-retry-'));
  const storage = require('../electron/features/memory/db.cjs'), { createMemoryWriter, ...write } = require('../electron/features/memory/write.cjs');
  const looked = [], failReplay = new Set(), opened = [];
  const counted = { ...storage,
    openMemoryDb: (...args) => { const db = storage.openMemoryDb(...args); opened.push(db); return db; },
    hasQueuedWrites: dir => { looked.push(dir); return storage.hasQueuedWrites(dir); },
    drainSpool: (db, dir, apply) => failReplay.delete(dir) ? { applied: 0, failed: 1 } : storage.drainSpool(db, dir, apply) };
  const projects = ['a', 'b'].map(name => {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd); initMemoryTestGit(cwd);
    return { scope: { cwd, folder: cwd, remote: false }, spoolDir: storage.resolveDbPath(cwd, { create: true }).dir };
  });
  const [a, b] = projects;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const operate = createMemoryOperations(path.join(root, 'app'), { storage: counted, createMemoryWriter, ...write,
    ...require('../electron/features/memory/query.cjs'), ...require('../electron/features/memory/backup.cjs'),
    ...require('../electron/features/memory/import-legacy.cjs'), ...require('../electron/features/memory/legacy-files.cjs'),
    ...require('../electron/features/memory/legacy-cleanup.cjs') }, () => {});
  t.after(async () => {
    await operate('flush', 1000);
    for (const db of opened) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const { scope } of projects) await operate('handoff', {}, scope);

  looked.length = 0;
  assert.equal((await operate('write', { entries: [reply('b-reply')] }, b.scope)).available, true);
  assert.equal(looked.includes(a.spoolDir), false, 'a request to one project never reads the queue of another');

  assert.equal(createMemoryWriter(null, { spoolDir: a.spoolDir }).appendTimeline(reply('a-queued')).spooled, true);
  failReplay.add(a.spoolDir);
  await operate('write', { entries: [reply('a-reply')] }, a.scope);
  assert.equal(storage.hasPending(a.spoolDir), true, 'the failed replay leaves the write queued');
  looked.length = 0;
  t.mock.timers.tick(1000);
  assert.equal(storage.hasPending(a.spoolDir), false, 'the one-second retry replays it');
  assert.equal(looked.includes(b.spoolDir), false, 'the retry never reads a project with nothing to retry');
  looked.length = 0;
  t.mock.timers.tick(10_000);
  assert.deepEqual(looked, [], 'with nothing left to retry the timer has stopped');
});

// One project opened through createMemoryOperations, with the retry timer mocked and the idle check on a hand-driven clock.
async function stoppedRetryProject(t, prefix, modules = {}) {
  const base = fs.realpathSync.native(os.tmpdir()), cwd = fs.mkdtempSync(path.join(base, prefix));
  const real = require('../electron/features/memory/db.cjs'), write = require('../electron/features/memory/write.cjs'), opened = [];
  const storage = { ...real, openMemoryDb: (...args) => { const db = real.openMemoryDb(...args); opened.push(db); return db; } };
  initMemoryTestGit(cwd);
  const location = storage.resolveDbPath(cwd, { create: true }), clock = { at: Date.now(), due: null };
  t.mock.timers.enable({ apis: ['setInterval'] });
  const operate = createMemoryOperations(path.join(cwd, 'app'), { storage, ...write, ...require('../electron/features/memory/query.cjs'),
    ...require('../electron/features/memory/backup.cjs'), ...require('../electron/features/memory/import-legacy.cjs'),
    ...require('../electron/features/memory/legacy-files.cjs'), ...require('../electron/features/memory/legacy-cleanup.cjs'), ...modules }, () => {}, {
    idleMs: 60_000, isAlive: () => false,
    clock: { now: () => clock.at, setTimeout: fn => (clock.due = fn, 1), clearTimeout: () => { clock.due = null; } },
  });
  t.after(async () => {
    await operate('flush', 1000);
    for (const db of opened) try { db.close(); } catch { /* A direct read already closed its own handle. */ }
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const scope = { cwd, folder: cwd, remote: false };
  await operate('handoff', {}, scope);
  return { operate, scope, location, clock, writer: write.createMemoryWriter, openDb: storage.openMemoryDb };
}

test('a write a role helper queued after the retry stopped is replayed by the next direct read, which then sees it', async t => {
  const { operate, scope, location, writer } = await stoppedRetryProject(t, 'agentrix-memory-direct-');
  const leadId = 'a'.repeat(64);
  writer(null, { spoolDir: location.dir }).createRun({ run_id: 'queued-run', title: 'Queued', seat: 'backend', agent: 'codex', lead_id: leadId, started_at: 1 });
  t.mock.timers.tick(1500);
  assert.equal(backlog(location.dir).length, 1, 'nothing replays the helper write while no request comes');
  assert.equal((await operate('run-view', { runId: 'queued-run' }, scope)).view?.runId, 'queued-run');
  assert.deepEqual(backlog(location.dir), []);
  assert.equal((await operate('lead-role-result', { id: 'queued-run', leadId }, scope))?.state, 'running');
});

// Fires the idle check that is due one idle interval later.
const idleCheck = clock => {
  const due = clock.due;
  clock.due = null;
  clock.at += 60_000;
  due();
};

test('the idle check revisits a dead worker when neither the database nor the queue could save its end', async t => {
  const { location, clock, writer, openDb } = await stoppedRetryProject(t, 'agentrix-memory-idle-failure-');
  const db = openDb(location.dbPath), pending = path.join(location.dir, 'pending-writes');
  writer(db, { spoolDir: null }).createRun({ run_id: 'gone', title: 'Gone', helper_pid: 999_999, started_at: clock.at });
  const check = () => idleCheck(clock);
  fs.writeFileSync(pending, 'Queue unavailable');
  db.exec('BEGIN IMMEDIATE');
  try { check(); } finally { db.exec('ROLLBACK'); }
  assert.equal(db.prepare('SELECT ended_at FROM runs').get().ended_at, null);
  assert.equal(typeof clock.due, 'function');
  fs.unlinkSync(pending);
  check();
  assert.equal(db.prepare('SELECT end_reason FROM runs').get().end_reason, 'no_living_worker');
  assert.equal(clock.due, null);
});

test('the idle check opens the database again once the recovery marker that made its connection unavailable is gone', async t => {
  const { location, clock, writer, openDb } = await stoppedRetryProject(t, 'agentrix-memory-idle-marker-');
  const db = openDb(location.dbPath), pending = path.join(location.dir, 'pending-writes'), marker = location.dbPath + '.recovering';
  writer(db, { spoolDir: null }).createRun({ run_id: 'gone', title: 'Gone', helper_pid: 999_999, started_at: clock.at });
  fs.writeFileSync(pending, 'Queue unavailable');
  fs.writeFileSync(marker, '');
  idleCheck(clock);
  idleCheck(clock);
  assert.equal(db.prepare('SELECT ended_at FROM runs').get().ended_at, null, 'no reopen while the marker stays');
  fs.unlinkSync(marker);
  fs.unlinkSync(pending);
  idleCheck(clock);
  assert.equal(db.prepare('SELECT end_reason FROM runs').get().end_reason, 'no_living_worker');
  assert.equal(clock.due, null, 'a closed run is not checked again');
});

test('a run end the idle check could not write is replayed by the one-second retry', async t => {
  let queueEnds = false;
  const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
  // The busy database of the reproduction: finalizeRun lands in the durable queue instead of SQLite.
  const failing = (db, options) => {
    const writer = createMemoryWriter(db, options);
    if (queueEnds) writer.finalizeRun = input => createMemoryWriter(null, options).finalizeRun(input);
    return writer;
  };
  const { operate, scope, location, clock, openDb } = await stoppedRetryProject(t, 'agentrix-memory-idle-', { createMemoryWriter: failing });
  const db = openDb(location.dbPath);
  createMemoryWriter(db, { spoolDir: null }).createRun({ run_id: 'gone-run', title: 'Gone', seat: 'backend', agent: 'codex', started_at: clock.at });
  fs.mkdirSync(path.join(location.teamDir, 'board'), { recursive: true });
  fs.writeFileSync(path.join(location.teamDir, 'board', 'gone-run.json'), JSON.stringify({ id: 'gone-run', pid: 999_999, format: 'agentrix.board', version: 1 }));
  await operate('write', { entries: [reply('idle-nudge')] }, scope);
  queueEnds = true;
  clock.at += 60_000; clock.due();
  queueEnds = false;
  assert.equal(backlog(location.dir).length, 1, 'the idle check queued the run end');
  t.mock.timers.tick(1000);
  assert.deepEqual(backlog(location.dir), []);
  assert.equal(db.prepare('SELECT end_reason FROM runs WHERE id=?').get('gone-run').end_reason, 'no_living_worker');
});
