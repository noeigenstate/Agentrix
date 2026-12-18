require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createMemoryOperations, createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { createBackupScheduler, exportBackupJsonl } = require('../electron/features/memory/backup.cjs');

const real = require('../electron/features/memory/db.cjs'), write = require('../electron/features/memory/write.cjs');
const leadId = 'a'.repeat(64);

// One project opened through createMemoryOperations, with every connection, queue listing and file watch it makes recorded.
async function project(t, modules = {}) {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-memory-release-'));
  initMemoryTestGit(cwd);
  const opened = [], listed = [], watches = [], realWatch = fs.watch, recovered = Promise.withResolvers(), failed = Promise.withResolvers();
  fs.watch = (...args) => {
    const handle = realWatch(...args), close = handle.close.bind(handle);
    handle.close = () => { handle.released = true; close(); };
    watches.push(handle);
    return handle;
  };
  const storage = { ...real,
    openMemoryDb: (...args) => { const db = real.openMemoryDb(...args); opened.push(db); return db; },
    hasQueuedWrites: dir => { listed.push(dir); return real.hasQueuedWrites(dir); } };
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const operate = createMemoryOperations(path.join(cwd, 'app'), { storage, ...write, ...require('../electron/features/memory/query.cjs'),
    ...require('../electron/features/memory/backup.cjs'), ...require('../electron/features/memory/import-legacy.cjs'),
    ...require('../electron/features/memory/legacy-files.cjs'), ...require('../electron/features/memory/legacy-cleanup.cjs'), ...modules },
  message => {
    if (message.includes('已恢复')) recovered.resolve();
    if (message.includes('未能恢复')) failed.resolve();
  });
  t.after(async () => {
    fs.watch = realWatch;
    await operate('flush', 1000);
    for (const db of opened) try { db.close(); } catch { /* Released or shared connections are closed already. */ }
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const location = real.resolveDbPath(cwd, { create: true });
  const helper = runId => write.createMemoryWriter(null, { spoolDir: location.dir })
    .createRun({ run_id: runId, title: 'Queued', seat: 'backend', agent: 'codex', lead_id: leadId, started_at: 1 });
  return { operate, scope: { projectId: 'fixture', cwd, folder: cwd, remote: false }, location, opened, listed, watches, helper, recovered: recovered.promise, failed: failed.promise,
    writable: () => opened.filter(db => db.available && !db.readOnly), readers: () => opened.filter(db => db.available && db.readOnly) };
}

const pending = dir => real.hasPending(dir);

function subproject(scope) {
  const cwd = path.join(scope.cwd, 'child');
  fs.mkdirSync(cwd);
  return { ...scope, projectId: 'child', cwd, folder: cwd };
}

test('releasing one project keeps a subproject’s shared connections, watch and one-second replay until its last release', async t => {
  const p = await project(t), child = subproject(p.scope);
  await p.operate('handoff', {}, p.scope);
  await p.operate('run-view', { runId: 'missing' }, child);
  p.helper('queued');
  await p.operate('rules', {}, p.scope); // Notice the queue without draining it.
  assert.equal(pending(p.location.dir), true);
  const released = await p.operate('release', null, p.scope);
  t.mock.timers.tick(1000);
  const [writer] = p.writable(), [reader] = p.readers();
  assert.deepEqual([released, writer.isOpen, reader.isOpen, p.watches[0].released, pending(p.location.dir)], [0, true, true, undefined, false]);
  await p.operate('release', null, child);
  assert.deepEqual([writer.isOpen, reader.isOpen, p.watches[0].released], [false, false, true]);
});

for (const shared of [true, false]) {
  test(`a handoff from ${shared ? 'another project' : 'the same project'} during backup release keeps its cleanup and backup alive`, async t => {
    const paused = Promise.withResolvers(), resume = Promise.withResolvers(), cleanup = Promise.withResolvers(), cleaned = Promise.withResolvers();
    const errors = [];
    const p = await project(t, {
      createBackupScheduler(options) {
        const scheduler = createBackupScheduler({ ...options, onError: (_, error) => errors.push(error.code) });
        return { ...scheduler, async release(id) {
          await scheduler.release(id);
          paused.resolve();
          await resume.promise;
        } };
      },
      importLegacyProject: async () => ({ files: [{}] }),
      async cleanupLegacyFiles(db) {
        await cleanup.promise;
        try { cleaned.resolve(db.prepare('SELECT 1 AS n').get().n); } catch (error) { cleaned.reject(error); }
      },
    });
    const scope = shared ? subproject(p.scope) : p.scope;
    await p.operate('room-handback', { runId: 'missing' }, p.scope);
    const released = p.operate('release', null, p.scope);
    await paused.promise;
    await p.operate('handoff', {}, scope);
    resume.resolve();
    await released;
    cleanup.resolve();
    assert.equal(await cleaned.promise, 1);
    assert.ok(p.watches.some(handle => !handle.released), 'the project using the database still has a watch');
    await p.operate('release', null, scope);
    t.mock.timers.tick(60_000);
    assert.deepEqual([p.writable()[0].isOpen, p.watches.every(handle => handle.released)], [false, true]);
    await p.operate('flush', 1000); // Whatever a late timer started ends here, so its failure would be listed.
    assert.deepEqual(errors, []);
  });
}

test('a released project closes its connection after the request holding it, keeps queued writes and opens again', async t => {
  let open, entered, openWhenResumed;
  const gate = new Promise(resolve => { open = resolve; }), importing = new Promise(resolve => { entered = resolve; });
  const p = await project(t, { importLegacyProject: async db => {
    entered();
    await gate;
    openWhenResumed = db.isOpen;
    return { files: [] };
  } });
  const reading = p.operate('handoff', {}, p.scope);
  const [db] = p.writable();
  assert.equal((await p.operate('write', { entries: [{ id: 'kept', kind: 'orchestrator_reply', speaker_kind: 'orchestrator',
    speaker_agent: 'claude', provider_session_id: 'fixture', provenance: 'transcript_backfill', body: 'Kept' }] }, p.scope)).available, true);
  await importing;
  const released = p.operate('release', null, p.scope);
  open();
  assert.equal(typeof await reading, 'object', 'the handoff holding the connection reads to its end');
  assert.equal(openWhenResumed, true);
  assert.equal(await released, 1);
  assert.equal(db.isOpen, false);

  p.helper('after-release');
  t.mock.timers.tick(5000);
  assert.equal(p.writable().length, 1, 'no retry opens a released project');
  assert.equal(pending(p.location.dir), true, 'the queued write waits on disk');
  assert.equal((await p.operate('run-view', { runId: 'after-release' }, p.scope)).view?.runId, 'after-release');
  assert.equal(p.writable().length, 2, 'the next request opens the project again');
  assert.equal(pending(p.location.dir), false);
  assert.equal(p.writable()[1].prepare("SELECT count(*) AS n FROM timeline WHERE id='kept'").get().n, 1, 'the write taken before the release was committed');
});

test('a released project closes its watch handles', async t => {
  const p = await project(t);
  await p.operate('handoff', {}, p.scope);
  assert.ok(p.watches.length > 0, 'the backup scheduler watches the database folder');
  await p.operate('release', null, p.scope);
  assert.equal(p.watches.every(handle => handle.released), true);
});

test('a read made without a project leaves with the project holding its folder', async t => {
  const p = await project(t), unnamed = { ...p.scope, projectId: null };
  await p.operate('handoff', {}, p.scope);
  await p.operate('worker-sessions', { agent: 'claude' }, unnamed);
  await p.operate('run-view', { runId: 'missing' }, unnamed);
  assert.equal(await p.operate('release', null, p.scope), 1);
  assert.deepEqual([p.writable()[0].isOpen, p.readers().every(db => !db.isOpen), p.watches.every(handle => handle.released)], [false, true, true]);
});

test('direct reads share one read-only connection until its file is replaced, and a release closes it', async t => {
  const p = await project(t);
  await p.operate('handoff', {}, p.scope);
  p.helper('shared');
  for (let i = 0; i < 3; i++) assert.equal((await p.operate('run-view', { runId: 'shared' }, p.scope)).view?.runId, 'shared');
  assert.equal((await p.operate('lead-role-result', { id: 'shared', leadId }, p.scope))?.state, 'running');
  assert.equal(p.readers().length, 1);
  const [first] = p.readers();
  first.fileIdentity = { ...first.fileIdentity, ino: first.fileIdentity.ino + 1n };
  assert.equal((await p.operate('run-view', { runId: 'shared' }, p.scope)).view?.runId, 'shared');
  assert.equal(first.isOpen, false, 'a connection to another file is closed');
  assert.equal(p.readers().length, 2);
  fs.writeFileSync(real.recoveryMarkerOf(p.location.dbPath), '');
  assert.equal((await p.operate('run-view', { runId: 'shared' }, p.scope)).available, false, 'a recovery closes it too');
  assert.equal(p.readers()[1].isOpen, false);
  await p.recovered;
  await p.operate('run-view', { runId: 'shared' }, p.scope);
  const third = p.readers()[2];
  await p.operate('release', null, p.scope);
  assert.equal(third.isOpen, false);
});

function corruptPage() { throw Object.assign(new Error('Corrupt page'), { errcode: 11 }); }

test('corruption during a query blocks both projects from reopening the shared database until recovery ends', async t => {
  const recovery = Promise.withResolvers();
  let attempts = 0;
  const p = await project(t, { rebuildFromBackup() { attempts++; return recovery.promise; } });
  const child = subproject(p.scope), query = scope => p.operate('run-view', { runId: 'queued' }, scope);
  real.openMemoryDb(p.location.dbPath).close();
  await query(p.scope);
  const [reader] = p.readers();
  reader.prepare = corruptPage;
  assert.deepEqual(await query(p.scope), { available: false, view: null });
  p.helper('queued');
  const results = await Promise.all([query(p.scope), query(child), p.operate('room-handback', { runId: 'queued' }, child), p.operate('rules', {}, child)]);
  const during = [reader.isOpen, p.opened.length, pending(p.location.dir), attempts];
  recovery.resolve({});
  await p.recovered;
  assert.deepEqual(during, [false, 1, true, 1]);
  assert.ok(results.every(result => !result.available && result.reason === 'memory_db_recovering'));
  assert.equal((await query(child)).view?.runId, 'queued');
});

test('a blocked replacement and rollback leave both projects waiting for the backup and replay their writes once in order', async t => {
  const p = await project(t), child = subproject(p.scope), { dbPath, dir } = p.location;
  const entry = body => ({ body, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send' });
  const send = (scope, body) => p.operate('write', { entries: [entry(body)] }, scope);
  {
    using db = real.openMemoryDb(dbPath);
    write.createMemoryWriter(db, { spoolDir: null }).appendTimeline(entry('saved'));
    await exportBackupJsonl(db);
  }
  fs.writeFileSync(dbPath, 'Damaged');
  const rename = fs.renameSync;
  const lock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === dbPath) throw Object.assign(new Error('Destination busy'), { code: 'EBUSY' });
    return rename(from, to);
  });
  await send(p.scope, 'first');
  await p.failed;
  lock.mock.restore();
  await send(child, 'second');
  const later = Date.now() + 60_001;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await send(p.scope, 'third')).spooled, true);
  await p.recovered;
  await p.operate('rules', {}, child);
  const rows = p.writable()[0].prepare("SELECT body FROM timeline WHERE kind='owner_ask' ORDER BY seq").all();
  assert.deepEqual([rows.map(row => row.body), pending(dir)], [['saved', 'first', 'second', 'third'], false]);
});

test('recovery waits for a CI write using the shared connection and closes it before rebuilding', async t => {
  const checks = Promise.withResolvers(), sha = 'a'.repeat(40);
  let closedAtRebuild;
  const p = await project(t, { async rebuildFromBackup() { closedAtRebuild = !writer.isOpen; return {}; } });
  const sync = p.operate('ci', { execFile: file => file === 'git' ? { stdout: sha } : checks.promise }, p.scope);
  const [writer] = p.writable(), child = subproject(p.scope);
  const query = () => p.operate('run-view', { runId: 'missing' }, child);
  await query();
  p.readers()[0].prepare = corruptPage;
  await query();
  const waiting = writer.isOpen && closedAtRebuild === undefined;
  checks.resolve({ stdout: JSON.stringify([{ databaseId: 1, headSha: sha, status: 'completed', conclusion: 'success' }]) });
  assert.deepEqual(await sync, { available: true, checksAdded: 1 });
  await p.recovered;
  assert.ok(waiting && closedAtRebuild);
});

test('direct reads list a settled empty queue once and still see a helper write made after', async t => {
  const p = await project(t);
  await p.operate('handoff', {}, p.scope);
  const folder = path.join(p.location.dir, 'pending-writes'), past = new Date(Date.now() - 60_000);
  fs.mkdirSync(folder, { recursive: true });
  fs.utimesSync(folder, past, past);
  p.listed.length = 0;
  for (let i = 0; i < 3; i++) await p.operate('run-view', { runId: 'missing' }, p.scope);
  assert.equal(p.listed.length, 1, 'unchanged folders are not listed again');
  p.helper('late');
  assert.equal((await p.operate('run-view', { runId: 'late' }, p.scope)).view?.runId, 'late');
  assert.equal(pending(p.location.dir), false);
});

test('the main side asks the memory thread to release a project only while one runs', async () => {
  const sent = [];
  const thread = Object.assign(new (require('node:events').EventEmitter)(), { ref() {}, unref() {}, terminate() {},
    postMessage(message) { sent.push(message.op); queueMicrotask(() => thread.emit('message', { id: message.id, result: 1 })); } });
  const memory = createMainMemory({ userData: os.tmpdir(), startWorker: () => thread });
  const local = { id: 'fixture', kind: 'local', path: os.tmpdir() };
  assert.equal(await memory.releaseProject(local), 0, 'no thread yet, nothing to release');
  await memory.openProjectMemory(local, 'run-view', { runId: 'x' });
  assert.equal(await memory.releaseProject(local), 1);
  assert.deepEqual(sent, ['run-view', 'release']);
});
