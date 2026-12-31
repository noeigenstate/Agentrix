require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { timeoutScale, waitFor } = require('../scripts/wait.mjs');
const { translate } = require('../electron/i18n.cjs');
const { createMainMemory, createMemoryOperations, registerMemoryIpc } = require('../electron/features/memory/ipc.cjs');
const { drainSpool, openMemoryDb, resolveDbPath, spoolWrite } = require('../electron/features/memory/db.cjs');
const { applySpoolOperation, createMemoryWriter } = require('../electron/features/memory/write.cjs');

const memoryModule = require.resolve('../electron/features/memory/ipc.cjs');

const reply = id => ({ id, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude',
  provider_session_id: 'fixture-session', provenance: 'transcript_backfill', body: 'A saved reply' });
// A project whose writes all committed has never created its queue folder.
const backlog = dir => (fs.existsSync(path.join(dir, 'pending-writes')) ? fs.readdirSync(path.join(dir, 'pending-writes')) : [])
  .filter(name => name.endsWith('.json'));

async function withDatabaseLock(dbPath, sql, body) {
  const script = `const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec(process.argv[2]);
    process.send('locked');
    process.once('message', () => { db.exec('ROLLBACK'); db.close(); process.disconnect(); });`;
  const child = spawn(process.execPath, ['-e', script, dbPath, sql], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const locked = once(child, 'message', { signal: AbortSignal.timeout(2500 * timeoutScale) });
  const release = async () => {
    if (child.connected) child.send('release');
    assert.deepEqual(await exited, [0, null]);
  };
  try {
    const [message] = await locked;
    assert.equal(message, 'locked');
    await body(release);
  } finally { await release(); }
}

async function whileLocked(promise) {
  const signal = AbortSignal.timeout(2000 * timeoutScale);
  return Promise.race([promise, once(signal, 'abort').then(() => assert.fail('The write waited for the other process to release SQLite'))]);
}

async function withMemory(body, workerFixture) {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-memory-ipc-'));
  const warnings = [], workers = new Map(), handles = [];
  const userData = path.join(dir, 'app');
  const open = () => {
    const handle = createMainMemory({ userData, report: warning => warnings.push(warning), startWorker: () => {
      const thread = workerFixture?.start(userData) ?? new Worker(memoryModule, { workerData: { memoryHost: true, userData } });
      workers.set(thread, new Promise(resolve => thread.once('exit', () => { workers.delete(thread); resolve(); })));
      return thread;
    } });
    handles.push(handle);
    return handle;
  };
  const memory = open();
  try {
    initMemoryTestGit(dir);
    await body(memory, { kind: 'local', path: dir }, warnings, open);
  }
  finally {
    await Promise.all(handles.map(handle => handle.flush()));
    for (const [thread, exited] of workers) { thread.ref(); await exited; }
    assert.equal(path.dirname(path.resolve(dir)), base);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withWorkerClock(setup) {
  const events = [];
  let worker, ticking;
  return {
    events,
    start(userData) {
      worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const publish = fixture => parentPort.postMessage({ fixture });
        let now = Date.now(), sweep;
        Date.now = () => now;
        const interval = global.setInterval;
        global.setInterval = (fn, ms, ...args) => {
          if (ms !== 1000) return interval(fn, ms, ...args);
          sweep = fn;
          return { unref() {} };
        };
        parentPort.on('message', ({ fixtureTick }) => {
          if (fixtureTick === undefined) return;
          now += fixtureTick;
          sweep();
          publish('tick');
        });
        (${setup.toString()})(require, publish, workerData.module);
        require(workerData.module);
      `, { eval: true, workerData: { memoryHost: true, userData, module: memoryModule } });
      worker.on('message', ({ fixture }) => {
        if (fixture === 'tick') ticking.resolve();
        else if (fixture) events.push(fixture);
      });
      return worker;
    },
    async advance(ms) {
      ticking = Promise.withResolvers();
      worker.ref();
      try {
        worker.postMessage({ fixtureTick: ms });
        await ticking.promise;
      } finally { worker.unref(); }
    },
    // Waits for the event itself: how long the worker's disk takes says nothing about the order of events.
    async reached(event, count) {
      worker.ref();
      try { while (events.filter(value => value === event).length < count) await once(worker, 'message'); }
      finally { worker.unref(); }
    },
  };
}

test('the memory worker writes facts with timeline entries and reads the promised shapes', async () => {
  await withMemory(async (memory, project) => {
    const fact = { type: 'stop', id: 'run', messageId: 'message', at: 2, reason: 'completed' };
    const entry = { id: 'owner-message', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Owner entry' };
    const written = await memory.openProjectMemory(project, 'write',
      { entries: [entry], facts: [fact, { ...fact, at: 'invalid' }, () => null] });
    assert.deepEqual(written, { available: true, dropped: 2 });
    memory.record(project, project.path, { facts: [{ type: 'withdrawn', id: 'run', messageId: 'message', at: 3 }] });
    const result = await memory.openProjectMemory(project, 'run-facts', { runId: 'run' });
    assert.deepEqual(result, { available: true, facts: [fact, { type: 'withdrawn', id: 'run', messageId: 'message', at: 3 }] });
    const input = { type: 'dispatch-input', id: 'resumed', sessionId: 'worker', entryId: 'u:prompt', inputId: null, origin: 'planner', ownerMessageIds: [], at: 4 };
    const stop = { type: 'stop', id: 'resumed', messageId: 'resumed-stop', at: 5 };
    await memory.openProjectMemory(project, 'write', { facts: [input, stop] });
    assert.deepEqual(await memory.openProjectMemory(project, 'run-facts', { sessionId: 'worker', messageIds: ['message'], types: ['stop', 'withdrawn'] }),
      { available: true, facts: [...result.facts, stop] });
    assert.deepEqual(await memory.openProjectMemory(project, 'worker-sessions', { agent: 'claude' }), { available: true, sessions: [] });
    assert.match((await memory.openProjectMemory(project, 'handoff', {})).markdown, /Owner entry/);
  });
});

test('a control uses SQLite when queuing fails and reports only a failure of both writes', async t => {
  await withMemory(async (memory, project, warnings) => {
    // The first write also starts the memory thread and makes the database: on a slow disk that alone can outlast the write's limit.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    fs.writeFileSync(path.join(dir, 'pending-writes'), 'Queue unavailable');
    const fact = { type: 'stop', id: 'run', messageId: 'message', at: 2, origin: 'owner', reason: 'owner_requested' };
    assert.equal(await memory.recordControlFact(project, project.path, fact), true);
    assert.deepEqual(await memory.openProjectMemory(project, 'run-facts', { runId: 'run' }), { available: true, facts: [fact] });
    assert.deepEqual(warnings, []);
    const db = openMemoryDb(dbPath);
    try { db.exec("CREATE TRIGGER reject_facts BEFORE INSERT ON run_facts BEGIN SELECT raise(ABORT,'fixture failure'); END"); }
    finally { db.close(); }
    assert.equal(await memory.recordControlFact(project, project.path, { ...fact, messageId: 'failed' }), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /写入失败/);
    t.mock.timers.reset();
  });
});

test('a desktop stop for an SSH scope is stored there before any receipt and replay has one stop', async () => {
  await withMemory(async (memory, project) => {
    const remote = { kind: 'ssh', path: '/remote/workspace', ssh: { host: 'fixture.invalid' } };
    const fact = { type: 'stop', id: 'remote-run', messageId: 'message', at: 2, origin: 'owner', reason: 'owner_requested' };
    const query = { runId: fact.id };
    assert.equal(await memory.recordControlFact(remote, remote.path, fact), true);
    assert.deepEqual(await memory.openProjectMemory(remote, 'run-facts', query), { available: true, facts: [fact] });
    assert.deepEqual(await memory.openProjectMemory(project, 'run-facts', query), { available: true, facts: [] });
    const receipt = { type: 'control-receipt', id: fact.id, messageId: fact.messageId, status: 'delivered', at: 3 };
    await memory.openProjectMemory(remote, 'write', { facts: [fact, receipt, receipt] });
    assert.deepEqual(await memory.openProjectMemory(remote, 'run-facts', query), { available: true, facts: [fact, receipt] });
  });
});

test('unavailable project reads have empty fact and session lists', async () => {
  const memory = createMainMemory({});
  assert.deepEqual(await memory.openProjectMemory(null, 'run-facts', { runId: 'run' }), { available: false, facts: [] });
  assert.deepEqual(await memory.openProjectMemory(null, 'worker-sessions', { agent: 'claude' }), { available: false, sessions: [] });
});

test('reopening the same project notices new and reappearing team records without an archive change', async () => {
  await withMemory(async (memory, project, _warnings, open) => {
    const teamDir = path.join(project.path, '.git', 'agentrix');
    await memory.openProjectMemory(project, 'handoff', {});
    const journal = path.join(teamDir, 'journal.jsonl');
    const write = async (reader, id) => {
      const fact = { type: 'withdrawn', id, messageId: 'msg' };
      fs.writeFileSync(journal, JSON.stringify(fact) + '\n' + JSON.stringify({ type: 'end', id, agent: 'claude', session: id + '-session' }) + '\n');
      assert.deepEqual(await reader.openProjectMemory(project, 'run-facts', { runId: id }), { available: true, facts: [fact] });
    };
    await write(memory, 'role-one');
    await memory.flush();
    assert.equal(fs.existsSync(journal), false);
    const reopened = open();
    try {
      await write(reopened, 'role-two');
      assert.deepEqual((await reopened.openProjectMemory(project, 'worker-sessions', { agent: 'claude' })).sessions, ['role-one-session', 'role-two-session']);
    } finally { await reopened.flush(); }
    assert.equal(fs.existsSync(journal), false);
  });
});

test('desktop startup imports a finished detached receipt even if its archive and legacy logs are unchanged', async () => {
  await withMemory(async (memory, project, _warnings, open) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    fs.mkdirSync(path.join(dir, 'detached'));
    const receiptFile = path.join(dir, 'detached', 'detached-run.json');
    const receipt = { id: 'detached-run', argv: [], createdAt: 10, startedAt: 10, started: { type: 'dispatch.started', id: 'detached-run', at: 10 } };
    fs.writeFileSync(receiptFile, JSON.stringify(receipt));
    await memory.openProjectMemory(project, 'handoff', {});
    await memory.flush(4000);
    {
      using db = openMemoryDb(dbPath, { readOnly: true });
      assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'running');
    }
    fs.writeFileSync(receiptFile + '.tmp', JSON.stringify({ ...receipt, endedAt: 30, endReason: 'exit' }));
    fs.renameSync(receiptFile + '.tmp', receiptFile);
    const reopened = open();
    try { await reopened.openProjectMemory(project, 'handoff', {}); }
    finally { await reopened.flush(4000); }
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'handed_back');
    assert.equal(db.prepare('SELECT ended_at FROM runs').get().ended_at, 30);
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_events WHERE to_status='handed_back'").get().n, 1);
  });
});

// A project with one receipt another program holds. Each `start` is a new start of the app over the same database.
function lockedReceipt(t, journal = []) {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-locked-receipt-'));
  initMemoryTestGit(cwd);
  const { dir, dbPath } = resolveDbPath(cwd, { create: true }), scope = { cwd, folder: cwd, remote: false };
  const modules = ['db', 'write', 'query', 'backup', 'import-legacy', 'legacy-files', 'legacy-cleanup'].map(name => require(`../electron/features/memory/${name}.cjs`));
  const held = [], openHeld = (...args) => { held.push(openMemoryDb(...args)); return held.at(-1); };
  const imports = [], dirty = [], state = { locked: true, reads: 0 }, all = Object.assign({}, ...modules);
  const deps = { ...all, storage: { ...modules[0], openMemoryDb: openHeld },
    importLegacyProject: (db, sources) => { imports.push(sources.archiveFile ? 'all' : sources.detachedFiles.map(file => file.name)); return all.importLegacyProject(db, sources); },
    createBackupScheduler: options => {
      const backups = all.createBackupScheduler(options);
      return { ...backups, markDirty: id => { dirty.push(id); return backups.markDirty(id); } };
    } };
  let operate;
  const stop = async () => { await operate?.('flush', 4000); for (const db of held.splice(0)) if (db.isOpen) db.close(); };
  t.after(async () => { await stop(); await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); });
  fs.mkdirSync(path.join(dir, 'detached'));
  const receipt = { id: 'locked-run', argv: ['--seat', 'fixture-seat', '--title', 'Receipt title', '--role', 'test', '--cwd', cwd, '--allow', 'src/**', '--read-only'],
    createdAt: 10, startedAt: 10, endedAt: 40, endReason: 'error', exitCode: 0 };
  fs.writeFileSync(path.join(dir, 'detached', 'locked-run.json'), JSON.stringify(receipt));
  if (journal.length) fs.writeFileSync(path.join(dir, 'journal.jsonl'), journal.map(row => JSON.stringify(row) + '\n').join(''));
  const { readFile } = fs.promises;
  t.mock.method(fs.promises, 'readFile', (file, ...rest) => {
    if (!String(file).endsWith('locked-run.json')) return readFile.call(fs.promises, file, ...rest);
    state.reads++;
    return state.locked ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : readFile.call(fs.promises, file, ...rest);
  });
  return {
    cwd, dir, imports, dirty, state,
    async start() { await stop(); operate = createMemoryOperations(path.join(cwd, 'app'), deps, () => {}, { idleMs: 0 }); },
    opened: () => operate('handoff', {}, scope),
    async read() { await operate('run-facts', { runId: 'locked-run' }, scope); await operate('worker-sessions', { agent: 'claude' }, scope); },
    query(sql) { using db = openMemoryDb(dbPath, { readOnly: true }); return db.prepare(sql).all().map(row => ({ ...row })); },
  };
}

test('a locked detached receipt leaves the import done and is tried alone at the next start of the app, never on a read', async t => {
  const project = lockedReceipt(t), { imports, dirty, state } = project;
  await project.start();
  await project.opened();
  for (let i = 0; i < 2; i++) { await project.opened(); await project.read(); }
  assert.deepEqual([imports, state.reads, dirty.length], [['all'], 1, 1]);
  assert.equal(project.query("SELECT 1 FROM meta WHERE key LIKE 'desktop.legacy:%'").length, 1);
  assert.deepEqual(project.query('SELECT id FROM runs'), []);
  const watermark = project.query("SELECT value,updated_at FROM meta WHERE key='legacy.watermark'");
  state.locked = false;
  await project.start();
  await project.read();
  assert.equal(state.reads, 1);
  for (let i = 0; i < 2; i++) { await project.opened(); await project.read(); }
  await project.start();
  await project.opened();
  assert.deepEqual([imports, state.reads, dirty.length], [['all', ['locked-run.json']], 2, 2]);
  assert.deepEqual(project.query('SELECT id,seat,ended_at FROM runs'), [{ id: 'locked-run', seat: 'fixture-seat', ended_at: 40 }]);
  assert.equal(project.query('SELECT id FROM task_events').length, 1);
  assert.deepEqual(project.query("SELECT value,updated_at FROM meta WHERE key='legacy.watermark'"), watermark);
});

test('a detached receipt that never becomes readable is given up after five more starts', async t => {
  const project = lockedReceipt(t);
  for (let i = 0; i < 8; i++) { await project.start(); await project.opened(); await project.opened(); }
  assert.deepEqual([project.imports.length, project.state.reads, project.dirty.length], [6, 6, 1]);
});

test('a receipt read after its journal line fills what the run did not know and changes nothing else', async t => {
  const project = lockedReceipt(t, [{ type: 'end', id: 'locked-run', time: 30, reason: 'exit', session: null, model: 'journal-model' }]);
  const run = () => project.query('SELECT * FROM runs')[0], task = () => project.query('SELECT * FROM tasks')[0];
  await project.start();
  await project.opened();
  const before = { run: run(), task: task() };
  assert.deepEqual([before.run.seat, before.run.cwd, before.run.exit_code, before.task.title], ['unknown', null, null, 'unknown']);
  project.state.locked = false;
  await project.start();
  await project.opened();
  const known = { seat: 'fixture-seat', role_type: 'test', allow_globs_json: '["src/**"]', read_only: 1 };
  assert.deepEqual(run(), { ...before.run, ...known, cwd: project.cwd, exit_code: 0, started_at: 10 });
  assert.deepEqual(task(), { ...before.task, ...known, title: 'Receipt title', created_at: 10 });
  assert.equal(project.query('SELECT id FROM task_events').length, 1);
});

test('replayed transcript replies with different turn IDs are saved once at the same occurrence time', async () => {
  await withMemory(async (memory, project, _warnings, open) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    const first = { ...reply('terminal:claude:fixture-session:before:reply'), turn_id: 'before', occurred_at: 10, metadata: { terminalId: 'old-terminal' } };
    await memory.openProjectMemory(project, 'write', { entries: [first] });
    await memory.flush();
    const reopened = open();
    const second = { ...first, id: 'terminal:claude:fixture-session:reopened:reply', turn_id: 'reopened', metadata: { terminalId: 'new-terminal' } };
    const owner = { ...second, id: 'owner-ask', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', occurred_at: 5, body: 'Use my earlier reply' };
    try {
      await reopened.openProjectMemory(project, 'write', { entries: [owner, second, { ...second, id: 'later', turn_id: 'next', occurred_at: 20 }] });
      await reopened.openProjectMemory(project, 'write', { entries: [second] });
      const handoff = await reopened.openProjectMemory(project, 'lead-handoff', {
        terminalId: 'new-terminal', agent: 'claude', providerSessionId: 'fixture-session', replyId: second.id,
      });
      assert.equal(handoff.replySaved, true);
      assert.deepEqual(handoff.rounds.map(round => round.replies), [[first.body]]);
    } finally { await reopened.flush(); }
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.deepEqual(db.prepare("SELECT id,turn_id FROM timeline WHERE kind='orchestrator_reply' ORDER BY seq").all().map(row => Object.values(row)),
      [[first.id, first.turn_id], ['later', 'next']]);
    assert.equal(db.prepare('SELECT timeline_id FROM timeline_aliases WHERE id=?').get(second.id).timeline_id, first.id);
  });
});

test('a busy project silently queues the terminal reply and retries after the lock clears without another request', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    await memory.openProjectMemory(project, 'handoff', {});
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
      memory.record(project, project.path, { entries: [reply('recorded-while-busy')] });
      const result = await whileLocked(memory.openProjectMemory(project, 'write', { entries: [reply('queued-with-receipt')] }));
      assert.equal(result.spooled, true);
      assert.deepEqual(warnings, []);
      assert.equal(backlog(dir).length, 2);
      await release();
      await waitFor(() => backlog(dir).length === 0, 'the durable queue drains without another IPC request', 4000);
    });
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.deepEqual(db.prepare('SELECT id FROM timeline ORDER BY seq').all().map(row => row.id), ['recorded-while-busy', 'queued-with-receipt']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 2);
    assert.deepEqual(warnings, []);
  });
});

test('a short SQLite lock stops queued replay until the next pass can resume in FIFO order', async t => {
  await withMemory(async (_memory, project) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    using db = openMemoryDb(dbPath, { drain: false, waitForLock: false });
    using locker = openMemoryDb(dbPath, { drain: false });
    const deferred = createMemoryWriter(null, { spoolDir: dir });
    const ids = ['before-lock', 'blocked-by-lock', 'after-lock'];
    for (const id of ids) assert.equal(deferred.appendTimeline(reply(id)).spooled, true);
    const exec = db.exec.bind(db);
    let transactions = 0;
    t.mock.method(db, 'exec', sql => {
      if (sql !== 'BEGIN IMMEDIATE' || ++transactions !== 2) return exec(sql);
      locker.exec('BEGIN IMMEDIATE');
      try { return exec(sql); }
      finally { locker.exec('ROLLBACK'); }
    });
    const apply = applySpoolOperation.bind(null, db);
    const saved = () => db.prepare('SELECT id FROM timeline ORDER BY seq').all().map(row => row.id);

    assert.deepEqual(drainSpool(db, dir, apply), { applied: 1, failed: 2 });
    assert.deepEqual(saved(), ids.slice(0, 1));
    assert.equal(backlog(dir).length, 2);
    assert.deepEqual(drainSpool(db, dir, apply), { applied: 2, failed: 0 });
    assert.deepEqual(saved(), ids);
    assert.equal(backlog(dir).length, 0);
  });
});

test('owner acceptance that starts under a subprocess lock waits for it and commits the note and status together', async () => {
  const clock = withWorkerClock((load, publish, filename) => {
    const storage = load(filename.replace(/ipc\.cjs$/, 'db.cjs')), waitForWrite = storage.waitForMemoryWrite;
    storage.waitForMemoryWrite = (db, action) => {
      // The shared connection does not wait for locks, so this probe tells at once whether another process holds the write lock.
      try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); } catch { publish('blocked'); }
      return waitForWrite(db, action);
    };
  });
  await withMemory(async (memory, project, warnings) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null });
    const { task_id: taskId, run_id: runId } = writer.createRun({ title: 'Review this task', description: 'Acceptance fixture', started_at: 10 });
    writer.finalizeRun({ run_id: runId, reason: 'exit', ended_at: 20 });
    await memory.openProjectMemory(project, 'handoff', {});
    const handlers = new Map();
    registerMemoryIpc({ handle: (key, handler) => handlers.set(key, handler), findProject: () => project, openProjectMemory: memory.openProjectMemory });
    const note = 'Owner verified the changes';
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
      const accepted = handlers.get('memory:task-accept')('test-project', { taskId, outcome: 'passed', note });
      const started = waitFor(() => clock.events.includes('blocked'), 'the acceptance starts while the other process holds the write lock', 4000);
      const [result] = await Promise.all([accepted, started.finally(release)]);
      assert.deepEqual(result, { available: true, taskId, status: 'accepted' });
    });
    assert.deepEqual(Object.values(db.prepare('SELECT status,realized_state FROM tasks WHERE id=?').get(taskId)), ['accepted', 'accepted']);
    const proof = db.prepare(`SELECT t.body, e.from_status, e.to_status FROM timeline t JOIN task_events e ON e.evidence_ref=t.id
      WHERE t.task_id=? AND t.kind='owner_acceptance' AND e.evidence_kind='owner_grade'`).all(taskId);
    assert.deepEqual(proof.map(row => Object.values(row)), [[note, 'handed_back', 'accepted']]);
    assert.deepEqual(warnings, []);
  }, clock);
});

test('the owner locks, unlocks, invalidates and replaces team memory and saves and revokes rules over IPC, each with a proof of that one call made in the main process', async () => {
  await withMemory(async (memory, project) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null }), lead = { kind: 'orchestrator', agent: 'claude', model: 'opus' };
    const contract = terms => ({ kind: 'contract', key: 'api-shape', title: 'Cache API', subject: 'get(key)', provider_paths: ['src/api/**'], terms });
    const first = writer.proposeEntry(lead, contract(['Returns null on a miss'])).entry_id, second = writer.proposeEntry(lead, contract(['Never throws'])).entry_id;
    await memory.openProjectMemory(project, 'handoff', {});
    const handlers = new Map(), sent = [];
    registerMemoryIpc({ handle: (key, handler) => handlers.set(key, handler), findProject: () => project, openProjectMemory: memory.openProjectMemory,
      broadcast: () => sent.push('changed') });
    const call = (name, input) => handlers.get('memory:' + name)('test-project', input);
    const state = id => db.prepare('SELECT state FROM team_entries WHERE id=?').get(id).state;
    const event = (id, kind) => db.prepare('SELECT actor_kind,evidence_ref,note FROM team_entry_events WHERE entry_id=? AND evidence_kind=?').get(id, kind);
    const proof = action => new RegExp('^ipc:memory:' + action + ':[0-9a-f-]{36}$');

    assert.deepEqual(await call('entry-lock', { entryId: first }), { available: false, reason: 'entry_not_verified' });
    await call('entry-confirm', { entryId: first });
    // The window names the entry; a proof it sends is not read, and the one stored names this call.
    const locked = await call('entry-lock', { entryId: first, evidence: 'ipc:memory:entry-lock:forged', proof: { kind: 'owner' } });
    assert.deepEqual([locked.available, locked.state, event(first, 'owner_lock').actor_kind], [true, 'locked', 'owner']);
    assert.match(event(first, 'owner_lock').evidence_ref, proof('entry-lock'));
    assert.deepEqual(await call('entry-invalidate', { entryId: first, reason: 'Wrong' }), { available: false, reason: 'entry_locked' });
    // Confirming a newer version of a locked entry changes nothing until the owner says it replaces the locked one.
    assert.deepEqual(await call('entry-confirm', { entryId: second }),
      { available: false, reason: 'entry_locked', locked: { entry_id: first, key: 'api-shape', version: 1, title: 'Cache API' } });
    assert.deepEqual([state(first), state(second)], ['locked', 'draft']);
    const replaced = await call('entry-confirm', { entryId: second, replaceLocked: true });
    assert.deepEqual([replaced.available, replaced.state, state(first)], [true, 'locked', 'superseded']);
    assert.match(event(first, 'owner_replace').evidence_ref, proof('entry-confirm'));
    assert.deepEqual([event(first, 'owner_replace').note, event(second, 'owner_lock').evidence_ref], ['replaced by ' + second, event(first, 'owner_replace').evidence_ref]);

    assert.equal((await call('entry-unlock', { entryId: second })).state, 'verified');
    assert.match(event(second, 'owner_unlock').evidence_ref, proof('entry-unlock'));
    assert.deepEqual(await call('entry-unlock', { entryId: second }), { available: false, reason: 'entry_not_locked' });
    for (const reason of [undefined, ' ']) await assert.rejects(call('entry-invalidate', { entryId: second, reason }), /无效的团队记忆请求/);
    assert.equal((await call('entry-invalidate', { entryId: second, reason: 'The API was removed' })).state, 'invalidated');
    assert.deepEqual([event(second, 'owner_invalidate').note, event(second, 'owner_invalidate').actor_kind], ['The API was removed', 'owner']);
    assert.match(event(second, 'owner_invalidate').evidence_ref, proof('entry-invalidate'));
    assert.deepEqual(await call('entry-invalidate', { entryId: second, reason: 'Again' }), { available: false, reason: 'entry_invalidated' });
    assert.deepEqual(await call('entry-lock', { entryId: 'no-such-entry' }), { available: false, reason: 'unknown_record' });
    // A dropped entry comes back with the same kind of proof, once; what was replaced meanwhile does not.
    assert.equal((await call('entry-restore', { entryId: second })).state, 'verified');
    assert.match(event(second, 'owner_restore').evidence_ref, proof('entry-restore'));
    assert.deepEqual(await call('entry-restore', { entryId: second }), { available: false, reason: 'entry_not_invalidated' });
    await call('entry-invalidate', { entryId: second, reason: 'The API was removed' });
    // The owner's list keeps what no model reads any more, with why.
    const listed = await handlers.get('memory:entries')('test-project');
    assert.deepEqual(listed.entries.map(entry => [entry.id, entry.state, entry.flags, entry.events.at(-1).note]),
      [[second, 'invalidated', [], 'The API was removed'], [first, 'superseded', [], 'replaced by ' + second]]);

    const saved = await call('rule-save', { title: 'No force push', body: 'Never force-push to main.', scopePaths: [] });
    assert.deepEqual([saved.available, saved.version], [true, 1]);
    const next = await call('rule-save', { ruleId: saved.ruleId, title: 'No force push', body: 'Never force-push to main or beta.', scopePaths: ['src/**'] });
    assert.deepEqual([next.available, next.version, next.ruleId === saved.ruleId], [true, 2, false]);
    assert.deepEqual(await call('rule-save', { ruleId: saved.ruleId, title: 'Late', body: 'An edit of the old version' }), { available: false, reason: 'stale_rule' });
    const rules = async () => (await handlers.get('memory:rules')('test-project')).rules.map(rule =>
      [rule.id, rule.key, rule.version, rule.status, rule.scope, rule.scopePaths, rule.body]);
    assert.deepEqual(await rules(), [[next.ruleId, saved.ruleId, 2, 'active', 'module', ['src/**'], 'Never force-push to main or beta.'],
      [saved.ruleId, saved.ruleId, 1, 'superseded', 'project', [], 'Never force-push to main.']]);
    assert.deepEqual(await call('rule-revoke', { ruleId: next.ruleId, reason: 'Branch protection holds it now' }), { available: true, ruleId: next.ruleId });
    assert.deepEqual((await rules()).map(rule => rule.slice(2, 4)), [[3, 'revoked'], [2, 'superseded'], [1, 'superseded']]);
    const versions = (await handlers.get('memory:rules')('test-project')).rules, [rule] = versions;
    assert.deepEqual(Object.keys(rule), ['id', 'key', 'version', 'status', 'scope', 'scopePaths', 'title', 'body', 'createdAt', 'confirmedAt', 'reason']);
    assert.deepEqual(versions.map(item => item.reason), ['Branch protection holds it now', null, null], 'the revoked version alone says why');
    assert.deepEqual(db.prepare('SELECT confirm_evidence AS proof FROM rules ORDER BY version').all().map(row => row.proof.split(':').slice(0, 3).join(':')),
      ['ipc:memory:rule-create', 'ipc:memory:rule-confirm', 'ipc:memory:rule-revoke']);
    assert.doesNotMatch((await memory.openProjectMemory(project, 'handoff', {})).markdown ?? '', /Never force-push/);
    for (const input of [{ body: 'No title' }, { title: 'No body' }, { title: 'T', body: 'B', scopePaths: 'src/**' }]) {
      await assert.rejects(call('rule-save', input), /无效的团队记忆请求/);
    }
    await assert.rejects(call('rule-revoke', { ruleId: next.ruleId }), /无效的团队记忆请求/);
    assert.equal(sent.length, 10);

    const remote = new Map();
    registerMemoryIpc({ handle: (key, handler) => remote.set(key, handler), findProject: () => ({ kind: 'ssh' }),
      openProjectMemory: () => assert.fail('an SSH project opened desktop team memory') });
    for (const name of ['entry-lock', 'entry-unlock', 'entry-invalidate', 'entry-restore', 'rule-save', 'rule-revoke']) {
      const input = { entryId: first, ruleId: saved.ruleId, reason: 'Why', title: 'T', body: 'B' };
      assert.deepEqual(await remote.get('memory:' + name)('test-project', input), { available: false, reason: 'ssh_memory_on_desktop' }, name);
    }
    assert.deepEqual(remote.get('memory:rules')('test-project'), { available: false, reason: 'ssh_memory_on_desktop', rules: [] });
  });
});

test('an acceptance refused during a running task does not leave an unused grade note', async () => {
  await withMemory(async (memory, project) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null });
    const { task_id: taskId, run_id: runId } = writer.createRun({ title: 'Still working', description: 'No handback yet' });
    writer.confirmRun(runId, {});
    await assert.rejects(memory.openProjectMemory(project, 'accept', { taskId, outcome: 'passed', note: 'Too early' }), { code: 'memory.owner_acceptance_required' });
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE kind='owner_acceptance'").get().n, 0);
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status, 'running');
  });
});

test('the owner lists team memory and confirms a draft over IPC with a proof made in the main process, and an SSH project answers unavailable', async () => {
  await withMemory(async (memory, project) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null }), { task_id: taskId } = writer.planTask({ title: 'Choose the cache store', description: 'Fixture' });
    const draft = writer.proposeEntry({ kind: 'orchestrator', agent: 'claude', model: 'opus' },
      { kind: 'decision', title: 'SQLite holds the cache', statement: 'One local file', reason: 'No server to run', task_id: taskId });
    const loose = writer.proposeEntry({ kind: 'orchestrator', agent: 'claude', model: 'opus' },
      { kind: 'decision', title: 'No cache server', statement: 'Nothing to deploy', reason: 'One machine' }).entry_id;
    await memory.openProjectMemory(project, 'handoff', {});
    const handlers = new Map(), broadcasts = [];
    registerMemoryIpc({ handle: (key, handler) => handlers.set(key, handler), findProject: () => project, openProjectMemory: memory.openProjectMemory,
      broadcast: () => broadcasts.push('changed') });
    // What the lead has still to settle is only counted: it takes no place of an entry the team uses.
    const unsettled = await handlers.get('memory:entries')('test-project');
    assert.deepEqual([unsettled.entries, unsettled.drafts, unsettled.has_more], [[], 2, false]);
    // The window names the entry and nothing else: a proof it sends is not read.
    const forged = { entryId: draft.entry_id, proof: { kind: 'role' }, evidence: 'ipc:memory:entry-confirm:forged' };
    const confirmed = await handlers.get('memory:entry-confirm')('test-project', forged);
    assert.deepEqual([confirmed.available, confirmed.state, confirmed.layer], [true, 'verified', 'team']);
    const event = db.prepare("SELECT actor_kind,evidence_kind,evidence_ref FROM team_entry_events WHERE to_state='verified'").get();
    assert.deepEqual([event.actor_kind, event.evidence_kind], ['owner', 'owner_confirm']);
    assert.match(event.evidence_ref, /^ipc:memory:entry-confirm:[0-9a-f-]{36}$/);
    assert.deepEqual(broadcasts, ['changed']);
    await handlers.get('memory:entry-confirm')('test-project', { entryId: loose });
    const listed = await handlers.get('memory:entries')('test-project');
    const byId = id => listed.entries.find(entry => entry.id === id), shown = byId(draft.entry_id), free = byId(loose);
    assert.deepEqual([listed.available, listed.viewer, listed.entries.length, listed.drafts, shown.state, shown.author.model, shown.events.length],
      [true, 'lead', 2, 0, 'verified', 'opus', 2]);
    // An entry of a task names that task beside its id, for an owner to whom the id says nothing; one of no task names none.
    assert.deepEqual([shown.task_id, shown.task], [taskId, { id: taskId, title: 'Choose the cache store' }]);
    assert.deepEqual([free.task_id, 'task' in free], [null, false]);
    await assert.rejects(handlers.get('memory:entry-confirm')('test-project', { entryId: draft.entry_id }), { code: 'memory.entry_not_draft' });
    await assert.rejects(handlers.get('memory:entry-confirm')('test-project', {}), /无效的团队记忆请求/);
    assert.throws(() => handlers.get('memory:entries')('not a project id'), /无效的团队记忆请求/);
    const remote = new Map();
    registerMemoryIpc({ handle: (key, handler) => remote.set(key, handler), findProject: () => ({ kind: 'ssh' }),
      openProjectMemory: () => assert.fail('an SSH project opened desktop team memory') });
    assert.deepEqual(remote.get('memory:entries')('test-project'), { available: false, reason: 'ssh_memory_on_desktop', entries: [] });
    assert.deepEqual(await remote.get('memory:entry-confirm')('test-project', { entryId: draft.entry_id }), { available: false, reason: 'ssh_memory_on_desktop' });
  });
});

test('writes replay a queued run first and a control queued under lock retains its original run', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    await memory.openProjectMemory(project, 'handoff', {});
    const deferred = createMemoryWriter(null, { spoolDir: dir });
    const control = (id, run_id) => ({ id, kind: 'owner_stop', speaker_kind: 'owner', provenance: 'intervention_ipc', body: id, run_id });
    assert.equal(deferred.createRun({ run_id: 'queued-before-write', title: 'Queued', description: 'Ready to replay' }).spooled, true);
    assert.equal((await memory.openProjectMemory(project, 'write', { entries: [control('linked-now', 'queued-before-write')] })).available, true);
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
      assert.equal(deferred.createRun({ run_id: 'queued-under-lock', title: 'Locked', description: 'Must replay on release' }).spooled, true);
      const queued = await whileLocked(memory.openProjectMemory(project, 'write', { entries: [control('linked-later', 'queued-under-lock')] }));
      assert.equal(queued.spooled, true);
      const entry = backlog(dir).map(name => JSON.parse(fs.readFileSync(path.join(dir, 'pending-writes', name), 'utf8')))
        .find(item => item.op === 'appendTimeline');
      assert.equal(entry.payload.args[0].run_id, 'queued-under-lock');
      await release();
    });
    await memory.openProjectMemory(project, 'write', { entries: [control('untracked', 'run-without-a-record')] });
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.deepEqual(db.prepare("SELECT id,run_id FROM timeline WHERE kind='owner_stop' ORDER BY seq").all().map(row => Object.values(row)),
      [['linked-now', 'queued-before-write'], ['linked-later', 'queued-under-lock'], ['untracked', null]]);
    assert.deepEqual(warnings, []);
  });
});

test('queued timeline writes keep their content when a run is missing and replay clears the queue', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const deferred = createMemoryWriter(null, { spoolDir: dir });
    const runId = 'queued-run';
    assert.equal(deferred.createRun({ run_id: runId, title: 'Queued run', description: 'Available before the linked reply' }).spooled, true);
    assert.equal(deferred.appendTimeline({ ...reply('linked'), run_id: runId }).spooled, true);
    assert.equal(deferred.appendTimeline({ ...reply('missing-link'), run_id: 'missing-run' }).spooled, true);
    const acceptance = deferred.acceptTask({ taskId: 'missing-task', outcome: 'passed', note: 'Preserve this request' });
    assert.equal(acceptance.spooled, true);
    const original = fs.readFileSync(acceptance.file);
    assert.equal(deferred.appendTimeline(reply('after-missing')).spooled, true);

    await memory.openProjectMemory(project, 'handoff', {});
    using db = openMemoryDb(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT id, run_id, body FROM timeline ORDER BY seq').all().map(row => Object.values(row));
    assert.deepEqual(rows, [['linked', runId, reply('linked').body], ['after-missing', null, reply('after-missing').body],
      ['missing-link', null, reply('missing-link').body]]);
    assert.equal(backlog(dir).length, 0);
    const quarantine = path.join(dir, 'quarantined-writes');
    const [isolated, ...others] = fs.readdirSync(quarantine);
    assert.deepEqual(others, []);
    assert.deepEqual(fs.readFileSync(path.join(quarantine, isolated)), original);
    assert.equal(warnings.length, 1);
  });
});

test('a v5 upgrade blocked at startup keeps the queued reply across worker restart and saves it once', async () => {
  await withMemory(async (memory, project, warnings, open) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const old = openMemoryDb(dbPath);
    old.exec('DROP TABLE run_facts');
    old.close();
    const restarted = open();
    try {
      await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
        memory.record(project, project.path, { entries: [reply('queued-at-open')] });
        await whileLocked(memory.openProjectMemory(project, 'worker-sessions', { agent: 'claude' }));
        assert.equal(backlog(dir).length, 1);
        assert.deepEqual(warnings, []);
        await whileLocked(memory.flush());
        assert.equal(backlog(dir).length, 1);
        await whileLocked(restarted.openProjectMemory(project, 'handoff', {}));
        await release();
        await waitFor(() => backlog(dir).length === 0, 'the restarted worker replays the reply', 4000);
      });
      using db = openMemoryDb(dbPath, { readOnly: true });
      assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE id='queued-at-open'").get().n, 1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 1);
      assert.deepEqual(warnings, []);
    } finally { await restarted.flush(); }
  });
});

test('a reply already in the database gets one replay receipt and moves when the archive folder becomes available', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const payload = { at: 123, id: 'fixture-replay-receipt', args: [reply('already-present')] };
    const seed = openMemoryDb(dbPath);
    assert.equal(applySpoolOperation(seed, 'appendTimeline', payload).inserted, true);
    seed.close();
    const file = spoolWrite(dir, 'appendTimeline', payload, payload.id);
    const recovery = path.join(dir, 'recovery-writes');
    fs.writeFileSync(recovery, 'Temporarily unavailable');
    await memory.openProjectMemory(project, 'handoff', {});
    assert.equal(fs.existsSync(file), true);
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes WHERE id=?').get(payload.id).n, 1);
    fs.unlinkSync(recovery);
    await waitFor(() => !fs.existsSync(file), 'a committed queue file moves out of the pending directory', 4000);
    assert.equal(fs.readdirSync(recovery).length, 1);
    assert.deepEqual(db.prepare('SELECT recorded_at FROM timeline WHERE id=?').all(payload.args[0].id).map(row => row.recorded_at), [payload.at]);
    assert.deepEqual(warnings, []);
  });
});

// A role that ended while the database was busy queued its final record: the room's read of its handback writes the queue first, waiting for the
// lock another process holds, so the report has the role's words at once.
test('the room’s read of a handback writes the queued final record first, waiting for a lock another process holds', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    let runId;
    { using db = openMemoryDb(dbPath); ({ run_id: runId } = createMemoryWriter(db, { spoolDir: null }).createRun({ title: 'Fix it', description: 'Queued end', started_at: 10 })); }
    await memory.openProjectMemory(project, 'handoff', {});
    const queued = createMemoryWriter(null, { spoolDir: dir }).finalizeRun({ run_id: runId, reason: 'exit', ended_at: 20, answer_text: 'Fixed; the tests pass.' });
    assert.equal(fs.existsSync(queued.file), true);
    let read;
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
      const reading = memory.openProjectMemory(project, 'room-handback', { runId });
      let settled = false;
      void reading.finally(() => { settled = true; });
      // While the other process holds the lock the queue cannot be written, so the read keeps waiting.
      for (let n = 0; n < 30 && !settled; n++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(settled, false, 'the read waits for the lock');
      assert.equal(fs.existsSync(queued.file), true);
      await release();
      read = await reading;
    });
    assert.equal(read.run.answer_text, 'Fixed; the tests pass.');
    assert.equal(fs.existsSync(queued.file), false, 'the queue is written');
    assert.deepEqual(warnings, []);
  });
});

test('opening a locked project retries the v5 upgrade even before a reply needs to be saved', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    const old = openMemoryDb(dbPath);
    old.exec('DROP TABLE run_facts');
    old.close();
    using reader = openMemoryDb(dbPath, { readOnly: true });
    const hasFacts = () => reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='run_facts'").get();
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
      memory.record(project, project.path, { entries: [] });
      await whileLocked(memory.openProjectMemory(project, 'handoff', {}));
      assert.equal(hasFacts(), undefined);
      assert.deepEqual(warnings, []);
      await release();
      await waitFor(hasFacts, 'a blocked schema upgrade completes without another request', 4000);
    });
    assert.deepEqual(warnings, []);
  });
});

test('busy reopen attempts reuse the quick check of the same database', async () => {
  const clock = withWorkerClock((load, publish) => {
    const { DatabaseSync } = load('node:sqlite'), prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      if (/^PRAGMA (?:quick_check|integrity_check)/i.test(sql)) publish('checked');
      return prepare.call(this, sql);
    };
  });
  await withMemory(async (memory, project) => {
    const { dbPath } = resolveDbPath(project.path, { create: true });
    const seed = openMemoryDb(dbPath);
    seed.exec('DROP TABLE run_facts');
    seed.close();
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async release => {
      assert.equal((await memory.openProjectMemory(project, 'write', { entries: [] })).available, false);
      assert.deepEqual(clock.events, ['checked']);
      await clock.advance(1000);
      await clock.advance(1000);
      assert.deepEqual(clock.events, ['checked']);
      await release();
    });
    await clock.advance(1000);
    assert.equal((await memory.openProjectMemory(project, 'worker-sessions', { agent: 'claude' })).available, true);
    assert.deepEqual(clock.events, ['checked']);
  }, clock);
});

test('a rollback journal reader delays the switch to WAL and its queued reply is saved when the snapshot ends', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const seed = openMemoryDb(dbPath);
    seed.exec('PRAGMA journal_mode = DELETE');
    seed.close();
    await withDatabaseLock(dbPath, 'BEGIN; SELECT count(*) FROM timeline', async release => {
      await whileLocked(memory.openProjectMemory(project, 'handoff', {}));
      const result = await whileLocked(memory.openProjectMemory(project, 'write', { entries: [reply('snapshot-reply')] }));
      assert.equal(result.spooled, true);
      assert.equal(backlog(dir).length, 1);
      await release();
      await waitFor(() => backlog(dir).length === 0, 'the reply commits after the snapshot ends', 4000);
    });
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 1);
    assert.deepEqual(warnings, []);
  });
});

test('reopening a project whose legacy files were removed keeps both backups and the import stamp', async () => {
  await withMemory(async (memory, project, _warnings, open) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    fs.writeFileSync(path.join(dir, 'memory.legacy.md'), 'A legacy project note\n');
    const archiveDir = path.join(project.path, 'app', 'memory');
    const folder = process.platform === 'win32' ? project.path.toLowerCase() : project.path;
    const hash = createHash('sha1').update(folder).digest('hex').slice(0, 20);
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(path.join(archiveDir, hash + '.jsonl'), JSON.stringify({ key: 'history', at: 10, reply: 'A prior reply' }) + '\n');
    await memory.openProjectMemory(project, 'handoff', {});
    await memory.flush(4000);
    assert.equal(fs.existsSync(path.join(dir, 'memory.legacy.md')), false);
    const mtimes = ['memory-backup.jsonl', 'memory-backup.1.jsonl'].map(name => {
      const file = path.join(dir, 'backups', name);
      fs.utimesSync(file, 20, 20);
      return [file, fs.statSync(file).mtimeMs];
    });
    using db = openMemoryDb(dbPath, { readOnly: true });
    const watermark = db.prepare("SELECT value, updated_at FROM meta WHERE key='legacy.watermark'");
    const saved = watermark.get();
    const reopened = open();
    try { await reopened.openProjectMemory(project, 'handoff', {}); }
    finally { await reopened.flush(4000); }
    assert.deepEqual(watermark.get(), saved);
    for (const [file, mtime] of mtimes) assert.equal(fs.statSync(file).mtimeMs, mtime);
  });
});

test('a reply that can be neither committed nor queued gives a plain localized warning', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    using db = openMemoryDb(dbPath);
    db.exec("CREATE TRIGGER reject_timeline BEFORE INSERT ON timeline BEGIN SELECT raise(ABORT,'fixture failure'); END");
    fs.writeFileSync(path.join(dir, 'pending-writes'), 'Queue unavailable');
    memory.record(project, project.path, { entries: [reply('failed-write')] });
    await memory.openProjectMemory(project, 'worker-sessions', { agent: 'claude' });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /项目记录.*未能保存/);
    assert.match(translate('en', warnings[0]), /project records?.*could not be saved/i);
    assert.doesNotMatch(translate('en', warnings[0]), /disk space|permissions/i);
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 0);
  });
});

test('a live reply conflict keeps the first record, saves the rest of the batch, and never queues or warns', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const original = reply('conflicting-reply');
    await memory.openProjectMemory(project, 'write', { entries: [original] });
    const conflict = { ...original, body: 'A different reply' };
    memory.record(project, project.path, { entries: [conflict, reply('independent-reply')] });
    const single = await memory.openProjectMemory(project, 'write', { entries: [conflict] });
    assert.deepEqual(single, { available: true });
    await memory.openProjectMemory(project, 'handoff', {});
    using db = openMemoryDb(dbPath, { readOnly: true });
    const body = db.prepare('SELECT body FROM timeline WHERE id=?');
    assert.equal(body.get(original.id).body, original.body);
    assert.equal(body.get('independent-reply').body, original.body);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 2);
    assert.deepEqual(backlog(dir), []);
    assert.equal(fs.existsSync(path.join(dir, 'quarantined-writes')), false);
    assert.deepEqual(warnings, []);
  });
});

test('a legacy queued conflict is quarantined safely without warning the user', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const original = reply('legacy-conflicting-reply');
    await memory.openProjectMemory(project, 'write', { entries: [original] });
    const deferred = createMemoryWriter(null, { spoolDir: dir });
    const conflict = { ...original, body: 'A conflicting queued reply' };
    assert.equal(deferred.appendTimeline(conflict).spooled, true);
    assert.equal(deferred.appendTimeline(reply('legacy-independent-reply')).spooled, true);
    assert.equal(backlog(dir).length, 2);
    await memory.openProjectMemory(project, 'handoff', {});
    using db = openMemoryDb(dbPath, { readOnly: true });
    const body = db.prepare('SELECT body FROM timeline WHERE id=?');
    assert.equal(body.get(original.id).body, original.body);
    assert.equal(body.get('legacy-independent-reply').body, original.body);
    assert.deepEqual(backlog(dir), []);
    const quarantine = path.join(dir, 'quarantined-writes');
    const [file, ...others] = fs.readdirSync(quarantine);
    assert.deepEqual(others, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(quarantine, file), 'utf8')).payload.args, [conflict]);
    assert.deepEqual(warnings, []);
  });
});

test('Windows queue publication retries sharing errors and reports a full disk by cause', { skip: process.platform !== 'win32' }, async () => {
  const fixture = withWorkerClock((require, publish) => {
    const fs = require('node:fs'), path = require('node:path'), rename = fs.renameSync;
    let attempts = 0;
    fs.renameSync = (source, target) => {
      // A committed write publishes its recovery receipt; one that cannot commit is queued. Both rename a flushed temporary.
      if (['recovery-writes', 'pending-writes'].includes(path.basename(path.dirname(target))) && source.endsWith('.tmp')) {
        publish('queue-rename');
        if (++attempts < 3) throw Object.assign(new Error('Sharing violation'), { code: 'EPERM', syscall: 'rename' });
        if (attempts > 3) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC', syscall: 'rename' });
      }
      return rename(source, target);
    };
  });
  await withMemory(async (memory, project, warnings) => {
    const { dbPath, dir } = resolveDbPath(project.path, { create: true });
    await memory.openProjectMemory(project, 'handoff', {});
    memory.record(project, project.path, { entries: [reply('retry-sharing')] });
    await memory.openProjectMemory(project, 'worker-sessions', {});
    assert.deepEqual(warnings, []);
    assert.equal(fixture.events.filter(event => event === 'queue-rename').length, 3);
    memory.record(project, project.path, { entries: [reply('disk-full')] });
    await memory.openProjectMemory(project, 'worker-sessions', {});
    assert.equal(warnings.length, 1);
    assert.match(translate('en', warnings[0]), /disk space/i);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'pending-writes')), []);
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.deepEqual(db.prepare('SELECT id FROM timeline').all().map(row => row.id), ['retry-sharing']);
  }, fixture);
});

test('opening restores proved detached handbacks from pending and quarantine without reassigning tasks', async () => {
  await withMemory(async (memory, project, warnings, open) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const detached = path.join(dir, 'detached'), quarantine = path.join(dir, 'quarantined-writes');
    fs.mkdirSync(detached);
    fs.mkdirSync(quarantine);
    const runs = ['pending-role', 'quarantined-role', 'unproved-role'];
    for (const id of runs) {
      fs.writeFileSync(path.join(detached, id + '.json'), JSON.stringify({
        id, argv: ['--title', id], createdAt: 1, startedAt: 2, endedAt: 10, endReason: 'exit', exitCode: 0,
        started: { id, type: 'dispatch.started', at: 2, session: id + '-session' },
      }));
    }
    await memory.openProjectMemory(project, 'handoff', {});
    await memory.flush();
    const writer = createMemoryWriter(null, { spoolDir: dir });
    const handback = id => writer.finalizeRun({
      run_id: id, task_id: id + '-unrestored-task', provider_session_id: id + '-session',
      reason: 'exit', exit_code: id === 'unproved-role' ? 1 : 0, ended_at: 9, answer: 'Full handback',
      findings: ['Recovered finding'], checks: [{ command: 'node --test', status: 'pass' }],
    });
    handback(runs[0]);
    for (const id of runs.slice(1)) {
      const { file } = handback(id);
      fs.renameSync(file, path.join(quarantine, path.basename(file, '.json') + '-memory.conflicting_record-fixture.json'));
    }
    for (let pass = 0; pass < 2; pass++) {
      const reopened = open();
      try { await reopened.openProjectMemory(project, 'handoff', {}); }
      finally { await reopened.flush(); }
      using db = openMemoryDb(dbPath, { readOnly: true });
      const run = db.prepare('SELECT task_id, answer_text FROM runs WHERE id=?');
      for (const [index, id] of runs.entries()) {
        assert.deepEqual(Object.values(run.get(id)), ['legacy:jrn:' + id, index < 2 ? 'Full handback' : null]);
      }
      for (const table of ['checks', 'timeline', 'memory_writes']) {
        assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 2);
      }
      assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n, 3);
      assert.deepEqual(backlog(dir), []);
      assert.equal(fs.readdirSync(quarantine).length, 1);
      assert.deepEqual(warnings, []);
    }
  });
});

test('records received during shutdown are queued synchronously and replay without a warning', async () => {
  await withMemory(async (memory, project, warnings, open) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    await memory.openProjectMemory(project, 'handoff', {});
    await withDatabaseLock(dbPath, 'BEGIN IMMEDIATE', async () => {
      const closing = memory.flush();
      memory.record(project, project.path, { entries: [reply('late-reply')] });
      try {
        assert.equal(backlog(dir).length, 1);
        const saved = JSON.parse(fs.readFileSync(path.join(dir, 'pending-writes', backlog(dir)[0]), 'utf8'));
        assert.equal(saved.payload.args[0].id, 'late-reply');
      } finally { await closing; }
      assert.deepEqual(warnings, []);
    });
    const reopened = open();
    try { await reopened.openProjectMemory(project, 'handoff', {}); }
    finally { await reopened.flush(); }
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE id='late-reply'").get().n, 1);
    assert.deepEqual(warnings, []);
  });
});

test('invalid pending files are isolated and the replay warning names both directories in English', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const pendingDir = path.join(dir, 'pending-writes'), quarantine = path.join(dir, 'quarantined-writes');
    const payload = { at: 1, id: 'bad-operation', args: [] };
    const invalid = spoolWrite(dir, 'made-up-operation', payload, payload.id);
    const unreadable = path.join(pendingDir, 'broken.json'), text = '{"version":1,';
    fs.writeFileSync(unreadable, text);
    const encoding = spoolWrite(dir, 'appendTimeline', { ...payload, id: 'bad-encoding', args: [reply('bad-encoding')] }, 'bad-encoding');
    const original = fs.readFileSync(encoding), body = original.indexOf('A saved reply');
    assert.ok(body > 0);
    original[body] = 0xff;
    fs.writeFileSync(encoding, original);
    const waiting = createMemoryWriter(null, { spoolDir: dir }).finalizeRun({ run_id: 'missing-run', reason: 'exit' });
    await memory.openProjectMemory(project, 'write', { entries: [reply('valid-after-invalid')] });
    assert.ok([invalid, unreadable, encoding].every(file => !fs.existsSync(file)));
    assert.equal(fs.existsSync(waiting.file), true);
    const preserved = fs.readdirSync(quarantine).map(name => fs.readFileSync(path.join(quarantine, name)));
    assert.equal(preserved.length, 3);
    assert.ok(preserved.some(item => item.equals(original)));
    assert.ok(preserved.some(item => item.toString('utf8') === text));
    assert.ok(preserved.some(item => item.includes('made-up-operation')));
    await memory.openProjectMemory(project, 'handoff', {});
    assert.equal(warnings.length, 1);
    const localized = translate('en', warnings[0]);
    assert.match(localized, /queued project records/i);
    for (const folder of [pendingDir, quarantine]) assert.ok(localized.includes(folder));
    const writer = createMemoryWriter(null, { spoolDir: dir });
    writer.createRun({ run_id: 'missing-run', title: 'Late run', description: 'Unblocks the earlier finalization' });
    await memory.openProjectMemory(project, 'handoff', {});
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE id='valid-after-invalid'").get().n, 1);
    assert.equal(backlog(dir).length, 0);
  });
});

test('a failed database rebuild backs off before retrying and reports its outcome', async () => {
  const clock = withWorkerClock((load, publish, filename) => {
    const backup = load(filename.replace(/ipc\.cjs$/, 'backup.cjs')), rebuild = backup.rebuildFromBackup;
    backup.rebuildFromBackup = (...args) => {
      publish('rebuild');
      return rebuild(...args).finally(() => publish('settled'));
    };
  });
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const backups = path.join(dir, 'backups');
    fs.writeFileSync(backups, 'Backups directory unavailable');
    fs.writeFileSync(dbPath, 'Not SQLite');
    assert.equal((await memory.openProjectMemory(project, 'write', { entries: [reply('after-retry')] })).spooled, true);
    await clock.reached('settled', 1);
    await clock.advance(1000);
    await clock.advance(1000);
    assert.equal(clock.events.filter(event => event === 'rebuild').length, 1);
    const failed = translate('en', warnings[1]);
    assert.match(failed, /could not.*recover/i);
    assert.ok(failed.includes(backups));
    fs.unlinkSync(backups);
    await clock.advance(58_000);
    assert.equal(clock.events.filter(event => event === 'rebuild').length, 2, 'the second rebuild starts with the tick that ends the backoff');
    await clock.reached('settled', 2);
    await clock.advance(1000);
    assert.equal(backlog(dir).length, 0);
    assert.match(translate('en', warnings[2]), /database has been recovered/i);
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE id='after-retry'").get().n, 1);
  }, clock);
});

test('a database rebuild is not forgotten when the retry cannot open the file for a moment', async () => {
  const clock = withWorkerClock((load, publish, filename) => {
    const backup = load(filename.replace(/ipc\.cjs$/, 'backup.cjs')), rebuild = backup.rebuildFromBackup;
    const storage = load(filename.replace(/ipc\.cjs$/, 'db.cjs')), openDb = storage.openMemoryDb;
    let rebuilds = 0, refused = false;
    backup.rebuildFromBackup = (...args) => {
      publish('rebuild');
      return rebuild(...args).finally(() => { rebuilds++; publish('settled'); });
    };
    storage.openMemoryDb = (dbPath, options = {}) => {
      if (rebuilds !== 1 || refused || options.readOnly) return openDb(dbPath, options);
      refused = true;
      publish('refused');
      return { available: false, reason: 'memory_db_unavailable', error: Object.assign(new Error('Not now'), { code: 'EPERM' }), dbPath, close() {} };
    };
  });
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true }), backups = path.join(dir, 'backups');
    fs.writeFileSync(backups, 'Backups directory unavailable');
    fs.writeFileSync(dbPath, 'Not SQLite');
    // A read leaves nothing in the queue, so only the retry itself remembers the damage.
    assert.equal((await memory.openProjectMemory(project, 'run-view', { runId: 'any' })).available, false);
    await clock.reached('settled', 1);
    fs.unlinkSync(backups);
    await clock.advance(1000);
    await clock.advance(60_000);
    assert.deepEqual(clock.events, ['rebuild', 'settled', 'refused'], 'the file cannot be opened when the backoff ends');
    await clock.advance(1000);
    await clock.advance(1000);
    assert.equal(clock.events.filter(event => event === 'rebuild').length, 2, 'the next ticks open and rebuild it without a request');
    await clock.reached('settled', 2);
    await clock.advance(1000);
    assert.match(translate('en', warnings.at(-1)), /database has been recovered/i);
  }, clock);
});

test('direct reads leave a locked database alone and recover a damaged one once from its backup', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    const runId = 'backed-up';
    {
      using db = openMemoryDb(dbPath);
      createMemoryWriter(db, { spoolDir: null }).createRun({ run_id: runId, title: runId });
      await require('../electron/features/memory/backup.cjs').exportBackupJsonl(db, path.join(dir, 'backups'));
      db.exec('PRAGMA journal_mode = DELETE');
    }
    const read = op => memory.openProjectMemory(project, op, { runId, terminalId: 'pane', segmentId: 'segment' });
    await withDatabaseLock(dbPath, 'BEGIN EXCLUSIVE', async () => {
      assert.equal((await whileLocked(read('run-view'))).available, false);
      assert.deepEqual(warnings, []);
    });
    fs.writeFileSync(dbPath, Buffer.alloc(4096, 1));
    await Promise.all(['room-records', 'run-view', 'room-records'].map(read));
    assert.equal(warnings.filter(message => message.includes('已损坏')).length, 1);
    await waitFor(() => warnings.some(message => message.includes('已恢复')), 'the direct read recovers memory', 5000);
    assert.equal((await read('run-view')).view.runId, runId);
    assert.equal(warnings.length, 2);
  });
});

test('a damaged database gives localized detection and recovery notices and preserves the reply', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    fs.writeFileSync(dbPath, Buffer.alloc(4096, 1));
    const result = await memory.openProjectMemory(project, 'write', { entries: [reply('reply-after-damage')] });
    assert.equal(result.spooled, true);
    await waitFor(() => backlog(dir).length === 0, 'the rebuilt database accepts the pending reply', 5000);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /项目记录库已损坏/);
    assert.match(translate('en', warnings[0]), /database is damaged/i);
    assert.match(translate('en', warnings[1]), /database has been recovered/i);
    assert.ok(fs.readdirSync(path.join(dir, 'backups')).some(name => name.startsWith('corrupt-')));
    using db = openMemoryDb(dbPath, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE id='reply-after-damage'").get().n, 1);
  });
});

test('the idle check on the memory worker asks again while a run is open, stops once it ended, stores nothing derived and never delays a flush', async () => {
  const idleTicks = [];
  const flushTimers = [];
  const timers = {
    setTimeout(fn, delay) {
      const entry = { fn, delay, fired: false, cleared: false };
      flushTimers.push(entry);
      return entry;
    },
    clearTimeout(entry) { if (entry) entry.cleared = true; },
  };
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-memory-idle-'));
  const warnings = [], workers = new Map(), userData = path.join(dir, 'app');
  const memory = createMainMemory({
    userData, report: warning => warnings.push(warning), timers,
    startWorker: requestSignal => {
      const thread = new Worker(memoryModule, { workerData: { memoryHost: true, userData, requestSignal, idleCheckMs: 40, notifyIdleTick: true } });
      workers.set(thread, new Promise(resolve => thread.once('exit', () => { workers.delete(thread); resolve(); })));
      thread.on('message', msg => { if (msg?.type === 'memory_idle_tick') idleTicks.push(msg); });
      return thread;
    },
  });
  try {
    initMemoryTestGit(dir);
    const project = { kind: 'local', path: dir };
    const { dbPath } = resolveDbPath(dir, { create: true });
    using seed = openMemoryDb(dbPath);
    const writer = createMemoryWriter(seed, { spoolDir: null }), now = Date.now();
    // A run started by this process: its helper is alive, so the row stays open.
    const { task_id, run_id } = writer.createRun({ run_id: 'active-run', title: 'Active work', description: 'In flight', helper_pid: process.pid,
      cwd: dir, started_at: now - 2000 });
    writer.recordChecks([
      { id: 'idle-c1', task_id, command: 'npm run idle-check', status: 'fail', summary: 'err 1', recorded_at: now - 1500 },
      { id: 'idle-c2', task_id, command: 'npm run idle-check', status: 'fail', summary: 'err 2', recorded_at: now - 1000 },
    ]);
    const tables = () => seed.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name").all().map(row => row.name);
    const before = tables();
    await memory.openProjectMemory(project, 'handoff', {});
    await waitFor(() => idleTicks.filter(tick => tick.roleRunning).length >= 2, 'the idle check repeats while the run is open', 4000);
    assert.equal(seed.prepare("SELECT ended_at FROM runs WHERE id='active-run'").get().ended_at, null);

    writer.finalizeRun({ run_id, reason: 'exit', answer_text: 'Finished', ended_at: now - 500 });
    await waitFor(() => idleTicks.at(-1)?.roleRunning === false, 'the running idle check sees that the run ended and stops', 4000);
    const afterStop = idleTicks.length;
    await memory.openProjectMemory(project, 'write', { entries: [reply('after-run-done')] });
    await waitFor(() => idleTicks.length > afterStop, 'the idle check runs once after the write', 4000);
    assert.deepEqual(idleTicks.slice(afterStop), [{ type: 'memory_idle_tick', roleRunning: false }]);
    const settled = idleTicks.length;
    assert.deepEqual(tables(), before, 'the idle check creates no table');
    assert.deepEqual(before.filter(name => /digest|annotation|extraction|consolidation|memory_key/.test(name)), []);
    assert.deepEqual(warnings, []);
    // The project waits for its next write: that write is asked about once, and nothing was asked in between.
    assert.equal((await memory.openProjectMemory(project, 'write', { entries: [reply('still-works')] })).available, true);
    await waitFor(() => idleTicks.length > settled, 'the idle check after the next write', 4000);
    assert.deepEqual(idleTicks.slice(settled), [{ type: 'memory_idle_tick', roleRunning: false }]);

    // Flush finishes on its own (cap timer cleared without ever firing) instead of stalling on a pending idle timer.
    await memory.flush(1500);
    assert.equal(flushTimers.length, 1);
    assert.equal(flushTimers[0].delay, 1500);
    assert.equal(flushTimers[0].fired, false, 'flush never hits its cap');
    assert.equal(flushTimers[0].cleared, true, 'flush cleared its timeout cap after draining');
  } finally {
    await memory.flush();
    for (const [thread, exited] of workers) { thread.ref(); await exited; }
    assert.equal(path.dirname(path.resolve(dir)), base);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the idle scheduler asks once a project is idle, yields to requests, asks again only while a role runs and cancels on dispose', () => {
  const { createIdleScheduler } = require('../electron/features/memory/ipc.cjs');
  const asked = [], logged = [], ticks = [];
  let incoming = false, now = 1_000_000, nextId = 1, running = true, broken = false;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { id, fn, at: now + Math.max(0, delay) });
      return { id, unref() {} };
    },
    clearTimeout(handle) { if (handle) timers.delete(handle.id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.values()].filter(item => item.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.fn();
      }
      now = target;
    },
  };
  const dbs = { 'project.db': { available: true, readOnly: false }, 'readonly.db': { available: true, readOnly: true } };
  const scheduler = createIdleScheduler({
    getDb: dbPath => dbs[dbPath], idleMs: 25, clock, hasIncoming: () => incoming, warn: message => logged.push(message),
    onTick: info => ticks.push(info),
    roleRunning(dbPath, db, at) {
      asked.push([dbPath, db === dbs[dbPath], at]);
      if (broken) throw new Error('probe failed');
      return running;
    },
  });
  scheduler.track('project.db', { written: true });
  clock.advance(24);
  assert.deepEqual(asked, []);
  clock.advance(1);
  assert.deepEqual(asked, [['project.db', true, 1_000_025]]);
  assert.deepEqual(ticks, [{ roleRunning: true }]);
  // A request in flight cancels the pending check; it resumes one idle window after the request ends.
  scheduler.beginRequest();
  assert.equal(timers.size, 0);
  clock.advance(100);
  assert.equal(asked.length, 1);
  scheduler.endRequest();
  clock.advance(1);
  assert.equal(asked.length, 2);
  // An arriving request makes the tick step aside without asking.
  incoming = true;
  clock.advance(25);
  assert.equal(asked.length, 2);
  incoming = false;
  scheduler.track('project.db', { written: true });
  // Once no role runs the project is not asked again until its next write; opening it again is not a write.
  running = false;
  clock.advance(25);
  assert.equal(asked.length, 3);
  assert.deepEqual(ticks.at(-1), { roleRunning: false });
  scheduler.track('project.db');
  clock.advance(500);
  assert.equal(asked.length, 3);
  // A database opened read-only is never asked, and a failed probe is logged and asked again.
  scheduler.track('readonly.db', { written: true });
  clock.advance(60);
  assert.equal(asked.length, 3);
  broken = true;
  scheduler.track('project.db', { written: true });
  clock.advance(25);
  assert.equal(asked.length, 4);
  assert.deepEqual(logged, ['Memory idle check skipped (project.db): probe failed']);
  assert.ok(timers.size > 0);
  scheduler.dispose();
  assert.equal(timers.size, 0);
  clock.advance(100);
  assert.equal(asked.length, 4);
});

test('healthy writes to an open project list no queue folder and write no queue file', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), cwd = fs.mkdtempSync(path.join(base, 'agentrix-memory-healthy-'));
  initMemoryTestGit(cwd);
  const storage = require('../electron/features/memory/db.cjs'), opened = [], listed = [];
  const counted = { ...storage,
    openMemoryDb: (...args) => { const db = storage.openMemoryDb(...args); opened.push(db); return db; },
    hasQueuedWrites: dir => { listed.push(dir); return storage.hasQueuedWrites(dir); },
    hasPending: dir => { listed.push(dir); return storage.hasPending(dir); } };
  const operate = createMemoryOperations(path.join(cwd, 'app'), { storage: counted, ...require('../electron/features/memory/write.cjs'),
    ...require('../electron/features/memory/query.cjs'), ...require('../electron/features/memory/backup.cjs'),
    ...require('../electron/features/memory/import-legacy.cjs'), ...require('../electron/features/memory/legacy-files.cjs'),
    ...require('../electron/features/memory/legacy-cleanup.cjs') }, () => {});
  t.after(async () => {
    await operate('flush', 1000);
    for (const db of opened) db.close();
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const scope = { cwd, folder: cwd, remote: false }, { dir } = storage.resolveDbPath(cwd, { create: true });
  await operate('handoff', {}, scope);
  listed.length = 0;
  const ids = ['first-round', 'second-round'];
  for (const id of ids) assert.equal((await operate('write', { entries: [reply(id)] }, scope)).available, true);
  assert.deepEqual(listed, []);
  assert.deepEqual(backlog(dir), []);
  const receipts = fs.readdirSync(path.join(dir, 'recovery-writes')).filter(name => name.endsWith('.json')).sort()
    .map(name => JSON.parse(fs.readFileSync(path.join(dir, 'recovery-writes', name), 'utf8')).payload.args[0].id);
  assert.deepEqual(receipts.filter(id => ids.includes(id)), ids);
});

test('createMemoryOperations wires a throttled and deduplicated onError handler to the backup scheduler', async t => {
  let onError, now = 1_000_000;
  const reported = [], logged = [];
  const fakeBackups = {
    watch() {}, markDirty() {}, async flushAll() {}, async release() {}, dispose() {},
  };
  const operate = createMemoryOperations(os.tmpdir(), {
    storage: require('../electron/features/memory/db.cjs'),
    ...require('../electron/features/memory/write.cjs'),
    ...require('../electron/features/memory/query.cjs'),
    ...require('../electron/features/memory/import-legacy.cjs'),
    ...require('../electron/features/memory/legacy-files.cjs'),
    ...require('../electron/features/memory/legacy-cleanup.cjs'),
    rebuildFromBackup: async () => ({}),
    createBackupScheduler(opts) { onError = opts.onError; return fakeBackups; },
  }, message => reported.push(message), {
    clock: { now: () => now, setTimeout, clearTimeout },
    backupErrorThrottleMs: 60_000,
    warn: message => logged.push(message),
  });
  t.after(() => operate('flush', 100));
  assert.equal(typeof onError, 'function');
  onError('unopened.db', Object.assign(new Error('Unavailable'), { code: 'memory.backup_unavailable' }));
  assert.equal(reported.length, 0, 'unopened writer connection does not emit a false backup warning');
  const full = Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  const readonly = Object.assign(new Error('Read-only'), { code: 'EROFS' });
  onError('proj-a.db', full);
  onError('proj-a.db', full);
  assert.equal(reported.length, 1);
  assert.match(translate('en', reported[0]), /disk space/i);
  onError('proj-a.db', readonly);
  assert.equal(reported.length, 2);
  assert.match(translate('en', reported[1]), /read-only/i);
  onError('proj-b.db', full);
  assert.equal(reported.length, 3);
  now += 59_999;
  onError('proj-a.db', full);
  assert.equal(reported.length, 3, 'same project and warning stays throttled before window elapses');
  now += 1;
  onError('proj-a.db', full);
  assert.equal(reported.length, 4, 'same warning reports again after throttle window');
  assert.equal(logged.length, 4);
});
