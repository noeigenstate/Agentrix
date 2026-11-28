const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const {
  SCHEMA_VERSION, acquireInitLock, batchChangedPaths, bytes, drainSpool, insertRow, isUnavailable, memoryError,
  openMemoryDb, quickCheck, recoveryMarkerOf, replayRecoveryWrites, runInTx,
} = require('./db.cjs');
const { applySpoolOperation, createMemoryWriter } = require('./write.cjs');
const { importLegacyProject } = require('./import-legacy.cjs');

const FORMAT = 'agentrix.memory-backup';
const CURRENT = 'memory-backup.jsonl';
const PREVIOUS = 'memory-backup.1.jsonl';
const TABLES = [
  'meta', 'tasks', 'task_deps', 'runs', 'task_events', 'changes', 'change_files', 'change_tasks', 'change_links',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions', 'timeline', 'rules', 'memory_writes',
];
const invalidBackup = () => memoryError('memory.invalid_backup', 'Memory backup is incomplete or invalid');

function* snapshot(db) {
  yield { format: FORMAT, version: SCHEMA_VERSION };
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
      if (record?.format !== FORMAT || ![1, SCHEMA_VERSION].includes(record.version)) throw invalidBackup();
      version = record.version;
    } else if (typeof record?.sha256 === 'string') {
      if (record.rows !== rows || digest.digest('hex') !== record.sha256) throw invalidBackup();
      footerRead = true;
      continue;
    } else {
      if (typeof record?.table !== 'string') throw invalidBackup();
      apply?.(record, version);
      rows++;
    }
    digest.update(line + '\n');
  }
  if (!footerRead) throw invalidBackup();
  return rows;
}

async function keepPrevious(file, previous, temporary) {
  try {
    readBackup(await fsp.readFile(file, 'utf8'));
  } catch (error) {
    if (['ENOENT', 'memory.invalid_backup'].includes(error.code) || error instanceof SyntaxError) return;
    throw error;
  }
  try {
    await fsp.copyFile(file, temporary, fs.constants.COPYFILE_EXCL);
    const fd = await fsp.open(temporary, 'r+');
    try { await fd.sync(); } finally { await fd.close(); }
    await fsp.rename(temporary, previous);
  } finally { await fsp.rm(temporary, { force: true }); }
}

async function writeBackup(db, backupDir) {
  if (isUnavailable(db) || !backupDir) throw memoryError('memory.backup_unavailable', 'Memory backup has no open database or destination');
  await fsp.mkdir(backupDir, { recursive: true, mode: 0o700 });
  const file = path.join(backupDir, CURRENT), temporary = file + '.' + randomUUID() + '.tmp';
  const source = db.dbPath === ':memory:' ? db : openMemoryDb(db.dbPath, { readOnly: true });
  if (isUnavailable(source)) throw source.error ?? memoryError('memory.backup_unavailable', 'Memory backup could not read the database');
  try {
    const fd = await fsp.open(temporary, 'wx', 0o600);
    let rows = 0, length = 0, chunk = '';
    const digest = createHash('sha256');
    try {
      source.exec('BEGIN');
      for (const record of snapshot(source)) {
        const line = JSON.stringify(record) + '\n';
        digest.update(line);
        if (record.table) rows++;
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
    await keepPrevious(file, path.join(backupDir, PREVIOUS), temporary + '.previous');
    await fsp.rename(temporary, file);
    return { file, rows };
  } finally {
    if (source !== db) source.close();
    await fsp.rm(temporary, { force: true });
  }
}

const exportsByDirectory = new Map();

function exportBackupJsonl(db, backupDir = db?.backupDir) {
  if (!backupDir) return writeBackup(db, backupDir);
  const key = path.resolve(backupDir);
  const previous = exportsByDirectory.get(key);
  const job = (previous ?? Promise.resolve()).catch(() => {}).then(() => writeBackup(db, backupDir)).finally(() => {
    if (exportsByDirectory.get(key) === job) exportsByDirectory.delete(key);
  });
  exportsByDirectory.set(key, job);
  return job;
}

function restoreRows(db, text) {
  const columns = Object.fromEntries(TABLES.map(table => [table, db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name)]));
  return runInTx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    let count;
    batchChangedPaths(db, indexed => {
      count = readBackup(text, (record, version) => {
        if (!record || typeof record !== 'object') throw invalidBackup();
        const { table, row } = record;
        if (!Object.hasOwn(columns, table) || !row || Array.isArray(row) || typeof row !== 'object') throw invalidBackup();
        const expected = version === 1 && table === 'checks' ? columns.checks.filter(key => key !== 'code_fingerprint_inferred') : columns[table];
        if (expected.length !== Object.keys(row).length || !expected.every(key => Object.hasOwn(row, key))) throw invalidBackup();
        if (Object.values(row).some(value => value !== null && !['string', 'number'].includes(typeof value))) throw invalidBackup();
        insertRow(db, table, row);
        if (table === 'change_files') indexed.add(row.change_id);
      });
    });
    if (db.prepare('PRAGMA foreign_key_check').get()) throw invalidBackup();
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

async function rebuildFromBackup(dbPath, backupDir, legacyOpts = {}) {
  const spoolDir = legacyOpts.spoolDir ?? path.dirname(backupDir);
  await fsp.mkdir(backupDir, { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(dbPath), 'memory.rebuild-' + randomUUID() + '.db');
  let db;
  try {
    db = openMemoryDb(temp, { backupDir, spoolDir, drain: false });
    if (isUnavailable(db)) throw db.error ?? memoryError('memory.recovery_unavailable', 'Memory database could not be rebuilt');
    const initial = await restoreBackup(db, backupDir);
    const apply = (op, payload) => applySpoolOperation(db, op, payload);
    const archived = replayRecoveryWrites(db, spoolDir, apply), pending = drainSpool(db, spoolDir, apply);
    const imported = await importLegacyProject(db, legacyOpts);
    const extra = archived.failed ? replayRecoveryWrites(db, spoolDir, apply) : { applied: 0, failed: 0 };
    const final = drainSpool(db, spoolDir, apply);
    const replayed = archived.applied + pending.applied + extra.applied + final.applied;
    const pendingFailed = extra.failed + final.failed;
    runInTx(db, () => db.exec("INSERT INTO search_index(search_index) VALUES('rebuild')"));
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

function createBackupScheduler({ getDb, backupDirOf, onError, debounceMs = 60_000, maxDelayMs = 600_000 }) {
  const projects = new Map();
  let disposed = false;
  let flushing = false;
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
    }).catch(error => {
      state.since ??= Date.now();
      onError?.(id, error);
    }).finally(() => {
      state.job = null;
      if (state.since == null) projects.delete(id);
      else schedule(id, state);
    });
    return state.job;
  }
  return {
    markDirty(id) {
      if (disposed) return;
      if (!projects.has(id)) projects.set(id, { since: Date.now(), timer: null, job: null });
      const state = projects.get(id);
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
      for (const state of projects.values()) clearTimeout(state.timer);
      projects.clear();
    },
  };
}

module.exports = { exportBackupJsonl, rebuildFromBackup, createBackupScheduler };
