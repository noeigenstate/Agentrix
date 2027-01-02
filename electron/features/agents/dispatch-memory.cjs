// Local collaboration memory for a dispatch. SSH helpers leave these reads and writes on the desktop.
const fs = require('node:fs');
const path = require('node:path');
const { homedir, userInfo } = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createRepoCache, diffStatsBetween, matches, ownsOf, snapshot, statKeyOf } = require('../../boundaries.cjs');
const { taskKind } = require('../dashboard/records-routing.cjs');
const { isReadOnly } = require('../cli-adapters/workers.cjs');
const { placeAnchor } = require('./dispatch-events.cjs');

const STEP_INTERVAL = 500, STEP_FRAME_LIMIT = 50, STEP_FRAME_BYTES = 14000;
const MEMORY_ADMISSION_FAILURES = new Map([
  ['memory.task_already_running', 'This task already has a running role.'],
  ['memory.unmet_dependency', 'A blocking dependency has not been handed back yet. Start this role when that one hands back.'],
  ['memory.unknown_record', 'The task, parent task, or a dependency could not be found.'],
  ['memory.dependency_check_locked', 'The project records stayed locked, so depends_on could not be checked. Start the role again in a moment.'],
  ['memory.dependency_check_unavailable', 'The project records could not be read, so depends_on could not be checked.'],
]);
const DEPENDENCY_WAIT_MS = 15_000, DEPENDENCY_POLL_MS = 100;

let loadedRunSteps;
function loadRunSteps() {
  if (loadedRunSteps) return loadedRunSteps;
  const cjs = path.join(__dirname, '../run-steps/run-steps.cjs');
  const steps = require(fs.existsSync(cjs) ? cjs : '../run-steps/run-steps.mjs');
  const { stepRedactor } = require('../run-steps/redact.cjs');
  return loadedRunSteps = { ...steps, stepRedactor };
}

function privacyRedactor(env) {
  let username = '';
  try { username = userInfo().username; } catch {}
  return loadRunSteps().stepRedactor({ homes: [homedir(), env.HOME, env.USERPROFILE].filter(Boolean),
    users: [env.USER, env.USERNAME, username].filter(Boolean) });
}

let loadedMemoryModules;
function memoryModules() {
  try {
    return loadedMemoryModules ??= { ...require('../memory/db.cjs'), ...require('../memory/write.cjs'), ...require('../memory/query.cjs') };
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

function roleMemoryUnavailable(env) {
  const modules = memoryModules();
  return modules && !modules.isSqliteAvailable(env) ? 'node_sqlite_unavailable' : null;
}

const memoryUnavailable = reason => ({ available: false, reason });

function openDispatchMemory(cwd, { env = process.env, dbPath, readOnly = false, dispatch = false, waitForLock = !dispatch, existing = false } = {}) {
  const modules = memoryModules();
  if (!modules) return memoryUnavailable('memory_modules_unavailable');
  const location = dbPath ? { dbPath, dir: path.dirname(dbPath) }
    : modules.resolveDbPath(cwd, { create: !readOnly && !existing, canWrite: memoryWriteRoot, fromFiles: !env.GIT_DIR && !env.GIT_WORK_TREE });
  if (!location) return memoryUnavailable('memory_db_unavailable');
  if ((dbPath || existing) && !readOnly && !memoryWriteRoot(location.dir)) return memoryUnavailable('memory_db_unavailable');
  let db, reason;
  if (existing && !fs.existsSync(location.dbPath)) reason = 'memory_db_missing';
  else {
    db = modules.openMemoryDb(location.dbPath, { env, readOnly, drain: !dispatch, waitForLock });
    reason = db.reason;
    if (dispatch && !readOnly && db.available) {
      try { db.exec('PRAGMA synchronous=NORMAL'); }
      catch (error) {
        db.close(); db = null;
        if (!modules.isStorageError(error)) throw error;
        reason = modules.isCorruption(error) ? 'memory_db_corrupt' : 'memory_db_unavailable';
      }
    }
  }
  const reader = reason ? null : modules.createMemoryReader(db);
  return { available: !reason, reason, db, ...location, reader,
    runTrail: (id, folder) => runTrail(reader, id, { env, folder }),
    leadTrail: id => leadTrail(runTrail(reader, id, { env })),
    writer: readOnly ? null : modules.createMemoryWriter(db, { spoolDir: location.dir }),
    startBlockers: (taskId, dependsOn) => reason ? null : modules.startBlockers(db, taskId, dependsOn),
    latestCiChecks: sha => modules.latestCiChecks(db, sha),
    deferWrites: () => modules.createMemoryWriter(null, { spoolDir: location.dir }),
    pendingRunWrites: id => queuedRunWrites(location.dir, 'pending-writes', id),
    close: () => db?.close() };
}

function queuedRunWrites(dir, queue, id) {
  const ops = new Set();
  const folder = path.join(dir, queue);
  let files;
  try { files = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return ops; }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    try {
      const { version, op, payload } = JSON.parse(fs.readFileSync(path.join(folder, file.name), 'utf8'));
      const [input] = payload?.args ?? [];
      const run = typeof input === 'string' ? input : input?.run_id ?? input?.runId ?? (op === 'run_fact' ? input?.id : null);
      if (version === 1 && run === id) ops.add(op);
    } catch { /* A concurrent replay may already have moved this file. */ }
  }
  return ops;
}

function memoryWriteRoot(directory) {
  const roots = process.env.AGENTRIX_TEAM_WRITE_ROOTS;
  if (!roots) return true;
  try {
    const actual = fs.realpathSync.native(fs.existsSync(directory) ? directory : path.dirname(directory));
    return roots.split(path.delimiter).filter(Boolean).some(root => {
      try {
        const relative = path.relative(fs.realpathSync.native(root), actual);
        return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
      } catch { return false; }
    });
  } catch { return false; }
}

const FP_RACY_NS = 2_000_000_000n;
const GIT_OVERRIDE_RE = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i;
const fpCache = createRepoCache('agentrix-code-digests', v => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string');
const sameRootPath = (a, b) => {
  const ra = path.resolve(a), rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
};
const fpGitEnv = () => {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (GIT_OVERRIDE_RE.test(key)) delete env[key];
  return env;
};
const fpGitTimeout = budget => Number.isFinite(budget?.maxMs) ? Math.max(1, Math.ceil(budget.maxMs - (Date.now() - budget.startedAt))) : undefined;
const fpGit = (cwd, args, budget) => execFileSync('git', args, {
  cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: fpGitTimeout(budget), env: fpGitEnv(),
});
const isInternalPath = file => file === '.agentrix' || file.startsWith('.agentrix/');

function parseStageBuffer(buffer) {
  const names = buffer.toString('utf8');
  if (!Buffer.from(names).equals(buffer)) throw new Error('Unsupported Git filename encoding');
  const files = new Map();
  for (const record of names.split('\0')) {
    if (!record) continue;
    if (record.startsWith('? ')) {
      const file = record.slice(2).replace(/\/$/, '');
      if (!isInternalPath(file) && !files.has(file)) files.set(file, {});
      continue;
    }
    const end = record.indexOf('\t');
    const [mode, object, stage] = record.slice(2, end).split(' ');
    if (stage !== '0') throw new Error('Unmerged code state');
    const file = record.slice(end + 1);
    if (!isInternalPath(file)) files.set(file, { mode, object });
  }
  return files;
}

function digestRegular(file, stat) {
  const digest = createHash('sha256');
  if (stat.size <= 32n * 1024n * 1024n) digest.update(fs.readFileSync(file));
  else {
    const fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(128 * 1024);
    try { for (let count; (count = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) digest.update(buf.subarray(0, count)); }
    finally { fs.closeSync(fd); }
  }
  return digest.digest('hex');
}

function spendFpBudget(budget, bytes) {
  budget.bytes += bytes;
  if (budget.bytes > budget.maxBytes || Date.now() - budget.startedAt > budget.maxMs) throw new Error('Code state budget exceeded');
}

function fpRegularFile(rel, absolute, stat, indexed, budget, known, seen, digests) {
  spendFpBudget(budget, Number(stat.size));
  const statKey = statKeyOf(stat), hit = known.get(rel);
  let hash, safe;
  if (hit && hit[0] === statKey) {
    hash = hit[1];
    seen.set(rel, hit);
    safe = true;
  } else {
    const readAt = BigInt(Date.now()) * 1_000_000n;
    hash = digestRegular(absolute, stat);
    safe = stat.mtimeNs < readAt - FP_RACY_NS && stat.ctimeNs < readAt - FP_RACY_NS;
    if (safe) { seen.set(rel, [statKey, hash]); budget.dirty = true; }
  }
  digests?.set(rel, { statKey, hash, safe });
  const executable = process.platform === 'win32' ? indexed.mode === '100755' : (stat.mode & 0o111n) !== 0n;
  return [executable ? 'executable' : 'regular', hash];
}

function fpDirectory(absolute, indexed, budget, cacheOpts) {
  const submodule = indexed.mode === '160000';
  if (indexed.mode && !submodule) throw new Error('Unsupported working-tree entry');
  const checkout = fs.lstatSync(path.join(absolute, '.git'), { throwIfNoEntry: false });
  if (!checkout && submodule) return ['submodule', 'gitlink:' + indexed.object];
  const nestedRoot = checkout && fpGit(absolute, ['rev-parse', '--show-toplevel'], budget).toString('utf8').replace(/\r?\n$/, '');
  if (!nestedRoot || path.relative(fs.realpathSync.native(absolute), fs.realpathSync.native(nestedRoot))) {
    throw new Error('Unsupported working-tree directory');
  }
  return [submodule ? 'submodule' : 'nested-repository', fpTree(nestedRoot, budget, { cacheOpts })];
}

function fpTree(root, budget, { stage = null, digests = null, cacheOpts = {} } = {}) {
  const buf = stage ?? fpGit(root, ['ls-files', '-t', '--stage', '--cached', '--others', '--exclude-standard', '-z'], budget);
  const files = parseStageBuffer(buf);
  const handle = fpCache.load(root, cacheOpts), known = handle.entries;
  const seen = new Map(), digest = createHash('sha256');
  const prevDirty = budget.dirty;
  budget.dirty = false;
  for (const file of [...files.keys()].sort()) {
    spendFpBudget(budget, 0);
    const absolute = path.join(root, file), indexed = files.get(file);
    const stat = fs.lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
    let part;
    if (!stat) part = ['missing', null];
    else {
      if (stat.isDirectory()) part = fpDirectory(absolute, indexed, budget, cacheOpts);
      else if (stat.isSymbolicLink()) part = ['symlink', fs.readlinkSync(absolute, { encoding: 'buffer' }).toString('hex')];
      else if (stat.isFile()) part = fpRegularFile(file, absolute, stat, indexed, budget, known, seen, digests);
      else throw new Error('Unsupported working-tree entry');
      if (statKeyOf(fs.lstatSync(absolute, { bigint: true })) !== statKeyOf(stat)) throw new Error('A file changed while reading the code state');
    }
    digest.update(JSON.stringify([file, ...part]) + '\n');
  }
  if (budget.dirty || seen.size !== known.size) fpCache.save(handle, seen);
  budget.dirty = prevDirty;
  return 'sha256-v1:' + digest.digest('hex');
}

// Bounded sha256-v1 tree fingerprint (exact match with memory/query.cjs) that reuses repoFiles' staged ls-files,
// persists non-racy per-file SHA-256 digests across member processes, and populates digests for boundaries.snapshot.
function readCodeFingerprint(cwd, gitRoot, options = {}) {
  if (!cwd || /^ssh:\/\//.test(cwd)) return null;
  const maxMs = options?.maxMs ?? 2500, maxBytes = options?.maxBytes ?? 64 * 1024 * 1024;
  const budget = { maxMs, maxBytes, bytes: 0, startedAt: Date.now(), dirty: false };
  try {
    const repo = options?.repo;
    const canReuseStage = Boolean(repo?._stage && Buffer.isBuffer(repo._stage)
      && !Object.keys(process.env).some(key => GIT_OVERRIDE_RE.test(key)));
    const root = gitRoot ?? (canReuseStage && repo.root ? repo.root
      : fpGit(cwd, ['rev-parse', '--show-toplevel'], budget).toString('utf8').replace(/\r?\n$/, ''));
    const stage = canReuseStage && repo.root && sameRootPath(repo.root, root) ? repo._stage : null;
    return fpTree(root, budget, { stage, digests: options?.digests ?? null, cacheOpts: options });
  } catch { return null; }
}

function dispatchMemoryWriter(memory, notice) {
  let writer = memory?.writer;
  return (op, ...args) => {
    try {
      const result = writer?.[op](...args);
      if (result?.available === false) {
        notice(result.spooled ? 'memory_write_spooled' : 'memory_write_unavailable', op);
        writer = memory.deferWrites?.() ?? writer;
      }
      return result;
    } catch (error) {
      // Invocation and evidence errors are not queued as if they were storage errors.
      if (op === 'createRun' && error?.code?.startsWith('memory.')) throw error;
      notice('memory_write_unavailable', op);
      return null;
    }
  };
}

function recordDetachedControl(cwd, env, notice, fact) {
  let memory;
  try {
    memory = openDispatchMemory(cwd, { env, dispatch: true, existing: true });
    let result = memory.writer?.run_fact(fact);
    if (result?.reason === 'memory_spool_failed' && memory.db?.available) {
      result = memoryModules().createMemoryWriter(memory.db, { spoolDir: null }).run_fact(fact);
    }
    if (result?.spooled) notice('memory_write_spooled', 'run_fact');
    else if (result?.dropped !== 0) notice('memory_write_unavailable', 'run_fact');
  } catch { notice('memory_write_unavailable', 'run_fact'); }
  finally { memory?.close?.(); }
}

function roomTimelineInput(event, { agent, model }) {
  const { id, runId, at, kind, from, to, replyTo, text } = event;
  return { id: 'room:' + id, kind: 'system_notice', speaker_kind: 'role', speaker_seat: from.seat, speaker_agent: agent, speaker_model: model,
    run_id: runId, occurred_at: at, provenance: 'finish_role', body: text, metadata: { room: { id, kind, from, to, replyTo } } };
}

function recordRoomMessage(memory, event, speaker, notice = () => {}) {
  return dispatchMemoryWriter(memory, notice)('appendTimeline', roomTimelineInput(event, speaker));
}

async function roomImages(folder) {
  const file = path.join(folder, 'room-images.json');
  const info = await fs.promises.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return undefined;
  if (!info.isFile() || info.size > 12 * 1024 * 1024 + 32) throw new Error('Invalid room attachments');
  const images = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  if (!Array.isArray(images) || images.length > 8 || images.some(image => typeof image !== 'string'
    || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image))) throw new Error('Invalid room attachments');
  return images;
}

// Beside a role card the memory context yields whole once it outgrows what the card leaves. The owner's locked entries do
// not yield: they are then the whole context, under this heading, and briefOf delivers a context that starts with it at any size.
const LOCKED_CONTEXT = '## Locked by the owner\n';

// recordFact, when given, takes the fact of which contract versions this brief carries; the handback gate reads it back.
function dispatchMemoryContext(memory, id, taskId, options, brief, notice, code_fingerprint, recordFact) {
  if (!taskId || !memory?.reader) return '';
  try {
    // One read snapshot for every query of the brief; the fact of the contracts it carries is written after it.
    const { contracts, context } = inReadSnapshot(memory.db, () => briefContext(memory, id, taskId, options, brief, code_fingerprint));
    if (contracts?.length) recordFact?.({ type: 'contracts-delivered', id, at: Date.now(), source: 'brief', contracts });
    return context;
  } catch {
    notice('memory_write_unavailable', 'brief');
    return '';
  }
}

function inReadSnapshot(db, read) {
  if (!db?.exec || db.isTransaction) return read();
  db.exec('BEGIN');
  try { return read(); }
  finally { if (db.isTransaction) db.exec('COMMIT'); }
}

// The paths a brief names. A match starts only where a word starts: tried from every character, one long word takes minutes.
const briefFiles = text => text.match(/(?<![\p{L}\d_.-])[\p{L}\d_.-]+(?:\/[\p{L}\d_.-]+)+/gu) ?? [];

function briefContext(memory, id, taskId, options, brief, code_fingerprint) {
  const task = memory.reader.getMyTask({ runId: id, taskId });
  if (!task || task.available === false) return { context: '' };
  const text = brief.toString('utf8'), small = !!options.small;
  const budget = (small ? 1536 : 4096) - Buffer.byteLength(options.roleCard || '');
  const teamOf = maxBytes => memory.reader.teamBrief?.({ runId: id, taskId }, { maxBytes, itemBytes: small ? 300 : 420 });
  const lockedOnly = ({ locked } = {}) => locked?.lines.length
    ? { contracts: locked.delivered, context: LOCKED_CONTEXT + locked.lines.join('\n') } : { context: '' };
  if (budget <= 0) return lockedOnly(teamOf(0));
  const files = [...options.allow, ...briefFiles(text)];
  // One of several researchers on one question answers alone: its brief tells of no other run, on the board, in the records or by its findings.
  const active = options.routed ? [] : activeTasks(memory.db, taskId);
  const { others, checks } = memorySignals(memory.db, taskId, id, code_fingerprint);
  const footer = memoryFooter({ board: !!(task.parent_task_id || task.depends_on.length || active.length), checks });
  const sections = [briefTask(task, options.allow, small ? 510 : 1040), briefOwnerRules(memory.reader, files, small ? 640 : 1450)].filter(Boolean);
  const remaining = () => budget - Buffer.byteLength([...sections, '', footer].join('\n\n'));
  if (options.roleCard) while (sections.length && remaining() < 0) sections.pop();
  // The task and the owner's rules never yield. Team memory comes next and takes what is left up to its cap; the board,
  // the related records and the role findings share the rest, so they are what yields to it.
  const teamWithin = taken => teamOf(Math.min(small ? 560 : 1500, remaining() - taken));
  let prior = priorAttempt(memory, taskId, id, Math.min(PRIOR_BYTES, remaining()));
  let team = teamWithin(prior ? Buffer.byteLength(prior) + 2 : 0);
  // The owner's locked entries are listed whatever their share, so the earlier run yields to them.
  if (prior && Buffer.byteLength([prior, team?.markdown].filter(Boolean).join('\n\n')) > remaining()) { prior = ''; team = teamWithin(0); }
  sections.push(...[prior, team?.markdown].filter(Boolean));
  if (options.roleCard && remaining() < 0 && team?.locked.lines.length) return lockedOnly(team);
  const board = !small && briefTaskBoard(active, remaining());
  if (board) sections.push(board);
  const related = options.routed ? {} : briefRelatedRecords(memory, { taskId, runId: id, files, brief: text, small, code_fingerprint }, remaining());
  if (related.markdown) sections.push(related.markdown);
  const findings = !options.routed && memory.reader.formatRecentRoleFindings({ exclude: related.exclude, maxBytes: remaining() });
  if (typeof findings === 'string' && findings) sections.push(findings.trimEnd());
  // Beside this task and run alone the project holds nothing a memory tool could find, so the brief names none.
  const usable = sections.length > 1 || others || checks;
  return { contracts: team?.delivered, context: [...sections, ...(usable ? [footer] : [])].join('\n\n') };
}

const TRAIL_STEPS = 5, TRAIL_FILES = 50, PRIOR_BYTES = 500;
const END_WORDS = { killed: 'stopped', lost: 'its process was lost', no_living_worker: 'its process was lost', 'restart-interrupted': 'cut off by a restart',
  'no-result': 'it stopped without finish_role', unconfirmed: 'its start was never confirmed', capacity: 'the model was out of capacity',
  permission: 'a refused step blocked it', scope: 'it changed files outside its scope' };

// A step names at most its command, never the output.
function stepWords({ act, check, said, detail, phrase, items, area }) {
  const files = act === 'read' || act === 'edit' || act === 'look' ? items.join(', ') : '';
  return [act, check?.key || said || files || detail || phrase || area].filter(Boolean).join(' ');
}

// The changed files on disk that a run without a stored file list may have written: in its scope, and written while it ran, or
// written since under the name of a file its steps edited. A checkout names no author, so none of them is certain.
function touchedFiles(folder, { allow, startedAt, endedAt, steps }) {
  if (!allow.length || !path.isAbsolute(folder ?? '')) return [];
  const edited = new Set(steps.filter(step => step.act === 'edit').flatMap(step => step.items));
  try {
    const { root, files } = snapshot(folder);
    return [...files.keys()].filter(file => {
      if (!matches(allow, file)) return false;
      const stat = fs.statSync(path.join(root, file), { throwIfNoEntry: false }), at = stat && Math.floor(stat.mtimeMs);
      return stat && at >= startedAt && (at <= (endedAt ?? Infinity) || edited.has(path.posix.basename(file)));
    });
  } catch { return []; }
}

// What a run without a handback did, its text scrubbed, or null when nothing is known of it.
function runTrail(reader, id, { env, folder }) {
  const known = reader?.runTrail(id);
  if (!known || known.available === false) return null;
  const { confirmed, reason, endedAt, stoppedBy, changed } = known, redact = privacyRedactor(env);
  const line = (value, limit) => cutLine(redact(value ?? ''), limit);
  const steps = known.steps.slice(-TRAIL_STEPS).map(step => ({ what: line(stepWords(step), 200), state: step.status }));
  const mayHaveChanged = changed.length || known.seen.length ? known.seen : touchedFiles(folder ?? known.cwd, known);
  return { confirmed, endedAt, reason, stoppedBy, detail: line(known.detail, 300), steps, progress: line(known.progress, 2000), changed, mayHaveChanged,
    empty: !(steps.length || known.progress || changed.length || mayHaveChanged.length) };
}

// The part of a run's trail the lead reads beside its result.
function leadTrail(trail) {
  if (!trail || trail.empty) return {};
  const { steps, progress, changed, mayHaveChanged } = trail, may = mayHaveChanged.slice(0, Math.max(0, TRAIL_FILES - changed.length));
  const more = changed.length + mayHaveChanged.length - Math.min(changed.length, TRAIL_FILES) - may.length;
  return { trail: { steps, ...(progress && { progress }), ...(changed.length && { changedFiles: changed.slice(0, TRAIL_FILES) }),
    ...(may.length && { mayHaveChanged: may }), ...(more && { moreFiles: more }) } };
}

function trailFiles(label, files, limit) {
  let count = files.length;
  const line = () => `- ${label}: ${files.slice(0, count).join(', ')}` + (count < files.length ? ` (+${files.length - count} more)` : '');
  while (count && Buffer.byteLength(line()) > limit) count--;
  return count ? line() : '';
}

// The latest earlier run of this task, when it did not hand back: why it ended, its last steps and the files it left, so a new run goes
// on from there. A run whose start never came up is passed over. The fixed lines come first, then the files; the steps take what is left.
function priorAttempt(memory, taskId, runId, limit) {
  const earlier = memory.runTrail && memory.db?.prepare('SELECT id FROM runs WHERE task_id=? AND id<>? ORDER BY started_at DESC,rowid DESC').all(taskId, runId);
  for (const { id } of earlier ?? []) {
    const trail = memory.runTrail(id, memory.gitRoot);
    if (trail?.empty && !trail.confirmed) continue;
    return trail && !trail.empty && trail.endedAt != null ? priorSection(trail, memory.gitRoot, limit) : '';
  }
  return '';
}

function priorSection({ reason, stoppedBy, detail, steps, changed, mayHaveChanged }, root, limit) {
  const here = files => files.filter(file => root && fs.existsSync(path.join(root, file)));
  const why = (END_WORDS[reason] ?? `it failed (${reason})`) + (stoppedBy ? ` by the ${stoppedBy}` : '') + (detail && ': ' + detail);
  const files = [trailFiles('It changed', here(changed), 110), trailFiles('It may have changed', here(mayHaveChanged), 110)].filter(Boolean);
  const head = '## Prior attempt\n- The last run ended without a handback: ' + cutLine(why, 90);
  const guide = () => `- ${files.length ? 'Look at these files first, trust' : 'Trust'} nothing unproven, go on instead of starting over.`;
  const text = shown => [head, ...(shown.length ? ['- Last steps: ' + shown.join('; ')] : []), ...files, guide()].join('\n');
  const shown = steps.map(({ what, state }) => `${cutLine(what, 60)} (${state})`);
  while (shown.length && Buffer.byteLength(text(shown)) > limit) shown.shift();
  while (files.length && Buffer.byteLength(text(shown)) > limit) files.pop();
  return Buffer.byteLength(text(shown)) <= limit ? text(shown) : '';
}

function cutLine(value, limit) {
  const line = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return Buffer.byteLength(line) <= limit ? line : utf8Prefix(line, limit - 3) + '…';
}

function utf8Prefix(text, limit) {
  const buffer = Buffer.from(text);
  if (buffer.length <= limit) return text;
  let end = limit;
  while ((buffer[end] & 0xc0) === 0x80) end--;
  return buffer.toString('utf8', 0, end);
}

function fitBriefItems(items, separator, limit) {
  let used = 0, count = 0;
  for (const item of items) {
    const size = Buffer.byteLength(item) + (count ? Buffer.byteLength(separator) : 0);
    if (used + size > limit) break;
    used += size; count++;
  }
  return items.slice(0, count).join(separator);
}

function briefSection(heading, lines, limit) {
  const title = '## ' + heading + '\n';
  const content = fitBriefItems(lines, '\n', limit - Buffer.byteLength(title));
  return content ? title + content : '';
}

const briefTitle = (value, limit) => utf8Prefix(String(value).replace(/[\r\n]+/g, ' '), limit);

function briefTask(task, allow, limit) {
  const scope = fitBriefItems(allow, ', ', 210);
  const lines = [
    `- ${task.task_id} | ${task.status} | ${briefTitle(task.title, 175)}`,
    '- Allowed files ' + (allow.length ? scope || '(see my_task)' : '(no file changes)'),
    ...(task.parent_task_id ? ['- Parent task ' + task.parent_task_id] : []),
    ...task.depends_on.map(dep => `- Depends on ${dep.id} | ${dep.status} | ${dep.latest_commit ?? 'commit unknown'} | ${briefTitle(dep.title, 100)}`),
  ];
  return briefSection('Your task', lines, limit);
}

function briefOwnerRules(reader, files, limit) {
  const rules = reader.listActiveRules(files);
  if (!Array.isArray(rules) || !rules.length) return '';
  const heading = 'Owner rules';
  const bodyLimit = limit - Buffer.byteLength('## ' + heading + '\n');
  const lines = rules.map(rule => utf8Prefix('- ' + briefTitle(rule.title, 150) + ': ' + utf8Prefix(rule.body, 650), bodyLimit).trimEnd());
  return briefSection(heading, lines, limit);
}

function briefRelatedRecords({ reader, db }, { taskId, runId, files, brief, small, code_fingerprint }, limit) {
  const count = small ? 1 : 2;
  const failures = reader.recentFailedChecks?.({ task_id: taskId, files, limit: count, code_fingerprint })?.checks ?? [];
  const bugs = reader.protectedBugs?.({ files, limit: count })?.bugs ?? [];
  const lines = [...new Set([
    ...failures.map(memoryModules().formatBriefFailure),
    ...bugs.map(bug => '- Fixed issue ' + utf8Prefix(bug.title, 110) + ' | ' + utf8Prefix(bug.protections.map(item => item.command).join(', '), 140)),
  ])];
  const slotsLeft = 5 - lines.length;
  const history = !small && slotsLeft > 0 ? briefFileHistory(reader, files, brief, item => !ownRecord(db, item, taskId, runId), slotsLeft) : [];
  const markdown = briefSection('Related checks and fixes', [...lines, ...history.map(item => item.line)], Math.min(small ? 530 : 1010, limit));
  const shown = new Set(markdown.split('\n'));
  return { markdown, exclude: history.filter(item => item.id && shown.has(item.line)).map(item => item.id) };
}

// The other tasks on the board: live, or handed back and not yet settled.
function activeTasks(db, taskId) {
  if (!db?.prepare) return [];
  // A wait nobody is running and a task delivered long ago do not take a slot. Both are read from the rows now.
  const left = memoryModules().excludedBoardTasks(db, " WHERE archived=0 AND status IN ('waiting','handed_back')", [],
    { excludeStaleWaiting: true, excludeSettled: true });
  return db.prepare("SELECT id,seat,status,title,coalesce((SELECT r.allow_globs_json FROM runs r WHERE r.task_id=t.id AND r.ended_at IS NULL "
    + "ORDER BY r.started_at DESC,r.rowid DESC LIMIT 1),t.allow_globs_json) AS scope FROM tasks t "
    + "WHERE id<>? AND archived=0 AND status IN ('planned','queued','running','waiting','blocked','changes_requested','handed_back')"
    + (left.length ? ' AND id NOT IN (SELECT value FROM json_each(?))' : '') + ' ORDER BY updated_at DESC,id DESC LIMIT 12')
    .all(taskId, ...left.length ? [JSON.stringify(left)] : []);
}

// Whether the project holds records beside this task and run: another task or an earlier run of this one, and a check
// saved at this code state that check_result would answer as reusable.
function memorySignals(db, taskId, runId, codeFingerprint) {
  if (!db?.prepare) return { others: false, checks: false };
  const others = !!db.prepare('SELECT 1 FROM tasks WHERE id<>? UNION ALL SELECT 1 FROM runs WHERE task_id=? AND id<>? LIMIT 1')
    .get(taskId, taskId, runId);
  const checks = !!codeFingerprint && !!db.prepare("SELECT 1 FROM checks WHERE code_fingerprint=? AND code_fingerprint_inferred=0 "
    + "AND status IN ('pass','fail') LIMIT 1").get(codeFingerprint);
  return { others, checks };
}

// The last lines of a brief that carries project records: they are already all that relate to the task, so a tool is for more detail only.
function memoryFooter({ board, checks }) {
  return 'That is every record related to this task; use memory_search, memory_get'
    + (board ? ', file_history, my_task or task_board' : ' or file_history') + ' only for more detail.'
    + (checks ? ' Before rerunning a check, look it up with check_result; skip the rerun only when check.reusable is true.' : '')
    + ' Use propose_memory only for a non-obvious fact others would otherwise hit again.';
}

function briefTaskBoard(active, limit) {
  if (!active.length) return '';
  const lines = active.map(({ id, seat, status, title, scope }) =>
    '- ' + id + ' | ' + (seat ?? 'unassigned') + ' | ' + status + ' | '
    + fitBriefItems(JSON.parse(scope), ', ', 110) + ' | ' + utf8Prefix(title.replace(/\s+/g, ' '), 125));
  return briefSection('Project tasks', lines, Math.min(1010, limit));
}

// A record of this task or this run, or the owner's message of a turn not yet answered, is what the dispatch itself is
// carrying out: the lead's brief restates that message, so its words match the search and it would only send the role to the tools.
const OWN_TIMELINE = "SELECT 1 FROM timeline t WHERE t.id=? AND (t.run_id=? OR t.task_id=? OR t.kind='owner_ask' AND NOT EXISTS ("
  + "SELECT 1 FROM timeline r WHERE r.kind='orchestrator_reply' AND (t.provider_session_id IS NULL OR r.provider_session_id=t.provider_session_id)"
  + ' AND (r.turn_id=t.turn_id OR t.turn_id IS NULL AND r.occurred_at>=t.occurred_at)))';

function ownRecord(db, item, taskId, runId) {
  if (item.task_id === taskId) return true;
  if (!db?.prepare) return false;
  if (item.entity_type === 'timeline') return !!db.prepare(OWN_TIMELINE).get(item.entity_id, runId, taskId);
  return item.entity_type === 'change' && !!db.prepare('SELECT 1 FROM changes WHERE id=? AND run_id=?').get(item.entity_id, runId);
}

function briefFileHistory(reader, files, brief, related, limit) {
  const path = files.find(file => !/[*?]/.test(file));
  const history = path ? reader.fileHistory?.({ path, limit: Math.min(3, limit), include_checks: false, include_bugs: false })?.entries ?? [] : [];
  if (history.length) return history.map(row => ({ line: '- ' + path + ' | ' + utf8Prefix(row.commit_subject ?? row.change_kind, 120) }));
  if (limit < 4) return [];
  const query = brief.match(/[\p{L}\d_.-]{3,}/gu)?.slice(0, 2).join(' ');
  // Search past the two shown, so the dispatch's own records leave no gap.
  const matches = query ? reader.search?.({ query, kinds: ['change', 'bug', 'timeline'], limit: 6 })?.items ?? [] : [];
  return matches.filter(related).slice(0, 2).map(item => ({
    line: '- ' + utf8Prefix(item.title, 120) + ' | ' + utf8Prefix(item.snippet, 120),
    id: item.entity_type === 'timeline' ? item.entity_id : null,
  }));
}

function memoryRunInput(id, options, brief, head, startedAt) {
  return { run_id: id, task_id: options.taskId, parent_task_id: options.parentTaskId, depends_on: options.dependsOn,
    title: options.title, description: brief, brief_text: brief, role_type: options.role, task_kind: taskKind(options),
    seat: options.seat ?? null, agent: options.agent, requested_model: options.model, cwd: options.cwd, worktree_branch: head?.branch ?? null,
    base_commit: head?.commit ?? null, allow: options.allow, read_only: isReadOnly(options), small: !!options.small, started_at: startedAt };
}

const isLocked = error => [5, 6].includes(error?.errcode & 255) || error?.code === 'EBUSY';

// A role with depends_on starts only after createRun checked its dependencies, so its record is never queued: a locked
// database is tried again for a bounded time, and a check that cannot run refuses the start.
function createDependentRun(open, row, waitMs) {
  const deadline = performance.now() + waitMs;
  for (;;) {
    let memory, locked;
    try {
      memory = open();
      if (memory.available) {
        return { memory, run: memoryModules().createMemoryWriter(memory.db, { spoolDir: memory.dir, queue: false }).createRun(row) };
      }
      locked = isLocked(memory.db?.error);
    } catch (error) {
      if (!memoryModules()?.isStorageError(error)) { memory?.close?.(); throw error; }
      locked = isLocked(error);
    }
    memory?.close?.();
    if (!locked || performance.now() >= deadline) {
      const cause = locked ? 'locked' : 'unavailable';
      throw Object.assign(new Error('The check of depends_on could not run: ' + cause), { code: 'memory.dependency_check_' + cause });
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, DEPENDENCY_POLL_MS);
  }
}

function startMemoryRun({ options, brief, head, env, id, openMemory, fingerprint, leadId, repo, notice = () => {}, dependencyWait = DEPENDENCY_WAIT_MS }) {
  const open = () => openMemory(options.cwd, { env, dispatch: true });
  const row = { ...memoryRunInput(id, options, brief.toString('utf8'), head, Date.now()), ...(leadId && { lead_id: leadId, helper_pid: process.pid }) };
  let memory, run;
  if (options.dependsOn?.length) ({ memory, run } = createDependentRun(open, row, dependencyWait));
  else {
    try { memory = open(); }
    catch { notice('memory_write_unavailable', 'open'); }
  }
  const writeMemory = dispatchMemoryWriter(memory, notice);
  try {
    run ??= writeMemory('createRun', row);
    const taskId = run?.task_id;
    const memoryRun = taskId || run?.spooled || run?.pending;
    const codeDigests = new Map();
    const codeState = memoryRun && run?.available !== false ? fingerprint(options.cwd, env, memory?.gitRoot, { repo, digests: codeDigests }) : null;
    const recordRunFact = fact => writeMemory('run_fact', fact);
    const memoryContext = run?.available === false ? '' : dispatchMemoryContext(memory, id, taskId, options, brief, notice, codeState, recordRunFact);
    const memorySeat = options.seat ?? run?.seat ?? (taskId ? memory?.reader?.getEntry({ entity_type: 'task', entity_id: taskId })?.data?.seat : null);
    return { memory, writeMemory, recordRunFact, taskId, memoryRun, memoryContext, codeState, codeDigests, memorySeat };
  } catch (error) {
    memory?.close?.();
    throw error;
  }
}

function memoryChange(before, after, dirtyBytes, changed, allow, outOfScope) {
  if (!changed?.length) return null;
  let files;
  try { files = diffStatsBetween(before, after, dirtyBytes, changed); }
  catch { files = changed.map(file_path => ({ file_path, op: 'U', lines_added: null, lines_deleted: null })); }
  return {
    change_kind: 'worker_diff', attribution_confidence: 'proven', out_of_scope_count: outOfScope.length,
    files: files.map(file => ({ ...file, in_scope: matches(allow, file.file_path) && (!file.old_path || matches(allow, file.old_path)) })),
  };
}

// The dead ends of a handback as project memory takes them: the place of one is a file anchor.
const deadEndRows = items => items?.map(item => {
  if (!item?.place) return item;
  const { place, ...rest } = item;
  return { ...rest, anchors: [placeAnchor(place)] };
});

function memoryFinalInput(runId, taskId, report) {
  const { result, answer, reason, exitCode, needsDecision, codeState, startCodeState, measured, change, route, verdict, sessionId, refused, confirmed } = report;
  const handedBack = result?.source === 'finish-role';
  const body = result?.answer ?? answer;
  const bounded = utf8Prefix(body, 200 * 1024);
  const reports = result?.verification?.ran ?? [];
  const inferred = codeState != null && codeState !== startCodeState;
  const checks = reports.flatMap(row => typeof row?.command === 'string' && row.command.trim()
    ? [{ command: row.command, status: row.result, summary: row.note, code_fingerprint: codeState, code_fingerprint_inferred: inferred }] : []);
  const unverified = [...(result?.verification?.unverified ?? []),
    ...(body !== bounded ? ['The full legacy answer exceeded 200 KiB. It is retained in the role artifact.'] : []),
    ...(checks.length < reports.length ? ['A reported check had no command. The original report is in the role artifact.'] : [])];
  return { run_id: runId, task_id: taskId, exit_code: exitCode, reason, ended_at: Date.now(), needs_decision: needsDecision,
    answer_text: bounded, answer_source: result?.source ?? (answer ? 'final-text' : 'none'), findings: result?.findings,
    ...(report.detail && { end_detail: report.detail }), ...(reason === 'killed' && ['lead', 'owner'].includes(report.stoppedBy) && { stopped_by: report.stoppedBy }),
    needs_decision_json: needsDecision ? result?.needsDecision : null,
    needs_approval: result?.needsApproval, refused, unverified, change,
    checks,
    // What the program saw itself, kept apart from the report above: the commands it observed, the code state at handback
    // and the files that changed during the run (the record keeps those in the run's scope).
    ...(report.changed?.length && { run_changed_files: report.changed }), observed_checks: report.observed ?? [], code_state: handedBack ? codeState : null,
    dead_ends: handedBack ? deadEndRows(result.deadEnds) : undefined,
    provider_session_id: confirmed ? sessionId : null, observed_model: confirmed ? route.model : 'unreported',
    effort: confirmed ? route.effort : null, fast: confirmed ? route.fast : null, routing_verdict: confirmed ? verdict : null,
    active_ms: measured.activeMs, input_tokens: measured.inputTokens, cached_tokens: measured.cachedTokens, output_tokens: measured.outputTokens,
    total_output_tokens: measured.totalOutputTokens, reported_cost_usd: measured.reportedCostUsd };
}

function settleDetachedMemory(entry, reason, env, notice) {
  let memory;
  try {
    memory = openDispatchMemory(entry.cwd, { env, dispatch: true, existing: true });
    if (!memory.writer) return;
    const pending = queuedRunWrites(memory.dir, 'pending-writes', entry.id);
    if (pending.has('finalizeRun')) return;
    const record = memory.reader?.getEntry({ entity_type: 'run', entity_id: entry.id });
    if (record?.data?.ended_at != null) return;
    if (!record?.data && !pending.has('createRun')) {
      if (memory.reader && record?.available !== false) return;
      const archived = queuedRunWrites(memory.dir, 'recovery-writes', entry.id);
      if (archived.has('finalizeRun') || !entry.memoryAdmitted && !archived.has('createRun')) return;
    }
    // Preserve the order of a queued admission, routing or wait before the handback.
    const writer = pending.size ? memory.deferWrites() : memory.writer;
    const result = writer.finalizeRun({ run_id: entry.id, reason, ended_at: Date.now(), exit_code: entry.exitCode || 1 });
    if (result?.available === false) notice(result.spooled ? 'memory_write_spooled' : 'memory_write_unavailable', 'finalizeRun');
  } catch (error) {
    if (error.code !== 'memory.run_already_finalized') notice('memory_write_unavailable', 'finalizeRun');
  } finally { memory?.close?.(); }
}

function saveRoleHandback(binding, env, result) {
  const memory = openDispatchMemory(binding.cwd, { env, dispatch: true, existing: true });
  try {
    if (memory.dbPath !== binding.dbPath || !memory.writer) throw new Error('The role project record is unavailable.');
    const writer = memory.pendingRunWrites(binding.runId).size ? memory.deferWrites() : memory.writer;
    const saved = writer.saveRunHandback({ run_id: binding.runId, task_id: binding.taskId, answer: result.answer, calls: result.calls, at: result.at,
      needsDecision: result.needsDecision, needsApproval: result.needsApproval, findings: result.findings, verification: result.verification,
      deadEnds: deadEndRows(result.deadEnds) });
    if (saved?.available === false && !saved.spooled) throw new Error('The project could not retain the role handback.');
  } finally { memory.close(); }
}

// The commands whose result is a check: tests, type checks, linters and builds, as the command phrases name them.
const CHECK_PHRASES = new Set(['运行测试', '检查类型', '检查代码格式', '构建项目']);
// False for a command line whose exit status may not be the check's own: a pipe, a ; or || list, a background job or a
// substitution. An && list is accepted on purpose: its exit 0 means every part passed.
function plainCommand(command) {
  const syntax = command.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, '').replace(/&&|\d*>&\d+|&>/g, ' ');
  return !/[|;&\n`]|\$\(/.test(syntax);
}

// What the helper itself saw a role run: each finished command that is a check, or that a live constraint names, with its
// result and the code state read at that moment. The program never runs a command a model proposed; it only watches.
// watched answers whether a live constraint names the command as its check.
// A result rests on the exit status the adapter states for the command (content.exitCode), and on nothing else: exit 0 of
// a completed command is a pass, any other integer a fail. A command with no stated exit status leaves no observation,
// whatever its item status says: one declined, denied, interrupted, timed out or sent to the background never gave one.
// Codex states it for each command it ran and Claude for each foreground Bash call (claude-sdk/normalize.cjs); agy
// states none, so a command an agy role runs is never observed. The command judged is the line the role ran: content.ran
// when the adapter states it (Codex shows the shell around the line; ran is null when that line is unknown), else content.command.
function createCheckObserver({ fingerprint, watched = () => false, limit = 64 }) {
  const seen = new Map();
  return {
    accept(event) {
      const { kind, status, content } = event?.payload ?? {};
      if (event?.replay || event?.type !== 'item.upsert' || kind !== 'command' || !['completed', 'failed'].includes(status)) return;
      const ran = content && Object.hasOwn(content, 'ran') ? content.ran : content?.command;
      const command = typeof ran === 'string' ? ran.trim() : '';
      if (!command || command.length > 300 || !plainCommand(command)) return;
      const exit = content.exitCode, result = exit === 0 ? status === 'completed' && 'pass' : Number.isInteger(exit) && 'fail';
      if (!result || seen.get(event.itemId)?.status === result) return;
      // A record that cannot be read or a code state that cannot be taken leaves no observation; the role's turn goes on.
      let state = null;
      try { state = (CHECK_PHRASES.has(content.phrase) || watched(command) === true) && fingerprint(); } catch { return; }
      if (!state) return;
      seen.delete(event.itemId);
      seen.set(event.itemId, { command, status: result, exit_code: exit, code_fingerprint: state, finished_at: Date.now() });
      if (seen.size > limit) seen.delete(seen.keys().next().value);
    },
    checks: () => [...seen.values()],
  };
}

const refreshText = outdated => 'Handback refused once: team contracts changed while you worked. Re-check your work against the terms below, fix what no '
  + 'longer holds, then call finish_role again.\n' + outdated.map(({ key, held, current }) => {
  const from = held ? 'v' + held : 'not shown to you';
  if (!current) return `- contract ${key}: ${from} -> withdrawn. No verified version remains: do not rely on it.`;
  const { subject, terms = [], provider_paths: provider = [], consumer_paths: consumer = [] } = current.fields;
  return `- contract ${key}: ${from} -> v${current.version} (${current.state}) ${current.title} | ${subject}: ${terms.join('; ')}`
    + ` | provided by ${provider.join(', ')}` + (consumer.length ? ` | consumed by ${consumer.join(', ')}` : '');
}).join('\n');

const changedFiles = folder => { try { return [...snapshot(folder)?.files.keys() ?? []]; } catch { return []; } };
// The versions a refusal has shown each run, kept beside the recorded fact so a write that had to wait cannot refuse twice.
const refreshedContracts = new Map();

// The gate a role's own tool server runs before it saves a handback. It compares the contract versions the run was shown
// with the live ones, and the contracts on the files changed in its scope. A difference refuses the handback once, with
// the new terms, and records that the run now holds them; the next handback passes while those versions still stand.
function checkRoleHandback(binding, env, files = changedFiles) {
  const memory = openDispatchMemory(binding.cwd, { env, dispatch: true, existing: true });
  try {
    if (memory.dbPath !== binding.dbPath || !memory.reader) return null;
    const refreshed = refreshedContracts.get(binding.runId) ?? new Map();
    const outdated = memory.reader.outdatedContracts({ runId: binding.runId, files: files(binding.gitRoot ?? binding.cwd), refreshed });
    if (!Array.isArray(outdated) || !outdated.length) return null;
    const contracts = outdated.map(({ key, current }) => ({ key, version: current?.version ?? 0 }));
    refreshedContracts.set(binding.runId, new Map([...refreshed, ...contracts.map(({ key, version }) => [key, version])]));
    memory.writer?.run_fact({ type: 'contracts-delivered', id: binding.runId, at: Date.now(), source: 'refresh', contracts });
    return refreshText(outdated);
  } finally { memory.close?.(); }
}

function areaResolver(cwd, repo) {
  if (!repo?.files?.length) return undefined;
  const rules = [];
  for (const file of repo.files) {
    if (path.posix.basename(file) !== 'BOUNDARY.md') continue;
    try {
      const owns = ownsOf(fs.readFileSync(path.join(repo.root, file), 'utf8'));
      const dir = path.posix.dirname(file), name = dir === '.' ? null : path.posix.basename(dir);
      if (name && owns.length) rules.push({ name, owns });
    } catch {}
  }
  if (!rules.length) return undefined;
  const root = path.resolve(repo.root || cwd);
  return filePath => {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    const rel = path.relative(root, resolved).split(path.sep).join('/');
    if (rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')) {
      const hit = rules.find(rule => matches(rule.owns, rel));
      if (hit) return hit.name;
    }
    return filePath.split(/[\\/]/).filter(Boolean).at(-2) || null;
  };
}

function fitStep(step) {
  if (Buffer.byteLength(JSON.stringify(step)) <= STEP_FRAME_BYTES) return step;
  const items = [...step.items];
  while (items.length && Buffer.byteLength(JSON.stringify({ ...step, items })) > STEP_FRAME_BYTES) items.pop();
  return { ...step, items };
}

function stepChunks(steps, removed = []) {
  const chunks = [];
  let chunk, bytes = 0;
  const add = (list, value) => {
    const width = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (!chunk || chunk[list]?.length >= STEP_FRAME_LIMIT || bytes + width > STEP_FRAME_BYTES) {
      chunks.push(chunk = { steps: [] }); bytes = 25;
    }
    (chunk[list] ??= []).push(value); bytes += width;
  };
  for (const step of steps) add('steps', fitStep(step));
  for (const id of removed) add('removed', id);
  return chunks;
}

function createStepTracker({ id, cwd, repo, env = process.env, send, interval = STEP_INTERVAL, now = Date.now }) {
  let api = null, options = null, fold = null, timer = null, closed = false;
  const sent = new Map();
  const init = () => {
    if (api) return;
    api = loadRunSteps();
    const areaOf = areaResolver(cwd, typeof repo === 'function' ? repo() : repo);
    options = { redact: privacyRedactor(env), ...(areaOf && { areaOf }) };
    fold = api.emptyFold();
  };
  const sendDirty = () => {
    clearTimeout(timer); timer = null;
    if (!fold) return;
    const changed = [];
    for (const step of fold.steps) {
      const encoded = JSON.stringify(step);
      if (sent.get(step.id) === encoded) continue;
      sent.set(step.id, encoded);
      changed.push(step);
    }
    const active = new Set(fold.steps.map(step => step.id)), removed = [];
    for (const key of sent.keys()) if (!active.has(key)) { sent.delete(key); removed.push(key); }
    for (const chunk of stepChunks(changed, removed)) send({ type: 'dispatch-steps', id, ...chunk, at: now() });
  };
  return {
    accept(event) {
      if (closed || event?.replay || event?.type !== 'item.upsert' || !event.payload) return;
      init();
      const next = api.stepEvent(event);
      if (!next) return;
      if (!Number.isFinite(next.at)) next.at = now();
      const folded = api.foldEvent(fold, next, options);
      if (folded === fold) return;
      fold = folded;
      if (!timer) { timer = setTimeout(sendDirty, interval); timer.unref?.(); }
    },
    flush(at = now()) {
      if (closed) return;
      closed = true;
      clearTimeout(timer); timer = null;
      if (!fold?.steps.length && !sent.size) return;
      if (fold.steps.length) {
        const endAt = Math.max(at, ...fold.steps.map(step => step.endedAt ?? step.at));
        fold = api.foldEvent(fold, { type: 'run.end', at: endAt }, options);
      }
      sendDirty();
    },
    dispose() { closed = true; clearTimeout(timer); timer = null; },
  };
}

function checkEvidenceAtHandback(binding, checks) {
  const fingerprint = readCodeFingerprint(binding.cwd, binding.gitRoot);
  return fingerprint ? { fingerprint, indexes: checks.map((_, index) => index) } : null;
}

module.exports = { openDispatchMemory, readCodeFingerprint, startMemoryRun, briefFiles, dispatchMemoryContext, recordDetachedControl,
  createCheckObserver, checkRoleHandback, checkEvidenceAtHandback, LOCKED_CONTEXT, MEMORY_ADMISSION_FAILURES, createStepTracker,
  memoryChange, memoryFinalInput, saveRoleHandback, settleDetachedMemory, roleMemoryUnavailable, recordRoomMessage, roomTimelineInput, roomImages };
