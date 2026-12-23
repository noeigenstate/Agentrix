const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const dbMod = require('../electron/features/memory/db.cjs');
const writeMod = require('../electron/features/memory/write.cjs');
const queryMod = require('../electron/features/memory/query.cjs');
const backupMod = require('../electron/features/memory/backup.cjs');
const importMod = require('../electron/features/memory/import-legacy.cjs');
const legacyFilesMod = require('../electron/features/memory/legacy-files.cjs');
const legacyCleanupMod = require('../electron/features/memory/legacy-cleanup.cjs');
const { createMainMemory, createMemoryOperations } = require('../electron/features/memory/ipc.cjs');

function tempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mem-gaps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
  return dir;
}

function makeDeps(storage) {
  return {
    storage, ...writeMod, ...queryMod, ...backupMod, ...importMod, ...legacyFilesMod, ...legacyCleanupMod,
    importLegacyProject: async () => ({ skipped: true }),
    cleanupLegacyFiles: () => {},
  };
}

test('directRead caches location without creating directories, upgrades once on write, and forgets on release', async t => {
  const repo = tempGitRepo(t);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mem-ud-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const calls = [];
  const storage = {
    ...dbMod,
    resolveDbPath(cwd, opts) {
      calls.push({ cwd, create: Boolean(opts?.create) });
      return dbMod.resolveDbPath(cwd, opts);
    },
  };
  const operate = createMemoryOperations(userData, makeDeps(storage), () => {}, { idleMs: 0 });
  const scope = { projectId: 'p1', cwd: repo, folder: repo, remote: false };
  try {
    for (let i = 0; i < 10; i++) {
      const result = await operate('room-timeline', { limit: 5 }, scope);
      assert.equal(result.available, true);
    }
    assert.equal(calls.length, 1, '10 consecutive directReads resolve git path once');
    assert.equal(calls[0].create, false, 'directRead never requests directory creation');
    const teamDir = path.join(repo, '.git', 'agentrix');
    assert.equal(fs.existsSync(teamDir), false, 'directRead does not create .git/agentrix');

    const written = await operate('write', {
      entries: [{ id: 'ask-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'hi' }],
    }, scope);
    assert.equal(written.available, true);
    assert.equal(calls.length, 2, 'first write upgrades cached read-only entry once with create:true');
    assert.equal(calls[1].create, true);

    for (let i = 0; i < 5; i++) {
      assert.equal((await operate('run-view', { runId: 'missing' }, scope)).available, true);
    }
    assert.equal(calls.length, 2, 'reads after write still hit cached location');

    await operate('release', null, scope);
    await operate('run-view', { runId: 'missing' }, scope);
    assert.equal(calls.length, 3, 'release clears cached location');
  } finally {
    await operate('flush', 1000, scope);
  }
});

test('recordControlFact caches resolved location, retries transient Windows spool locks, and clears on release', async t => {
  const repo = tempGitRepo(t);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mem-ctrl-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let resolveCount = 0;
  let spoolAttempts = 0;
  const storage = {
    ...dbMod,
    resolveDbPath(cwd, opts) {
      resolveCount++;
      return dbMod.resolveDbPath(cwd, opts);
    },
    spoolWrite(...args) {
      spoolAttempts++;
      if (process.platform === 'win32' && spoolAttempts === 1) {
        throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
      }
      return dbMod.spoolWrite(...args);
    },
  };
  let onMessage = null;
  const fakeWorker = {
    on(event, fn) { if (event === 'message') onMessage = fn; },
    ref() {},
    unref() {},
    postMessage(msg) {
      queueMicrotask(() => onMessage?.({ id: msg.id, result: msg.op === 'release' ? 1 : { available: true } }));
    },
    terminate() { return Promise.resolve(); },
  };
  const memory = createMainMemory({ userData, startWorker: () => fakeWorker, storage });
  const project = { id: 'p-ctrl', kind: 'local', path: repo };
  const baseFact = { type: 'stop', id: 'run-1', at: 10, origin: 'owner', reason: 'owner_requested' };
  for (let i = 0; i < 10; i++) {
    assert.equal(memory.recordControlFact(project, repo, { ...baseFact, messageId: `m-${i}` }), true);
  }
  assert.equal(resolveCount, 1, '10 control facts resolve git path once');
  if (process.platform === 'win32') assert.equal(spoolAttempts, 11, 'transient EBUSY retried transparently');
  await memory.releaseProject(project);
  assert.equal(memory.recordControlFact(project, repo, { ...baseFact, messageId: 'm-after' }), true);
  assert.equal(resolveCount, 2, 'releaseProject clears control location cache');
});

test('backup scheduler release flushes external SQLite writes missed before fallback poll', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-rel-'));
  const dbPath = path.join(dir, 'memory.db');
  const backupDir = path.join(dir, 'backups');
  const db = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
  let scheduler;
  t.after(() => {
    scheduler?.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const writer = writeMod.createMemoryWriter(db, { spoolDir: dir });
  writer.appendTimeline({ id: 'first', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'one' });
  await backupMod.exportBackupJsonl(db, backupDir);

  t.mock.method(fs, 'watch', () => { throw new Error('watch disabled'); });
  const errors = [];
  scheduler = backupMod.createBackupScheduler({
    getDb: () => db,
    backupDirOf: () => backupDir,
    onError: (_id, err) => errors.push(err),
    debounceMs: 60_000,
    maxDelayMs: 600_000,
    pollMs: 60_000,
  });
  await scheduler.watch(dbPath);

  const external = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
  try {
    writeMod.createMemoryWriter(external, { spoolDir: dir }).appendTimeline({
      id: 'ext-write', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'from external helper',
    });
  } finally {
    external.close();
  }

  await scheduler.release(dbPath);
  assert.deepEqual(errors, []);
  const text = fs.readFileSync(path.join(backupDir, 'memory-backup.jsonl'), 'utf8');
  assert.match(text, /from external helper/, 'release checks external writes and exports them before closing');
});

test('rebuildFromBackup rejects unreadable primary backups without falling back to previous', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-unreadable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'memory.db');
  const backupDir = path.join(dir, 'backups');
  const current = path.join(backupDir, 'memory-backup.jsonl');
  const previous = path.join(backupDir, 'memory-backup.1.jsonl');
  {
    const db = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
    try {
      writeMod.createMemoryWriter(db, { spoolDir: dir }).appendTimeline({
        id: 'old-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'in previous',
      });
      await backupMod.exportBackupJsonl(db, backupDir, { refreshPrevious: true });
      writeMod.createMemoryWriter(db, { spoolDir: null }).run_fact({
        type: 'stop', id: 'run-new', messageId: 'm-new', at: 100, origin: 'owner', reason: 'owner_requested',
      });
      await backupMod.exportBackupJsonl(db, backupDir, { refreshPrevious: false });
    } finally { db.close(); }
  }
  assert.equal(fs.existsSync(previous), true);
  fs.writeFileSync(dbPath, 'corrupt database');

  const origOpenSync = fs.openSync;
  for (const code of ['EBUSY', 'EACCES', 'EIO']) {
    const stub = t.mock.method(fs, 'openSync', (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(current)) throw Object.assign(new Error(code), { code });
      return origOpenSync.call(fs, target, ...rest);
    });
    await assert.rejects(backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir }), { code });
    stub.mock.restore();
    assert.equal(fs.readFileSync(dbPath, 'utf8'), 'corrupt database', `${code} leaves DB unreplaced for retry`);
  }

  // Once the transient lock clears, retry rebuilds from primary without losing m-new.
  const rebuilt = await backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir });
  assert.equal(rebuilt.usedBackup, current);
  assert.equal(rebuilt.invalidBackups, 0);
  const restored = dbMod.openMemoryDb(dbPath, { readOnly: true });
  try {
    assert.equal(queryMod.listRunFacts(restored, { runId: 'run-new' }).length, 1);
  } finally { restored.close(); }

  // EISDIR on primary also rejects rather than silently downgrading to previous.
  fs.rmSync(current, { force: true });
  fs.mkdirSync(current);
  fs.writeFileSync(dbPath, 'corrupt again');
  await assert.rejects(backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir }), { code: 'EISDIR' });
});

test('rebuildFromBackup falls back on corrupt primary content and preserves each corrupt primary without overwriting', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'memory.db');
  const backupDir = path.join(dir, 'backups');
  const current = path.join(backupDir, 'memory-backup.jsonl');
  const previous = path.join(backupDir, 'memory-backup.1.jsonl');
  {
    const db = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
    try {
      writeMod.createMemoryWriter(db, { spoolDir: null }).appendTimeline({
        id: 'keep-me', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'saved in previous',
      });
      await backupMod.exportBackupJsonl(db, backupDir, { pruneRecovery: false, refreshPrevious: true });
    } finally { db.close(); }
  }
  const corrupt1 = Buffer.from('{"format":"agentrix.memory-backup","version":5,"backupVersion":2}\nBROKEN_1\n');
  fs.writeFileSync(current, corrupt1);
  fs.writeFileSync(dbPath, 'corrupt db 1');
  const first = await backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir });
  assert.equal(first.usedBackup, previous);
  assert.equal(first.invalidBackups, 1);
  assert.ok(first.corruptBackup && fs.existsSync(first.corruptBackup), 'corrupt primary backup is saved aside');
  assert.deepEqual(fs.readFileSync(first.corruptBackup), corrupt1);

  const corrupt2 = Buffer.from('{"format":"agentrix.memory-backup","version":5,"backupVersion":2}\nBROKEN_2\n');
  fs.writeFileSync(current, corrupt2);
  fs.writeFileSync(dbPath, 'corrupt db 2');
  const second = await backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir });
  assert.equal(second.usedBackup, previous);
  assert.ok(second.corruptBackup && second.corruptBackup !== first.corruptBackup, 'second corrupt backup uses distinct path');
  assert.deepEqual(fs.readFileSync(first.corruptBackup), corrupt1, 'first saved corrupt backup is never overwritten');
  assert.deepEqual(fs.readFileSync(second.corruptBackup), corrupt2);

  // Subsequent export replaces memory-backup.jsonl while keeping both preserved corrupt copies.
  const db = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
  try { await backupMod.exportBackupJsonl(db, backupDir); } finally { db.close(); }
  assert.deepEqual(fs.readFileSync(first.corruptBackup), corrupt1);
  assert.deepEqual(fs.readFileSync(second.corruptBackup), corrupt2);
});

test('recovery pruning deletes only records matching id, seq and backup content, and keeps unapplied quarantined files', async t => {
  const repo = tempGitRepo(t);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-quar-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const loc = dbMod.resolveDbPath(repo, { userData, create: true });
  const backupDir = path.join(loc.dir, 'backups'), recDir = path.join(loc.dir, 'recovery-writes');
  const qDir = dbMod.quarantinedWrites(loc.dir), detachedDir = path.join(loc.dir, 'detached');
  for (const folder of [recDir, qDir, detachedDir]) fs.mkdirSync(folder, { recursive: true });

  fs.writeFileSync(path.join(detachedDir, 'real-run.json'), JSON.stringify({
    id: 'real-run', argv: ['--title', 'real-run'], createdAt: 1, startedAt: 2, endedAt: 10, endReason: 'exit', exitCode: 0,
    started: { id: 'real-run', type: 'dispatch.started', at: 2, session: 'real-session' },
  }));
  const scope = { projectId: 'pq', cwd: repo, folder: repo, remote: false };
  const op1 = createMemoryOperations(userData, { ...makeDeps(dbMod), importLegacyProject: importMod.importLegacyProject }, () => {}, { idleMs: 0 });
  await op1('handoff', {}, scope);
  await op1('release', null, scope);
  await op1('flush', 1000, scope);

  const dupId = 'hb-dup';
  let dupSeq;
  {
    const db = dbMod.openMemoryDb(loc.dbPath, { backupDir, spoolDir: loc.dir, drain: false });
    try { dupSeq = dbMod.rememberWrite(db, dupId); } finally { db.close(); }
  }
  const dupQFile = path.join(qDir, `1700000000000-1234-00000001-${dupId}-memory.conflicting_record-${randomUUID()}.json`);
  fs.writeFileSync(dupQFile, JSON.stringify({ version: 1, id: dupId, op: 'finalizeRun', payload: { id: dupId, answer_text: 'UNAPPLIED' } }));
  const spooled = writeMod.createMemoryWriter(null, { spoolDir: loc.dir }).finalizeRun({
    run_id: 'real-run', task_id: 'other-task', provider_session_id: 'real-session',
    reason: 'exit', exit_code: 0, ended_at: 9, answer: 'Restored handback body', findings: ['One finding'],
  });
  const realQName = path.basename(spooled.file, '.json') + `-memory.conflicting_record-${randomUUID()}.json`;
  fs.renameSync(spooled.file, path.join(qDir, realQName));

  const op2 = createMemoryOperations(userData, makeDeps(dbMod), () => {}, { idleMs: 0 });
  await op2('rules', {}, scope);
  await op2('release', null, scope);
  await op2('flush', 1000, scope);

  assert.equal(fs.existsSync(dupQFile), true, 'unapplied duplicate-id handback stays in quarantined-writes');
  const archivedReal = fs.readdirSync(recDir).find(name => name.endsWith(realQName));
  assert.ok(archivedReal, 'applied quarantined handback is archived to recovery-writes');

  const pad = n => String(n).padStart(16, '0');
  const invalidFile = path.join(recDir, `${pad(dupSeq)}-1700000000000-1234-00000001-${dupId}-memory.invalid_input-${randomUUID()}.json`);
  const misContentFile = path.join(recDir, `${pad(dupSeq)}-1700000000000-1234-00000002-${dupId}-memory.conflicting_record-${randomUUID()}.json`);
  const misSeqFile = path.join(recDir, `${pad(999)}-1700000000000-1234-00000003-${dupId}-memory.conflicting_record-${randomUUID()}.json`);
  const uncovName = `${pad(dupSeq)}-1700000000000-1234-00000004-uncovered-hb-memory.conflicting_record-${randomUUID()}.json`;
  const uncovFile = path.join(recDir, uncovName);
  fs.writeFileSync(invalidFile, JSON.stringify({ version: 1, id: dupId, op: 'appendTimeline', payload: { id: dupId, args: [] } }));
  fs.writeFileSync(misContentFile, JSON.stringify({
    version: 1, id: dupId, op: 'finalizeRun', payload: { id: dupId, at: 9, args: [{ run_id: 'real-run', answer: 'WRONG', reason: 'exit', exit_code: 0 }] },
  }));
  fs.writeFileSync(misSeqFile, JSON.stringify({ version: 1, id: dupId, op: 'finalizeRun', payload: { id: dupId, args: [] } }));
  fs.writeFileSync(uncovFile, JSON.stringify({ version: 1, id: 'uncovered-hb', op: 'finalizeRun', payload: { id: 'uncovered-hb', args: [] } }));

  const db = dbMod.openMemoryDb(loc.dbPath, { backupDir, spoolDir: loc.dir, drain: false });
  try { await backupMod.exportBackupJsonl(db, backupDir, { pruneRecovery: true, refreshPrevious: true }); } finally { db.close(); }

  assert.equal(fs.existsSync(path.join(recDir, archivedReal)), false, 'verified restored quarantined handback is pruned once in both backups');
  assert.equal(fs.existsSync(invalidFile), true, 'invalid_input quarantined file is preserved');
  assert.equal(fs.existsSync(misContentFile), true, 'conflicting handback with mismatched content is preserved');
  assert.equal(fs.existsSync(misSeqFile), true, 'conflicting handback with mismatched seq is preserved');
  assert.equal(fs.existsSync(uncovFile), true, 'uncovered conflicting handback stays in recovery-writes');
  assert.equal(fs.existsSync(path.join(recDir, 'orphaned', uncovName)), false, 'uncovered conflicting handback is not moved to orphaned');
});

test('Windows backup retries share one total budget and stop immediately on flushAll or dispose without leaving locks', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-win-'));
  const dbPath = path.join(dir, 'memory.db'), backupDir = path.join(dir, 'backups'), recDir = path.join(dir, 'recovery-writes');
  const db = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const writer = writeMod.createMemoryWriter(db, { spoolDir: dir });
  writer.appendTimeline({ id: 'win-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'first' });

  const realRename = fsp.rename.bind(fsp);
  let renameFails = 0;
  const mock1 = t.mock.method(fsp, 'rename', async (from, to) => {
    if (path.basename(to) === 'memory-backup.jsonl' && renameFails < 2) {
      renameFails++;
      throw Object.assign(new Error('AV scanner lock'), { code: renameFails === 1 ? 'EBUSY' : 'EPERM' });
    }
    return realRename(from, to);
  });
  const exported = await backupMod.exportBackupJsonl(db, backupDir, { platform: 'win32' });
  mock1.mock.restore();
  assert.equal(renameFails, 2);
  assert.ok(exported.rows > 0);

  writer.appendTimeline({ id: 'win-2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'second' });
  let prevCalls = 0, currCalls = 0;
  const mock2 = t.mock.method(fsp, 'rename', async (from, to) => {
    if (path.basename(to) === 'memory-backup.1.jsonl' && prevCalls < 2) { prevCalls++; throw Object.assign(new Error('prev'), { code: 'EBUSY' }); }
    if (path.basename(to) === 'memory-backup.jsonl') { currCalls++; throw Object.assign(new Error('curr'), { code: 'EBUSY' }); }
    return realRename(from, to);
  });
  await assert.rejects(backupMod.exportBackupJsonl(db, backupDir, { platform: 'win32', retryBudgetMs: 100 }), { code: 'EBUSY' });
  mock2.mock.restore();
  assert.deepEqual([prevCalls, currCalls], [2, 1], 'shared budget stops retries on later ops once spent');

  fs.writeFileSync(path.join(recDir, '.retention-state'), JSON.stringify({ version: 1, evictedCount: 1, evictedUpToSeq: 0 }));
  let flushFails = 0;
  const mock3 = t.mock.method(fsp, 'rename', async (from, to) => {
    if (path.basename(to) === 'memory-backup.1.jsonl') { flushFails++; throw Object.assign(new Error('quit'), { code: 'EBUSY' }); }
    return realRename(from, to);
  });
  const scheduler = backupMod.createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, onError: () => {}, platform: 'win32' });
  t.after(() => scheduler.dispose());
  await scheduler.watch(dbPath);
  scheduler.markDirty(dbPath);
  await scheduler.flushAll(1500);
  mock3.mock.restore();
  assert.equal(flushFails, 1, 'flushAll stops Windows retries immediately');
  assert.equal(fs.existsSync(path.join(backupDir, 'db-init.lock')), false, 'flushAll leaves no lock');
  assert.deepEqual(fs.readdirSync(backupDir).filter(name => name.includes('.tmp')), [], 'flushAll leaves no temp files');

  // Calling dispose() while a scheduled backup is sleeping mid-retry wakes it up immediately and releases the lock.
  let disposeAttempts = 0;
  const startedRetry = Promise.withResolvers(), settled = Promise.withResolvers();
  const mock4 = t.mock.method(fsp, 'rename', async (from, to) => {
    if (path.basename(to) === 'memory-backup.1.jsonl') {
      disposeAttempts++;
      startedRetry.resolve();
      throw Object.assign(new Error('mid-retry lock'), { code: 'EBUSY' });
    }
    return realRename(from, to);
  });
  const sched2 = backupMod.createBackupScheduler({
    getDb: () => db, backupDirOf: () => backupDir, onError: () => settled.resolve(), debounceMs: 1, maxDelayMs: 10, platform: 'win32',
  });
  t.after(() => sched2.dispose());
  sched2.markDirty(dbPath);
  await startedRetry.promise;
  sched2.dispose();
  await settled.promise;
  mock4.mock.restore();
  assert.equal(disposeAttempts, 1, 'dispose aborts an in-flight Windows retry immediately');
  assert.equal(fs.existsSync(path.join(backupDir, 'db-init.lock')), false, 'dispose leaves no lock behind');
});

test('successful backup sweeps own and dead-PID stale temp files without deleting unrelated or live-process temp files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-tmp-'));
  const dbPath = path.join(dir, 'memory.db'), backupDir = path.join(dir, 'backups');
  const db = dbMod.openMemoryDb(dbPath, { backupDir, spoolDir: dir, drain: false });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const writer = writeMod.createMemoryWriter(db, { spoolDir: dir });
  writer.appendTimeline({ id: 't1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'one' });
  await backupMod.exportBackupJsonl(db, backupDir, { platform: 'win32' });
  writer.appendTimeline({ id: 't2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'hook_user_prompt', body: 'two' });

  const realRename = fsp.rename.bind(fsp), realRm = fsp.rm.bind(fsp);
  const mockRename = t.mock.method(fsp, 'rename', async (from, to) => {
    if (path.basename(to) === 'memory-backup.1.jsonl') throw Object.assign(new Error('lock'), { code: 'EBUSY' });
    return realRename(from, to);
  });
  const mockRm = t.mock.method(fsp, 'rm', async (target, opts) => {
    if (String(target).includes('.tmp')) throw Object.assign(new Error('temp locked'), { code: 'EBUSY' });
    return realRm(target, opts);
  });
  await assert.rejects(backupMod.exportBackupJsonl(db, backupDir, { platform: 'win32', retryBudgetMs: 0 }), { code: 'EBUSY' });
  mockRename.mock.restore();
  mockRm.mock.restore();
  assert.ok(fs.readdirSync(backupDir).some(name => name.includes('.tmp')), 'failed rm left temp files behind');

  const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { windowsHide: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(liveChild.pid); } catch {} });
  const deadChild = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  const unrelatedTmp = path.join(backupDir, 'user-notes.tmp');
  const liveOtherTmp = path.join(backupDir, `memory-backup.jsonl.${liveChild.pid}-${randomUUID()}.tmp`);
  const deadOtherTmp = path.join(backupDir, `memory-backup.jsonl.${deadChild.pid}-${randomUUID()}.tmp`);
  const ownRebuildTmp = path.join(dir, `memory.rebuild-${process.pid}-${randomUUID()}.db`);
  const liveRebuildTmp = path.join(dir, `memory.rebuild-${liveChild.pid}-${randomUUID()}.db`);
  for (const file of [unrelatedTmp, liveOtherTmp, deadOtherTmp, ownRebuildTmp, liveRebuildTmp]) fs.writeFileSync(file, 'tmp');

  await backupMod.exportBackupJsonl(db, backupDir, { platform: 'win32' });
  assert.equal(fs.existsSync(unrelatedTmp), true, 'unrelated .tmp file is never deleted');
  assert.equal(fs.existsSync(liveOtherTmp), true, 'temp file owned by another living process is preserved');
  assert.equal(fs.existsSync(deadOtherTmp), false, 'stale temp file from dead process is swept');
  assert.equal(fs.readdirSync(backupDir).filter(name => name.includes(`${process.pid}-`)).length, 0, 'own leftover backup temps are swept');
  assert.equal(fs.existsSync(ownRebuildTmp), false, 'own leftover rebuild temp is swept');
  assert.equal(fs.existsSync(liveRebuildTmp), true, 'rebuild temp owned by living process is preserved');
});

test('a rebuild that keeps failing saves the same corrupt primary backup only once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bak-once-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'memory.db'), backupDir = path.join(dir, 'backups');
  const current = path.join(backupDir, 'memory-backup.jsonl');
  fs.mkdirSync(path.join(backupDir, 'memory-backup.1.jsonl'), { recursive: true });
  fs.writeFileSync(dbPath, 'corrupt database');
  const saved = () => fs.readdirSync(backupDir).filter(name => name.startsWith('corrupt-backup-'));
  for (let attempt = 0; attempt < 3; attempt++) {
    fs.writeFileSync(current, 'BROKEN_1\n');
    await assert.rejects(backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir }), { code: 'EISDIR' });
  }
  assert.equal(saved().length, 1, 'three failed rebuilds keep one copy of the same bytes');
  // Same size, other bytes: a different damaged backup is still kept.
  fs.writeFileSync(current, 'BROKEN_2\n');
  await assert.rejects(backupMod.rebuildFromBackup(dbPath, backupDir, { spoolDir: dir }), { code: 'EISDIR' });
  assert.deepEqual(saved().map(name => fs.readFileSync(path.join(backupDir, name), 'utf8')).sort(), ['BROKEN_1\n', 'BROKEN_2\n']);
});
