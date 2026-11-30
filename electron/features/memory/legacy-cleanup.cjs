const fs = require('node:fs');
const path = require('node:path');
const { exportBackupJsonl } = require('./backup.cjs');
const { isUnavailable, runInTx, syncDirectory } = require('./db.cjs');
const { legacyKind, regularStamp } = require('./legacy-files.cjs');

const cleanupKey = 'legacy.cleanup';
const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const cleanupOrder = { 'memory.md': 0, 'memory.legacy.md': 1, 'memory.jsonl': 3, 'journal.jsonl': 4 };

function checkBoard(teamDir) {
  const board = path.join(teamDir, 'board');
  try {
    const directory = stat(board);
    if (!directory) return null;
    if (!directory.isDirectory()) return 'board_unreadable';
    for (const name of fs.readdirSync(board)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(board, name);
      if (!stat(file)?.isFile()) return 'board_unreadable';
      const { pid } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) return 'board_unreadable';
      try { process.kill(pid, 0); return 'live_role'; }
      catch (error) {
        if (error.code === 'EPERM') return 'live_role';
        if (error.code !== 'ESRCH') return 'board_unreadable';
      }
    }
  } catch { return 'board_unreadable'; }
  return null;
}

function removeVerifiedFile(teamDir, file) {
  const target = path.join(teamDir, file.name);
  try {
    // Older processes can still append between the stat and unlink system calls. Keep them adjacent.
    if (!file.stamp || regularStamp(stat(target)) !== file.stamp) return 'changed';
    fs.unlinkSync(target);
    return null;
  } catch { return 'unlink_failed'; }
}

function saveCleanup(db, files) {
  const value = JSON.stringify({ files });
  db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .run(cleanupKey, value, Date.now());
}

async function refreshBackups(db) {
  // Legacy imports have no recovery-write receipts. Both retained text copies must cover the files about to be removed.
  const options = { pruneRecovery: false };
  await exportBackupJsonl(db, db.backupDir, options);
  await exportBackupJsonl(db, db.backupDir, options);
}

async function cleanupLegacyFiles(db, teamDir, files, refreshBackup = () => refreshBackups(db)) {
  if (isUnavailable(db) || !teamDir || !files.length) return [];
  const results = files.filter(file => path.basename(file.name) === file.name && legacyKind(file.name)).map(file => {
    const reason = file.reason ?? (file.malformed ? 'malformed' : file.missing || file.entries !== file.mapped + file.retired ? 'missing_projection' : null);
    return { ...file, reason, status: reason ? 'kept' : 'pending' };
  }).sort((left, right) => (cleanupOrder[left.name] ?? 2) - (cleanupOrder[right.name] ?? 2));
  const ready = results.filter(file => !file.reason);
  let blocked = ready.length ? checkBoard(teamDir) : null;
  if (ready.length && !blocked) {
    saveCleanup(db, results);
    try { await refreshBackup(); }
    catch { blocked = 'backup_failed'; }
  }
  runInTx(db, () => {
    if (ready.length && !blocked) {
      try { blocked = stat(teamDir)?.isDirectory() ? checkBoard(teamDir) : 'changed'; }
      catch { blocked = 'changed'; }
    }
    for (const file of ready) {
      file.reason = blocked || removeVerifiedFile(teamDir, file);
      file.status = file.reason ? 'kept' : 'deleted';
    }
    saveCleanup(db, results);
  });
  if (ready.some(file => file.status === 'deleted')) syncDirectory(teamDir);
  return results;
}

module.exports = { cleanupLegacyFiles };
