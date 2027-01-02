const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');
const {
  SCHEMA_VERSION, acquireInitLock, batchChangedPaths, bytes, checkpointMemoryWal, checkSelfMemoryWrite, drainSpool, enforceSingleActiveRun, insertRow,
  hasRunFacts, hasTeamEntries, isUnavailable, memoryError, normalizeTimelineKind, openMemoryDb, quickCheck, recoveryMarkerOf, recoveryOrphans,
  replayRecoveryWrites, runInTx, syncDirectory,
} = require('./db.cjs');
const { applySpoolOperation, createMemoryWriter, repairTimelineRounds, repairClaudeBackfills, repairTranscriptReplies } = require('./write.cjs');
const { importLegacyProject } = require('./import-legacy.cjs');
const { processAlive } = require('../team/run-liveness.cjs');

const FORMAT = 'agentrix.memory-backup';
const CURRENT = 'memory-backup.jsonl';
const PREVIOUS = 'memory-backup.1.jsonl';
const SNAPSHOT_LIMIT = 15_000;
const TABLES = [
  'meta', 'tasks', 'task_deps', 'runs', 'task_events', 'changes', 'change_files', 'change_tasks', 'change_links',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions', 'timeline', 'timeline_aliases', 'rules', 'memory_writes',
];
const invalidBackup = () => memoryError('memory.invalid_backup', 'Memory backup is incomplete or invalid');
const CHUNK_BYTES = 256 * 1024;
const MIB = 1024 * 1024;
// Layout 2 streams run facts and team memory as rows after TABLES. Team entries precede their anchors and events. Stage marks (db.cjs) are left out:
// an older release refuses a whole backup that names a table it does not know, and the record does without them.
const BACKUP_LAYOUT = 2;
const EXTRA_TABLES = ['run_facts', 'team_entries', 'team_entry_anchors', 'team_entry_events'];
const EXTRA_PRESENT = { run_facts: hasRunFacts, team_entries: hasTeamEntries, team_entry_anchors: hasTeamEntries, team_entry_events: hasTeamEntries };
const BODY_TABLES = { 1: TABLES, 2: [...TABLES, ...EXTRA_TABLES] };
// Layout 1 (no backupVersion) carried those tables in the checksummed header.
// A backup an older release wrote may also carry the retired keyed memories there; restore reads past them.
const HEADER_TABLES = [['runFacts', 'run_facts'], ['teamEntries', 'team_entries'], ['teamEntryAnchors', 'team_entry_anchors'], ['teamEntryEvents', 'team_entry_events']];
const HEADER_FIELDS = [...HEADER_TABLES.map(([field]) => field), 'memoryKeyRevisions', 'memoryKeyEdits'];

function* snapshot(db, checkDeadline) {
  yield { format: FORMAT, version: SCHEMA_VERSION, backupVersion: BACKUP_LAYOUT };
  for (const table of [...TABLES, ...EXTRA_TABLES.filter(table => EXTRA_PRESENT[table](db))]) {
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) {
      checkDeadline();
      yield { table, row };
    }
  }
}

function backupLayout(header) {
  if (header?.format !== FORMAT || !Number.isInteger(header.version) || header.version < 1 || header.version > SCHEMA_VERSION) throw invalidBackup();
  const layout = header.backupVersion ?? 1, fields = HEADER_FIELDS.filter(field => header[field] !== undefined);
  if (layout === 1 && fields.every(field => header.version === 5 && Array.isArray(header[field]))) return 1;
  if (layout === 2 && header.version >= 5 && !fields.length) return 2;
  throw invalidBackup();
}

function backupReader(apply) {
  const digest = createHash('sha256');
  let version, layout, sha256, rows = 0;
  return {
    line(line) {
      if (sha256) throw invalidBackup();
      const record = JSON.parse(line);
      if (layout === undefined) {
        layout = backupLayout(record);
        version = record.version;
        if (apply && layout === 1) for (const [field, table] of HEADER_TABLES) for (const row of record[field] ?? []) apply({ table, row }, version);
      } else if (typeof record?.sha256 === 'string') {
        if (record.rows !== rows || digest.digest('hex') !== record.sha256) throw invalidBackup();
        sha256 = record.sha256;
        return;
      } else {
        if (!BODY_TABLES[layout].includes(record?.table)) throw invalidBackup();
        apply?.(record, version);
        rows++;
      }
      digest.update(line + '\n');
    },
    end() {
      if (!sha256) throw invalidBackup();
      return { rows, sha256 };
    },
  };
}

// Splits decoded chunks into lines; the text must end with a newline.
function lineSplitter(onLine) {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  const push = text => {
    let end = text.indexOf('\n'), start;
    if (end === -1) { rest += text; return; }
    onLine(rest + text.slice(0, end));
    for (start = end + 1; (end = text.indexOf('\n', start)) !== -1; start = end + 1) onLine(text.slice(start, end));
    rest = text.slice(start);
  };
  return {
    write: buffer => push(decoder.write(buffer)),
    end() {
      push(decoder.end());
      if (rest) throw invalidBackup();
    },
  };
}

async function readBackupStream(file, apply) {
  const reader = backupReader(apply), lines = lineSplitter(reader.line);
  for await (const buffer of fs.createReadStream(file, { highWaterMark: CHUNK_BYTES })) lines.write(buffer);
  lines.end();
  return reader.end();
}

function readBackupSync(file, apply) {
  const reader = backupReader(apply), lines = lineSplitter(reader.line);
  const fd = fs.openSync(file, 'r'), buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  try {
    for (let read; (read = fs.readSync(fd, buffer, 0, CHUNK_BYTES, null)) > 0;) lines.write(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  lines.end();
  return reader.end();
}

const WINDOWS_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_RETRY_BUDGET_MS = 750;
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CONFLICT_QUARANTINE_SUFFIX = new RegExp(`-memory\\.conflicting_record-${UUID_PATTERN}$`, 'i');
// Releases before 1.7.2 named the temporary without the process that wrote it.
const BACKUP_TEMP = new RegExp(`^memory-backup\\.jsonl\\.(?:${UUID_PATTERN}\\.tmp|(\\d+)-${UUID_PATTERN}\\.tmp(?:\\.previous)?)$`, 'i');
const RETENTION_TEMP = new RegExp(`^\\.retention-state\\.(\\d+)-${UUID_PATTERN}\\.tmp$`, 'i');
const REBUILD_TEMP = new RegExp(`^memory\\.rebuild-(\\d+)-${UUID_PATTERN}\\.db(?:-wal|-shm)?$`, 'i');
// Far past any export, which gives up its snapshot after SNAPSHOT_LIMIT.
const UNOWNED_TEMP_AGE_MS = 24 * 60 * 60 * 1000;
const activeTemps = new Set();
const tempTag = () => `${process.pid}-${randomUUID()}`;
const hashText = value => createHash('sha256').update(value).digest('hex');
const validStamp = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const shapeKeys = input => Object.fromEntries(Object.entries(input).map(([key, value]) => [key.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), value]));

function runDigest(row) {
  return {
    endedAt: row.ended_at ?? null,
    endReason: row.end_reason ?? null,
    exitCode: row.exit_code ?? null,
    providerSessionId: row.provider_session_id ?? null,
    answerSource: row.answer_source ?? null,
    answerHash: row.answer_text == null ? null : hashText(row.answer_text),
    findingsHash: hashText(row.findings_json ?? '[]'),
  };
}

function handbackMatchesBackup(row, runs) {
  const raw = row?.payload?.args?.[0];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const input = shapeKeys(raw), runId = input.run_id ?? input.id;
  const stored = typeof runId === 'string' && runId ? runs?.get(runId) : null;
  if (!stored || stored.endedAt == null) return false;
  const answer = input.answer_text ?? input.answer ?? null;
  if (answer != null && typeof answer !== 'string') return false;
  if (answer == null ? stored.answerHash !== null : stored.answerHash !== hashText(answer)) return false;
  if (stored.answerSource !== (input.answer_source ?? (answer == null ? 'none' : 'final-text'))) return false;
  if (stored.endReason !== (input.end_reason ?? input.reason ?? 'unknown')) return false;
  if (input.exit_code != null && stored.exitCode !== input.exit_code) return false;
  if (input.provider_session_id != null && stored.providerSessionId !== input.provider_session_id) return false;
  const ended = validStamp(input.ended_at ?? input.at) ?? validStamp(row.payload?.at);
  if (ended != null && stored.endedAt !== ended) return false;
  let findings = input.findings_json ?? input.findings ?? [];
  if (typeof findings === 'string') { try { findings = JSON.parse(findings); } catch { return false; } }
  return Array.isArray(findings) && stored.findingsHash === hashText(JSON.stringify(findings));
}

async function backupWrites(file) {
  const receipts = new Map(), runs = new Map();
  let writeSeq = 0;
  try {
    const snapshot = await readBackupStream(file, ({ table, row }) => {
      if (table === 'runs' && typeof row?.id === 'string') { runs.set(row.id, runDigest(row)); return; }
      if (table !== 'memory_writes') return;
      if (typeof row?.id !== 'string' || !Number.isSafeInteger(row.seq) || row.seq < 1) throw invalidBackup();
      receipts.set(row.id, row.seq);
      writeSeq = Math.max(writeSeq, row.seq);
    });
    return { ...snapshot, receipts, runs, writeSeq };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'memory.invalid_backup'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

function createWindowsRetry({ platform = process.platform, budgetMs = WINDOWS_RETRY_BUDGET_MS, signal } = {}) {
  let remainingMs = Math.max(0, budgetMs);
  return async function retry(operation) {
    for (let attempt = 0; ; attempt++) {
      try { return await operation(); }
      catch (error) {
        if (platform !== 'win32' || !WINDOWS_RETRY_CODES.has(error?.code) || signal?.aborted || remainingMs <= 0 || attempt >= 5) throw error;
        const waitMs = Math.min((attempt + 1) * 50, 250, remainingMs);
        const started = performance.now();
        try { await delay(waitMs, undefined, signal ? { signal } : undefined); }
        catch (abortError) {
          if (abortError?.name === 'AbortError' || signal?.aborted) throw error;
          throw abortError;
        }
        remainingMs = Math.max(0, remainingMs - Math.max(waitMs, performance.now() - started));
      }
    }
  };
}

function canSweepTemp(file, pid, isAlive = processAlive) {
  return !activeTemps.has(file) && (pid === process.pid || isAlive(pid) === false);
}

// Without a process number only the age tells that nobody writes the file any more.
async function isOldTemp(file) {
  const info = await fsp.stat(file).catch(() => null);
  return Boolean(info) && Date.now() - info.mtimeMs > UNOWNED_TEMP_AGE_MS;
}

async function sweepStaleTemps(dir, pattern, isAlive = processAlive) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = pattern.exec(entry.name);
    if (!match) continue;
    const file = path.join(dir, entry.name);
    if (match[1] ? canSweepTemp(file, Number(match[1]), isAlive) : await isOldTemp(file)) await fsp.rm(file, { force: true }).catch(() => {});
  }
}

// `link` is for a current backup about to be replaced: it is already flushed, and backups are only ever replaced by rename,
// so the linked file keeps its content. A folder that refuses links gets a copy. A second copy of a backup that stays is never
// linked: one damaged file would then be both generations.
async function copyBackup(file, previous, temporary, retry = createWindowsRetry(), { link = false } = {}) {
  activeTemps.add(temporary);
  try {
    const linked = link && await fsp.link(file, temporary).then(() => true, () => false);
    if (!linked) {
      await fsp.copyFile(file, temporary, fs.constants.COPYFILE_EXCL);
      const fd = await fsp.open(temporary, 'r+');
      try { await fd.sync(); } finally { await fd.close(); }
    }
    await retry(() => fsp.rename(temporary, previous));
    syncDirectory(path.dirname(previous));
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    activeTemps.delete(temporary);
  }
}

async function pruneRecoveryFolder(folder, current, previous, reused, orphaned, retry = createWindowsRetry()) {
  let files;
  try { files = await fsp.readdir(folder, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let changed = false;
  for (const entry of files) {
    if (!entry.isFile()) continue;
    const match = /^(\d{16})-\d{13}-\d+-\d{8}-(.+)\.json$/.exec(entry.name);
    if (!match) continue;
    const [, seqText, rawId] = match, fileSeq = Number(seqText);
    const exactCovered = current.receipts.get(rawId) === fileSeq && previous.receipts.get(rawId) === fileSeq;
    const quarantinedId = !exactCovered && CONFLICT_QUARANTINE_SUFFIX.test(rawId) ? rawId.replace(CONFLICT_QUARANTINE_SUFFIX, '') : null;
    const quarantinedCovered = Boolean(quarantinedId && current.receipts.get(quarantinedId) === fileSeq && previous.receipts.get(quarantinedId) === fileSeq);
    const collision = Boolean(orphaned && reused.has(fileSeq) && !current.receipts.has(rawId) && !previous.receipts.has(rawId));
    if (!exactCovered && !quarantinedCovered && !collision) continue;
    const file = path.join(folder, entry.name);
    try {
      const row = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (exactCovered) {
        if (row?.version !== 1 || row.id !== rawId || typeof row.op !== 'string' || row.payload?.id !== undefined && row.payload.id !== rawId) continue;
        await retry(() => fsp.unlink(file));
      } else if (quarantinedCovered) {
        if (row?.version !== 1 || row.op !== 'finalizeRun' || row.id !== quarantinedId || row.payload?.id !== quarantinedId) continue;
        if (!handbackMatchesBackup(row, current.runs) || !handbackMatchesBackup(row, previous.runs)) continue;
        await retry(() => fsp.unlink(file));
      } else {
        if (row?.version !== 1 || row.id !== rawId) continue;
        // A reused sequence proves these are different writes. Keep the unconfirmed file eligible for recovery.
        await fsp.mkdir(orphaned, { recursive: true, mode: 0o700 });
        const target = path.join(orphaned, entry.name);
        if (fs.existsSync(target)) continue;
        await retry(() => fsp.rename(file, target));
        syncDirectory(orphaned);
      }
      changed = true;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  if (changed) syncDirectory(folder);
}

async function pruneRecoveryWrites(spoolDir, current, previous, retry = createWindowsRetry()) {
  if (!previous?.receipts?.size || !current?.receipts?.size) return;
  const reused = new Set();
  for (const [id, seq] of current.receipts) if (previous.receipts.get(id) === seq) reused.add(seq);
  const orphaned = recoveryOrphans(spoolDir);
  await pruneRecoveryFolder(path.dirname(orphaned), current, previous, reused, orphaned, retry);
  await pruneRecoveryFolder(orphaned, current, previous, reused, null, retry);
}

// Bounds recovery-writes/ and its orphaned/ folder while exports fail. pending-writes/ and quarantined-writes/ are never touched.
const RECOVERY_BUDGET = {
  softMaxFiles: 512, softMaxBytes: 16 * MIB, hardMaxFiles: 1024, hardMaxBytes: 32 * MIB, lowWaterFiles: 768, lowWaterBytes: 24 * MIB, minRetainedFiles: 128,
  orphanedHardMaxFiles: 256, orphanedHardMaxBytes: 8 * MIB, orphanedLowWaterFiles: 192, orphanedLowWaterBytes: 6 * MIB,
};
const RECOVERY_NAME = /^(\d{16})-.+\.json$/;
const retentionFile = spoolDir => path.join(spoolDir, 'recovery-writes', '.retention-state');

function recoverySpool(db, backupDir) {
  const spoolDir = db?.spoolDir;
  return spoolDir && backupDir && db.backupDir && path.resolve(backupDir) === path.resolve(db.backupDir) ? spoolDir : null;
}

// `afterSeq` leaves out the receipts a backup already covers before their size is read.
async function recoveryFiles(folder, afterSeq = null) {
  let entries;
  try { entries = await fsp.readdir(folder, { withFileTypes: true }); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return []; throw error; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    if (afterSeq !== null && !(Number(RECOVERY_NAME.exec(entry.name)?.[1]) > afterSeq)) continue;
    try { files.push({ name: entry.name, size: (await fsp.stat(path.join(folder, entry.name))).size }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return files.sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
}

const totalBytes = files => files.reduce((sum, file) => sum + file.size, 0);
const overBudget = (files, maxFiles, maxBytes) => files.length > maxFiles || totalBytes(files) > maxBytes;

// Deletes the oldest receipts by sequence down to the low water mark and always keeps the newest ones.
async function evictOldest(folder, [maxFiles, maxBytes, lowFiles, lowBytes], minRetained, retry = createWindowsRetry()) {
  const files = await recoveryFiles(folder);
  if (!overBudget(files, maxFiles, maxBytes)) return { count: 0, upToSeq: 0 };
  const candidates = files.filter(file => RECOVERY_NAME.test(file.name));
  let remaining = files.length, bytes = totalBytes(files), count = 0, upToSeq = 0;
  for (const file of candidates.slice(0, Math.max(0, candidates.length - Math.max(1, minRetained)))) {
    if (remaining <= lowFiles && bytes <= lowBytes) break;
    try {
      await retry(() => fsp.unlink(path.join(folder, file.name)));
      count++;
      upToSeq = Math.max(upToSeq, Number(file.name.slice(0, 16)));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    remaining--; bytes -= file.size;
  }
  if (count) syncDirectory(folder);
  return { count, upToSeq };
}

function readRetentionState(spoolDir) {
  try {
    const state = JSON.parse(fs.readFileSync(retentionFile(spoolDir), 'utf8'));
    const valid = state?.version === 1 && Number.isSafeInteger(state.evictedCount) && Number.isSafeInteger(state.evictedUpToSeq);
    return valid ? state : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function recordEviction(spoolDir, count, upToSeq, retry) {
  const earlier = readRetentionState(spoolDir);
  await writeRetentionState(spoolDir, { version: 1, evictedCount: (earlier?.evictedCount ?? 0) + count,
    evictedUpToSeq: Math.max(earlier?.evictedUpToSeq ?? 0, upToSeq), lastEvictedAt: Date.now(), reason: 'backup_failure_budget' }, retry);
}

async function writeRetentionState(spoolDir, state, retry = createWindowsRetry()) {
  const file = retentionFile(spoolDir), temporary = file + '.' + tempTag() + '.tmp';
  activeTemps.add(temporary);
  try {
    const fd = await fsp.open(temporary, 'wx', 0o600);
    try {
      await fd.writeFile(JSON.stringify(state) + '\n');
      await fd.sync();
    } finally { await fd.close(); }
    await retry(() => fsp.rename(temporary, file));
    syncDirectory(path.dirname(file));
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    activeTemps.delete(temporary);
  }
}

// Receipts stay until both retained backups cover them, so the folder holds up to two waits' worth:
// a backup at a quarter of the soft limits keeps it under half of them.
async function unsavedNearLimit(db, backupDir, writeSeq, recoveryBudget) {
  const spoolDir = recoverySpool(db, backupDir);
  if (!spoolDir) return false;
  const { softMaxFiles, softMaxBytes } = { ...RECOVERY_BUDGET, ...recoveryBudget };
  const files = await recoveryFiles(path.join(spoolDir, 'recovery-writes'), writeSeq ?? 0);
  return files.length >= softMaxFiles / 4 || totalBytes(files) >= softMaxBytes / 4;
}

// Runs under the recovery lock, inside the backup lock when that could be taken. Each stage runs only while the one
// before left the folder over its limit. Without the backup lock the older backup is not replaced.
async function trimRecoveryWrites(spoolDir, backupDir, budget, afterFailure, ownsBackup, retry = createWindowsRetry()) {
  const folder = path.join(spoolDir, 'recovery-writes'), orphaned = recoveryOrphans(spoolDir);
  const file = path.join(backupDir, CURRENT), previousFile = path.join(backupDir, PREVIOUS);
  const overSoft = async () => overBudget(await recoveryFiles(folder), budget.softMaxFiles, budget.softMaxBytes);
  // An unreadable backup (no permission, a directory in its place, an I/O error) counts as none, so the last stage still runs.
  const readable = backup => backupWrites(backup).catch(() => null);
  let current = null;
  if (afterFailure || await overSoft()) {
    current = await readable(file);
    const previous = current && await readable(previousFile);
    if (previous) await pruneRecoveryWrites(spoolDir, current, previous, retry);
  }
  if (current && await overSoft()) {
    try { if (ownsBackup) await copyBackup(file, previousFile, file + '.' + tempTag() + '.tmp.previous', retry); }
    catch { /* A read-only or full backup folder keeps its older generation; the valid current backup alone covers the receipts. */ }
    await pruneRecoveryWrites(spoolDir, current, current, retry);
  }
  const limits = [
    [folder, [budget.hardMaxFiles, budget.hardMaxBytes, budget.lowWaterFiles, budget.lowWaterBytes]],
    [orphaned, [budget.orphanedHardMaxFiles, budget.orphanedHardMaxBytes, budget.orphanedLowWaterFiles, budget.orphanedLowWaterBytes]],
  ];
  let count = 0, upToSeq = 0;
  for (const [target, marks] of limits) {
    const evicted = await evictOldest(target, marks, budget.minRetainedFiles, retry);
    count += evicted.count;
    upToSeq = Math.max(upToSeq, evicted.upToSeq);
  }
  if (count) await recordEviction(spoolDir, count, upToSeq, retry);
}

// The light check between failed exports: it takes the backup lock only when a folder is over a limit.
async function enforceRecoveryBudget(db, backupDir, recoveryBudget, { retry = createWindowsRetry(), lockSignal } = {}) {
  const spoolDir = recoverySpool(db, backupDir);
  if (!spoolDir) return;
  const budget = { ...RECOVERY_BUDGET, ...recoveryBudget };
  try {
    checkSelfMemoryWrite(spoolDir);
    const files = await recoveryFiles(path.join(spoolDir, 'recovery-writes')), orphans = await recoveryFiles(recoveryOrphans(spoolDir));
    const over = overBudget(files, budget.softMaxFiles, budget.softMaxBytes) || overBudget(files, budget.hardMaxFiles, budget.hardMaxBytes)
      || overBudget(orphans, budget.orphanedHardMaxFiles, budget.orphanedHardMaxBytes);
    if (!over) return;
    let unlock;
    try { unlock = await acquireBackupLock(backupDir, lockSignal); } catch (error) { if (NO_FALLBACK.has(error.code)) throw error; }
    try { await trimUnderRecoveryLock(spoolDir, backupDir, budget, false, !!unlock, retry, lockSignal); } finally { unlock?.(); }
  } catch (error) {
    // The project folder can be removed while the check runs.
    if (error.code !== 'ENOENT') throw error;
  }
}

// A busy backup lock is held by an export that bounds the folder itself; source checkout memory is never written.
const NO_FALLBACK = new Set(['EBUSY', 'memory_db_self_guard']);

// The recovery lock is always taken after the backup lock and never before it, so the two cannot deadlock.
const withRecoveryLock = (spoolDir, action, lockSignal) => withBackupLock(path.join(spoolDir, 'recovery-writes'), action, lockSignal);
const trimUnderRecoveryLock = (spoolDir, backupDir, budget, afterFailure, ownsBackup, retry, lockSignal) =>
  withRecoveryLock(spoolDir, () => trimRecoveryWrites(spoolDir, backupDir, budget, afterFailure, ownsBackup, retry), lockSignal);

async function trimAfterFailure(db, backupDir, recoveryBudget, ownsBackup, retry, lockSignal) {
  const spoolDir = recoverySpool(db, backupDir);
  if (!spoolDir) return;
  try { await trimUnderRecoveryLock(spoolDir, backupDir, { ...RECOVERY_BUDGET, ...recoveryBudget }, true, ownsBackup, retry, lockSignal); }
  catch { /* The failed export's own error is the one reported. */ }
}

async function acquireBackupLock(dir, signal) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { return acquireInitLock(dir, { waitForLock: false }); } catch (error) {
      if (error.code !== 'EBUSY' || signal?.aborted || Date.now() >= deadline) throw error;
      try { await delay(25, undefined, signal ? { signal } : undefined); }
      catch (abortError) {
        if (abortError?.name === 'AbortError' || signal?.aborted) throw error;
        throw abortError;
      }
    }
  }
}

async function withBackupLock(dir, action, signal) {
  const unlock = await acquireBackupLock(dir, signal);
  try { return await action(); } finally { unlock(); }
}

async function writeSnapshotRows(source, write, checkDeadline) {
  let rows = 0, length = 0, chunk = '', writeSeq = 0;
  const digest = createHash('sha256'), receipts = new Map(), runs = new Map();
  source.exec('BEGIN');
  try {
    for (const record of snapshot(source, checkDeadline)) {
      checkDeadline();
      const line = JSON.stringify(record) + '\n';
      digest.update(line);
      if (record.table) rows++;
      if (record.table === 'runs') runs.set(record.row.id, runDigest(record.row));
      if (record.table === 'memory_writes') {
        receipts.set(record.row.id, record.row.seq);
        writeSeq = Math.max(writeSeq, record.row.seq);
      }
      chunk += line; length += bytes(line);
      if (length >= CHUNK_BYTES && source.dbPath !== ':memory:') {
        await write(chunk);
        chunk = ''; length = 0;
      }
    }
    checkDeadline();
    source.exec('COMMIT');
  } finally { if (source.isTransaction) source.exec('ROLLBACK'); }
  const sha256 = digest.digest('hex');
  await write(chunk + JSON.stringify({ rows, sha256 }) + '\n');
  return { rows, sha256, receipts, runs, writeSeq };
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
  activeTemps.add(temporary);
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
        .finally(() => fsp.rm(temporary, { force: true }).catch(() => {}))
        .finally(() => activeTemps.delete(temporary));
    }
    if (source !== db) source.close();
  }
}

async function writeBackup(db, backupDir, { pruneRecovery, refreshPrevious, retry = createWindowsRetry(), lockSignal }) {
  if (isUnavailable(db) || !backupDir) throw memoryError('memory.backup_unavailable', 'Memory backup has no open database or destination');
  const file = path.join(backupDir, CURRENT), previousFile = path.join(backupDir, PREVIOUS);
  const temporary = file + '.' + tempTag() + '.tmp';
  const snapshot = await writeSnapshot(db, temporary);
  try {
    const current = await backupWrites(file);
    let previous;
    if (current?.sha256 !== snapshot.sha256) {
      if (current) {
        await copyBackup(file, previousFile, temporary + '.previous', retry, { link: true });
        previous = current;
      }
      await retry(() => fsp.rename(temporary, file));
      syncDirectory(backupDir);
    }
    if (pruneRecovery || refreshPrevious) previous ??= await backupWrites(previousFile);
    if (refreshPrevious && previous?.sha256 !== snapshot.sha256) {
      await copyBackup(file, previousFile, temporary + '.previous', retry);
      previous = snapshot;
    }
    // A receipt is still needed if recovery has to start from the retained older snapshot.
    const spoolDir = recoverySpool(db, backupDir);
    if (spoolDir) {
      await withRecoveryLock(spoolDir, async () => {
        if (pruneRecovery) await pruneRecoveryWrites(spoolDir, snapshot, previous, retry);
        // A trim without the backup lock may have evicted writes newer than this snapshot; their record stays.
        const retention = readRetentionState(spoolDir);
        if (!retention || retention.evictedUpToSeq <= snapshot.writeSeq) await retry(() => fsp.rm(retentionFile(spoolDir), { force: true }));
        await sweepStaleTemps(path.join(spoolDir, 'recovery-writes'), RETENTION_TEMP);
      }, lockSignal);
    }
    await sweepStaleTemps(backupDir, BACKUP_TEMP);
    if (db.dbPath && db.dbPath !== ':memory:') await sweepStaleTemps(path.dirname(db.dbPath), REBUILD_TEMP);
    return { file, rows: snapshot.rows, writeSeq: snapshot.writeSeq };
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    activeTemps.delete(temporary);
  }
}

const exportsByDirectory = new Map();

// A backup folder that cannot be locked (read-only, full, a file in its place) fails the export, and the recovery folder
// is still bounded under its own lock. A busy lock means another export holds it and bounds the folder itself.
async function exportLocked(db, backupDir, options, recoveryBudget) {
  let unlock;
  try { unlock = await acquireBackupLock(backupDir, options.lockSignal); } catch (error) {
    if (options.pruneRecovery && !NO_FALLBACK.has(error.code)) await trimAfterFailure(db, backupDir, recoveryBudget, false, options.retry, options.lockSignal);
    throw error;
  }
  try { return await writeBackup(db, backupDir, options); } catch (error) {
    if (options.pruneRecovery) await trimAfterFailure(db, backupDir, recoveryBudget, true, options.retry, options.lockSignal);
    throw error;
  } finally { unlock(); }
}

function exportBackupJsonl(db, backupDir = db?.backupDir, {
  pruneRecovery = true, refreshPrevious = false, recoveryBudget, platform = process.platform,
  retryBudgetMs = WINDOWS_RETRY_BUDGET_MS, signal, lockSignal,
} = {}) {
  const retry = createWindowsRetry({ platform, budgetMs: retryBudgetMs, signal });
  const options = { pruneRecovery, refreshPrevious, retry, lockSignal };
  if (!backupDir) return writeBackup(db, backupDir, options);
  const key = path.resolve(backupDir);
  const previous = exportsByDirectory.get(key);
  const job = (previous ?? Promise.resolve()).catch(() => {}).then(() => {
    if (db?.dbPath) checkSelfMemoryWrite(db.dbPath);
    if (pruneRecovery && db?.spoolDir) checkSelfMemoryWrite(db.spoolDir);
    return exportLocked(db, backupDir, options, recoveryBudget);
  }).then(result => {
    checkpointMemoryWal(db);
    return result;
  }).finally(() => {
    if (exportsByDirectory.get(key) === job) exportsByDirectory.delete(key);
  });
  exportsByDirectory.set(key, job);
  return job;
}

// Columns added in place without bumping SCHEMA_VERSION; older backups of the same version omit them.
const COMPAT_DEFAULTS = {
  runs: { lead_id: null, end_detail: null, pending_handback_json: null, stopped_by: null, helper_pid: null },
  team_entry_anchors: { origin: 'proposal' },
  team_entry_events: { note: null },
};

function prepareRestoredRow(table, row, version, tableColumns, allowedSet) {
  const expected = version === 1 && table === 'checks' ? tableColumns.filter(key => key !== 'code_fingerprint_inferred') : tableColumns;
  const allowed = version === 1 && table === 'checks' ? new Set(expected) : allowedSet;
  const defaults = COMPAT_DEFAULTS[table];
  for (const key of Object.keys(row)) if (!allowed.has(key)) throw invalidBackup();
  for (const key of expected) {
    if (Object.hasOwn(row, key)) continue;
    if (!defaults || !Object.hasOwn(defaults, key)) throw invalidBackup();
    row[key] = defaults[key];
  }
  if (Object.values(row).some(value => value !== null && !['string', 'number'].includes(typeof value))) throw invalidBackup();
  if (table === 'timeline') row.kind = normalizeTimelineKind(row.kind, row.speaker_kind, row.provenance);
  return row;
}

function restoreRows(db, file) {
  const columns = Object.fromEntries(BODY_TABLES[BACKUP_LAYOUT]
    .map(table => [table, db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name)]));
  const columnSets = Object.fromEntries(Object.entries(columns).map(([table, names]) => [table, new Set(names)]));
  return runInTx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON; DROP INDEX idx_runs_active_task');
    let count, backupVersion;
    batchChangedPaths(db, indexed => {
      ({ rows: count } = readBackupSync(file, (record, version) => {
        backupVersion = version;
        if (!record || typeof record !== 'object') throw invalidBackup();
        const { table, row } = record;
        if (!Object.hasOwn(columns, table) || !row || Array.isArray(row) || typeof row !== 'object') throw invalidBackup();
        prepareRestoredRow(table, row, version, columns[table], columnSets[table]);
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

async function digestOf(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: CHUNK_BYTES })) digest.update(chunk);
  return digest.digest('hex');
}

// A rebuild that keeps failing comes back here with the same bytes: one saved copy of them is enough.
async function savedCorruptBackup(file, dir) {
  const { size } = await fsp.stat(file);
  let digest = null;
  for (const name of await fsp.readdir(dir)) {
    if (!/^corrupt-backup-.*\.jsonl$/.test(name)) continue;
    const saved = path.join(dir, name);
    if ((await fsp.stat(saved).catch(() => null))?.size !== size) continue;
    digest ??= await digestOf(file);
    if (await digestOf(saved).catch(() => null) === digest) return saved;
  }
  return null;
}

async function preserveCorruptBackup(file, dir) {
  const existing = await savedCorruptBackup(file, dir);
  if (existing) return existing;
  const saved = path.join(dir, `corrupt-backup-${Date.now()}-${randomUUID()}.jsonl`);
  let fd;
  try {
    fd = await fsp.open(saved, 'wx', 0o600);
    for await (const chunk of fs.createReadStream(file, { highWaterMark: CHUNK_BYTES })) await fd.writeFile(chunk);
    await fd.sync();
    await fd.close();
    fd = null;
    syncDirectory(dir);
    return saved;
  } catch (error) {
    await fd?.close().catch(() => {});
    await fsp.rm(saved, { force: true }).catch(() => {});
    throw error;
  }
}

async function restoreBackup(db, dir) {
  let invalid = 0, corruptBackup = null;
  for (const name of [CURRENT, PREVIOUS]) {
    const file = path.join(dir, name);
    try {
      return { restoredRows: restoreRows(db, file), usedBackup: file, invalidBackups: invalid, corruptBackup };
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (!(error instanceof SyntaxError) && error.code !== 'memory.invalid_backup' && (error.errcode & 255) !== 19) throw error;
      if (name === CURRENT) corruptBackup = await preserveCorruptBackup(file, dir);
      invalid++;
    }
  }
  return { restoredRows: 0, usedBackup: null, invalidBackups: invalid, corruptBackup };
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
    try {
      fs.writeFileSync(marker, 'Memory database recovery in progress\n', { mode: 0o600, flush: true });
      return { alreadyRecovered: false, corruptCopy: moveCorrupt(dbPath, temp, backupDir) };
    } finally {
      // If even the rollback could not put the original back, an unmarked path would open as a new, empty database.
      if (fs.existsSync(dbPath)) fs.rmSync(marker, { force: true });
    }
  } finally { unlock(); }
}

async function rebuild(dbPath, backupDir, legacyOpts, spoolDir) {
  const temp = path.join(path.dirname(dbPath), 'memory.rebuild-' + tempTag() + '.db');
  const tempFiles = ['', '-wal', '-shm'].map(suffix => temp + suffix);
  for (const file of tempFiles) activeTemps.add(file);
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
    // Receipts the failure budget deleted cannot be replayed; the recovery notice says how many.
    const retention = readRetentionState(spoolDir), evicted = retention ? { evictedRecoveryWrites: retention.evictedCount } : {};
    const notice = createMemoryWriter(db, { spoolDir: null }).appendTimeline({
      kind: 'system_notice', speaker_kind: 'system', provenance: 'system_recovery', title: 'Project memory database recovered',
      body: 'Rebuilt the project memory database from available records. The damaged files were preserved.',
      metadata: { restoredRows: initial.restoredRows, replayed, pendingFailed, invalidBackups: initial.invalidBackups, ...evicted },
    });
    if (!notice?.inserted) throw memoryError('memory.recovery_unavailable', 'The database recovery record could not be stored');
    quickCheck(db);
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) throw memoryError('memory.recovery_busy', 'The rebuilt database could not be checkpointed');
    db.close(); db = null;
    const result = publishRebuild(dbPath, temp, backupDir);
    // The rebuilt database numbers its writes anew: the record stays until the first export of it succeeds,
    // so a rebuild before that still reports the evictions.
    if (!result.alreadyRecovered && retention) await writeRetentionState(spoolDir, { ...retention, evictedUpToSeq: 0 });
    await sweepStaleTemps(path.dirname(dbPath), REBUILD_TEMP);
    await sweepStaleTemps(backupDir, BACKUP_TEMP);
    return { ...initial, ...result, replayed, pendingFailed, quarantined, imported, ...evicted };
  } finally {
    db?.close();
    for (const file of tempFiles) {
      await fsp.rm(file, { force: true }).catch(() => {});
      activeTemps.delete(file);
    }
  }
}

async function rebuildFromBackup(dbPath, backupDir, legacyOpts = {}) {
  checkSelfMemoryWrite(dbPath);
  if (legacyOpts.spoolDir) checkSelfMemoryWrite(legacyOpts.spoolDir);
  const spoolDir = legacyOpts.spoolDir ?? path.dirname(backupDir);
  return withBackupLock(backupDir, () => withRecoveryLock(spoolDir, () => rebuild(dbPath, backupDir, legacyOpts, spoolDir)));
}

const watchFileName = (name, platform) => platform === 'win32' ? name.toLowerCase() : name;

function isMemoryDbFile(base, filename, platform = process.platform) {
  if (!filename) return true;
  const name = watchFileName(String(filename), platform), target = watchFileName(base, platform);
  return name === target || name === target + '-wal' || name === target + '-journal';
}

// Polls the projects whose folder cannot be watched; the timer runs only while one is listed.
function fallbackPoll(pollMs, poll) {
  const ids = new Set();
  let timer = null;
  const sync = () => {
    if (!ids.size) { clearInterval(timer); timer = null; return; }
    if (timer) return;
    timer = setInterval(() => { for (const id of ids) poll(id); }, pollMs);
    timer.unref?.();
  };
  return {
    add(id) { ids.add(id); sync(); },
    delete(id) { ids.delete(id); sync(); },
    clear() { ids.clear(); sync(); },
  };
}

function openSharedDirWatcher(target, dirKey, { dirWatchers, idDirs, projects, fallback, isStopped, onFile, platform }) {
  const targets = new Map();
  const handle = fs.watch(target, { persistent: false }, (_type, filename) => {
    if (isStopped()) return;
    for (const [targetId, item] of [...targets]) {
      if (isMemoryDbFile(item.base, filename, platform)) onFile(targetId, item.state);
    }
  });
  const shared = { handle, targets };
  handle.on?.('error', () => {
    handle.close();
    if (dirWatchers.get(dirKey) !== shared) return;
    dirWatchers.delete(dirKey);
    for (const [targetId, item] of shared.targets) {
      if (idDirs.get(targetId) === dirKey) idDirs.delete(targetId);
      if (!isStopped() && projects.get(targetId) === item.state) fallback.add(targetId);
    }
  });
  dirWatchers.set(dirKey, shared);
  return shared;
}

const backupSize = file => fsp.stat(file).then(({ size }) => size, () => 0);

function watchMemoryWrites({ projects, getDb, backupDirOf, onError, dirty, wrote, pollMs, platform = process.platform }) {
  let stopped = false;
  const dirWatchers = new Map(), idDirs = new Map();
  const dirKeyOf = dir => watchFileName(path.resolve(dir), platform);
  const fallback = fallbackPoll(pollMs, id => { const state = projects.get(id); if (state) check(id, state); });
  const onFile = (targetId, state) => {
    wrote?.(targetId, state);
    if (state.job) { state.recheck = true; return; }
    if (state.since == null && !state.loading) check(targetId, state, Date.now());
  };
  function attachWatcher(id, state) {
    if (stopped || idDirs.has(id)) return;
    const dbPath = getDb(id)?.dbPath;
    if (!dbPath || dbPath === ':memory:') return;
    const dir = path.dirname(dbPath), base = path.basename(dbPath);
    let target = dir;
    try { target = fs.realpathSync.native(dir); } catch {}
    const dirKey = dirKeyOf(target);
    let shared = dirWatchers.get(dirKey);
    if (!shared) {
      try { shared = openSharedDirWatcher(target, dirKey, { dirWatchers, idDirs, projects, fallback, isStopped: () => stopped, onFile, platform }); }
      catch { fallback.add(id); return; }
    }
    shared.targets.set(id, { base, state });
    idDirs.set(id, dirKey);
    fallback.delete(id);
  }
  function check(id, state, since = state.checkedAt) {
    if (stopped || projects.get(id) !== state || state.checkedAt == null || state.loading || state.job) return;
    try {
      const db = getDb(id);
      if (isUnavailable(db)) return;
      if (!idDirs.has(id)) attachWatcher(id, state);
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
      const load = async file => {
        state.bytes = await backupSize(file);
        return backupWrites(file);
      };
      state.loading = (dir ? load(path.join(dir, CURRENT)) : Promise.resolve(null))
        .then(snapshot => { state.writeSeq ??= snapshot?.writeSeq ?? 0; })
        .catch(error => { onError?.(id, error); })
        .finally(() => { state.loading = null; check(id, state); });
      return state.loading;
    },
    // A released project's watch ends here; a later start attaches a new one.
    forget(id) {
      const dirKey = idDirs.get(id);
      if (dirKey !== undefined) {
        idDirs.delete(id);
        const shared = dirWatchers.get(dirKey);
        if (shared) {
          shared.targets.delete(id);
          if (!shared.targets.size) { shared.handle.close(); dirWatchers.delete(dirKey); }
        }
      }
      fallback.delete(id);
    },
    dispose() {
      stopped = true;
      for (const shared of dirWatchers.values()) shared.handle.close();
      dirWatchers.clear(); idDirs.clear(); fallback.clear();
    },
  };
}

// Tracks active Windows retry controllers so exit or close aborts sleeping retries immediately.
function createRetryGate() {
  const controllers = new Set(), closed = new AbortController();
  let immediate = false;
  return {
    lockSignal: closed.signal,
    setImmediate(value) {
      immediate = value;
      if (value) for (const controller of controllers) controller.abort();
    },
    dispose() {
      immediate = true;
      for (const controller of controllers) controller.abort();
      closed.abort();
    },
    async run(action) {
      const controller = new AbortController();
      if (immediate || closed.signal.aborted) controller.abort();
      controllers.add(controller);
      try { return await action(controller.signal); }
      finally { controllers.delete(controller); }
    },
  };
}

// Consecutive export failures back off, and writes meanwhile still bound the recovery folder at most once per debounce period.
function backupRetry({ getDb, backupDirOf, onError, debounceMs, maxBackoffMs, recoveryBudget, platform = process.platform, gate }) {
  return {
    async export(id, state, lockSignal) {
      try {
        const db = getDb(id);
        if (isUnavailable(db)) throw memoryError('memory.backup_unavailable', 'The project database is unavailable');
        const combinedLock = lockSignal ? AbortSignal.any([gate.lockSignal, lockSignal]) : gate.lockSignal;
        const started = performance.now();
        const result = await gate.run(signal => exportBackupJsonl(db, backupDirOf(id), { recoveryBudget, platform, signal, lockSignal: combinedLock }));
        state.writeSeq = result.writeSeq;
        state.costMs = performance.now() - started;
        state.bytes = await backupSize(result.file);
        state.failures = 0;
        state.retryAt = null;
      } catch (error) {
        state.since ??= Date.now();
        state.failures++;
        state.retryAt = Date.now() + Math.min(maxBackoffMs, debounceMs * 2 ** (state.failures - 1));
        onError?.(id, error);
      }
    },
    trim(id, state) {
      const now = Date.now();
      if (!state.failures || state.trimming || state.trimmedAt != null && now - state.trimmedAt < debounceMs) return;
      state.trimmedAt = now;
      state.trimming = gate.run(signal => enforceRecoveryBudget(getDb(id), backupDirOf(id), recoveryBudget, {
        retry: createWindowsRetry({ platform, signal }), lockSignal: gate.lockSignal,
      })).catch(error => { onError?.(id, error); }).finally(() => { state.trimming = null; });
    },
  };
}

const projectState = () => ({
  since: null, timer: null, job: null, checkedAt: null, writeSeq: null, loading: null, recheck: false, failures: 0, retryAt: null, trimmedAt: null, trimming: null,
  bytes: 0, costMs: 0, lookTimer: null,
});

// Every backup writes the whole file again, so the wait after a write grows with the size of the last one (a minute up to 8 MiB,
// ten times that at 80 MiB) and keeps exports to a fortieth of the time. A failed export has its own backoff.
const PACE_BYTES = 8 * MIB, PACE_COST = 40;
const quietWait = (state, debounceMs) => state.failures ? debounceMs : Math.max(debounceMs, debounceMs * state.bytes / PACE_BYTES, state.costMs * PACE_COST);
// Steady work puts that wait off with every write. What ends it is ten minutes up to 20 MiB and grows with the file to an hour at 120 MiB;
// the receipts in recovery-writes/ cover the time in between, and lookLater saves earlier when they pile up.
const STEADY_BYTES = 20 * MIB, STEADY_MOST = 6;
const steadyWait = (state, maxDelayMs) => maxDelayMs * Math.min(STEADY_MOST, Math.max(1, state.bytes / STEADY_BYTES));

async function settleWithin(work, capMs, onTimeout) {
  let timer;
  try { await Promise.race([Promise.all(work), new Promise(resolve => { timer = setTimeout(() => { onTimeout?.(); resolve(); }, Math.max(0, capMs)); })]); }
  finally { clearTimeout(timer); }
}

function createBackupScheduler({ getDb, backupDirOf, onError, debounceMs = 60_000, maxDelayMs = 600_000, pollMs = Math.min(debounceMs, maxDelayMs),
  platform = process.platform, maxBackoffMs = Math.max(maxDelayMs, 1_800_000), recoveryBudget }) {
  const projects = new Map(), gate = createRetryGate();
  const retry = backupRetry({ getDb, backupDirOf, onError, debounceMs, maxBackoffMs, recoveryBudget, platform, gate });
  let disposed = false, flushing = false;
  const watcher = watchMemoryWrites({ projects, getDb, backupDirOf, onError, platform, wrote: retry.trim, dirty(id, state, since) {
    retry.trim(id, state);
    if (state.since != null && state.since <= since) return;
    state.since = since;
    schedule(id, state);
  }, pollMs: Math.max(1, Math.min(pollMs, maxDelayMs)) });
  const stateOf = id => projects.get(id) ?? projects.set(id, projectState()).get(id);
  function schedule(id, state) {
    clearTimeout(state.timer); state.timer = null;
    if (disposed || projects.get(id) !== state || flushing || state.job || state.since == null) return;
    const now = Date.now();
    state.since = Math.min(state.since, now); // A clock set back leaves the first unsaved write in the future.
    const wait = Math.max(0, Math.min(quietWait(state, debounceMs), maxDelayMs, steadyWait(state, maxDelayMs) - (now - state.since)), (state.retryAt ?? 0) - now);
    state.timer = setTimeout(() => { state.timer = null; void flush(id, state); }, wait);
    state.timer.unref?.();
    if (wait > debounceMs && !state.failures) lookLater(id, state);
  }
  // During a longer wait one look per debounce period, however many writes, starts the backup early when unsaved receipts pile up.
  function lookLater(id, state) {
    if (state.lookTimer) return;
    const idle = () => disposed || projects.get(id) !== state || flushing || state.job || state.since == null;
    state.lookTimer = setTimeout(async () => {
      state.lookTimer = null;
      if (idle()) return;
      let near = false;
      try { near = await unsavedNearLimit(getDb(id), backupDirOf(id), state.writeSeq, recoveryBudget); }
      catch (error) { onError?.(id, error); }
      if (idle()) return;
      if (near) void flush(id, state);
      else lookLater(id, state);
    }, debounceMs);
    state.lookTimer.unref?.();
  }
  function stopTimers(state) {
    clearTimeout(state.timer); state.timer = null;
    clearTimeout(state.lookTimer); state.lookTimer = null;
  }
  function flush(id, state, lockSignal) {
    stopTimers(state);
    if (state.job || state.since == null) return state.job;
    state.since = null;
    state.job = Promise.resolve().then(() => retry.export(id, state, lockSignal)).finally(() => {
      state.job = null;
      if (state.recheck) { state.recheck = false; watcher.check(id, state, Date.now()); }
      if (state.since == null && state.checkedAt == null) projects.delete(id);
      else if (!state.timer) schedule(id, state);
    });
    return state.job;
  }
  return {
    // A write made while the last backup was still being read was timed without its size.
    watch(id) {
      if (disposed) return;
      const state = stateOf(id);
      return watcher.start(id, state)?.then(() => { schedule(id, state); });
    },
    markDirty(id) {
      if (disposed) return;
      const state = stateOf(id);
      retry.trim(id, state);
      state.since ??= Date.now();
      schedule(id, state);
    },
    // An exit flushes at once, whatever the backoff, and stops Windows retries immediately.
    async flushAll(capMs = 1500) {
      const flushLock = new AbortController();
      flushing = true; gate.setImmediate(true);
      try {
        await settleWithin([...projects].map(async ([id, state]) => {
          if (state.since == null && state.loading) await state.loading;
          if (disposed) return;
          watcher.check(id, state);
          await flush(id, state, flushLock.signal);
        }), capMs, () => flushLock.abort());
      } finally {
        flushing = false; gate.setImmediate(disposed);
        for (const [id, state] of projects) schedule(id, state);
      }
    },
    async release(id) {
      const state = projects.get(id);
      if (!state) { watcher.forget(id); return; }
      await state.loading; await state.job; await state.trimming;
      if (!disposed) watcher.check(id, state);
      await state.trimming;
      watcher.forget(id);
      if (state.since != null && !disposed) await flush(id, state);
      stopTimers(state);
      if (projects.get(id) === state) projects.delete(id);
    },
    dispose() {
      disposed = true; gate.dispose(); watcher.dispose();
      for (const state of projects.values()) stopTimers(state);
      projects.clear();
    },
  };
}

module.exports = { exportBackupJsonl, rebuildFromBackup, createBackupScheduler };
