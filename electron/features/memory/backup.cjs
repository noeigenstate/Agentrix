const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const {
  SCHEMA_VERSION, acquireInitLock, batchChangedPaths, bytes, checkpointMemoryWal, checkSelfMemoryWrite, drainSpool, enforceSingleActiveRun, insertRow,
  hasRunFacts, hasTeamEntries, isUnavailable, memoryError, normalizeTimelineKind, openMemoryDb, quickCheck, recoveryMarkerOf, recoveryOrphans,
  replayRecoveryWrites, runInTx, syncDirectory,
} = require('./db.cjs');
const { applySpoolOperation, createMemoryWriter, repairTimelineRounds, repairClaudeBackfills, repairTranscriptReplies } = require('./write.cjs');
const { importLegacyProject } = require('./import-legacy.cjs');

const FORMAT = 'agentrix.memory-backup';
const CURRENT = 'memory-backup.jsonl';
const PREVIOUS = 'memory-backup.1.jsonl';
const SNAPSHOT_LIMIT = 15_000;
const TABLES = [
  'meta', 'tasks', 'task_deps', 'runs', 'task_events', 'changes', 'change_files', 'change_tasks', 'change_links',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions', 'timeline', 'timeline_aliases', 'rules', 'memory_writes',
];
const invalidBackup = () => memoryError('memory.invalid_backup', 'Memory backup is incomplete or invalid');
// Keep the v5 row stream readable by older releases: run facts and team memory ride in the header, under the same checksum.
// A backup an older release wrote may also carry the retired keyed memories there; restore reads past them.
const HEADER_TABLES = [
  ['runFacts', 'run_facts', hasRunFacts], ['teamEntries', 'team_entries', hasTeamEntries],
  ['teamEntryAnchors', 'team_entry_anchors', hasTeamEntries], ['teamEntryEvents', 'team_entry_events', hasTeamEntries],
];
const HEADER_FIELDS = [...HEADER_TABLES.map(([field]) => field), 'memoryKeyRevisions', 'memoryKeyEdits'];

function* snapshot(db, checkDeadline) {
  const header = { format: FORMAT, version: SCHEMA_VERSION };
  for (const [field, table, present] of HEADER_TABLES) {
    if (!present(db)) continue;
    const rows = [];
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) {
      checkDeadline();
      rows.push(row);
    }
    if (rows.length) header[field] = rows;
  }
  yield header;
  for (const table of TABLES) {
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) yield { table, row };
  }
}

function readBackup(text, apply) {
  if (!text.endsWith('\n')) throw invalidBackup();
  const digest = createHash('sha256');
  let version, sha256, rows = 0;
  for (const line of text.slice(0, -1).split('\n')) {
    if (sha256) throw invalidBackup();
    const record = JSON.parse(line);
    if (version === undefined) {
      if (record?.format !== FORMAT || !Number.isInteger(record.version) || record.version < 1 || record.version > SCHEMA_VERSION) throw invalidBackup();
      version = record.version;
      if (HEADER_FIELDS.some(field => record[field] !== undefined && (version !== 5 || !Array.isArray(record[field])))) throw invalidBackup();
      if (apply) for (const [field, table] of HEADER_TABLES) for (const row of record[field] ?? []) apply({ table, row }, version);
    } else if (typeof record?.sha256 === 'string') {
      if (record.rows !== rows || digest.digest('hex') !== record.sha256) throw invalidBackup();
      sha256 = record.sha256;
      continue;
    } else {
      if (!TABLES.includes(record?.table)) throw invalidBackup();
      apply?.(record, version);
      rows++;
    }
    digest.update(line + '\n');
  }
  if (!sha256) throw invalidBackup();
  return { rows, sha256 };
}

async function backupWrites(file) {
  const receipts = new Map();
  let writeSeq = 0;
  try {
    const snapshot = readBackup(await fsp.readFile(file, 'utf8'), ({ table, row }) => {
      if (table !== 'memory_writes') return;
      if (typeof row?.id !== 'string' || !Number.isSafeInteger(row.seq) || row.seq < 1) throw invalidBackup();
      receipts.set(row.id, row.seq);
      writeSeq = Math.max(writeSeq, row.seq);
    });
    return { ...snapshot, receipts, writeSeq };
  } catch (error) {
    if (['ENOENT', 'memory.invalid_backup'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function copyBackup(file, previous, temporary) {
  try {
    await fsp.copyFile(file, temporary, fs.constants.COPYFILE_EXCL);
    const fd = await fsp.open(temporary, 'r+');
    try { await fd.sync(); } finally { await fd.close(); }
    await fsp.rename(temporary, previous);
    syncDirectory(path.dirname(previous));
  } finally { await fsp.rm(temporary, { force: true }); }
}

async function pruneRecoveryFolder(folder, current, previous, reused, orphaned) {
  let files;
  try { files = await fsp.readdir(folder, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let changed = false;
  for (const entry of files) {
    if (!entry.isFile()) continue;
    const match = /^(\d{16})-\d{13}-\d+-\d{8}-(.+)\.json$/.exec(entry.name);
    if (!match) continue;
    const [, seq, id] = match;
    const covered = current.has(id) && previous.has(id);
    const collision = orphaned && reused.has(Number(seq)) && !current.has(id) && !previous.has(id);
    if (!covered && !collision) continue;
    const file = path.join(folder, entry.name);
    try {
      const row = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (row?.version !== 1 || row.id !== id) continue;
      if (covered) await fsp.unlink(file);
      else {
        // A reused sequence proves these are different writes. Keep the unconfirmed file eligible for recovery.
        await fsp.mkdir(orphaned, { recursive: true, mode: 0o700 });
        const target = path.join(orphaned, entry.name);
        if (fs.existsSync(target)) continue;
        await fsp.rename(file, target);
        syncDirectory(orphaned);
      }
      changed = true;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  if (changed) syncDirectory(folder);
}

async function pruneRecoveryWrites(spoolDir, current, previous) {
  if (!previous?.size || !current.size) return;
  const reused = new Set();
  for (const [id, seq] of current) if (previous.get(id) === seq) reused.add(seq);
  const orphaned = recoveryOrphans(spoolDir);
  await pruneRecoveryFolder(path.dirname(orphaned), current, previous, reused, orphaned);
  await pruneRecoveryFolder(orphaned, current, previous, reused, null);
}

async function withBackupLock(dir, action) {
  const deadline = Date.now() + 15_000;
  let unlock;
  while (!unlock) {
    try { unlock = acquireInitLock(dir, { waitForLock: false }); } catch (error) {
      if (error.code !== 'EBUSY' || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
  try { return await action(); } finally { unlock(); }
}

async function writeSnapshotRows(source, write, checkDeadline) {
  let rows = 0, length = 0, chunk = '', writeSeq = 0;
  const digest = createHash('sha256'), receipts = new Map();
  source.exec('BEGIN');
  try {
    for (const record of snapshot(source, checkDeadline)) {
      checkDeadline();
      const line = JSON.stringify(record) + '\n';
      digest.update(line);
      if (record.table) rows++;
      if (record.table === 'memory_writes') {
        receipts.set(record.row.id, record.row.seq);
        writeSeq = Math.max(writeSeq, record.row.seq);
      }
      chunk += line; length += bytes(line);
      if (length >= 256 * 1024 && source.dbPath !== ':memory:') {
        await write(chunk);
        chunk = ''; length = 0;
      }
    }
    checkDeadline();
    source.exec('COMMIT');
  } finally { if (source.isTransaction) source.exec('ROLLBACK'); }
  const sha256 = digest.digest('hex');
  await write(chunk + JSON.stringify({ rows, sha256 }) + '\n');
  return { rows, sha256, receipts, writeSeq };
}

async function writeSnapshot(db, temporary) {
  const source = db.dbPath === ':memory:' ? db : openMemoryDb(db.dbPath, { readOnly: true, waitForLock: false });
  if (isUnavailable(source)) throw source.error ?? memoryError('memory.backup_unavailable', 'Memory backup could not read the database');
  const expiresAt = performance.now() + SNAPSHOT_LIMIT;
  const timeoutError = () => memoryError('memory.backup_timeout', 'Memory backup snapshot exceeded its deadline');
  let fd, timer, pending, complete = false;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), SNAPSHOT_LIMIT); });
  const checkDeadline = () => { if (performance.now() >= expiresAt) throw timeoutError(); };
  const io = action => {
    checkDeadline();
    pending = Promise.resolve().then(action);
    return Promise.race([pending, deadline]);
  };
  try {
    await io(async () => { fd = await fsp.open(temporary, 'wx', 0o600); });
    const result = await writeSnapshotRows(source, chunk => io(() => fd.writeFile(chunk)), checkDeadline);
    await io(() => fd.sync());
    await io(() => fd.close());
    complete = true;
    return result;
  } finally {
    clearTimeout(timer);
    if (!complete) {
      // A stuck I/O call only owns the temporary file. Release SQLite and the backup lock while it settles.
      void Promise.resolve(pending).catch(() => {}).then(() => fd?.close())
        .finally(() => fsp.rm(temporary, { force: true })).catch(() => {});
    }
    if (source !== db) source.close();
  }
}

async function writeBackup(db, backupDir, { pruneRecovery, refreshPrevious }) {
  if (isUnavailable(db) || !backupDir) throw memoryError('memory.backup_unavailable', 'Memory backup has no open database or destination');
  const file = path.join(backupDir, CURRENT), previousFile = path.join(backupDir, PREVIOUS);
  const temporary = file + '.' + randomUUID() + '.tmp';
  const snapshot = await writeSnapshot(db, temporary);
  try {
    const current = await backupWrites(file);
    let previous;
    if (current?.sha256 !== snapshot.sha256) {
      if (current) {
        await copyBackup(file, previousFile, temporary + '.previous');
        previous = current;
      }
      await fsp.rename(temporary, file);
      syncDirectory(backupDir);
    }
    if (pruneRecovery || refreshPrevious) previous ??= await backupWrites(previousFile);
    if (refreshPrevious && previous?.sha256 !== snapshot.sha256) {
      await copyBackup(file, previousFile, temporary + '.previous');
      previous = snapshot;
    }
    // A receipt is still needed if recovery has to start from the retained older snapshot.
    if (pruneRecovery && db.spoolDir && db.backupDir && path.resolve(backupDir) === path.resolve(db.backupDir)) {
      await pruneRecoveryWrites(db.spoolDir, snapshot.receipts, previous?.receipts);
    }
    return { file, rows: snapshot.rows, writeSeq: snapshot.writeSeq };
  } finally { await fsp.rm(temporary, { force: true }); }
}

const exportsByDirectory = new Map();

function exportBackupJsonl(db, backupDir = db?.backupDir, { pruneRecovery = true, refreshPrevious = false } = {}) {
  const options = { pruneRecovery, refreshPrevious };
  if (!backupDir) return writeBackup(db, backupDir, options);
  const key = path.resolve(backupDir);
  const previous = exportsByDirectory.get(key);
  const job = (previous ?? Promise.resolve()).catch(() => {}).then(() => {
    if (db?.dbPath) checkSelfMemoryWrite(db.dbPath);
    if (pruneRecovery && db?.spoolDir) checkSelfMemoryWrite(db.spoolDir);
    return withBackupLock(backupDir, () => writeBackup(db, backupDir, options));
  }).then(result => {
    checkpointMemoryWal(db);
    return result;
  }).finally(() => {
    if (exportsByDirectory.get(key) === job) exportsByDirectory.delete(key);
  });
  exportsByDirectory.set(key, job);
  return job;
}

function restoreRows(db, text) {
  const columns = Object.fromEntries([...TABLES, ...HEADER_TABLES.map(([, table]) => table)]
    .map(table => [table, db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name)]));
  return runInTx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON; DROP INDEX idx_runs_active_task');
    let count, backupVersion;
    batchChangedPaths(db, indexed => {
      ({ rows: count } = readBackup(text, (record, version) => {
        backupVersion = version;
        if (!record || typeof record !== 'object') throw invalidBackup();
        const { table, row } = record;
        if (!Object.hasOwn(columns, table) || !row || Array.isArray(row) || typeof row !== 'object') throw invalidBackup();
        const expected = version === 1 && table === 'checks' ? columns.checks.filter(key => key !== 'code_fingerprint_inferred') : columns[table];
        if (expected.length !== Object.keys(row).length || !expected.every(key => Object.hasOwn(row, key))) throw invalidBackup();
        if (Object.values(row).some(value => value !== null && !['string', 'number'].includes(typeof value))) throw invalidBackup();
        if (table === 'timeline') row.kind = normalizeTimelineKind(row.kind, row.speaker_kind, row.provenance);
        insertRow(db, table, row);
        if (table === 'change_files') indexed.add(row.change_id);
      }));
    });
    if (backupVersion && backupVersion < 3) repairTimelineRounds(db);
    repairClaudeBackfills(db);
    repairTranscriptReplies(db);
    if (db.prepare('PRAGMA foreign_key_check').get()) throw invalidBackup();
    enforceSingleActiveRun(db);
    return count;
  });
}

async function restoreBackup(db, dir) {
  let invalid = 0;
  for (const name of [CURRENT, PREVIOUS]) {
    try {
      const file = path.join(dir, name), content = await fsp.readFile(file, 'utf8');
      return { restoredRows: restoreRows(db, content), usedBackup: file, invalidBackups: invalid };
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (!(error instanceof SyntaxError) && error.code !== 'memory.invalid_backup' && (error.errcode & 255) !== 19) throw error;
      invalid++;
    }
  }
  return { restoredRows: 0, usedBackup: null, invalidBackups: invalid };
}

function moveCorrupt(dbPath, temp, backupDir) {
  const corrupt = path.join(backupDir, 'corrupt-' + Date.now() + '-' + randomUUID() + '.db');
  const files = [];
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const from = dbPath + suffix;
      if (!fs.existsSync(from)) continue;
      fs.renameSync(from, corrupt + suffix);
      files.push([from, corrupt + suffix]);
    }
    fs.renameSync(temp, dbPath);
  } catch (error) {
    for (const [from, copy] of files.reverse()) fs.renameSync(copy, from);
    throw error;
  }
  return files.length ? corrupt : null;
}

function publishRebuild(dbPath, temp, backupDir) {
  const unlock = acquireInitLock(path.dirname(dbPath));
  const marker = recoveryMarkerOf(dbPath);
  try {
    const current = openMemoryDb(dbPath, { readOnly: true, quickCheck: true, inspectRecovery: true });
    if (current.available) {
      current.close();
      fs.rmSync(marker, { force: true });
      return { alreadyRecovered: true, corruptCopy: null };
    }
    if (!['memory_db_missing', 'memory_db_corrupt'].includes(current.reason)) {
      throw current.error ?? memoryError('memory.recovery_unavailable', 'Memory database could not be checked before recovery');
    }
    fs.writeFileSync(marker, 'Memory database recovery in progress\n', { mode: 0o600, flush: true });
    const corruptCopy = moveCorrupt(dbPath, temp, backupDir);
    fs.rmSync(marker, { force: true });
    return { alreadyRecovered: false, corruptCopy };
  } finally { unlock(); }
}

async function rebuild(dbPath, backupDir, legacyOpts) {
  const spoolDir = legacyOpts.spoolDir ?? path.dirname(backupDir);
  const temp = path.join(path.dirname(dbPath), 'memory.rebuild-' + randomUUID() + '.db');
  let db;
  try {
    db = openMemoryDb(temp, { backupDir, spoolDir, drain: false });
    if (isUnavailable(db)) throw db.error ?? memoryError('memory.recovery_unavailable', 'Memory database could not be rebuilt');
    const initial = await restoreBackup(db, backupDir);
    const apply = (op, payload) => applySpoolOperation(db, op, payload);
    // Leave pending files in place until a published database can acknowledge them.
    const archived = replayRecoveryWrites(db, spoolDir, apply), pending = drainSpool(db, spoolDir, apply, { archive: false });
    const imported = await importLegacyProject(db, legacyOpts);
    const extra = archived.failed ? replayRecoveryWrites(db, spoolDir, apply) : { applied: 0, failed: 0 };
    const final = drainSpool(db, spoolDir, apply, { archive: false });
    const replayed = archived.applied + pending.applied + extra.applied + final.applied;
    const pendingFailed = extra.failed + final.failed;
    const quarantined = (pending.quarantined ?? 0) + (final.quarantined ?? 0);
    const notice = createMemoryWriter(db, { spoolDir: null }).appendTimeline({
      kind: 'system_notice', speaker_kind: 'system', provenance: 'system_recovery', title: 'Project memory database recovered',
      body: 'Rebuilt the project memory database from available records. The damaged files were preserved.',
      metadata: { restoredRows: initial.restoredRows, replayed, pendingFailed, invalidBackups: initial.invalidBackups },
    });
    if (!notice?.inserted) throw memoryError('memory.recovery_unavailable', 'The database recovery record could not be stored');
    quickCheck(db);
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) throw memoryError('memory.recovery_busy', 'The rebuilt database could not be checkpointed');
    db.close(); db = null;
    const result = publishRebuild(dbPath, temp, backupDir);
    return { ...initial, ...result, replayed, pendingFailed, quarantined, imported };
  } finally {
    db?.close();
    for (const suffix of ['', '-wal', '-shm']) await fsp.rm(temp + suffix, { force: true });
  }
}

async function rebuildFromBackup(dbPath, backupDir, legacyOpts = {}) {
  checkSelfMemoryWrite(dbPath);
  if (legacyOpts.spoolDir) checkSelfMemoryWrite(legacyOpts.spoolDir);
  return withBackupLock(backupDir, () => rebuild(dbPath, backupDir, legacyOpts));
}

const watchFileName = (name, platform) => platform === 'win32' ? name.toLowerCase() : name;

function isMemoryDbFile(base, filename, platform = process.platform) {
  if (!filename) return true;
  const name = watchFileName(String(filename), platform), target = watchFileName(base, platform);
  return name === target || name === target + '-wal' || name === target + '-journal';
}

function watchMemoryWrites({ projects, getDb, backupDirOf, onError, dirty, pollMs, platform = process.platform }) {
  let fallbackTimer = null, stopped = false;
  const watchers = new Map(), fallbackIds = new Set();
  function syncFallback() {
    if (stopped || !fallbackIds.size) {
      if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
      return;
    }
    if (fallbackTimer) return;
    fallbackTimer = setInterval(() => {
      for (const id of fallbackIds) {
        const state = projects.get(id);
        if (state) check(id, state);
      }
    }, pollMs);
    fallbackTimer.unref?.();
  }
  function attachWatcher(id, state) {
    if (stopped || watchers.has(id)) return;
    const dbPath = getDb(id)?.dbPath;
    if (!dbPath || dbPath === ':memory:') return;
    const dir = path.dirname(dbPath), base = path.basename(dbPath);
    let target = dir;
    try { target = fs.realpathSync.native(dir); } catch {}
    try {
      const handle = fs.watch(target, { persistent: false }, (_type, filename) => {
        if (stopped || !isMemoryDbFile(base, filename, platform)) return;
        if (state.job) { state.recheck = true; return; }
        if (state.since == null && !state.loading) check(id, state, Date.now());
      });
      handle.on?.('error', () => {
        handle.close();
        if (watchers.get(id) === handle) watchers.delete(id);
        if (!stopped && projects.get(id) === state) { fallbackIds.add(id); syncFallback(); }
      });
      watchers.set(id, handle);
      fallbackIds.delete(id);
      syncFallback();
    } catch {
      fallbackIds.add(id);
      syncFallback();
    }
  }
  function check(id, state, since = state.checkedAt) {
    if (stopped || projects.get(id) !== state || state.checkedAt == null || state.loading || state.job) return;
    try {
      const db = getDb(id);
      if (isUnavailable(db)) return;
      if (!watchers.has(id)) attachWatcher(id, state);
      const { seq } = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM memory_writes').get();
      if (seq !== state.writeSeq) dirty(id, state, since);
      state.checkedAt = Date.now();
    } catch (error) { onError?.(id, error); }
  }
  return {
    check,
    start(id, state) {
      if (state.checkedAt != null) return state.loading;
      state.checkedAt = Date.now();
      const dir = backupDirOf(id);
      attachWatcher(id, state);
      state.loading = (dir ? backupWrites(path.join(dir, CURRENT)) : Promise.resolve(null))
        .then(snapshot => { state.writeSeq ??= snapshot?.writeSeq ?? 0; })
        .catch(error => { onError?.(id, error); })
        .finally(() => {
          state.loading = null;
          check(id, state);
        });
      return state.loading;
    },
    // A released project's watch ends here; a later start attaches a new one.
    forget(id) {
      watchers.get(id)?.close();
      watchers.delete(id);
      fallbackIds.delete(id);
      syncFallback();
    },
    dispose() {
      stopped = true;
      for (const handle of watchers.values()) handle.close();
      watchers.clear();
      fallbackIds.clear();
      syncFallback();
    },
  };
}

function createBackupScheduler({ getDb, backupDirOf, onError, debounceMs = 60_000, maxDelayMs = 600_000, pollMs = Math.min(debounceMs, maxDelayMs), platform = process.platform }) {
  const projects = new Map();
  let disposed = false;
  let flushing = false;
  const watcher = watchMemoryWrites({ projects, getDb, backupDirOf, onError, platform, dirty(id, state, since) {
    if (state.since != null && state.since <= since) return;
    state.since = since;
    schedule(id, state);
  }, pollMs: Math.max(1, Math.min(pollMs, maxDelayMs)) });
  function stateOf(id) {
    if (!projects.has(id)) projects.set(id, { since: null, timer: null, job: null, checkedAt: null, writeSeq: null, loading: null, recheck: false });
    return projects.get(id);
  }
  function schedule(id, state) {
    clearTimeout(state.timer);
    state.timer = null;
    if (disposed || projects.get(id) !== state || flushing || state.job || state.since == null) return;
    const wait = Math.max(0, Math.min(debounceMs, maxDelayMs - (Date.now() - state.since)));
    state.timer = setTimeout(() => { state.timer = null; void flush(id, state); }, wait);
    state.timer.unref?.();
  }
  function flush(id, state) {
    clearTimeout(state.timer);
    state.timer = null;
    if (state.job || state.since == null) return state.job;
    state.since = null;
    state.job = Promise.resolve().then(() => {
      const db = getDb(id);
      if (isUnavailable(db)) throw memoryError('memory.backup_unavailable', 'The project database is unavailable');
      return exportBackupJsonl(db, backupDirOf(id));
    }).then(({ writeSeq }) => {
      state.writeSeq = writeSeq;
    }).catch(error => {
      state.since ??= Date.now();
      onError?.(id, error);
    }).finally(() => {
      state.job = null;
      if (state.recheck) { state.recheck = false; watcher.check(id, state, Date.now()); }
      if (state.since == null && state.checkedAt == null) projects.delete(id);
      else if (!state.timer) schedule(id, state);
    });
    return state.job;
  }
  return {
    watch(id) {
      if (!disposed) return watcher.start(id, stateOf(id));
    },
    markDirty(id) {
      if (disposed) return;
      const state = stateOf(id);
      state.since ??= Date.now();
      schedule(id, state);
    },
    async flushAll(capMs = 1500) {
      flushing = true;
      let timer;
      try {
        const work = [...projects].map(async ([id, state]) => {
          if (state.since == null && state.loading) await state.loading;
          if (disposed) return;
          watcher.check(id, state);
          await flush(id, state);
        });
        await Promise.race([Promise.all(work), new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, capMs)); })]);
      } finally {
        clearTimeout(timer);
        flushing = false;
        for (const [id, state] of projects) schedule(id, state);
      }
    },
    // Ends one project's watch after its running export and its pending one, as an exit does for every project. A later
    // watch of the same project finds what changed since the last export from the export's own write number.
    async release(id) {
      const state = projects.get(id);
      if (!state) { watcher.forget(id); return; }
      await state.loading;
      await state.job;
      if (state.since != null && !disposed) await flush(id, state);
      clearTimeout(state.timer);
      watcher.forget(id);
      if (projects.get(id) === state) projects.delete(id);
    },
    dispose() {
      disposed = true;
      watcher.dispose();
      for (const state of projects.values()) clearTimeout(state.timer);
      projects.clear();
    },
  };
}

module.exports = { exportBackupJsonl, rebuildFromBackup, createBackupScheduler };
