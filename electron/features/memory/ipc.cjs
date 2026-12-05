const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { isUtf8 } = require('node:buffer');
const { createHash, randomUUID } = require('node:crypto');
const { stat } = require('node:fs/promises');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const { retryFileOperation } = require('../../file-retry.cjs');
const { processAlive, runLiveness } = require('../team/run-liveness.cjs');
const { standaloneReceiptDirectory } = require('../../session-files.cjs');
const { syncNewCommits, syncGitHubCi } = require('./git-ci-sync.cjs');
const { extractOwnerBatch, extractRoleBatch, pendingExtractionStats } = require('./extract.cjs');
const readRunOps = { 'run-facts': ['listRunFacts', 'facts'], 'worker-sessions': ['listWorkerSessions', 'sessions'] };
// Reads that open the database read-only for one request, beside the writer's connection.
const directReads = new Set(['room-timeline', 'room-records', 'room-handback', 'run-view', 'lead-role-result']);

const QUIT_LIMIT = 1500;
const CONTROL_WRITE_LIMIT = 1500;
const LEGACY_IMPORT_VERSION = 3;
const REPLAY_INTERVAL = 1000;
const CONSOLIDATE_IDLE_MS = 60_000;
const CONSOLIDATE_SLICE_GAP_MS = 250;
const EXTRACT_IDLE_MS = 120_000;
const EXTRACT_MIN_OWNER_TURNS = 3;
const EXTRACT_MIN_ROLE_RUNS = 8;
const EXTRACT_MAX_OWNER_AGE_MS = 15 * 60_000;
const EXTRACT_LLM_TIMEOUT_MS = 120_000;
const CATCHUP_TIMEOUT_MS = 8_000;
// The end reason of a run whose helper was found gone while its row was still open.
const ORPHAN_END_REASON = 'no_living_worker';
const RESTART_END_REASON = 'restart-interrupted';
const REBUILD_DELAYS = [60_000, 300_000, 1_800_000];
const waitingWrites = new Set(['accept', 'git', 'ci']);
const corruptWarning = '项目记录库已损坏。Agentrix 会尝试从备份恢复，请保留现有的记录和备份文件。';
const recoveredNotice = '项目记录库已恢复，可以继续使用。';
const recoveryFailed = dir => `项目记录库未能恢复。请保留备份目录（${dir}）和待写文件。Agentrix 会稍后重试。`;
const replayWarning = (pending, quarantine) => `有些待写的项目记录未能补上。请保留待写目录（${pending}）和隔离目录（${quarantine}）中的文件。`;
const isMemoryConflict = code => code === 'memory.conflicting_record' || code === 'memory.run_already_finalized';
const controlWarning = '项目记录写入失败。插话或停止请求仍会尝试投递。';
const token = value => typeof value === 'string' && /^[\w:.-]{1,400}$/.test(value);
const unavailable = op => Object.hasOwn(readRunOps, op) ? { available: false, [readRunOps[op][1]]: [] } : { available: false, reason: 'memory_unavailable' };

function writeWarning({ code, reason, errcode, syscall } = {}) {
  const sqlite = Number(errcode) & 255;
  const windowsRename = process.platform === 'win32' && syscall === 'rename';
  if ((code ?? reason) === 'memory_db_self_guard') return '源码运行的 Agentrix 已保护此项目的记录库。请用安装版打开此项目。';
  if ((code ?? reason) === 'memory_unsupported_schema_version') return '当前 Agentrix 无法读取较新版本的项目记录库。请升级 Agentrix。';
  if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(code)) return '有些项目记录未能保存。记录路径不存在或类型不正确，请确认项目及记录目录可用。';
  if (['ENOSPC', 'EDQUOT'].includes(code) || sqlite === 13) return '有些项目记录未能保存。磁盘空间或配额不足，请腾出空间后重试。';
  if (code === 'EROFS') return '有些项目记录未能保存。磁盘为只读，请恢复写入后重试。';
  if (code === 'EACCES' && !windowsRename || sqlite === 3 || sqlite === 8) return '有些项目记录未能保存。请检查记录目录的写入权限。';
  if (['EBUSY', 'EPERM', 'EACCES'].includes(code) || sqlite === 5 || sqlite === 6) return '有些项目记录未能保存。记录文件正被占用或系统阻止了写入，请稍后重试。';
  return '有些项目记录未能保存。请重新打开项目，若仍出现请联系支持。';
}

function sendMemoryRequest(thread, message) {
  try { thread.postMessage(message); }
  catch (error) {
    if (error.name !== 'DataCloneError' || message.op !== 'write' || !Array.isArray(message.data?.facts)) throw error;
    const facts = Array.from(message.data.facts, fact => {
      try { return structuredClone(fact); } catch { return null; }
    });
    thread.postMessage({ ...message, data: { ...message.data, facts } });
  }
}

function registerMemoryIpc({ handle, findProject, openProjectMemory, broadcast }) {
  handle('memory:task-accept', async (projectId, input) => {
    if (!token(projectId) || !input || !token(input.taskId) || !['passed', 'sent-back'].includes(input.outcome)
      || input.evidenceId !== undefined && !token(input.evidenceId) || input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 4000)) {
      throw new Error('无效的任务验收。');
    }
    const result = await openProjectMemory(findProject(projectId), 'accept', {
      taskId: input.taskId, outcome: input.outcome, evidenceId: input.evidenceId, note: input.note,
    });
    if (result.available) broadcast?.();
    return result;
  });
  handle('memory:sync-ci', (projectId, input = {}) => {
    if (!token(projectId) || !input || typeof input !== 'object' || Array.isArray(input)
      || input.sha !== undefined && typeof input.sha !== 'string' || input.limit !== undefined && !Number.isSafeInteger(input.limit)) {
      throw new Error('无效的 CI 同步请求。');
    }
    const project = findProject(projectId);
    if (project.kind === 'ssh') return { available: false, checksAdded: 0, reason: 'ssh_memory_on_desktop' };
    return openProjectMemory(project, 'ci', { sha: input.sha, limit: input.limit });
  });
  // One run for the member window. An SSH project's roles run on the other computer, so their steps are not kept here.
  handle('memory:run-view', async (projectId, runId) => {
    if (!token(projectId) || !token(runId)) return null;
    const project = findProject(projectId);
    if (project.kind === 'ssh') return { runId, missing: 'remote' };
    return (await openProjectMemory(project, 'run-view', { runId }))?.view ?? null;
  });
}

function memoryScope(project, cwd = project.path, folder) {
  return {
    projectId: project?.id ?? null,
    cwd,
    folder: folder ?? (project.kind === 'ssh' ? `ssh://${project.ssh?.host}${cwd}` : cwd),
    remote: project.kind === 'ssh',
  };
}

function emptyLlmReceipt(status = 'skipped', startedAt = Date.now(), endedAt = Date.now()) {
  return {
    seat: 'memory', configuredPrimary: null, actual: null, fallbackIndex: null, attempts: [],
    usage: { inputTokens: null, cachedTokens: null, outputTokens: null, reportedCostUsd: null, durationMs: Math.max(0, endedAt - startedAt) },
    startedAt, endedAt, status,
  };
}

function createMainLlmBridge(runMemoryCall, isClosing) {
  const active = new Map();
  const safePost = (thread, payload) => { try { thread.postMessage(payload); } catch {} };

  function abortEntry(reqId, reason) {
    const entry = active.get(reqId);
    if (!entry) return;
    active.delete(reqId);
    try { entry.controller.abort(reason); } catch {}
    entry.replyOnce({ ok: false, skipped: true, reason, text: '', receipt: emptyLlmReceipt('skipped', entry.startedAt, Date.now()) });
  }

  function abortAll(reason) {
    for (const reqId of [...active.keys()]) abortEntry(reqId, reason);
  }

  function abortCatchUp(catchUpId, reason) {
    for (const [reqId, entry] of [...active]) {
      if (entry.catchUpId === catchUpId) abortEntry(reqId, reason);
    }
  }

  async function handleRequest(thread, msg) {
    const { reqId, projectId, cwd, jobKind, prompt, systemPrompt, timeoutMs, catchUpId } = msg;
    const startedAt = Date.now();
    let replied = false;
    const replyOnce = payload => {
      if (replied) return;
      replied = true;
      safePost(thread, { type: 'memory_llm_response', reqId, ...payload });
    };
    if (isClosing()) {
      replyOnce({ ok: false, skipped: true, reason: 'closing', text: '', receipt: emptyLlmReceipt('skipped', startedAt) });
      return;
    }
    if (typeof runMemoryCall !== 'function') {
      replyOnce({ ok: false, skipped: true, reason: 'no_model_available', text: '', receipt: emptyLlmReceipt('skipped', startedAt) });
      return;
    }
    const controller = new AbortController();
    active.set(reqId, { controller, catchUpId: catchUpId ?? null, startedAt, replyOnce });
    try {
      const res = await runMemoryCall({
        projectId, cwd, jobKind, prompt, systemPrompt,
        timeoutMs: timeoutMs ?? EXTRACT_LLM_TIMEOUT_MS,
        signal: controller.signal,
      });
      active.delete(reqId);
      if (controller.signal.aborted) {
        replyOnce({ ok: false, skipped: true, reason: 'aborted', text: '', receipt: res?.receipt ?? emptyLlmReceipt('skipped', startedAt) });
        return;
      }
      replyOnce({
        ok: Boolean(res?.ok),
        skipped: Boolean(res?.skipped),
        reason: res?.reason ?? null,
        text: typeof res?.text === 'string' ? res.text : '',
        receipt: res?.receipt ?? null,
      });
    } catch {
      active.delete(reqId);
      const aborted = controller.signal.aborted;
      replyOnce({
        ok: false, skipped: aborted, reason: aborted ? 'aborted' : 'runner_error', text: '',
        receipt: emptyLlmReceipt(aborted ? 'skipped' : 'failed', startedAt),
      });
    }
  }

  return { handleRequest, cancel: reqId => abortEntry(reqId, 'aborted'), abortAll, abortCatchUp };
}

function resolveMemoryLocation(storage, userData, scope) {
  return storage.resolveDbPath(scope.cwd, { userData, sshFolder: scope.remote ? scope.folder : undefined, create: true });
}

function spoolDirectory(scope, { dbPath, dir }) {
  return scope.remote ? path.join(dir, path.basename(dbPath, '.db')) : dir;
}

function spoolControlFact(userData, scope, fact) {
  try {
    const location = resolveMemoryLocation(require('./db.cjs'), userData, scope);
    if (!location) return false;
    const { createMemoryWriter } = require('./write.cjs');
    return createMemoryWriter(null, { spoolDir: spoolDirectory(scope, location) }).run_fact(fact).spooled === true;
  } catch { return false; }
}

function requestAfterClose(userData, scope, op, data) {
  if (op !== 'write') return unavailable(op);
  try {
    const storage = require('./db.cjs'), location = resolveMemoryLocation(storage, userData, scope);
    if (!location) return unavailable(op);
    const { runFactRow } = require('./write.cjs');
    return writeMemoryBatch(storage, null, runFactRow, { available: false, reason: 'memory_closing' }, spoolDirectory(scope, location), data);
  } catch { return { available: false, reason: 'memory_spool_failed', spooled: false }; }
}

async function commitControlFact(request, report) {
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, CONTROL_WRITE_LIMIT); });
  try {
    if ((await Promise.race([request(), deadline]))?.available) return true;
  } catch {} finally { clearTimeout(timer); }
  try { report?.(controlWarning); } catch {}
  return false;
}

function resolveCatchUpTarget(projectOrId, options, knownProjects, findProject) {
  if (projectOrId && typeof projectOrId === 'object' && projectOrId.path) {
    return { project: projectOrId, cwd: options.cwd, folder: options.folder };
  }
  if (options.project && typeof options.project === 'object' && options.project.path) {
    return { project: options.project, cwd: options.cwd, folder: options.folder };
  }
  if (typeof projectOrId === 'string' && projectOrId) {
    const remembered = knownProjects.get(projectOrId);
    if (remembered) return { project: remembered.project, cwd: options.cwd ?? remembered.cwd, folder: options.folder ?? remembered.folder };
    const found = typeof findProject === 'function' ? findProject(projectOrId) : null;
    if (found) return { project: found, cwd: options.cwd, folder: options.folder };
  }
  return null;
}

async function runBoundedCatchUp({
  projectOrId, options, isClosing, hasModelRunner, knownProjects, findProject, openProjectMemory, abortCatchUp,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  if (isClosing()) return { ran: false, skipped: true, reason: 'closing' };
  const target = resolveCatchUpTarget(projectOrId, options, knownProjects, findProject);
  if (!target) return { ran: false, skipped: true, reason: hasModelRunner ? 'unknown_project' : 'no_model_available' };
  const limitMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : CATCHUP_TIMEOUT_MS;
  const catchUpId = randomUUID();
  let timer, timedOut = false;
  const task = openProjectMemory(target.project, 'extract-catch-up', { timeoutMs: limitMs, catchUpId, hasModelRunner }, target.cwd, target.folder);
  const deadline = new Promise(resolve => {
    timer = setTimer(() => {
      timedOut = true;
      abortCatchUp(catchUpId, 'timeout');
      resolve({ ran: false, skipped: true, reason: 'timeout' });
    }, limitMs);
    timer?.unref?.();
  });
  try {
    const res = await Promise.race([task, deadline]);
    if (timedOut) { task.catch(() => {}); return { ran: false, skipped: true, reason: 'timeout' }; }
    return res && typeof res === 'object' && Object.hasOwn(res, 'ran')
      ? res
      : { ran: false, skipped: true, reason: res?.reason || 'memory_unavailable' };
  } catch {
    return { ran: false, skipped: true, reason: 'error' };
  } finally { clearTimer(timer); }
}

function createMainMemory({ userData, report, startWorker, runMemoryCall, findProject, timers }) {
  const pending = new Map();
  const knownProjects = new Map();
  const setTimer = timers?.setTimeout ?? setTimeout;
  const clearTimer = timers?.clearTimeout ?? clearTimeout;
  const requestSignal = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
  const hasModelRunner = typeof runMemoryCall === 'function';
  const spawnWorker = startWorker ?? (() => new Worker(__filename, {
    workerData: { memoryHost: true, userData, requestSignal, hasModelRunner },
  }));
  let worker, id = 0, closing;
  const llm = createMainLlmBridge(runMemoryCall, () => Boolean(closing));
  const fail = (thread, error) => {
    if (worker !== thread) return;
    worker = null;
    llm.abortAll('worker_stopped');
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  };
  function threadOf() {
    if (worker) return worker;
    if (requestSignal) Atomics.store(requestSignal, 0, 0);
    const thread = worker = spawnWorker(requestSignal);
    thread.on('message', message => {
      if (!message) return;
      if (message.type === 'memory_llm_request') { void llm.handleRequest(thread, message); return; }
      if (message.type === 'memory_llm_cancel') { llm.cancel(message.reqId); return; }
      if (message.type === 'memory_idle_tick') return;
      const { id, result, error, warning } = message;
      if (warning) { report?.(warning); return; }
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      if (!pending.size) thread.unref();
      if (error) task.reject(Object.assign(new Error(error.message), error));
      else task.resolve(result);
    });
    thread.on('error', error => fail(thread, error));
    thread.on('exit', () => fail(thread, new Error('Memory writer stopped')));
    return thread;
  }
  function request(op, data, scope) {
    return new Promise((resolve, reject) => {
      const thread = threadOf(), key = ++id;
      pending.set(key, { resolve, reject });
      try {
        thread.ref();
        if (requestSignal) Atomics.add(requestSignal, 0, 1);
        sendMemoryRequest(thread, { id: key, op, data, scope });
      } catch (error) {
        if (requestSignal) Atomics.sub(requestSignal, 0, 1);
        pending.delete(key);
        if (!pending.size) thread.unref();
        reject(error);
      }
    });
  }
  function openProjectMemory(project, op, data, cwd, folder) {
    if (!project) return Promise.resolve(unavailable(op));
    if (project.id) knownProjects.set(project.id, { project, cwd, folder });
    const scope = memoryScope(project, cwd, folder);
    if (closing) return Promise.resolve(requestAfterClose(userData, scope, op, data));
    const result = request(op, data, scope);
    return Object.hasOwn(readRunOps, op) || directReads.has(op) ? result.catch(() => unavailable(op)) : result;
  }
  async function close(capMs) {
    llm.abortAll('closing');
    if (!worker) return;
    const thread = worker;
    let timeout;
    const drain = request('flush', capMs).finally(() => thread.terminate());
    try {
      await Promise.race([drain, new Promise(resolve => { timeout = setTimer(resolve, capMs); })]);
    } finally {
      clearTimer(timeout);
      if (worker === thread) { thread.unref(); void thread.terminate(); }
    }
  }
  const flush = (capMs = QUIT_LIMIT) => closing ||= close(capMs);
  const warnIfOpen = cause => { if (!closing) report?.(writeWarning(cause)); };
  const record = (project, cwd, data, folder) => void openProjectMemory(project, 'write', data, cwd, folder).then(result => {
    if (result.reason && !result.available && !result.spooled) warnIfOpen(result);
  }, warnIfOpen);
  const sync = (project, cwd) => { if (project?.kind === 'local') void openProjectMemory(project, 'git', null, cwd).catch(() => {}); };
  const recordGrade = (grade, project, session) => record(project, session.agentCwd || session.nativeSpec?.cwd || project.path, { entries: [{
    id: 'grade:' + createHash('sha256').update(JSON.stringify([session.nativeRuntimeSessionId || session.sessionId, grade.terminalId, grade.submission, grade.outcome, grade.note]))
      .digest('hex'),
    kind: 'owner_acceptance', speaker_kind: 'owner', speaker_agent: session.agent, provenance: 'grade_ipc',
    provider_session_id: session.claudeSessionId || session.reportedThreadId || session.rootThreadId || null,
    body: grade.note || (grade.outcome === 'passed' ? '通过' : '打回'), metadata: { outcome: grade.outcome, submission: grade.submission, terminalId: grade.terminalId },
  }] });
  const recordControl = (project, target, receipt, stopping) => record(project, target.cwd || project.path, { entries: [{
    id: 'control:' + receipt.id, kind: stopping ? 'owner_stop' : 'owner_intervention', speaker_kind: 'owner', provenance: 'intervention_ipc',
    run_id: target.runId, title: target.title, body: receipt.text, occurred_at: receipt.at,
    metadata: { callId: target.callId, runId: target.runId },
  }] });
  function recordControlFact(project, cwd, fact) {
    if (project && spoolControlFact(userData, memoryScope(project, cwd), fact)) {
      void openProjectMemory(project, 'control-fact', null, cwd).catch(() => {});
      return true;
    }
    return commitControlFact(() => openProjectMemory(project, 'control-fact', fact, cwd), report);
  }
  // A role's steps go to the memory thread like every other desktop write, so the main thread never opens the database
  // for them. They are a view, not evidence: no durable queue, and a busy, closing or failed host gives null.
  function appendRunSteps(runId, steps, { project, cwd } = {}) {
    if (project?.kind !== 'local' || closing) return Promise.resolve(null);
    return openProjectMemory(project, 'run-steps', { runId, steps }, cwd).catch(() => null);
  }
  const extractCatchUp = (projectOrId, options = {}) => runBoundedCatchUp({
    projectOrId, options, isClosing: () => Boolean(closing), hasModelRunner,
    knownProjects, findProject, openProjectMemory, abortCatchUp: llm.abortCatchUp, setTimer, clearTimer,
  });
  return { openProjectMemory, flush, record, sync, recordGrade, recordControl, recordControlFact, appendRunSteps, extractCatchUp };
}

function createMemoryRecovery({ rebuildFromBackup, legacySources, backups, report, warnReplay }) {
  const repairs = new Map();
  const waiting = state => state?.running || state?.retryAt > Date.now();
  function start(scope, location, spoolDir, backupDir) {
    const { dbPath } = location, previous = repairs.get(dbPath);
    if (waiting(previous)) return;
    if (!previous) report(corruptWarning);
    const state = previous ?? { failures: 0, retryAt: 0 };
    state.running = true;
    repairs.set(dbPath, state);
    void rebuildFromBackup(dbPath, backupDir, { ...legacySources(scope, location), spoolDir }).then(result => {
      repairs.delete(dbPath);
      backups.markDirty(dbPath);
      report(recoveredNotice);
      if (result.quarantined) warnReplay(spoolDir);
    }, () => {
      state.running = false;
      state.retryAt = Date.now() + REBUILD_DELAYS[Math.min(state.failures, REBUILD_DELAYS.length - 1)];
      state.failures++;
      report(recoveryFailed(backupDir));
    });
  }
  return {
    start,
    waiting: dbPath => waiting(repairs.get(dbPath)),
    clearFailure(dbPath) { if (!repairs.get(dbPath)?.running) repairs.delete(dbPath); },
  };
}

function restoreQuarantinedHandbacks(storage, apply, db, spoolDir) {
  const dir = storage.quarantinedWrites(spoolDir);
  let files;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    files = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return false; }
  let restored = false;
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json') || !file.name.includes('-memory.conflicting_record-')) continue;
    const filename = path.join(dir, file.name);
    try {
      const bytes = fs.readFileSync(filename);
      if (!isUtf8(bytes)) continue;
      const item = JSON.parse(bytes.toString('utf8'));
      if (item?.version !== 1 || item.op !== 'finalizeRun' || typeof item.id !== 'string' || !item.id || item.id !== item.payload?.id) continue;
      const { seq, applied } = storage.runInTx(db, () => {
        const known = storage.rowStatement(db, 'SELECT seq FROM memory_writes WHERE id=?').get(item.id);
        if (known) return { seq: known.seq, applied: false };
        apply(db, item.op, { ...item.payload, [storage.replayingHandback]: 'quarantined' });
        return { seq: storage.rememberWrite(db, item.id), applied: true };
      });
      restored ||= applied;
      storage.archiveWrite(spoolDir, filename, seq);
    } catch { /* Leave unproven or unavailable records in quarantine. */ }
  }
  return restored;
}

function createMemoryScopeResolver({ userData, storage, dbs, backups, rebuildFromBackup, legacySources, applySpoolOperation, report }) {
  const locations = new Map(), verified = new Map(), active = new Map(), warned = new Map();
  function warnReplay(spoolDir, source = path.join(spoolDir, 'pending-writes'), reasons = ['recovery']) {
    if (!warned.has(spoolDir)) warned.set(spoolDir, new Set());
    const known = warned.get(spoolDir), next = [...reasons].filter(reason => !known.has(reason));
    if (!next.length) return;
    for (const reason of next) known.add(reason);
    const quarantine = storage.quarantinedWrites(spoolDir);
    if (next.some(isMemoryConflict)) console.warn(`Memory replay quarantined conflicting records in ${quarantine}.`);
    if (next.some(reason => !isMemoryConflict(reason))) report(replayWarning(source, quarantine));
  }
  const recovery = createMemoryRecovery({ rebuildFromBackup, legacySources, backups, report, warnReplay });
  function locate(scope) {
    const key = scope.remote ? scope.folder : scope.cwd;
    let location = locations.get(key);
    if (!location) {
      location = resolveMemoryLocation(storage, userData, scope);
      if (location && (scope.remote || location.dir === location.teamDir)) locations.set(key, location);
    }
    return location;
  }
  function checkOncePerBusyOpen(dbPath, db, identity) {
    const checked = verified.get(dbPath);
    if (checked && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => checked[key] === identity[key])) return;
    storage.quickCheck(db);
    verified.set(dbPath, identity);
  }

  function open(scope, location = locate(scope), waitForLock = false) {
    if (!location) return null;
    const { dbPath } = location, spoolDir = spoolDirectory(scope, location);
    const backupDir = path.join(spoolDir, 'backups');
    let db = dbs.get(dbPath), fresh = false;
    if (db?.available === false) { db.close(); dbs.delete(dbPath); db = undefined; }
    if (!db) {
      db = storage.openMemoryDb(dbPath, { backupDir, spoolDir, drain: false, waitForLock,
        quickCheck: (connection, identity) => checkOncePerBusyOpen(dbPath, connection, identity) });
      if (db.available) {
        if (waitForLock) storage.setLockWait(db, false);
        dbs.set(dbPath, db);
        fresh = true;
        recovery.clearFailure(dbPath);
        void backups.watch(dbPath);
        if (db.repairedInputs || db.repairedReplies) backups.markDirty(dbPath);
      } else if (db.reason === 'memory_db_corrupt') {
        recovery.start(scope, location, spoolDir, backupDir);
      }
    }
    const busy = storage.isBusy(db.error) || db.error?.code === 'EBUSY';
    if (!busy) verified.delete(dbPath);
    if (db.reason !== 'memory_db_self_guard') {
      active.set(dbPath, { scope, location, spoolDir, busy, recovering: db.reason === 'memory_db_corrupt' });
    }
    return { db, location, spoolDir, fresh };
  }

  function replay({ db, spoolDir }) {
    const result = storage.drainSpool(db, spoolDir, applySpoolOperation.bind(null, db));
    if (result.corrupt || result.replaced) Object.assign(db, { available: false, reason: result.corrupt ? 'memory_db_corrupt' : 'memory_db_replaced' });
    if (result.applied) backups.markDirty(db.dbPath);
    const reasons = [...(result.quarantineReasons ?? []), ...(result.unreadable ? ['unreadable'] : [])];
    if (reasons.length) warnReplay(spoolDir, result.orphanedFailed ? storage.recoveryOrphans(spoolDir) : undefined, reasons);
    return result;
  }

  function recoverHandbacks({ db, spoolDir, fresh }) {
    if (fresh && db.available && restoreQuarantinedHandbacks(storage, applySpoolOperation, db, spoolDir)) backups.markDirty(db.dbPath);
  }

  function needsRetry() {
    for (const { location, spoolDir, busy, recovering } of active.values()) {
      if (busy || recovering || recovery.waiting(location.dbPath)
        || dbs.get(location.dbPath)?.available === false
        || storage.hasQueuedWrites(spoolDir)) return true;
    }
    return false;
  }

  function sweep(onOpen) {
    for (const { scope, location, spoolDir, busy, recovering } of active.values()) {
      if (recovery.waiting(location.dbPath)) continue;
      const queued = storage.hasQueuedWrites(spoolDir);
      if (!queued && !busy && !recovering && dbs.get(location.dbPath)?.available !== false) continue;
      try {
        const opened = open(scope, location);
        if (queued && opened.db.available) replay(opened);
        recoverHandbacks(opened);
        if (opened.fresh && opened.db.available) onOpen?.(opened.db, scope, location);
      } catch { /* The files remain available for another attempt. */ }
    }
  }
  // Where a database's run liveness is read: the team board beside a local project, never for an SSH copy.
  function placeOf(dbPath) {
    const entry = active.get(dbPath);
    if (!entry) return null;
    return { remote: Boolean(entry.scope.remote), cwd: entry.scope.cwd, teamDir: entry.scope.remote ? null : entry.location.teamDir ?? null, spoolDir: entry.spoolDir };
  }
  return { open, replay, recoverHandbacks, sweep, needsRetry, placeOf };
}

function applyBatchAction(storage, applySpoolOperation, db, action, settleMissing) {
  const payload = settleMissing && action.op === 'appendTimeline'
    ? { ...action.payload, [storage.allowMissingTimelineRun]: true }
    : action.payload;
  applySpoolOperation(db, action.op, payload);
}

function spoolBatchActions(storage, spoolDir, items) {
  for (const action of items) {
    action.file ??= retryFileOperation(() => storage.spoolWrite(spoolDir, action.op, action.payload, action.payload.id));
  }
}

function spoolBatchOnError(storage, db, spoolDir, items, error, counts) {
  if (!storage.isStorageError(error) && error.code !== 'memory.run_link_pending') throw error;
  const reason = storage.isCorruption(error) ? 'memory_db_corrupt' : error.code === 'memory.db_replaced' ? 'memory_db_replaced' : 'memory_write_spooled';
  if (reason !== 'memory_write_spooled') Object.assign(db, { available: false, reason });
  spoolBatchActions(storage, spoolDir, items);
  return { available: false, reason, spooled: true, ...counts };
}

function logSkippedConflict(action, error) {
  const record = action.payload.args?.[0];
  const recordId = record?.id ?? record?.change_id ?? record?.changeId ?? action.payload.id;
  console.warn(`Memory write skipped conflicting record (${action.op}, ${error.code}, ${recordId}).`);
}

function writeBatchIndividually(storage, applySpoolOperation, db, spoolDir, batch, settleMissing, counts) {
  for (let index = 0; index < batch.length; index++) {
    const action = batch[index];
    try {
      storage.runInTx(db, () => {
        applyBatchAction(storage, applySpoolOperation, db, action, settleMissing);
        spoolBatchActions(storage, spoolDir, [action]);
        action.seq = storage.rememberWrite(db, action.payload.id);
      });
      storage.archiveWrite(spoolDir, action.file, action.seq);
    } catch (error) {
      if (isMemoryConflict(error.code)) {
        logSkippedConflict(action, error);
        continue;
      }
      return spoolBatchOnError(storage, db, spoolDir, batch.slice(index), error, counts);
    }
  }
  return { available: true, ...counts };
}

function writeMemoryBatch(storage, applySpoolOperation, runFactRow, db, spoolDir, data) {
  const at = Date.now(), actions = (data.entries ?? []).map(entry => ({ op: 'appendTimeline', args: [entry] }));
  let dropped = 0;
  for (const fact of Array.isArray(data.facts) ? data.facts : []) {
    if (runFactRow(fact)) actions.push({ op: 'run_fact', args: [fact] });
    else dropped++;
  }
  const counts = Object.hasOwn(data, 'facts') ? { dropped: dropped + Number(!Array.isArray(data.facts)) } : {};
  if (data.change) actions.push({ op: 'recordChange', args: [data.change] });
  if (!actions.length) return { available: db.available, ...counts };
  const batch = actions.map(({ op, args }) => ({ op, payload: { at, id: randomUUID(), args }, file: null, seq: null }));
  if (!db.available) {
    spoolBatchActions(storage, spoolDir, batch);
    return { available: false, reason: db.reason, spooled: true, ...counts };
  }
  // Pending work may add the referenced run. With no queued work, record the input without the link.
  const settleMissing = data.entries?.some(entry => entry.run_id != null || entry.runId != null) && !storage.hasQueuedWrites(spoolDir);
  try {
    storage.runInTx(db, () => {
      for (const action of batch) applyBatchAction(storage, applySpoolOperation, db, action, settleMissing);
      // Keep the same recovery receipts as the single-entry writer. One SQLite commit accepts the whole turn.
      spoolBatchActions(storage, spoolDir, batch);
      for (const action of batch) action.seq = storage.rememberWrite(db, action.payload.id);
    });
  } catch (error) {
    if (isMemoryConflict(error.code)) {
      if (batch.length === 1) {
        logSkippedConflict(batch[0], error);
        return { available: true, ...counts };
      }
      return writeBatchIndividually(storage, applySpoolOperation, db, spoolDir, batch, settleMissing, counts);
    }
    return spoolBatchOnError(storage, db, spoolDir, batch, error, counts);
  }
  for (const { file, seq } of batch) storage.archiveWrite(spoolDir, file, seq);
  return { available: true, ...counts };
}

function createLegacyImports(userData, { importLegacyProject, listLegacyFiles, listDetachedFiles, cleanupLegacyFiles }, backups) {
  const jobs = new Map();
  const sources = (scope, location) => ({
    archiveFile: path.join(userData, 'memory', createHash('sha1').update(scope.remote || process.platform !== 'win32' ? scope.folder : scope.folder.toLowerCase())
      .digest('hex').slice(0, 20) + '.jsonl'),
    teamDir: scope.remote ? null : location.teamDir ?? location.dir,
    archiveRoot: scope.remote ? null : location.gitRoot ?? scope.cwd,
  });
  function refresh(db, scope, location, opening) {
    const legacy = sources(scope, location);
    const key = 'desktop.legacy:' + path.basename(legacy.archiveFile);
    const jobKey = JSON.stringify([db.dbPath, key]);
    if (!jobs.has(jobKey)) {
      const imported = (async () => {
        const archive = stat(legacy.archiveFile, { bigint: true }).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        const [info, teamFiles, detachedFiles] = await Promise.all([archive, listLegacyFiles(legacy.teamDir), listDetachedFiles(legacy.teamDir)]);
        const fileStamp = info && [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
        const archiveStamp = [LEGACY_IMPORT_VERSION, legacy.archiveRoot, fileStamp];
        const stamp = JSON.stringify([...archiveStamp, teamFiles, detachedFiles]);
        const previous = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
        if ((!teamFiles.length && matchesLegacySources(previous, archiveStamp, detachedFiles)) || (!opening && previous === stamp)) return;
        const result = await importLegacyProject(db, { ...legacy, teamFiles, detachedFiles });
        if (result?.available === false) return;
        if (!result.files.some(file => ['read_failed', 'changed'].includes(file.reason))) {
          db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
            .run(key, stamp, Date.now());
        }
        backups.markDirty(db.dbPath);
        return result.files;
      })().catch(() => {});
      // The legacy rows are visible after import. Copying the text backups can take longer than a reader's deadline.
      const cleanup = imported.then(files => files?.length && cleanupLegacyFiles(db, legacy.teamDir, files))
        .catch(() => {}).finally(() => jobs.delete(jobKey));
      jobs.set(jobKey, { imported, cleanup });
    }
    return jobs.get(jobKey).imported;
  }
  return { sources, refresh, flush: () => Promise.all([...jobs.values()].map(job => job.cleanup)) };
}

function matchesLegacySources(previous, stamp, detachedFiles) {
  if (!previous) return false;
  try {
    const remembered = JSON.parse(previous);
    return Array.isArray(remembered) && JSON.stringify(remembered.slice(0, stamp.length)) === JSON.stringify(stamp)
      && JSON.stringify(remembered[stamp.length + 1] ?? []) === JSON.stringify(detachedFiles);
  } catch { return false; }
}

function createGitSync(backups) {
  const jobs = new Map();
  return function gitSync(db, scope, writer) {
    if (!jobs.has(scope.cwd)) {
      const job = syncNewCommits(db, scope.cwd, { writer }).then(result => {
        if (result.added) backups.markDirty(db.dbPath);
        return result;
      }).finally(() => jobs.delete(scope.cwd));
      jobs.set(scope.cwd, job);
    }
    return jobs.get(scope.cwd);
  };
}

function createRetryScheduler(onTick, needsRetry) {
  let timer = null, stopped = false;
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  function sync() {
    if (stopped || !needsRetry()) { stop(); return; }
    if (timer) return;
    timer = setInterval(() => { onTick(); sync(); }, REPLAY_INTERVAL);
    timer.unref?.();
  }
  return { sync, dispose() { stopped = true; stop(); } };
}

function buildScrubContext(scope) {
  const homes = [], users = [], hosts = [];
  try { const home = os.homedir(); if (home) homes.push(home); } catch {}
  try { const user = os.userInfo().username; if (user) users.push(user); } catch {}
  if (scope?.remote && typeof scope.folder === 'string') {
    const match = /^ssh:\/\/([^/]+)/i.exec(scope.folder);
    if (match?.[1]) hosts.push(match[1]);
  }
  return { homes, users, hosts };
}

function createWorkerLlmBridge(port) {
  const inflight = new Map();
  let nextReq = 0;

  function onResponse(msg) {
    if (!msg || msg.type !== 'memory_llm_response') return false;
    const entry = inflight.get(msg.reqId);
    if (!entry) return true;
    inflight.delete(msg.reqId);
    entry.resolve({
      ok: Boolean(msg.ok),
      skipped: Boolean(msg.skipped),
      reason: msg.reason ?? null,
      text: typeof msg.text === 'string' ? msg.text : '',
      receipt: msg.receipt ?? null,
    });
    return true;
  }

  function cancel(reqId) {
    const entry = inflight.get(reqId);
    if (!entry) return;
    inflight.delete(reqId);
    try { port.postMessage({ type: 'memory_llm_cancel', reqId }); } catch {}
    entry.resolve({
      ok: false, skipped: true, reason: 'aborted', text: '',
      receipt: emptyLlmReceipt('skipped', entry.startedAt, Date.now()),
    });
  }

  function cancelIdle() {
    for (const [reqId, entry] of [...inflight]) if (entry.background) cancel(reqId);
  }

  function cancelAll() {
    for (const reqId of [...inflight.keys()]) cancel(reqId);
  }

  function call({ projectId, cwd, jobKind, prompt, systemPrompt, timeoutMs, catchUpId, background = false }) {
    const reqId = 'llm:' + (++nextReq) + ':' + randomUUID();
    const startedAt = Date.now();
    return new Promise(resolve => {
      inflight.set(reqId, { resolve, background, startedAt });
      try {
        port.postMessage({
          type: 'memory_llm_request',
          reqId, projectId: projectId ?? null, cwd: cwd ?? null,
          jobKind, prompt, systemPrompt,
          timeoutMs: timeoutMs ?? EXTRACT_LLM_TIMEOUT_MS,
          ...(catchUpId ? { catchUpId } : {}),
        });
      } catch {
        inflight.delete(reqId);
        resolve({
          ok: false, skipped: true, reason: 'bridge_unavailable', text: '',
          receipt: emptyLlmReceipt('skipped', startedAt, Date.now()),
        });
      }
    });
  }

  return { call, onResponse, cancelIdle, cancelAll };
}

function recordExtractErrorBestEffort(db, error, now) {
  try {
    if (!db || db.available === false || db.readOnly) return;
    db.prepare(`INSERT INTO consolidation_state(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run('extract.last_error', JSON.stringify(String(error?.message ?? error)), now);
    db.prepare(`INSERT INTO consolidation_state(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run('extract.last_error_at', JSON.stringify(now), now);
  } catch {}
}

function pickIdleExtractionJob(db, now, { minOwnerTurns, minRoleRuns, maxOwnerAgeMs }) {
  const stats = pendingExtractionStats(db, { now });
  const ownerAged = stats.ownerCount > 0 && stats.earliestOwnerAt != null && (now - stats.earliestOwnerAt >= maxOwnerAgeMs);
  const ownerReady = stats.ownerCount >= minOwnerTurns || ownerAged;
  const roleReady = stats.roleCount >= minRoleRuns;
  if (ownerReady || (roleReady && stats.ownerCount > 0)) return { jobKind: 'extract_owner' };
  if (roleReady) return { jobKind: 'extract_role' };
  const waitUntil = stats.ownerCount > 0 && stats.earliestOwnerAt != null ? stats.earliestOwnerAt + maxOwnerAgeMs : null;
  return { jobKind: null, waitUntil };
}

// A role's helper puts its run on the team board (`board/<run id>.json` with its process ID) before the run row is
// written and takes it off after the run's end is written, so the board, not a row nobody closed, says which runs live.
// An entry whose process cannot be checked counts as alive. Null when there is no board to ask.
function liveBoardRuns(teamDir, isAlive) {
  if (!teamDir) return null;
  const board = path.join(teamDir, 'board');
  let names;
  try { names = fs.readdirSync(board); } catch { return null; }
  const live = new Set();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (runLiveness(board, id, { isAlive }) !== false) live.add(id);
  }
  return live;
}

// Ends each run at the time it was found, through the writer like any other end, so every reader sees it closed.
function closeOrphanRuns(db, place, rows, now, createMemoryWriter, restartBefore) {
  const { spoolDir, teamDir } = place;
  const writer = createMemoryWriter(db, { spoolDir });
  let closed = 0;
  for (const { id, started_at, cwd } of rows) {
    try {
      if (!/^[\w.-]{1,160}$/.test(id)) continue;
      const directory = teamDir ? path.join(teamDir, 'detached') : standaloneReceiptDirectory(place.cwd);
      if (!teamDir && cwd && path.relative(place.cwd, cwd)) continue;
      const receiptFile = path.join(directory, id + '.json');
      const stat = fs.lstatSync(receiptFile, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) continue;
      const receipt = stat && JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
      if (receipt && receipt.id !== id) continue;
      if (receipt?.ended || receipt?.settled) {
        if (!teamDir && receipt.ended?.id === id && receipt.ended.type === 'dispatch.ended' && Number.isSafeInteger(receipt.ended.at)) {
          const end = receipt.ended;
          writer.finalizeRun({ run_id: id, ended_at: end.at, end_reason: end.reason, exit_code: end.exitCode,
            end_detail: typeof end.detail === 'string' ? end.detail : null, stopped_by: ['lead', 'owner'].includes(end.stoppedBy) ? end.stoppedBy : null });
          closed++;
        }
        continue;
      }
      const reason = started_at != null && started_at <= restartBefore ? RESTART_END_REASON : ORPHAN_END_REASON;
      writer.finalizeRun({ run_id: id, end_reason: reason, ended_at: now, note: 'The run was found without a living worker.' });
      closed++;
    } catch (error) { console.warn(`Memory left a run without a living worker open (${id}): ${error?.code ?? error?.message ?? error}`); }
  }
  return closed;
}

// Whether a role really runs in this project. An open run row counts only while its helper is alive. Rows whose helper
// is gone are closed when found, unless the durable queue still holds writes that may carry their real end.
// Standalone projects use the helper PID recorded on launch. An unknown probe leaves the run open.
function roleRunLive(db, place, now, { storage, createMemoryWriter, isAlive = processAlive }, restartBefore = -1) {
  const open = db.prepare('SELECT id,started_at,cwd,helper_pid FROM runs WHERE ended_at IS NULL').all();
  if (!open.length) return false;
  if (!place || place.remote) return true;
  const live = liveBoardRuns(place.teamDir, isAlive);
  const orphans = open.filter(row => !live?.has(row.id) && (row.helper_pid ? isAlive(row.helper_pid) === false : live != null));
  if (orphans.length && !storage.hasQueuedWrites(place.spoolDir)) closeOrphanRuns(db, place, orphans, now, createMemoryWriter, restartBefore);
  return orphans.length < open.length;
}

function runConsolidationSlice(dbPath, state, now, { getDb, consolidateStep, shouldYield, idleMs, sliceGapMs, warn, roleRunning }) {
  const db = getDb(dbPath);
  if (!db || db.available === false || db.readOnly) { state.nextEligibleAt = now + idleMs; return { ran: false, skippedActiveRun: false }; }
  try {
    if (roleRunning(dbPath, db, now)) {
      state.nextEligibleAt = now + idleMs;
      return { ran: false, skippedActiveRun: true };
    }
  } catch (error) {
    warn(`Memory consolidation check skipped (${dbPath}): ${error?.message ?? error}`);
    state.nextEligibleAt = now + idleMs;
    return { ran: false, skippedActiveRun: false };
  }
  try {
    const res = consolidateStep(db, { skipGit: state.remote, shouldYield });
    if (!res?.ok) {
      warn(`Memory consolidation failed (${dbPath}): ${res?.error ?? 'unknown error'}`);
      state.nextEligibleAt = now + idleMs;
    } else if (res.hasMore) {
      state.nextEligibleAt = shouldYield() ? now + idleMs : now + sliceGapMs;
    } else {
      state.needsRun = false;
      state.nextEligibleAt = null;
    }
  } catch (error) {
    warn(`Memory consolidation failed (${dbPath}): ${error?.message ?? error}`);
    state.nextEligibleAt = now + idleMs;
  }
  return { ran: true, skippedActiveRun: false };
}

function prepareExtractionCandidate(dbPath, state, now, opts) {
  const db = opts.getDb(dbPath);
  if (!db || db.available === false || db.readOnly) { state.nextExtractAt = now + opts.extractIdleMs; return null; }
  try {
    if (opts.roleRunning(dbPath, db, now)) {
      state.nextExtractAt = now + opts.extractIdleMs;
      return null;
    }
    const picked = pickIdleExtractionJob(db, now, opts);
    if (!picked.jobKind) {
      if (picked.waitUntil != null) state.nextExtractAt = Math.max(now + opts.extractIdleMs, picked.waitUntil);
      else { state.extractNeedsRun = false; state.nextExtractAt = null; }
      return null;
    }
    return { db, jobKind: picked.jobKind };
  } catch (error) {
    opts.warn(`Memory extraction check skipped (${dbPath}): ${error?.message ?? error}`);
    recordExtractErrorBestEffort(db, error, now);
    state.nextExtractAt = now + opts.extractIdleMs;
    return null;
  }
}

async function settleExtractionRun({ db, dbPath, state, jobKind, runExtractionJob, isDisposed, extractIdleMs, sliceGapMs, warn, nowOf = Date.now }) {
  try {
    const res = await runExtractionJob({ db, dbPath, state, jobKind });
    if (isDisposed()) return;
    const doneAt = nowOf();
    if (res?.reason === 'no_model_available' || res?.reason === 'disabled') {
      state.extractNeedsRun = false; state.nextExtractAt = null;
    } else if (res?.reason === 'aborted') {
      state.nextExtractAt = doneAt + extractIdleMs;
    } else if (!res?.ok) {
      warn(`Memory extraction failed (${dbPath}): ${res?.error ?? res?.reason ?? 'unknown error'}`);
      recordExtractErrorBestEffort(db, res?.error ?? res?.reason ?? 'extraction_failed', doneAt);
      state.nextExtractAt = doneAt + extractIdleMs;
    } else if (res.skipped) {
      state.extractNeedsRun = false; state.nextExtractAt = null;
    } else {
      if (res.inserted > 0) { state.needsRun = true; state.nextEligibleAt = doneAt + sliceGapMs; }
      state.nextExtractAt = doneAt + sliceGapMs;
    }
  } catch (error) {
    const doneAt = nowOf();
    warn(`Memory extraction failed (${dbPath}): ${error?.message ?? error}`);
    recordExtractErrorBestEffort(db, error, doneAt);
    state.nextExtractAt = doneAt + extractIdleMs;
  }
}

// The dream gate (24 hours and 5 lead sessions, scan at most every 10 minutes) decides; the scheduler only waits for its time.
function prepareDreamCandidate(dbPath, state, now, { getDb, checkDream, dreamIdleMs, warn, roleRunning }) {
  const db = getDb(dbPath);
  if (!db || db.available === false || db.readOnly) { state.nextDreamAt = now + dreamIdleMs; return null; }
  try {
    if (roleRunning(dbPath, db, now)) { state.nextDreamAt = now + dreamIdleMs; return null; }
    const gate = checkDream(db, { now });
    if (gate.due) return db;
    state.nextDreamAt = gate.waitUntil > now ? gate.waitUntil : now + dreamIdleMs;
    // Too few sessions: wait for the next write, which a new session needs anyway.
    if (gate.reason !== 'too_soon' && gate.reason !== 'scan_throttled') state.dreamNeedsCheck = false;
    return null;
  } catch (error) {
    warn(`Memory dream check skipped (${dbPath}): ${error?.message ?? error}`);
    state.nextDreamAt = now + dreamIdleMs;
    return null;
  }
}

async function settleDreamRun({ db, dbPath, state, runDreamJob, isDisposed, dreamIdleMs, sliceGapMs, warn, nowOf }) {
  try {
    const res = await runDreamJob({ db, dbPath, state });
    if (isDisposed()) return;
    const doneAt = nowOf();
    if (res?.reason === 'no_model_available' || res?.reason === 'disabled') state.dreamNeedsCheck = false;
    else if (!res?.ok && res?.reason !== 'aborted') warn(`Memory dream failed (${dbPath}): ${res?.error ?? res?.reason ?? 'unknown error'}`);
    if (res?.applied > 0) { state.needsRun = true; state.nextEligibleAt = doneAt + sliceGapMs; }
    // The gate itself now answers "too soon" after a completed run, or lets a failed one retry after the scan interval.
    state.nextDreamAt = doneAt + dreamIdleMs;
  } catch (error) {
    warn(`Memory dream failed (${dbPath}): ${error?.message ?? error}`);
    state.nextDreamAt = nowOf() + dreamIdleMs;
  }
}

function trackProjectState(projects, dbPath, scopeOrRemote, written, now) {
  const scope = typeof scopeOrRemote === 'object' && scopeOrRemote !== null
    ? scopeOrRemote : { remote: Boolean(scopeOrRemote), projectId: null, cwd: null, folder: null };
  const existing = projects.get(dbPath);
  if (!existing) {
    projects.set(dbPath, {
      remote: Boolean(scope.remote), projectId: scope.projectId ?? null, cwd: scope.cwd ?? null, folder: scope.folder ?? null,
      lastWriteAt: now, needsRun: true, nextEligibleAt: null, extractNeedsRun: true, nextExtractAt: null,
      dreamNeedsCheck: true, nextDreamAt: null,
    });
    return;
  }
  existing.remote = Boolean(scope.remote);
  if (scope.projectId) existing.projectId = scope.projectId;
  if (scope.cwd) existing.cwd = scope.cwd;
  if (scope.folder) existing.folder = scope.folder;
  if (!written) return;
  existing.lastWriteAt = now;
  existing.needsRun = true; existing.nextEligibleAt = null;
  existing.extractNeedsRun = true; existing.nextExtractAt = null;
  // A new lead session needs new records, so only a write re-arms the dream check; its gate time is kept.
  existing.dreamNeedsCheck = true;
}

// The first project whose idle wait has passed and that has a model job ready: extraction first, then the dream.
function pickModelJob(projects, now, { extractEligibleAt, dreamEligibleAt, runExtractionJob, runDreamJob, extractOpts, dreamOpts }) {
  if (runExtractionJob) {
    for (const [dbPath, state] of projects) {
      if (!state.extractNeedsRun || now < extractEligibleAt(state)) continue;
      const candidate = prepareExtractionCandidate(dbPath, state, now, extractOpts);
      if (candidate) return { kind: 'extract', dbPath, state, ...candidate };
    }
  }
  if (!runDreamJob) return null;
  for (const [dbPath, state] of projects) {
    if (!state.dreamNeedsCheck || now < dreamEligibleAt(state)) continue;
    const db = prepareDreamCandidate(dbPath, state, now, dreamOpts);
    if (db) return { kind: 'dream', dbPath, state, db };
  }
  return null;
}

function nextIdleDelay(projects, now, { idleMs, extractEligibleAt, dreamEligibleAt, extracts, dreams }) {
  let minWait = null;
  const consider = at => { const wait = Math.max(0, at - now); if (minWait == null || wait < minWait) minWait = wait; };
  for (const state of projects.values()) {
    if (state.needsRun) consider(state.nextEligibleAt ?? (state.lastWriteAt + idleMs));
    if (extracts && state.extractNeedsRun) consider(extractEligibleAt(state));
    if (dreams && state.dreamNeedsCheck) consider(dreamEligibleAt(state));
  }
  return minWait;
}

function createConsolidationScheduler({
  getDb, consolidateStep, hasIncoming = () => false,
  idleMs = CONSOLIDATE_IDLE_MS, sliceGapMs = CONSOLIDATE_SLICE_GAP_MS, warn = message => console.warn(message),
  extractIdleMs = EXTRACT_IDLE_MS, minOwnerTurns = EXTRACT_MIN_OWNER_TURNS,
  minRoleRuns = EXTRACT_MIN_ROLE_RUNS, maxOwnerAgeMs = EXTRACT_MAX_OWNER_AGE_MS,
  runExtractionJob = null, runDreamJob = null, checkDream = null, dreamIdleMs = extractIdleMs, cancelIdleLlm = null,
  clock = null, onTick = null, roleRunning = () => false,
}) {
  const projects = new Map();
  const nowOf = clock?.now ?? Date.now, setTimer = clock?.setTimeout ?? setTimeout, clearTimer = clock?.clearTimeout ?? clearTimeout;
  // modelRunning covers one idle memory-model job (extraction or dream) at a time across projects.
  let timer = null, disposed = false, inFlight = 0, running = false, modelRunning = false, lastRequestEndAt = 0;
  const stopTimer = () => { if (timer) { clearTimer(timer); timer = null; } };
  const shouldYield = () => disposed || inFlight > 0 || hasIncoming();
  const idleSince = state => Math.max(state.lastWriteAt, lastRequestEndAt);
  const extractEligibleAt = state => state.nextExtractAt ?? (idleSince(state) + extractIdleMs);
  const dreamEligibleAt = state => Math.max(state.nextDreamAt ?? 0, idleSince(state) + dreamIdleMs);
  const dreams = Boolean(runDreamJob && checkDream);
  const nextDelay = now => nextIdleDelay(projects, now,
    { idleMs, extractEligibleAt, dreamEligibleAt, extracts: Boolean(runExtractionJob) && !modelRunning, dreams: dreams && !modelRunning });
  function schedule(delayMs) {
    stopTimer();
    if (disposed || inFlight > 0 || running || modelRunning || delayMs == null) return;
    (timer = setTimer(() => { timer = null; tick(); }, Math.max(0, delayMs)))?.unref?.();
  }
  const sliceOpts = { getDb, consolidateStep, shouldYield, idleMs, sliceGapMs, warn, roleRunning };
  const pickOpts = {
    extractEligibleAt, dreamEligibleAt, runExtractionJob, runDreamJob: dreams ? runDreamJob : null,
    extractOpts: { getDb, extractIdleMs, minOwnerTurns, minRoleRuns, maxOwnerAgeMs, warn, roleRunning },
    dreamOpts: { getDb, checkDream, dreamIdleMs, warn, roleRunning },
  };
  function startModelJob(job) {
    modelRunning = true;
    stopTimer();
    const common = { db: job.db, dbPath: job.dbPath, state: job.state, isDisposed: () => disposed, sliceGapMs, warn, nowOf };
    const settled = job.kind === 'dream'
      ? settleDreamRun({ ...common, runDreamJob, dreamIdleMs })
      : settleExtractionRun({ ...common, jobKind: job.jobKind, runExtractionJob, extractIdleMs });
    void settled.finally(() => { modelRunning = false; if (!disposed && inFlight === 0) schedule(nextDelay(nowOf())); });
  }

  function tick() {
    if (shouldYield() || running || modelRunning) return;
    const now = nowOf();
    let ran = false, skippedActiveRun = false;
    running = true;
    try {
      for (const [dbPath, state] of projects) {
        if (!state.needsRun || now < (state.nextEligibleAt ?? (state.lastWriteAt + idleMs))) continue;
        const outcome = runConsolidationSlice(dbPath, state, now, sliceOpts);
        if (outcome.skippedActiveRun) skippedActiveRun = true;
        if (outcome.ran) { ran = true; return; }
      }
      const job = pickModelJob(projects, now, pickOpts);
      if (job) { startModelJob(job); ran = true; }
    } finally {
      running = false;
      onTick?.({ ran, skippedActiveRun });
      if (!disposed && inFlight === 0 && !modelRunning) schedule(nextDelay(nowOf()));
    }
  }

  return {
    track(dbPath, scopeOrRemote, { written = false } = {}) {
      if (disposed || !dbPath) return;
      const now = nowOf();
      trackProjectState(projects, dbPath, scopeOrRemote, written, now);
      if (inFlight === 0 && !running && !modelRunning) schedule(nextDelay(now));
    },
    beginRequest() { inFlight++; stopTimer(); if (modelRunning) cancelIdleLlm?.(); },
    endRequest() {
      if (inFlight > 0) inFlight--;
      lastRequestEndAt = nowOf();
      if (!disposed && inFlight === 0 && !running && !modelRunning) schedule(nextDelay(lastRequestEndAt));
    },
    dispose() { disposed = true; stopTimer(); if (modelRunning) cancelIdleLlm?.(); projects.clear(); },
  };
}

// One memory-model call at a time per project: a later caller waits for the earlier one, then selects its own batch,
// so two callers never send the same unextracted items.
function createModelCallQueue() {
  const tails = new Map();
  return (key, job) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(job);
    const tail = run.then(() => {}, () => {});
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

async function runCatchUpExtractionOp({ db, data, scope, llmBridge }) {
  if (!llmBridge || data?.hasModelRunner === false) {
    const stats = pendingExtractionStats(db);
    if (stats.ownerCount > 0) {
      await extractOwnerBatch(db, { runModel: null, skipGit: scope.remote, scrubContext: buildScrubContext(scope) });
    }
    return { ran: false, skipped: true, reason: 'no_model_available' };
  }
  const stats = pendingExtractionStats(db);
  if (!stats.ownerCount) return { ran: false, skipped: true, reason: 'no_candidates' };
  const res = await extractOwnerBatch(db, {
    skipGit: scope.remote,
    scrubContext: buildScrubContext(scope),
    timeoutMs: data?.timeoutMs,
    runModel: req => llmBridge.call({
      projectId: scope.projectId, cwd: scope.cwd, jobKind: req.jobKind,
      prompt: req.prompt, systemPrompt: req.systemPrompt,
      timeoutMs: data?.timeoutMs ?? req.timeoutMs, catchUpId: data?.catchUpId, background: false,
    }),
  });
  if (res.skipped) return { ran: false, skipped: true, reason: res.reason || 'skipped' };
  if (!res.ok) return { ran: false, skipped: false, reason: res.reason || 'failed' };
  return { ran: true, skipped: false, reason: null, inserted: res.inserted };
}

// Background memory-model jobs: each runs through the project's one-call queue and is cancelled by an incoming request.
function idleModelJobs(llmBridge, oneModelCall, now = Date.now) {
  if (!llmBridge) return { runExtractionJob: null, runDreamJob: null, checkDream: null };
  const options = state => ({
    skipGit: state.remote,
    scrubContext: buildScrubContext(state),
    now,
    runModel: req => llmBridge.call({
      projectId: state.projectId, cwd: state.cwd, jobKind: req.jobKind,
      prompt: req.prompt, systemPrompt: req.systemPrompt, timeoutMs: req.timeoutMs, background: true,
    }),
  });
  const { checkDreamDue, runDream } = require('./dream.cjs');
  return {
    runExtractionJob: ({ db, dbPath, state, jobKind }) => oneModelCall(dbPath, () =>
      (jobKind === 'extract_owner' ? extractOwnerBatch : extractRoleBatch)(db, options(state))),
    runDreamJob: ({ db, dbPath, state }) => oneModelCall(dbPath, () => runDream(db, options(state))),
    checkDream: checkDreamDue,
  };
}

function createMemoryOperations(userData, modules, report, options = {}) {
  const { storage, applySpoolOperation, runFactRow, createMemoryWriter, createMemoryReader, createBackupScheduler,
    rebuildFromBackup, appendRunSteps, consolidateStep = require('./consolidate.cjs').consolidateStep } = modules;
  const dbs = new Map();
  const backups = createBackupScheduler({ getDb: key => dbs.get(key), backupDirOf: key => dbs.get(key)?.backupDir });
  const llmBridge = options.llmBridge ?? null;
  const oneModelCall = createModelCallQueue();
  const { runExtractionJob, runDreamJob, checkDream } = idleModelJobs(llmBridge, oneModelCall, options.clock?.now);
  const liveDeps = { storage, createMemoryWriter, isAlive: options.isAlive };
  let placeOf = () => null;
  const roleRunning = (dbPath, db, now = (options.clock?.now ?? Date.now)()) => roleRunLive(db, placeOf(dbPath), now, liveDeps);
  const consolidation = createConsolidationScheduler({
    roleRunning,
    getDb: key => dbs.get(key), consolidateStep, hasIncoming: options.hasIncoming,
    idleMs: options.idleMs ?? CONSOLIDATE_IDLE_MS, sliceGapMs: options.sliceGapMs ?? CONSOLIDATE_SLICE_GAP_MS, warn: options.warn,
    extractIdleMs: options.extractIdleMs ?? EXTRACT_IDLE_MS,
    minOwnerTurns: options.minOwnerTurns ?? EXTRACT_MIN_OWNER_TURNS,
    minRoleRuns: options.minRoleRuns ?? EXTRACT_MIN_ROLE_RUNS,
    maxOwnerAgeMs: options.maxOwnerAgeMs ?? EXTRACT_MAX_OWNER_AGE_MS,
    runExtractionJob, runDreamJob, checkDream,
    cancelIdleLlm: llmBridge ? () => llmBridge.cancelIdle() : null,
    clock: options.clock, onTick: options.onTick,
  });
  const gitSync = createGitSync(backups);
  const imports = createLegacyImports(userData, modules, backups);
  const resolver = createMemoryScopeResolver({
    userData, storage, dbs, backups, rebuildFromBackup, legacySources: imports.sources, applySpoolOperation, report,
  });
  const { open, replay, recoverHandbacks, sweep, needsRetry } = resolver;
  placeOf = resolver.placeOf;
  const retry = createRetryScheduler(() => sweep((db, scope, location) => {
    consolidation.track(db.dbPath, scope, { written: true });
    imports.refresh(db, scope, location, true);
  }), needsRetry);

  async function execute(op, data, scope) {
    const waits = waitingWrites.has(op);
    const opened = open(scope, undefined, waits);
    if (!opened) return unavailable(op);
    const { db, location, spoolDir, fresh } = opened;
    if (db.available) consolidation.track(db.dbPath, scope);
    const readRun = Object.hasOwn(readRunOps, op) && readRunOps[op];
    const opening = fresh || op === 'handoff' || op === 'git';
    const hasQueued = opening ? storage.hasQueuedWrites : storage.hasPending;
    if (db.available && (opening || readRun || waits || op === 'write') && op !== 'control-fact' && hasQueued(spoolDir)) {
      const replayed = waits ? storage.waitForMemoryWrite(db, () => replay(opened)) : replay(opened);
      if (replayed.applied) consolidation.track(db.dbPath, scope, { written: true });
    }
    if (op !== 'control-fact') recoverHandbacks(opened);
    // Opening a project closes the runs whose helper is gone, so start-up and every reader see them ended.
    if (fresh && db.available && !db.readOnly) {
      const now = Date.now();
      try { roleRunLive(db, placeOf(db.dbPath), now, liveDeps, now - process.uptime() * 1000); } catch {}
    }
    const legacy = db.available && (opening || readRun) ? imports.refresh(db, scope, location, opening) : null;
    if (op === 'write') {
      const result = writeMemoryBatch(storage, applySpoolOperation, runFactRow, db, spoolDir, data);
      if (result.available && (data.entries?.length || data.change || Array.isArray(data.facts) && data.facts.length > result.dropped)) {
        backups.markDirty(db.dbPath);
        consolidation.track(db.dbPath, scope, { written: true });
      }
      return result;
    }
    if (!db.available) return unavailable(op);
    if (op === 'extract-catch-up') return oneModelCall(db.dbPath, () => runCatchUpExtractionOp({ db, data, scope, llmBridge }));
    // Messages are taken in arrival order and this runs without awaiting, so one run's batches are written in order.
    if (op === 'run-steps') {
      const result = appendRunSteps(db, data.runId, data.steps);
      if (result) consolidation.track(db.dbPath, scope, { written: true });
      return result;
    }
    if (op === 'control-fact') {
      // null asks the worker to consume the already durable queue entry. A fact asks for a direct SQLite fallback.
      const result = data === null ? replay(opened) : createMemoryWriter(db, { spoolDir: null }).run_fact(data);
      if (result.added || result.applied) {
        if (result.added) backups.markDirty(db.dbPath);
        consolidation.track(db.dbPath, scope, { written: true });
      }
      return { available: result.available !== false && !result.dropped && !result.failed };
    }
    if (op === 'lead-handoff') return require('./owner-inputs.cjs').readLeadHandoff(db, data);
    if (readRun) {
      await legacy;
      const [method, key] = readRun;
      const rows = createMemoryReader(db)[method](data ?? {});
      return Array.isArray(rows) ? { available: true, [key]: rows } : unavailable(op);
    }
    const writer = createMemoryWriter(db, { spoolDir });
    if (op === 'handoff') {
      await legacy;
      const reader = createMemoryReader(db);
      return data?.leadSwitch === true ? require('./owner-inputs.cjs').readLeadProjectContext(db, reader, data) : reader.buildHandoffContext(data);
    }
    if (op === 'git') {
      await legacy;
      if (!location.isGit) return { added: 0, head: null };
      const result = await gitSync(db, scope, writer);
      if (result.added) consolidation.track(db.dbPath, scope, { written: true });
      return result;
    }
    if (op === 'ci') {
      if (!location.isGit) return { available: false, checksAdded: 0, reason: 'git_unavailable' };
      const result = await syncGitHubCi(db, scope.cwd, { ...data, writer });
      if (result.available) { backups.markDirty(db.dbPath); consolidation.track(db.dbPath, scope, { written: true }); }
      return result;
    }
    if (op === 'accept') {
      const result = storage.waitForMemoryWrite(db, () => writer.acceptTask(data));
      if (result.available) { backups.markDirty(db.dbPath); consolidation.track(db.dbPath, scope, { written: true }); }
      return result;
    }
    return unavailable();
  }

  return async function operate(op, data, scope) {
    if (op === 'flush') {
      llmBridge?.cancelAll();
      consolidation.dispose();
      retry.dispose();
      try {
        await imports.flush();
        sweep();
        await backups.flushAll(data);
      } finally { backups.dispose(); }
      return true;
    }
    consolidation.beginRequest();
    try {
      if (directReads.has(op)) {
        const location = storage.resolveDbPath(scope.cwd, { userData, sshFolder: scope.remote ? scope.folder : undefined });
        if (!location) return unavailable(op);
        const db = storage.openMemoryDb(location.dbPath, { readOnly: true, waitForLock: false });
        try {
          if (op === 'lead-role-result') return db.available && !scope.remote ? createMemoryReader(db).leadRoleResult(data) : null;
          if (op === 'run-view') return { available: db.available, view: db.available ? require('./query.cjs').runView(db, data?.runId) : null };
          if (db.reason === 'memory_db_missing') return { available: true, rows: [], matches: [] };
          if (!db.available) return unavailable(op);
          if (op === 'room-timeline') return require('./room-timeline.cjs').readRoomTimeline(db, data);
          const { readRoomRecords, readRoomHandback } = require('./room-records.cjs');
          return op === 'room-records' ? readRoomRecords(db, data) : readRoomHandback(db, data);
        } finally { db.close(); }
      }
      try { return await execute(op, data, scope); }
      finally { retry.sync(); }
    } finally { consolidation.endRequest(); }
  };
}

if (!isMainThread && workerData?.memoryHost) {
  const signal = workerData.requestSignal instanceof Int32Array ? workerData.requestSignal : null;
  let seenRequests = 0;
  const llmBridge = createWorkerLlmBridge(parentPort);
  const operate = createMemoryOperations(workerData.userData, { storage: require('./db.cjs'),
    ...require('./write.cjs'), ...require('./query.cjs'), ...require('./backup.cjs'), ...require('./import-legacy.cjs'),
    ...require('./legacy-files.cjs'), ...require('./legacy-cleanup.cjs'), ...require('./consolidate.cjs') },
    warning => parentPort.postMessage({ warning }), {
      idleMs: workerData.consolidateIdleMs, sliceGapMs: workerData.consolidateSliceGapMs,
      extractIdleMs: workerData.extractIdleMs, minOwnerTurns: workerData.extractMinOwnerTurns,
      minRoleRuns: workerData.extractMinRoleRuns, maxOwnerAgeMs: workerData.extractMaxOwnerAgeMs,
      llmBridge,
      onTick: workerData.notifyIdleTick ? info => parentPort.postMessage({ type: 'memory_idle_tick', ...info }) : null,
      hasIncoming: () => Boolean(signal && Atomics.load(signal, 0) > seenRequests),
    });
  parentPort.on('message', async message => {
    if (llmBridge.onResponse(message)) return;
    if (!message || message.op === undefined) return;
    seenRequests++;
    const { id, op, data, scope } = message;
    try { parentPort.postMessage({ id, result: await operate(op, data, scope) }); }
    catch (error) {
      const { code, errcode, syscall } = error;
      parentPort.postMessage({ id, error: { code, errcode, syscall, message: code === 'owner_evidence_required' ? error.message : '协作记忆操作未能完成。' } });
    }
  });
}

module.exports = {
  createMainMemory, registerMemoryIpc, createConsolidationScheduler, createMemoryOperations, ORPHAN_END_REASON,
  CONSOLIDATE_IDLE_MS, EXTRACT_IDLE_MS, EXTRACT_MIN_OWNER_TURNS, EXTRACT_MIN_ROLE_RUNS,
  EXTRACT_MAX_OWNER_AGE_MS, CATCHUP_TIMEOUT_MS,
};
