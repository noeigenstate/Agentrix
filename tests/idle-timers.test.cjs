require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createBackupScheduler, exportBackupJsonl } = require('../electron/features/memory/backup.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createTerminalRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');

const memoryModule = require.resolve('../electron/features/memory/ipc.cjs');
const guideFile = path.join(__dirname, '..', 'resources', 'routing', 'model-routing.md');

const reply = id => ({
  id, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude',
  provider_session_id: 'idle-fixture', provenance: 'transcript_backfill', body: 'Saved ' + id,
});

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function trackIntervals(t) {
  const active = new Map();
  let nextId = 1;
  const origSet = globalThis.setInterval, origClear = globalThis.clearInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    const handle = origSet(fn, ms, ...args);
    active.set(handle, { id: nextId++, ms });
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => {
    active.delete(handle);
    return origClear(handle);
  });
  return { count: ms => [...active.values()].filter(item => ms === undefined || item.ms === ms).length };
}

function trackTimeouts(t) {
  const scheduled = [];
  const origSet = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    scheduled.push(ms);
    return origSet(fn, ms, ...args);
  });
  return scheduled;
}

async function withDatabaseLock(dbPath, body) {
  const script = `const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.send('locked');
    process.once('message', () => { db.exec('ROLLBACK'); db.close(); process.disconnect(); });`;
  const child = spawn(process.execPath, ['-e', script, dbPath], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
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

function createWorkerTimerProbe() {
  let worker, pendingReply, activeRetry = 0;
  const ask = payload => new Promise(resolve => {
    pendingReply = resolve;
    worker.ref();
    worker.postMessage(payload);
  }).finally(() => worker.unref());
  return {
    start(userData) {
      worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        let now = Date.now(), nextId = 1;
        Date.now = () => now;
        const retries = new Map();
        const origSet = global.setInterval, origClear = global.clearInterval;
        global.setInterval = (fn, ms, ...args) => {
          if (ms !== 1000) return origSet(fn, ms, ...args);
          const token = { id: nextId++, fn, unref() {} };
          retries.set(token, fn);
          return token;
        };
        global.clearInterval = token => {
          if (retries.delete(token)) return;
          return origClear(token);
        };
        parentPort.on('message', ({ probe }) => {
          if (!probe) return;
          if (probe.tick) {
            now += probe.tick;
            for (const fn of [...retries.values()]) fn();
          }
          parentPort.postMessage({ probeResult: { retryTimers: retries.size } });
        });
        require(workerData.module);
      `, { eval: true, workerData: { memoryHost: true, userData, module: memoryModule } });
      worker.on('message', ({ probeResult }) => {
        if (!probeResult) return;
        activeRetry = probeResult.retryTimers;
        pendingReply?.(probeResult);
      });
      return worker;
    },
    async state() { return (await ask({ probe: {} })).retryTimers; },
    async tick(ms) { return (await ask({ probe: { tick: ms } })).retryTimers; },
    lastRetryCount: () => activeRetry,
  };
}

test('memory worker keeps zero retry timers while idle, starts when queued, and stops once drained', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-idle-mem-'));
  const userData = path.join(dir, 'app'), probe = createWorkerTimerProbe();
  let workerExit;
  const memory = createMainMemory({ userData, report: () => {}, startWorker: () => {
    const thread = probe.start(userData);
    workerExit = once(thread, 'exit');
    return thread;
  } });
  t.after(async () => {
    await memory.flush();
    if (workerExit) await workerExit;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  initMemoryTestGit(dir);
  const project = { kind: 'local', path: dir };
  const { dbPath } = resolveDbPath(dir, { create: true });

  await memory.openProjectMemory(project, 'handoff', {});
  await memory.openProjectMemory(project, 'write', { entries: [reply('normal-1')] });
  assert.equal(await probe.state(), 0, 'idle memory worker should hold zero 1s retry timers');

  await withDatabaseLock(dbPath, async release => {
    const res = await memory.openProjectMemory(project, 'write', { entries: [reply('queued-1'), reply('queued-2')] });
    assert.equal(res.spooled, true);
    assert.equal(await probe.state(), 1, 'spooled writes should activate the 1s retry timer');
    await release();
  });

  assert.equal(await probe.tick(1000), 0, 'draining spooled writes should stop the 1s retry timer');
  using db = openMemoryDb(dbPath, { readOnly: true });
  assert.deepEqual(
    db.prepare('SELECT id FROM timeline ORDER BY seq').all().map(row => row.id),
    ['normal-1', 'queued-1', 'queued-2'],
  );
});

test('backup scheduler runs zero periodic checks while idle, backs up writes, and stops again', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-idle-bak-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initMemoryTestGit(dir);
  const filename = path.join(dir, 'memory.db'), backupDir = path.join(dir, 'backups');
  const db = openMemoryDb(filename);
  const writer = createMemoryWriter(db);
  writer.appendTimeline({ id: 'seed', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Seed entry' });
  await exportBackupJsonl(db);

  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const intervals = trackIntervals(t);
  let seqChecks = 0;
  const origPrepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', sql => {
    if (String(sql).includes('FROM memory_writes')) seqChecks++;
    return origPrepare(sql);
  });

  const scheduler = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, debounceMs: 60_000, maxDelayMs: 600_000 });
  try {
    await scheduler.watch('project');
    const checksAfterWatch = seqChecks;
    assert.equal(intervals.count(), 0, 'idle backup scheduler should hold zero periodic intervals');

    t.mock.timers.tick(600_000);
    await flushMicrotasks();
    assert.equal(seqChecks, checksAfterWatch, 'no periodic write-seq checks should run while idle');

    writer.appendTimeline({ id: 'after-idle', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Written after idle' });
    scheduler.markDirty('project');
    t.mock.timers.tick(60_000);
    await scheduler.flushAll();
    assert.match(fs.readFileSync(path.join(backupDir, 'memory-backup.jsonl'), 'utf8'), /Written after idle/);

    const checksAfterBackup = seqChecks;
    t.mock.timers.tick(600_000);
    await flushMicrotasks();
    assert.equal(seqChecks, checksAfterBackup, 'scheduler should stay idle after backup completes');
    assert.equal(intervals.count(), 0);
  } finally {
    scheduler.dispose();
    db.close();
  }
});

function writeExternalTask(filename, title) {
  execFileSync(process.execPath, ['--no-warnings', '-e', `
    const db = require('./electron/features/memory/db.cjs').openMemoryDb(process.argv[1]);
    require('./electron/features/memory/write.cjs').createMemoryWriter(db)
      .planTask({ title: process.argv[2], description: 'Must be backed up' });
    db.close();
  `, filename, title], { cwd: path.join(__dirname, '..'), windowsHide: true, stdio: 'pipe' });
}

test('backup scheduler still delivers backups for writes from another process across platforms', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-idle-ext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initMemoryTestGit(dir);
  const filename = path.join(dir, 'memory.db'), backupDir = path.join(dir, 'backups');
  const db = openMemoryDb(filename);
  createMemoryWriter(db).appendTimeline({ id: 'init', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Initial' });
  await exportBackupJsonl(db);

  const listeners = [];
  t.mock.method(fs, 'watch', (_dir, _opts, onEvent) => {
    const emitter = new EventEmitter();
    emitter.close = () => {};
    listeners.push({ emitter, onEvent });
    return emitter;
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const delays = trackTimeouts(t);
  const backupFile = path.join(backupDir, 'memory-backup.jsonl');

  const posix = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, debounceMs: 60_000, maxDelayMs: 600_000, platform: 'linux' });
  try {
    await posix.watch('project');
    assert.equal(listeners.length, 1);
    writeExternalTask(filename, 'Posix external write');
    // Non-Windows watch matching is case-sensitive: wrong case schedules no backup timer.
    delays.length = 0;
    listeners[0].onEvent('change', 'MEMORY.DB-WAL');
    assert.deepEqual(delays, []);
    t.mock.timers.tick(60_000);
    await flushMicrotasks();
    assert.doesNotMatch(fs.readFileSync(backupFile, 'utf8'), /Posix external write/);

    listeners[0].onEvent('change', 'memory.db-wal');
    assert.ok(delays.includes(60_000));
    t.mock.timers.tick(60_000);
    await posix.flushAll();
    assert.match(fs.readFileSync(backupFile, 'utf8'), /Posix external write/);

    // Unnamed fs.watch events on POSIX still check the database.
    writeExternalTask(filename, 'Posix unnamed watch write');
    delays.length = 0;
    listeners[0].onEvent('change', null);
    assert.ok(delays.includes(60_000));
    t.mock.timers.tick(60_000);
    await posix.flushAll();
    assert.match(fs.readFileSync(backupFile, 'utf8'), /Posix unnamed watch write/);
  } finally { posix.dispose(); }

  const win = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, debounceMs: 60_000, maxDelayMs: 600_000, platform: 'win32' });
  try {
    await win.watch('project');
    writeExternalTask(filename, 'Windows case-insensitive write');
    delays.length = 0;
    listeners.at(-1).onEvent('change', 'MEMORY.DB-WAL');
    assert.ok(delays.includes(60_000));
    t.mock.timers.tick(60_000);
    await win.flushAll();
    assert.match(fs.readFileSync(backupFile, 'utf8'), /Windows case-insensitive write/);
  } finally {
    win.dispose();
    db.close();
  }
});

function routingFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-idle-routing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = { id: 'p1', name: 'Local', path: path.join(dir, 'local'), kind: 'local' };
  const ssh = { id: 'p2', name: 'Remote', path: '/remote/p2', kind: 'ssh', ssh: { host: 'host.invalid' } };
  fs.mkdirSync(local.path, { recursive: true });
  const changes = [];
  const store = new RoutingStore({
    dataDir: path.join(dir, 'data'), guideFile,
    getProjects: () => [local, ssh],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }),
    changed: (moves, savedId) => changes.push({ moves: [...moves], savedId }),
    report: assert.ifError,
  });
  t.after(() => store.close());
  return { store, local, ssh, changes };
}

test('routing watcher stretches fallback polling to 30s when fs.watch is healthy and falls back to 2s on error', async t => {
  const { store, local } = routingFixture(t);
  let failWatch = false;
  const watchers = [];
  t.mock.method(fs, 'watch', (_folder, _opts, onEvent) => {
    if (failWatch) throw Object.assign(new Error('watch unavailable'), { code: 'EMFILE' });
    const emitter = new EventEmitter();
    emitter.closed = false;
    emitter.close = () => { emitter.closed = true; };
    watchers.push({ emitter, onEvent });
    return emitter;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delays = trackTimeouts(t);

  store.syncWatchers();
  const handle = store.routingWatchers.get(local.path);
  await handle.poll();
  assert.equal(watchers.length, 1);
  assert.ok(delays.includes(30_000), `expected 30000ms fallback delay when watched, got ${JSON.stringify(delays)}`);
  assert.equal(delays.includes(2000), false, 'healthy fs.watch should not schedule 2000ms polls');

  delays.length = 0;
  failWatch = true;
  watchers[0].emitter.emit('error', new Error('watcher broken'));
  assert.equal(watchers[0].emitter.closed, true);
  assert.ok(delays.includes(2000), `watcher error should fall back to 2000ms polling, got ${JSON.stringify(delays)}`);

  delays.length = 0;
  t.mock.timers.tick(2000);
  await flushMicrotasks();
  assert.ok(delays.includes(2000), 'continued watch failure should stay on 2000ms fallback');

  delays.length = 0;
  failWatch = false;
  t.mock.timers.tick(2000);
  await flushMicrotasks();
  assert.equal(watchers.length, 2, 'watcher should re-attach once fs.watch recovers');
  assert.ok(delays.includes(30_000), 'recovering fs.watch should restore 30000ms fallback');
});

test('routing changes still deliver immediately on owner save and on fs.watch file edit', async t => {
  const { store, local, ssh, changes } = routingFixture(t);
  const listeners = [];
  t.mock.method(fs, 'watch', (_folder, _opts, onEvent) => {
    const emitter = new EventEmitter();
    emitter.close = () => {};
    listeners.push(onEvent);
    return emitter;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  store.syncWatchers();
  assert.equal(store.routingWatchers.has(ssh.path), false);
  await store.routingWatchers.get(local.path).poll();

  const beforeSave = changes.length;
  const info = store.seatsInfo(local.id);
  const saved = store.setRouting('project', local.id, { conductor: true, roles: { qa: { enabled: false } } }, info.routing.digest);
  assert.deepEqual(saved, { ok: true });
  assert.equal(changes.length, beforeSave + 1, 'owner save must publish immediately without polling');

  const beforeSsh = changes.length;
  assert.deepEqual(store.setRouting('project', ssh.id, { conductor: true, roles: {} }), { ok: true });
  assert.equal(changes.length, beforeSsh + 1, 'SSH save must keep immediate publish behavior');

  const routeFile = path.join(local.path, '.agentrix', 'routing.json');
  const edited = JSON.parse(fs.readFileSync(routeFile, 'utf8'));
  edited.roles.reviewer = { enabled: false };
  fs.writeFileSync(routeFile, JSON.stringify(edited, null, 2) + '\n');

  const beforeEdit = changes.length;
  listeners.at(-1)('change', 'routing.json');
  t.mock.timers.tick(25);
  await flushMicrotasks();
  t.mock.timers.tick(300);
  assert.equal(changes.length, beforeEdit + 1, 'manual edit must deliver via fs.watch without waiting 30s');
  assert.equal(store.seatsInfo(local.id).routing.state, 'pending');
});

function roleNoticeFixture(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentrix-idle-notices-'));
  const projectDir = path.join(dir, 'project');
  // Production creates runtime-* via mkdtempSync (0o700 on POSIX), which leadRunSession enforces.
  const runtimeDir = fs.mkdtempSync(path.join(dir, 'runtime-'));
  fs.mkdirSync(projectDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: projectDir };
  const inputs = [], roles = [], receipts = new Map();
  let now = 10_000, openCount = 0;
  const bootstrapFile = path.join(runtimeDir, 'pane.json');
  const sessionKey = randomUUID();
  fs.writeFileSync(bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: projectDir, sessionKey }), { mode: 0o600 });
  const s = {
    terminalId: 'pane', sessionId: 'pty', cliProviderId: 'thread', cliActive: true, agent: 'claude', status: 'running',
    bootstrapFile, sessionKey,
    calls: { openDispatch: () => ({ count: openCount }) },
    roleNoticeScreen: { sessionId: 'pty', inputPresent: true },
    cliState: { sessionId: 'pty', state: 'idle', phase: 'ready', queue: 0 },
    claudeTranscript: {}, roleNoticeTranscriptRead: true, activityMonitor: { async poll() {} },
    promptQueue: { list: () => [] }, terminal: { write: data => inputs.push(data) },
  };
  const sessions = new Map([[s.terminalId, s]]);
  const delivery = createTerminalRoleNotices({
    sessions, now: () => now, directory: dir,
    routing: { seatsInfo: () => ({ conductor: true }) },
    nativeSessions: { switchState: () => ({ phase: 'stable' }) },
    readLeadRoles: async () => roles.slice(),
    readRoleReceipt: async (_cwd, id) => receipts.get(id),
    report: assert.ifError,
  });
  const addRole = receipt => {
    const id = randomUUID();
    roles.push({ id, cwd: projectDir });
    receipts.set(id, receipt);
    return id;
  };
  const tickNow = () => { now += 1000; };
  const setOpen = count => { openCount = count; };
  t.after(() => delivery.stopTerminalRoleWatch(s));
  return { dir, projectDir, project, s, inputs, roles, receipts, delivery, addRole, tickNow, setOpen, now: () => now };
}

const finishedReceipt = { settled: true, ended: { reason: 'exit', exitCode: 0 } };
const unwrapPrompt = data => data.slice('\x1b[200~'.length, -'\x1b[201~\r'.length);

test('terminal role watch keeps zero 1s timers while idle, starts on new role or notice, and stops when settled', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const intervals = trackIntervals(t);
  const f = roleNoticeFixture(t);

  f.delivery.watchTerminalRoles(f.s, f.project);
  await flushMicrotasks();
  assert.equal(intervals.count(1000), 0, 'idle Claude terminal should hold zero 1s role-notice timers');

  // Role dispatched: dispatch-start triggers pollTerminalRoles.
  f.setOpen(1);
  const id = f.addRole({});
  await f.delivery.pollTerminalRoles(f.s, f.project);
  assert.equal(intervals.count(1000), 1, 'active dispatched role should start the 1s poll timer');

  // Role finishes and is delivered on the next 1s tick.
  f.setOpen(0);
  f.receipts.set(id, finishedReceipt);
  f.tickNow();
  t.mock.timers.tick(1000);
  await flushMicrotasks();
  assert.equal(f.inputs.length, 1);
  assert.equal(intervals.count(1000), 1, 'timer should stay active until prompt receipt confirms delivery');

  // Prompt hook confirms delivery -> timer stops immediately.
  const text = unwrapPrompt(f.inputs[0]);
  assert.ok(f.delivery.terminalRolePrompt(f.s, 'thread', text, f.now(), 'hook', 'prompt-1'));
  assert.equal(intervals.count(1000), 0, 'timer should stop once all roles and notices are settled');

  // Pending system notice while Claude is working restarts timer and stops after confirmation.
  f.s.cliState.state = 'working';
  assert.equal(f.delivery.enqueueTerminalNotice(f.s, f.project, { key: 'ci:1', text: '[Agentrix] CI watch passed.' }), true);
  await flushMicrotasks();
  assert.equal(intervals.count(1000), 1, 'pending system notice should start the 1s poll timer');

  f.s.cliState.state = 'idle';
  f.tickNow();
  t.mock.timers.tick(1000);
  await flushMicrotasks();
  assert.equal(f.inputs.length, 2);
  assert.ok(f.delivery.terminalRolePrompt(f.s, 'thread', unwrapPrompt(f.inputs[1]), f.now(), 'hook', 'prompt-2'));
  assert.equal(intervals.count(1000), 0, 'timer should stop after system notice is confirmed');
});

test('terminal role notices still deliver end notices once and hand off completion without rearming', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const intervals = trackIntervals(t);
  const f = roleNoticeFixture(t);
  const releases = [];

  f.delivery.watchTerminalRoles(f.s, f.project);
  await flushMicrotasks();
  assert.equal(intervals.count(1000), 0);

  // Role runs and finishes while Claude is busy, holding completion.
  f.s.cliState.state = 'working';
  const id = f.addRole(finishedReceipt);
  f.delivery.holdTerminalRoleCompletion(f.s, f.project, id, replay => releases.push(replay));
  await f.delivery.pollTerminalRoles(f.s, f.project);
  assert.equal(intervals.count(1000), 1);
  assert.deepEqual(f.inputs, []);

  // Prompt becomes clear: next 1s tick delivers end notice once.
  f.s.cliState.state = 'idle';
  f.tickNow();
  t.mock.timers.tick(1000);
  await flushMicrotasks();
  assert.equal(f.inputs.length, 1);
  assert.match(unwrapPrompt(f.inputs[0]), new RegExp(id));
  assert.deepEqual(releases, []);

  // Confirming the prompt hands off completion with replay=false and stops polling.
  assert.ok(f.delivery.terminalRolePrompt(f.s, 'thread', unwrapPrompt(f.inputs[0]), f.now(), 'hook', 'end-prompt'));
  assert.deepEqual(releases, [false]);
  assert.equal(intervals.count(1000), 0);

  // Subsequent polls neither duplicate the notice nor restart the timer.
  f.tickNow();
  await f.delivery.pollTerminalRoles(f.s, f.project);
  assert.equal(f.inputs.length, 1);
  assert.equal(intervals.count(1000), 0);
});

test('terminal role fs.watch wakes idle watchers on darwin, linux and win32', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const intervals = trackIntervals(t);
  const f = roleNoticeFixture(t);
  const registry = leadRunRegistry(f.s.bootstrapFile, f.dir, new Map(), f.now, async () => {});
  assert.ok(registry, 'leadRunRegistry must accept a 0o700 runtime directory on every platform');
  const watchListeners = [];
  t.mock.method(fs, 'watch', (_dir, _opts, onEvent) => {
    const emitter = new EventEmitter();
    emitter.close = () => {};
    watchListeners.push(onEvent);
    return emitter;
  });
  const watchWithPlatform = platform => {
    const instance = createTerminalRoleNotices({
      sessions: new Map([[f.s.terminalId, f.s]]), now: f.now, directory: f.dir, platform,
      routing: { seatsInfo: () => ({ conductor: true }) },
      nativeSessions: { switchState: () => ({ phase: 'stable' }) },
      readRoleReceipt: async () => finishedReceipt, report: assert.ifError,
    });
    t.after(() => instance.stopTerminalRoleWatch(f.s));
    instance.watchTerminalRoles(f.s, f.project);
    return instance;
  };

  const darwinDelivery = watchWithPlatform('darwin');
  await flushMicrotasks();
  assert.equal(intervals.count(1000), 0);
  const darwinId = randomUUID();
  await registry.save([{ id: darwinId, cwd: f.projectDir, calledAt: f.now() }]);
  watchListeners.at(-1)('rename', 'LEAD-RUNS-PANE.JSON');
  await flushMicrotasks();
  assert.equal(f.inputs.length, 0, 'darwin fs.watch matching must be case-sensitive');
  watchListeners.at(-1)('rename', 'lead-runs-pane.json');
  await flushMicrotasks();
  assert.equal(f.inputs.length, 1);
  assert.match(unwrapPrompt(f.inputs[0]), new RegExp(darwinId));
  assert.ok(darwinDelivery.terminalRolePrompt(f.s, 'thread', unwrapPrompt(f.inputs[0]), f.now(), 'hook', 'darwin-prompt'));
  darwinDelivery.stopTerminalRoleWatch(f.s);

  const linuxDelivery = watchWithPlatform('linux');
  await flushMicrotasks();
  const linuxId = randomUUID();
  await registry.save([{ id: linuxId, cwd: f.projectDir, calledAt: f.now() }]);
  watchListeners.at(-1)('change', null);
  await flushMicrotasks();
  assert.equal(f.inputs.length, 2, 'linux unnamed fs.watch event must wake role notice delivery');
  assert.match(unwrapPrompt(f.inputs[1]), new RegExp(linuxId));
  assert.ok(linuxDelivery.terminalRolePrompt(f.s, 'thread', unwrapPrompt(f.inputs[1]), f.now(), 'hook', 'linux-prompt'));
  linuxDelivery.stopTerminalRoleWatch(f.s);

  watchWithPlatform('win32');
  await flushMicrotasks();
  const winId = randomUUID();
  await registry.save([{ id: winId, cwd: f.projectDir, calledAt: f.now() }]);
  watchListeners.at(-1)('rename', 'LEAD-RUNS-PANE.JSON');
  await flushMicrotasks();
  assert.equal(f.inputs.length, 3, 'win32 fs.watch matching must be case-insensitive');
  assert.match(unwrapPrompt(f.inputs[2]), new RegExp(winId));
});
