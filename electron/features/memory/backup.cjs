const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const {
  SCHEMA_VERSION, acquireInitLock, batchChangedPaths, bytes, checkpointMemoryWal, checkSelfMemoryWrite, drainSpool, enforceSingleActiveRun, insertRow,
  hasRunFacts, isUnavailable, memoryError, normalizeTimelineKind, openMemoryDb, quickCheck, recoveryMarkerOf, replayRecoveryWrites, runInTx, syncDirectory,
} = require('./db.cjs');
const { applySpoolOperation, createMemoryWriter, repairTimelineRounds, repairClaudeBackfills } = require('./write.cjs');
const { importLegacyProject } = require('./import-legacy.cjs');

const FORMAT = 'agentrix.memory-backup';
const CURRENT = 'memory-backup.jsonl';
const PREVIOUS = 'memory-backup.1.jsonl';
const TABLES = [
  'meta', 'tasks', 'task_deps', 'runs', 'task_events', 'changes', 'change_files', 'change_tasks', 'change_links',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions', 'timeline', 'timeline_aliases', 'rules', 'memory_writes',
];
const invalidBackup = () => memoryError('memory.invalid_backup', 'Memory backup is incomplete or invalid');

function* snapshot(db) {
  // 1.6.8 accepts extra header fields and includes them in its checksum. Its table rows use a fixed list.
  const runFacts = hasRunFacts(db) ? db.prepare('SELECT * FROM run_facts ORDER BY rowid').all() : [];
  yield { format: FORMAT, version: SCHEMA_VERSION, ...(runFacts.length ? { runFacts } : {}) };
  for (const table of TABLES) {
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) yield { table, row };
  }
}

function readBackup(text, apply) {
  if (!text.endsWith('\n')) throw invalidBackup();
  const digest = createHash('sha256');
  let version, footerRead = false, rows = 0;
  for (const line of text.slice(0, -1).split('\n')) {
    if (footerRead) throw invalidBackup();
    const record = JSON.parse(line);
    if (version === undefined) {
      if (record?.format !== FORMAT || !Number.isInteger(record.version) || record.version < 1 || record.version > SCHEMA_VERSION) throw invalidBackup();
      version = record.version;
      if (record.runFacts !== undefined) {
        if (version !== 5 || !Array.isArray(record.runFacts)) throw invalidBackup();
        if (apply) for (const row of record.runFacts) apply({ table: 'run_facts', row }, version);
      }
    } else if (typeof record?.sha256 === 'string') {
      if (record.rows !== rows || digest.digest('hex') !== record.sha256) throw invalidBackup();
      footerRead = true;
      continue;
    } else {
      if (!TABLES.includes(record?.table)) throw invalidBackup();
      apply?.(record, version);
      rows++;
    }
    digest.update(line + '\n');
  }
  if (!footerRead) throw invalidBackup();
  return rows;
}

async function backupWrites(file) {
  const receipts = new Set();
  let writeSeq = 0;
  try {
    readBackup(await fsp.readFile(file, 'utf8'), ({ table, row }) => {
      if (table !== 'memory_writes') return;
      if (typeof row?.id !== 'string' || !Number.isSafeInteger(row.seq) || row.seq < 1) throw invalidBackup();
      receipts.add(row.id);
      writeSeq = Math.max(writeSeq, row.seq);
    });
    return { receipts, writeSeq };
  } catch (error) {
    if (['ENOENT', 'memory.invalid_backup'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function keepPrevious(file, previous, temporary) {
  const current = await backupWrites(file);
  if (!current) return (await backupWrites(previous))?.receipts;
  try {
    await fsp.copyFile(file, temporary, fs.constants.COPYFILE_EXCL);
    const fd = await fsp.open(temporary, 'r+');
    try { await fd.sync(); } finally { await fd.close(); }
    await fsp.rename(temporary, previous);
  } finally { await fsp.rm(temporary, { force: true }); }
  return current.receipts;
}

async function pruneRecoveryWrites(spoolDir, current, previous) {
  if (!previous?.size || !current.size) return;
  const folder = path.join(spoolDir, 'recovery-writes');
  let files;
  try { files = await fsp.readdir(folder, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let changed = false;
  for (const entry of files) {
    if (!entry.isFile()) continue;
    const id = /^\d{16}-\d{13}-\d+-\d{8}-(.+)\.json$/.exec(entry.name)?.[1];
    if (!id || !current.has(id) || !previous.has(id)) continue;
    const file = path.join(folder, entry.name);
    try {
      const row = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (row?.version === 1 && row.id === id) { await fsp.unlink(file); changed = true; }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  if (changed) syncDirectory(folder);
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

async function writeBackup(db, backupDir, pruneRecovery) {
  if (isUnavailable(db) || !backupDir) throw memoryError('memory.backup_unavailable', 'Memory backup has no open database or destination');
  const file = path.join(backupDir, CURRENT), temporary = file + '.' + randomUUID() + '.tmp';
  const source = db.dbPath === ':memory:' ? db : openMemoryDb(db.dbPath, { readOnly: true });
  if (isUnavailable(source)) throw source.error ?? memoryError('memory.backup_unavailable', 'Memory backup could not read the database');
  try {
    const fd = await fsp.open(temporary, 'wx', 0o600);
    let rows = 0, length = 0, chunk = '', writeSeq = 0;
    const digest = createHash('sha256'), receipts = new Set();
    try {
      source.exec('BEGIN');
      for (const record of snapshot(source)) {
        const line = JSON.stringify(record) + '\n';
        digest.update(line);
        if (record.table) rows++;
        if (record.table === 'memory_writes') {
          receipts.add(record.row.id);
          writeSeq = Math.max(writeSeq, record.row.seq);
        }
        chunk += line; length += bytes(line);
        if (length >= 256 * 1024 && source !== db) {
          await fd.writeFile(chunk);
          chunk = ''; length = 0;
        }
      }
      source.exec('COMMIT');
      await fd.writeFile(chunk + JSON.stringify({ rows, sha256: digest.digest('hex') }) + '\n');
      await fd.sync();
    } finally {
      if (source.isTransaction) source.exec('ROLLBACK');
      await fd.close();
    }
    const previous = await keepPrevious(file, path.join(backupDir, PREVIOUS), temporary + '.previous');
    await fsp.rename(temporary, file);
    syncDirectory(backupDir);
    // A receipt is still needed if recovery has to start from the retained older snapshot.
    if (pruneRecovery && db.spoolDir && db.backupDir && path.resolve(backupDir) === path.resolve(db.backupDir)) {
      await pruneRecoveryWrites(db.spoolDir, receipts, previous);
    }
    return { file, rows, writeSeq };
  } finally {
    if (source !== db) source.close();
    await fsp.rm(temporary, { force: true });
  }
}

const exportsByDirectory = new Map();

function exportBackupJsonl(db, backupDir = db?.backupDir, { pruneRecovery = true } = {}) {
  if (!backupDir) return writeBackup(db, backupDir, pruneRecovery);
  const key = path.resolve(backupDir);
  const previous = exportsByDirectory.get(key);
  const job = (previous ?? Promise.resolve()).catch(() => {}).then(() => {
    if (db?.dbPath) checkSelfMemoryWrite(db.dbPath);
    if (pruneRecovery && db?.spoolDir) checkSelfMemoryWrite(db.spoolDir);
    return withBackupLock(backupDir, () => writeBackup(db, backupDir, pruneRecovery));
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
  const columns = Object.fromEntries([...TABLES, 'run_facts'].map(table => [table, db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name)]));
  return runInTx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON; DROP INDEX idx_runs_active_task');
    let count, backupVersion;
    batchChangedPaths(db, indexed => {
      count = readBackup(text, (record, version) => {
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
      });
    });
    if (backupVersion && backupVersion < 3) repairTimelineRounds(db);
    repairClaudeBackfills(db);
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
    return { ...initial, ...result, replayed, pendingFailed, imported };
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

function watchMemoryWrites({ projects, getDb, backupDirOf, onError, dirty, pollMs }) {
  let timer, stopped = false;
  function check(id, state) {
    if (stopped || state.checkedAt == null || state.loading || state.job) return;
    try {
      const db = getDb(id);
      if (isUnavailable(db)) return;
      const { seq } = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM memory_writes').get();
      if (seq !== state.writeSeq) dirty(id, state, state.checkedAt);
      state.checkedAt = Date.now();
    } catch (error) { onError?.(id, error); }
  }
  return {
    start(id, state) {
      if (state.checkedAt != null) return state.loading;
      state.checkedAt = Date.now();
      const dir = backupDirOf(id);
      state.loading = (dir ? backupWrites(path.join(dir, CURRENT)) : Promise.resolve(null))
        .then(snapshot => { state.writeSeq ??= snapshot?.writeSeq ?? 0; })
        .catch(error => { onError?.(id, error); })
        .finally(() => {
          state.loading = null;
          check(id, state);
        });
      timer ??= setInterval(() => {
        for (const [id, state] of projects) check(id, state);
      }, pollMs);
      timer.unref?.();
      return state.loading;
    },
    dispose() { stopped = true; clearInterval(timer); },
  };
}

function createBackupScheduler({ getDb, backupDirOf, onError, debounceMs = 60_000, maxDelayMs = 600_000, pollMs = Math.min(debounceMs, maxDelayMs) }) {
  const projects = new Map();
  let disposed = false;
  let flushing = false;
  const watcher = watchMemoryWrites({ projects, getDb, backupDirOf, onError, dirty(id, state, since) {
    if (state.since != null && state.since <= since) return;
    state.since = since;
    schedule(id, state);
  }, pollMs: Math.max(1, Math.min(pollMs, maxDelayMs)) });
  function stateOf(id) {
    if (!projects.has(id)) projects.set(id, { since: null, timer: null, job: null, checkedAt: null, writeSeq: null, loading: null });
    return projects.get(id);
  }
  function schedule(id, state) {
    clearTimeout(state.timer);
    if (disposed || flushing || state.job || state.since == null) return;
    const wait = Math.max(0, Math.min(debounceMs, maxDelayMs - (Date.now() - state.since)));
    state.timer = setTimeout(() => { void flush(id, state); }, wait);
    state.timer.unref?.();
  }
  function flush(id, state) {
    clearTimeout(state.timer);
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
      if (state.since == null && state.checkedAt == null) projects.delete(id);
      else schedule(id, state);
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
        const work = [...projects].map(([id, state]) => flush(id, state));
        await Promise.race([Promise.all(work), new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, capMs)); })]);
      } finally {
        clearTimeout(timer);
        flushing = false;
        for (const [id, state] of projects) schedule(id, state);
      }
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
