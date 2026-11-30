const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { stat } = require('node:fs/promises');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const { syncNewCommits, syncGitHubCi } = require('./git-ci-sync.cjs');
const readRunOps = { 'run-facts': ['listRunFacts', 'facts'], 'worker-sessions': ['listWorkerSessions', 'sessions'] };

const QUIT_LIMIT = 1500;
const CONTROL_WRITE_LIMIT = 1500;
const LEGACY_IMPORT_VERSION = 3;
const token = value => typeof value === 'string' && /^[\w:.-]{1,400}$/.test(value);
const unavailable = op => Object.hasOwn(readRunOps, op) ? { available: false, [readRunOps[op][1]]: [] } : { available: false, reason: 'memory_unavailable' };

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

function acceptTask(db, writer, { taskId, outcome, evidenceId, note }, provesOwnerTaskAction) {
  if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId)) throw Object.assign(new Error('任务不存在。'), { code: 'task_missing' });
  if (evidenceId) {
    if (!provesOwnerTaskAction(db, evidenceId, taskId, outcome)) {
      throw Object.assign(new Error('验收依据须为已确认的主人发言或评分。'), { code: 'owner_evidence_required' });
    }
  } else {
    evidenceId = 'grade:' + randomUUID();
    const proof = writer.appendTimeline({ id: evidenceId, task_id: taskId, kind: 'owner_acceptance', speaker_kind: 'owner', provenance: 'grade_ipc',
      body: note ?? (outcome === 'passed' ? '通过' : '打回'), metadata: { outcome } });
    if (proof?.available === false) return proof;
  }
  const status = outcome === 'passed' ? 'accepted' : 'changes_requested';
  const result = writer.transitionTask({ kind: 'owner' }, { task_id: taskId, status, realized_state: outcome === 'passed' ? 'accepted' : 'regressed',
    evidence_kind: 'owner_grade', evidence_ref: evidenceId, note });
  return result?.available === false ? result : { available: true, taskId, status };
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
}

function memoryScope(project, cwd = project.path, folder) {
  return { cwd, folder: folder ?? (project.kind === 'ssh' ? `ssh://${project.ssh?.host}${cwd}` : cwd), remote: project.kind === 'ssh' };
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

async function commitControlFact(request, report) {
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, CONTROL_WRITE_LIMIT); });
  try {
    if ((await Promise.race([request(), deadline]))?.available) return true;
  } catch {} finally { clearTimeout(timer); }
  try { report?.('项目记录写入失败。插话或停止请求仍会尝试投递。'); } catch {}
  return false;
}

function createMainMemory({ userData, report, startWorker = () => new Worker(__filename, { workerData: { memoryHost: true, userData } }) }) {
  const pending = new Map();
  let worker, id = 0, closing;
  const fail = (thread, error) => {
    if (worker !== thread) return;
    worker = null;
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  };
  function threadOf() {
    if (worker) return worker;
    const thread = worker = startWorker();
    thread.on('message', ({ id, result, error }) => {
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      if (!pending.size) thread.unref();
      if (error) task.reject(Object.assign(new Error(error.message), { code: error.code }));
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
      try { thread.ref(); sendMemoryRequest(thread, { id: key, op, data, scope }); }
      catch (error) { pending.delete(key); if (!pending.size) thread.unref(); reject(error); }
    });
  }
  function openProjectMemory(project, op, data, cwd, folder) {
    if (closing || !project) return Promise.resolve(unavailable(op));
    const result = request(op, data, memoryScope(project, cwd, folder));
    return Object.hasOwn(readRunOps, op) ? result.catch(() => unavailable(op)) : result;
  }
  async function close(capMs) {
    if (!worker) return;
    const thread = worker;
    let timeout;
    const drain = request('flush', capMs).finally(() => thread.terminate());
    try {
      await Promise.race([drain, new Promise(resolve => { timeout = setTimeout(resolve, capMs); })]);
    } finally {
      clearTimeout(timeout);
      if (worker === thread) { thread.unref(); void thread.terminate(); }
    }
  }
  const flush = (capMs = QUIT_LIMIT) => closing ||= close(capMs);
  const record = (project, cwd, data, folder) => {
    void openProjectMemory(project, 'write', data, cwd, folder).then(result => { if (result.reason) report?.(result.reason); }).catch(() => report?.('memory_write_failed'));
  };
  const sync = (project, cwd) => {
    if (project?.kind === 'local') void openProjectMemory(project, 'git', null, cwd).catch(() => report?.('memory_git_sync_failed'));
  };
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
  return { openProjectMemory, flush, record, sync, recordGrade, recordControl, recordControlFact };
}

function createMemoryScopeResolver({ userData, storage, dbs, backups, rebuildFromBackup, legacySources }) {
  const locations = new Map(), repairs = new Map();
  return function open(scope) {
    const key = scope.remote ? scope.folder : scope.cwd;
    let location = locations.get(key);
    if (!location) {
      location = resolveMemoryLocation(storage, userData, scope);
      if (!location) return null;
      if (scope.remote || location.dir === location.teamDir) locations.set(key, location);
    }
    const { dbPath } = location, spoolDir = spoolDirectory(scope, location);
    const backupDir = path.join(spoolDir, 'backups');
    let db = dbs.get(dbPath), fresh = false;
    if (db?.available === false) { db.close(); dbs.delete(dbPath); db = undefined; }
    if (!db) {
      db = storage.openMemoryDb(dbPath, { quickCheck: true, backupDir, spoolDir });
      if (db.available) {
        dbs.set(dbPath, db);
        fresh = true;
        void backups.watch(dbPath);
        if (db.spoolResult?.applied || db.repairedInputs) backups.markDirty(dbPath);
      } else if (db.reason === 'memory_db_corrupt' && !repairs.has(dbPath)) {
        const repair = rebuildFromBackup(dbPath, backupDir, { ...legacySources(scope, location), spoolDir });
        repairs.set(dbPath, repair);
        void repair.catch(() => {}).finally(() => repairs.delete(dbPath));
      }
    }
    return { db, location, spoolDir, fresh };
  };
}

function writeMemoryBatch(storage, applySpoolOperation, runFactRow, db, spoolDir, data) {
  const at = Date.now(), actions = (data.entries ?? []).map(entry => {
    const linked = !entry.run_id || db.available && db.prepare('SELECT 1 FROM runs WHERE id = ?').get(entry.run_id);
    return { op: 'appendTimeline', args: [linked ? entry : { ...entry, run_id: null }] };
  });
  let dropped = 0;
  for (const fact of Array.isArray(data.facts) ? data.facts : []) {
    if (runFactRow(fact)) actions.push({ op: 'run_fact', args: [fact] });
    else dropped++;
  }
  const counts = Object.hasOwn(data, 'facts') ? { dropped: dropped + Number(!Array.isArray(data.facts)) } : {};
  if (data.change) actions.push({ op: 'recordChange', args: [data.change] });
  if (!actions.length) return { available: db.available, ...counts };
  const batch = actions.map(({ op, args }) => ({ op, payload: { at, id: randomUUID(), args }, file: null, seq: null }));
  const spool = () => {
    for (const action of batch) action.file ??= storage.spoolWrite(spoolDir, action.op, action.payload, action.payload.id);
  };
  if (!db.available) {
    spool();
    return { available: false, reason: db.reason, ...counts };
  }
  try {
    storage.runInTx(db, () => {
      for (const { op, payload } of batch) applySpoolOperation(db, op, payload);
      // Keep the same recovery receipts as the single-entry writer. One SQLite commit accepts the whole turn.
      spool();
      for (const action of batch) action.seq = storage.rememberWrite(db, action.payload.id);
    });
  } catch (error) {
    if (!storage.isStorageError(error)) throw error;
    const reason = storage.isCorruption(error) ? 'memory_db_corrupt' : 'memory_write_spooled';
    Object.assign(db, { available: false, reason });
    spool();
    return { available: false, reason, ...counts };
  }
  for (const { file, seq } of batch) storage.archiveWrite(spoolDir, file, seq);
  return { available: true, ...counts };
}

function createLegacyImports(userData, { importLegacyProject, listLegacyFiles, cleanupLegacyFiles }, backups) {
  const pending = new Map(), cleanups = new Set();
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
    if (!pending.has(jobKey)) {
      const job = (async () => {
        const archive = stat(legacy.archiveFile, { bigint: true }).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        const [info, teamFiles] = await Promise.all([archive, listLegacyFiles(legacy.teamDir)]);
        const fileStamp = info && [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
        const stamp = JSON.stringify([LEGACY_IMPORT_VERSION, legacy.archiveRoot, fileStamp, teamFiles]);
        if ((!teamFiles.length || !opening) && db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value === stamp) return;
        const result = await importLegacyProject(db, { ...legacy, teamFiles });
        if (result?.available === false) return;
        if (!result.files.some(file => ['read_failed', 'changed'].includes(file.reason))) {
          db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
            .run(key, stamp, Date.now());
        }
        backups.markDirty(db.dbPath);
        return result.files;
      })().catch(() => {}).finally(() => pending.delete(jobKey));
      pending.set(jobKey, job);
      // The legacy rows are visible after import. Copying the text backups can take longer than a reader's deadline.
      const cleanup = job.then(files => files?.length && cleanupLegacyFiles(db, legacy.teamDir, files))
        .catch(() => {}).finally(() => cleanups.delete(cleanup));
      cleanups.add(cleanup);
    }
    return pending.get(jobKey);
  }
  return { sources, refresh, flush: () => Promise.all([...pending.values(), ...cleanups]) };
}

function createMemoryOperations(userData, modules) {
  const { storage, applySpoolOperation, runFactRow, createMemoryWriter, createMemoryReader, createBackupScheduler,
    rebuildFromBackup, provesOwnerTaskAction } = modules;
  const dbs = new Map(), gitJobs = new Map();
  const backups = createBackupScheduler({ getDb: key => dbs.get(key), backupDirOf: key => dbs.get(key)?.backupDir });
  const imports = createLegacyImports(userData, modules, backups);
  const open = createMemoryScopeResolver({ userData, storage, dbs, backups, rebuildFromBackup, legacySources: imports.sources });

  function gitSync(db, scope, writer) {
    if (!gitJobs.has(scope.cwd)) {
      const job = syncNewCommits(db, scope.cwd, { writer }).then(result => {
        if (result.added) backups.markDirty(db.dbPath);
        return result;
      }).finally(() => gitJobs.delete(scope.cwd));
      gitJobs.set(scope.cwd, job);
    }
    return gitJobs.get(scope.cwd);
  }

  return async function operate(op, data, scope) {
    if (op === 'flush') {
      try {
        await imports.flush();
        for (const [key, db] of dbs) if (db.available) backups.markDirty(key);
        await backups.flushAll(data);
      }
      finally { backups.dispose(); }
      return true;
    }
    const opened = open(scope);
    if (!opened) return unavailable(op);
    const { db, location, spoolDir, fresh } = opened;
    const readRun = Object.hasOwn(readRunOps, op) && readRunOps[op];
    const opening = fresh || op === 'handoff' || op === 'git';
    const legacy = db.available && (opening || readRun) ? imports.refresh(db, scope, location, opening) : null;
    if (op === 'write') {
      const result = writeMemoryBatch(storage, applySpoolOperation, runFactRow, db, spoolDir, data);
      if (result.available && (data.entries?.length || data.change || Array.isArray(data.facts) && data.facts.length > result.dropped)) backups.markDirty(db.dbPath);
      return result;
    }
    if (!db.available) return unavailable(op);
    if (op === 'control-fact') {
      // null asks the worker to consume the already durable queue entry. A fact asks for a direct SQLite fallback.
      const result = data === null ? storage.drainSpool(db, spoolDir, (op, payload) => applySpoolOperation(db, op, payload))
        : createMemoryWriter(db, { spoolDir: null }).run_fact(data);
      if (result.applied || result.added) backups.markDirty(db.dbPath);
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
      return location.isGit ? gitSync(db, scope, writer) : { added: 0, head: null };
    }
    if (op === 'ci') {
      if (!location.isGit) return { available: false, checksAdded: 0, reason: 'git_unavailable' };
      const result = await syncGitHubCi(db, scope.cwd, { ...data, writer });
      if (result.available) backups.markDirty(db.dbPath);
      return result;
    }
    if (op === 'accept') {
      const result = acceptTask(db, writer, data, provesOwnerTaskAction);
      backups.markDirty(db.dbPath);
      return result;
    }
    return unavailable();
  };
}

if (!isMainThread && workerData?.memoryHost) {
  const operate = createMemoryOperations(workerData.userData, { storage: require('./db.cjs'),
    ...require('./write.cjs'), ...require('./query.cjs'), ...require('./backup.cjs'), ...require('./import-legacy.cjs'),
    ...require('./legacy-files.cjs'), ...require('./legacy-cleanup.cjs') });
  parentPort.on('message', async ({ id, op, data, scope }) => {
    try { parentPort.postMessage({ id, result: await operate(op, data, scope) }); }
    catch (error) {
      parentPort.postMessage({ id, error: { code: error.code, message: error.code === 'owner_evidence_required' ? error.message : '协作记忆操作未能完成。' } });
    }
  });
}

module.exports = { createMainMemory, registerMemoryIpc };
