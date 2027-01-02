const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { isUtf8 } = require('node:buffer');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { stat } = require('node:fs/promises');
const { setTimeout: pause } = require('node:timers/promises');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const { retryFileOperation } = require('../../file-retry.cjs');
const { processAlive, runLiveness } = require('../team/run-liveness.cjs');
const { standaloneReceiptDirectory, privateTeamDirectory } = require('../../session-files.cjs');
const { syncNewCommits, syncGitHubCi, readHeadStateFromFiles, gitHeadKey } = require('./git-ci-sync.cjs');
const { createMarkBatches } = require('./stage-marks.cjs');
const readRunOps = { 'run-facts': ['listRunFacts', 'facts'], 'worker-sessions': ['listWorkerSessions', 'sessions'] };
// Reads on a shared read-only connection beside the writer's (`createReadConnections`).
const directReads = new Set(['room-timeline', 'room-records', 'room-handback', 'run-view', 'run-state', 'lead-role-result', 'used-seats']);
// One run by its id, answered as `view`: whole for the member window, its state alone for the poll of a working member.
const runReads = { 'run-view': 'runView', 'run-state': 'runState' };

const QUIT_LIMIT = 1500, STOP_LIMIT = 500;
const CONTROL_WRITE_LIMIT = 1500;
const LEGACY_IMPORT_VERSION = 3;
// The starts of the app that try a receipt again that the import could not read.
const RECEIPT_RETRIES = 5;
const REPLAY_INTERVAL = 1000;
// Steps a locked record refused: how many runs and steps of a run are kept, the wait for the lock when a project closes
// or, for all projects together, when the app quits, and the time between two looks at the quit.
const HELD_STEP_RUNS = 64, HELD_STEPS = 600, LAST_STEPS_WAIT = 500, LAST_STEPS_LOOK = 20;
const IDLE_CHECK_MS = 60_000;
const ROOM_INDEX_DELAY_MS = 10_000;
// The smallest page cache that keeps the index of the room lookups between two of them. SQLite's own is 2 MB.
const READ_CACHE_KB = 8 * 1024;
const systemClock = { now: () => Date.now(), setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer) };
// The end reason of a run whose helper was found gone while its row was still open.
const ORPHAN_END_REASON = 'no_living_worker';
const RESTART_END_REASON = 'restart-interrupted';
const WRITER_STOPPED = 'memory_writer_stopped';
const REBUILD_DELAYS = [60_000, 300_000, 1_800_000];
// The owner's writes. Each takes the proof the main process made for that one call; the writer checks it names the action.
const owner = evidence => ({ kind: 'owner', evidence });
const ownerWrites = {
  accept: (writer, data) => writer.acceptTask(data),
  'entry-confirm': (writer, { evidence, ...input }) => writer.confirmEntry(owner(evidence), input),
  'entry-lock': (writer, { evidence, ...input }) => writer.lockEntry(owner(evidence), input),
  'entry-unlock': (writer, { evidence, ...input }) => writer.unlockEntry(owner(evidence), input),
  'entry-invalidate': (writer, { evidence, ...input }) => writer.invalidateEntry(owner(evidence), input),
  'entry-restore': (writer, { evidence, ...input }) => writer.restoreEntry(owner(evidence), input),
  'rule-save': (writer, { evidence, ...rule }) => {
    const saved = writer.confirmRule(owner(evidence), { ...rule, scope: rule.scope_paths.length ? 'module' : 'project' });
    return saved.available === false ? saved : { available: true, ruleId: saved.rule_id, version: saved.version };
  },
  'rule-revoke': (writer, { evidence, rule_id: ruleId, reason }) => writer.revokeRule(owner(evidence), ruleId, reason) ?? { available: true, ruleId },
};
// What the owner asked for and the record refuses as it stands: answered with its reason instead of an error.
const OWNER_REFUSALS = new Set(['memory.entry_not_verified', 'memory.entry_not_locked', 'memory.entry_locked', 'memory.entry_invalidated',
  'memory.entry_not_invalidated', 'memory.another_version_live',
  'memory.stale_rule', 'memory.unknown_record']);
const waitingWrites = new Set([...Object.keys(ownerWrites), 'git', 'ci']);
const corruptWarning = '项目记录库已损坏。Kapelo 会尝试从备份恢复，请保留现有的记录和备份文件。';
const recoveredNotice = '项目记录库已恢复，可以继续使用。';
const recoveryFailed = dir => `项目记录库未能恢复。请保留备份目录（${dir}）和待写文件。Kapelo 会稍后重试。`;
const replayWarning = (pending, quarantine) => `有些待写的项目记录未能补上。请保留待写目录（${pending}）和隔离目录（${quarantine}）中的文件。`;
const isMemoryConflict = code => code === 'memory.conflicting_record' || code === 'memory.run_already_finalized';
const controlWarning = '项目记录写入失败。插话或停止请求仍会尝试投递。';
const token = value => typeof value === 'string' && /^[\w:.-]{1,400}$/.test(value);
const unavailable = op => Object.hasOwn(readRunOps, op) ? { available: false, [readRunOps[op][1]]: [] }
  : { available: false, reason: 'memory_unavailable', ...(op === 'used-seats' && { seats: [] }) };
// Whether no Git can run here, as opposed to one that did not answer: no such program, or the stand-in macOS has for it, which ends with an error.
function gitMissing() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 2000, windowsHide: true }); return false; }
  catch (error) { return error.code === 'ENOENT' || Number.isInteger(error.status); }
}
// Without its place a write has no queue to wait in either: what it carried is lost.
function withoutPlace(op, data) {
  if (op !== 'write') return unavailable(op);
  const lost = data.entries?.length || data.facts?.length || data.change;
  return { available: false, ...(lost && { reason: gitMissing() ? 'memory_git_missing' : 'memory_location_unknown' }) };
}
const recovering = op => ({ ...unavailable(op), reason: 'memory_db_recovering', ...(Object.hasOwn(runReads, op) && { view: null }) });

// What a failure is called in the diagnostic log and to the owner: codes and an error's name. Its message can quote a record or a path.
function failureCause({ code, reason, name, errcode, syscall, cause } = {}) {
  const known = typeof code === 'string' && code || reason || name || 'unknown';
  return [known, errcode && `sqlite ${errcode}`, syscall, cause && failureCause(cause)].filter(Boolean).join(', ');
}

// The notice for a cause the owner can do something about; null for any other.
function knownWarning({ code, reason, errcode, syscall } = {}) {
  const sqlite = Number(errcode) & 255;
  const windowsRename = process.platform === 'win32' && syscall === 'rename';
  if ((code ?? reason) === 'memory_db_self_guard') return '源码运行的 Kapelo 已保护此项目的记录库。请用安装版打开此项目。';
  if ((code ?? reason) === 'memory_unsupported_schema_version') return '当前 Kapelo 无法读取较新版本的项目记录库。请升级 Kapelo。';
  if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(code)) return '有些项目记录未能保存。记录路径不存在或类型不正确，请确认项目及记录目录可用。';
  if (['ENOSPC', 'EDQUOT'].includes(code) || sqlite === 13) return '有些项目记录未能保存。磁盘空间或配额不足，请腾出空间后重试。';
  if (code === 'EROFS') return '有些项目记录未能保存。磁盘为只读，请恢复写入后重试。';
  if (code === 'EACCES' && !windowsRename || sqlite === 3 || sqlite === 8) return '有些项目记录未能保存。请检查记录目录的写入权限。';
  if (['EBUSY', 'EPERM', 'EACCES'].includes(code) || sqlite === 5 || sqlite === 6) return '有些项目记录未能保存。记录文件正被占用或系统阻止了写入，请稍后重试。';
  return null;
}

// The notice for records that were not saved and that nothing tries again.
function writeWarning(error) {
  const known = knownWarning(error);
  if (known) return known;
  const { code, reason, name, errcode } = error;
  if (reason === 'memory_git_missing') {
    return '有些项目记录未能保存。没有找到可用的 Git，而这个项目的记录位置只有 Git 能确定。对话不受影响；装好 Git 并重新打开 Kapelo 之前，这个项目的对话和任务不会记入项目记录。';
  }
  if (reason === 'memory_location_unknown') {
    return '有些项目记录未能保存。没能从 Git 得知此项目的记录位置，Git 可能没有及时回应。对话不受影响；若仍出现，请确认 Git 能在此项目文件夹中运行。';
  }
  if (code === WRITER_STOPPED) return '有些项目记录可能未能保存。保存记录的后台程序意外停止，下一条记录会重新启动它。对话不受影响。';
  // SQLite: too big, a constraint, a wrong type.
  if (/^(?:memory\.|ERR_INVALID_ARG)/.test(code) || name === 'DataCloneError' || [18, 19, 20].includes(Number(errcode) & 255)) {
    return '有些项目记录未能保存。其中有内容不符合记录的格式要求，已被拒绝。对话不受影响；若仍出现请联系支持。';
  }
  return `有些项目记录未能保存（原因：${failureCause(error)}）。请重新打开项目，若仍出现请联系支持。`;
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
  // Team memory and the owner's rules for the owner: every entry with its author, anchors, events and flags, every version of
  // every rule, and the owner's own actions on them. An SSH project keeps no team memory on this computer.
  const ownerRead = (name, empty) => handle('memory:' + name, projectId => {
    if (!token(projectId)) throw new Error('无效的团队记忆请求。');
    const project = findProject(projectId);
    if (project.kind === 'ssh') return { available: false, reason: 'ssh_memory_on_desktop', ...empty };
    return openProjectMemory(project, name, {});
  });
  ownerRead('entries', { entries: [] });
  ownerRead('rules', { rules: [] });
  // The proof names the call and is made here, in the main process: no model reaches these channels or can supply one.
  const ownerWrite = (name, read, action = () => name) => handle('memory:' + name, async (projectId, input) => {
    const data = token(projectId) && input && typeof input === 'object' ? read(input) : null;
    if (!data) throw new Error('无效的团队记忆请求。');
    const project = findProject(projectId);
    if (project.kind === 'ssh') return { available: false, reason: 'ssh_memory_on_desktop' };
    const result = await openProjectMemory(project, name, { ...data, evidence: `ipc:memory:${action(input)}:${randomUUID()}` });
    if (result.available) broadcast?.();
    return result;
  });
  const words = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
  const entry = input => token(input.entryId) && { entry_id: input.entryId };
  ownerWrite('entry-confirm', input => entry(input) && { ...entry(input), replace_locked: input.replaceLocked === true });
  ownerWrite('entry-lock', entry);
  ownerWrite('entry-unlock', entry);
  ownerWrite('entry-restore', entry);
  ownerWrite('entry-invalidate', input => entry(input) && words(input.reason, 600) && { ...entry(input), reason: input.reason });
  ownerWrite('rule-save', ({ ruleId, title, body, scopePaths = [] }) => (ruleId === undefined || token(ruleId)) && words(title, 200) && words(body, 4000)
    && Array.isArray(scopePaths) && scopePaths.length <= 20 && scopePaths.every(scope => words(scope, 200))
    && { ...(ruleId && { rule_id: ruleId }), title: title.trim(), body: body.trim(), scope_paths: scopePaths },
  input => input.ruleId ? 'rule-confirm' : 'rule-create');
  ownerWrite('rule-revoke', input => token(input.ruleId) && words(input.reason, 600) && { rule_id: input.ruleId, reason: input.reason });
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

function resolveMemoryLocation(storage, userData, scope, create = true) {
  return storage.resolveDbPath(scope.cwd, { userData, sshFolder: scope.remote ? scope.folder : undefined, create, fromFiles: true });
}

const trimRemoteSlash = value => value.replace(/\/+$/, '');
function sameOrWithinRemote(parent, candidate) {
  const base = trimRemoteSlash(parent), target = trimRemoteSlash(candidate);
  return target === base || target.startsWith(base + '/');
}
function isWithinLocal(parent, candidate) {
  const rest = path.relative(path.resolve(parent), path.resolve(candidate));
  return !rest.startsWith('..') && !path.isAbsolute(rest);
}
function lstatInfo(target) {
  try { return fs.lstatSync(target, { bigint: true, throwIfNoEntry: false }) ?? null; } catch { return null; }
}
function statInfo(target) {
  try { return fs.statSync(target, { bigint: true, throwIfNoEntry: false }) ?? null; } catch { return null; }
}
const fileKind = info => !info ? 'none' : info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other';
// Some network and FAT volumes report no file id. A replaced folder looks the same there, so its location is never cached.
const dirIdentity = info => info && info.isDirectory() && info.ino ? { dev: info.dev, ino: info.ino } : null;
const fileStamp = info => info ? { kind: fileKind(info), dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs } : null;
const sameDir = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const sameStamp = (a, b) => !a && !b || Boolean(a && b && a.kind === b.kind && a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs);

function walkAncestors(fromDir, stopDir) {
  const chain = [];
  let current = path.resolve(fromDir);
  const target = path.resolve(stopDir);
  for (let depth = 0; depth < 128; depth++) {
    chain.push(current);
    if (path.relative(current, target) === '') return chain;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

function ancestorChain(fromDir, stopDir) {
  const direct = walkAncestors(fromDir, stopDir);
  if (direct) return direct;
  try { return walkAncestors(fs.realpathSync.native(fromDir), fs.realpathSync.native(stopDir)); } catch { return null; }
}

function parseGitdirFile(dotGit) {
  try {
    const match = /^gitdir:\s*([^\r\n]+)/.exec(fs.readFileSync(dotGit, 'utf8'));
    return match ? path.resolve(path.dirname(dotGit), match[1].trim()) : null;
  } catch { return null; }
}

// The record folder of a project that had one before `git init`.
const projectRecords = (common, root) => path.resolve(path.basename(common) === '.git' ? path.dirname(common) : root, '.agentrix');

// Captures cheap stat identities along cwd -> gitRoot -> commonDir so cache hits validate Git layout without spawning git.
function captureGitWatch(cwd, location, created) {
  if (!location?.gitRoot || !location.teamDir) return null;
  const resolvedCwd = path.resolve(cwd), gitRoot = path.resolve(location.gitRoot), commonDir = path.dirname(path.resolve(location.teamDir));
  const chain = ancestorChain(resolvedCwd, gitRoot);
  if (!chain) return null;
  const rawCwd = path.relative(resolvedCwd, chain[0]) ? { dir: resolvedCwd, id: dirIdentity(lstatInfo(resolvedCwd)) } : null;
  if (rawCwd && !rawCwd.id) return null;
  const dirs = chain.map(dir => ({ dir, id: dirIdentity(lstatInfo(dir)) }));
  if (dirs.some(entry => !entry.id)) return null;
  const nestedGit = chain.slice(0, -1);
  if (nestedGit.some(dir => lstatInfo(path.join(dir, '.git')))) return null;
  const dotGit = path.join(gitRoot, '.git'), dotGitStat = lstatInfo(dotGit);
  if (!dotGitStat || dotGitStat.isSymbolicLink()) return null;
  const dotGitIsFile = dotGitStat.isFile();
  if (!dotGitIsFile && !dotGitStat.isDirectory() || dotGitIsFile && dotGitStat.size > 65536) return null;
  const gitDir = dotGitIsFile ? parseGitdirFile(dotGit) : dotGit;
  const dotGitId = dotGitIsFile ? null : dirIdentity(dotGitStat);
  const dotGitStamp = dotGitIsFile ? fileStamp(dotGitStat) : null;
  const gitDirId = dotGitIsFile ? dirIdentity(lstatInfo(gitDir)) : dotGitId;
  if (!gitDir || !gitDirId) return null;
  const headFile = path.join(gitDir, 'HEAD'), commondirFile = path.join(gitDir, 'commondir');
  const commondirStamp = fileStamp(lstatInfo(commondirFile)), commonId = dirIdentity(statInfo(commonDir));
  const objectsDir = path.join(commonDir, 'objects');
  if (!commonId || !statInfo(headFile)?.isFile() || !statInfo(objectsDir)?.isDirectory()) return null;
  if (!dotGitIsFile && !commondirStamp && !sameDir(dotGitId, commonId)) return null;
  const dirId = created ? dirIdentity(lstatInfo(location.dir)) : null;
  if (created && !dirId) return null;
  const primary = projectRecords(commonDir, gitRoot);
  return { rawCwd, dirs, nestedGit, dotGit, dotGitIsFile, dotGitId, dotGitStamp, gitDir, gitDirId, headFile, commondirFile, commondirStamp, commonDir, commonId, objectsDir, primary, dirId };
}

function isGitWatchValid(watch, location, storage, create) {
  if (!watch) return false;
  if (watch.rawCwd && !sameDir(dirIdentity(lstatInfo(watch.rawCwd.dir)), watch.rawCwd.id)) return false;
  for (const { dir, id } of watch.dirs) if (!sameDir(dirIdentity(lstatInfo(dir)), id)) return false;
  for (const dir of watch.nestedGit) if (lstatInfo(path.join(dir, '.git'))) return false;
  if (watch.dotGitIsFile) {
    if (!sameStamp(fileStamp(lstatInfo(watch.dotGit)), watch.dotGitStamp)) return false;
    if (!sameDir(dirIdentity(lstatInfo(watch.gitDir)), watch.gitDirId)) return false;
  } else if (!sameDir(dirIdentity(lstatInfo(watch.dotGit)), watch.dotGitId)) return false;
  if (!statInfo(watch.headFile)?.isFile() || !statInfo(watch.objectsDir)?.isDirectory()) return false;
  if (!sameStamp(fileStamp(lstatInfo(watch.commondirFile)), watch.commondirStamp)) return false;
  if (watch.gitDir !== watch.commonDir && !sameDir(dirIdentity(statInfo(watch.commonDir)), watch.commonId)) return false;
  if (create && (!watch.dirId || !sameDir(dirIdentity(lstatInfo(location.dir)), watch.dirId))) return false;
  if (watch.standalone) return isStandaloneValid(watch.standalone, create);
  if (!statInfo(location.dbPath)?.isFile()) {
    const standalone = lstatInfo(watch.primary);
    if (standalone && (statInfo(path.join(watch.primary, 'memory.db')) || storage.hasPending(watch.primary))) return false;
  }
  return true;
}

// The files a Git config text includes, also those whose condition does not hold now. Throws where only Git can tell.
function includedConfigs(text, file) {
  const unclear = () => { throw new Error('Unclear Git config'); };
  if (/\\(?:\r?\n|$)|\uFFFD/.test(text)) unclear();
  const found = [];
  let including = false;
  for (let rest of text.split(/\r?\n/)) {
    while (/^\s*\[/.test(rest)) {
      const [header, section, condition] = /^\s*\[([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]/.exec(rest) ?? unclear();
      including = /^include(?:if)?(?:\.|$)/i.test(section);
      // Other conditions follow the checked out branch or settings outside the repository.
      if (/^includeif/i.test(section) && !/^gitdir(?:\/i)?:/.test(condition)) unclear();
      rest = rest.slice(header.length);
    }
    const setting = including && /^\s*path(?![\w-])(.*)$/i.exec(rest);
    if (!setting) continue;
    const [, quoted] = /^\s*=\s*((?:[^"\\#;]|\\[\\"]|"(?:[^"\\]|\\[\\"])*")*)(?:[#;].*)?$/.exec(setting[1]) ?? unclear();
    const target = quoted.trim().replace(/\\([\\"])|"/g, '$1');
    if (!target || /^(?:~[^/]|%\(|:\()/.test(target)) unclear();
    const { HOME, HOMEDRIVE, HOMEPATH } = process.env;
    if (target.startsWith('~/')) found.push(...(HOME ? [HOME] : [`${HOMEDRIVE ?? ''}${HOMEPATH ?? ''}`, os.homedir()]).map(home => home + target.slice(1)));
    else found.push(path.isAbsolute(target) ? target : path.dirname(file) + path.sep + target);
  }
  return found;
}

// The content of Git's config files and of every file they include, a missing one too; null when only Git can tell.
function gitConfigState(files) {
  const texts = new Map(), waiting = [...files];
  try {
    for (const file of waiting) {
      if (texts.has(file)) continue;
      const info = statInfo(file);
      if (texts.size >= 32 || info && (!info.isFile() || info.size > 1024 ** 2)) return null;
      const text = info && fs.readFileSync(file, 'utf8');
      texts.set(file, text);
      if (text) waiting.push(...includedConfigs(text, file));
    }
    return JSON.stringify([...texts]);
  } catch { return null; }
}

// The repository around a folder as its files show it; null where Git may see another one.
function gitFolders(cwd) {
  if (process.env.GIT_CEILING_DIRECTORIES) return null;
  try {
    for (let root = fs.realpathSync.native(cwd), parent; ; root = parent) {
      const dotGit = path.join(root, '.git');
      if (statInfo(dotGit)) {
        const gitDir = parseGitdirFile(dotGit) ?? dotGit, shared = path.join(gitDir, 'commondir');
        const common = fs.realpathSync.native(statInfo(shared) ? path.resolve(gitDir, fs.readFileSync(shared, 'utf8').replace(/[\r\n]+$/, '')) : gitDir);
        return statInfo(path.join(gitDir, 'HEAD'))?.size && statInfo(path.join(common, 'refs'))?.isDirectory() ? { root, gitDir, common } : null;
      }
      if (statInfo(path.join(root, 'HEAD')) && statInfo(path.join(root, 'objects'))) return null;
      parent = path.dirname(root);
      if (parent === root) return null;
    }
  } catch { return null; }
}

// What makes a project keep the database it had before `git init`: both database paths, the Git folders and the settings.
// null for every other layout, and when only Git can tell.
function standaloneState(cwd) {
  const folders = gitFolders(cwd);
  if (!folders) return null;
  const { root, gitDir, common } = folders;
  const dir = projectRecords(common, root), database = statInfo(path.join(dir, 'memory.db'));
  if (!database?.isFile() || !database.ino || statInfo(path.join(common, 'agentrix', 'memory.db'))) return null;
  const config = gitConfigState([path.join(common, 'config'), path.join(gitDir, 'config.worktree')]);
  return config && { common, root, dir, database, config };
}
const sameStandalone = (a, b) => Boolean(a && b && a.common === b.common && a.root === b.root && a.config === b.config && sameDir(a.database, b.database));
const excludeStamp = common => fileStamp(lstatInfo(path.join(common, 'info', 'exclude')));

// Git's answer is remembered only when it names the folder the files name and nothing changed while Git was reading.
function captureStandaloneWatch(cwd, location, created, before) {
  if (!before || !location.teamDir || !sameStandalone(before, standaloneState(cwd))) return null;
  const named = [[location.gitRoot, before.root], [location.dir, before.dir], [location.teamDir, path.join(before.common, 'agentrix')]];
  const watch = named.every(([answer, expected]) => path.relative(answer, expected) === '') && captureGitWatch(cwd, location, created);
  return watch ? { ...watch, standalone: { cwd, state: before, exclude: excludeStamp(before.common) } } : null;
}

function isStandaloneValid({ cwd, state, exclude }, create) {
  // Opening for a write puts back the rules that keep the records out of Git.
  return sameStandalone(state, standaloneState(cwd)) && (!create || sameStamp(excludeStamp(state.common), exclude));
}

// A run's receipt in its project's private folder outside Git; null when it is not there.
function privateReceipt(userData, projectId, id) {
  if (typeof projectId !== 'string' || typeof id !== 'string' || !/^[\w.-]{1,160}$/.test(id)) return null;
  const file = path.join(privateTeamDirectory(userData, projectId), 'detached', id + '.json');
  return fs.existsSync(file) ? file : null;
}

// Shared by the main thread and memory worker so control facts and worker reads/writes agree on repo identity.
function createLocationCache(maxSize = 256) {
  const entries = new Map();
  const keyOf = scope => scope.remote ? scope.folder : path.resolve(scope.cwd);
  function resolve(storage, userData, scope, create = true) {
    const key = keyOf(scope), cached = entries.get(key);
    if (cached) {
      const valid = scope.remote
        ? (!create || Boolean(cached.created && statInfo(cached.location.dir)?.isDirectory()))
        : isGitWatchValid(cached.watch, cached.location, storage, create);
      if (valid && (!create || cached.created)) {
        if (scope.projectId != null) cached.projectIds.add(scope.projectId);
        return cached.location;
      }
      if (!valid) entries.delete(key);
    }
    const standalone = scope.remote ? null : standaloneState(scope.cwd);
    const location = resolveMemoryLocation(storage, userData, scope, create);
    if (location) {
      const watch = scope.remote ? null : location.dir === location.teamDir ? captureGitWatch(scope.cwd, location, create)
        : captureStandaloneWatch(scope.cwd, location, create, standalone);
      if (scope.remote || watch) {
        const same = cached && cached.location.dbPath === location.dbPath;
        const projectIds = same ? cached.projectIds : new Set();
        if (scope.projectId != null) projectIds.add(scope.projectId);
        if (!entries.has(key) && entries.size >= maxSize) entries.delete(entries.keys().next().value);
        entries.set(key, { remote: Boolean(scope.remote), location, created: Boolean(create || same && cached.created), watch, projectIds });
      }
    }
    return location;
  }
  function forgetScope(scope) {
    if (!scope || !entries.size) return;
    const roots = scope.remote ? [] : [scope.cwd];
    // Git answers with the real folder, whatever link or Windows short name the project was opened under.
    if (!scope.remote) try { roots.push(fs.realpathSync.native(scope.cwd)); } catch { /* The folder is gone: only its given name is left. */ }
    const within = target => roots.some(root => isWithinLocal(root, target));
    for (const [key, entry] of [...entries]) {
      const sameProject = scope.projectId != null && entry.projectIds.has(scope.projectId);
      const matchesPath = scope.remote
        ? entry.remote && sameOrWithinRemote(scope.folder, key)
        : !entry.remote && (within(key) || Boolean(entry.location.teamDir && within(entry.location.teamDir)));
      if (sameProject || matchesPath) entries.delete(key);
    }
  }
  function forgetDbPath(dbPath) {
    for (const [key, entry] of entries) if (entry.location.dbPath === dbPath) entries.delete(key);
  }
  return { resolve, forgetScope, forgetDbPath, clear: () => entries.clear() };
}

function spoolDirectory(scope, { dbPath, dir }) {
  return scope.remote ? path.join(dir, path.basename(dbPath, '.db')) : dir;
}

function spoolControlFact(userData, scope, fact, locations, storage) {
  try {
    const dbStorage = storage ?? require('./db.cjs');
    const location = locations.resolve(dbStorage, userData, scope, true);
    if (!location) return false;
    const { runFactRow } = require('./write.cjs');
    if (!runFactRow(fact)) return false;
    const id = randomUUID();
    const payload = { id, at: Date.now(), args: [fact] };
    retryFileOperation(() => dbStorage.spoolWrite(spoolDirectory(scope, location), 'run_fact', payload, id));
    return true;
  } catch { return false; }
}

function requestAfterClose(userData, scope, op, data) {
  if (op !== 'write') return unavailable(op);
  try {
    const storage = require('./db.cjs'), location = resolveMemoryLocation(storage, userData, scope);
    if (!location) return withoutPlace(op, data);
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

// `log` takes one line for the app's diagnostic log.
function createMainMemory({ userData, report, log, startWorker, timers, storage }) {
  const pending = new Map();
  const controlLocations = createLocationCache(64);
  const setTimer = timers?.setTimeout ?? setTimeout;
  const clearTimer = timers?.clearTimeout ?? clearTimeout;
  const requestSignal = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
  const spawnWorker = startWorker ?? (() => new Worker(__filename, { workerData: { memoryHost: true, userData, requestSignal } }));
  let worker, id = 0, closing, toldGitMissing = false, tellLater = null;
  const fail = (thread, cause) => {
    if (worker !== thread) return;
    worker = null;
    const error = Object.assign(new Error('Memory writer stopped', { cause }), { code: WRITER_STOPPED });
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  };
  function threadOf() {
    if (worker) return worker;
    if (requestSignal) Atomics.store(requestSignal, 0, 0);
    const thread = worker = spawnWorker(requestSignal);
    thread.on('message', message => {
      if (!message) return;
      if (message.type === 'memory_idle_tick') return;
      const { id, result, error, warning } = message;
      if (warning) { report?.(warning); return; }
      if (message.log) { log?.(message.log); return; }
      if (message.lateSteps) { tellLater?.(message.lateSteps); return; }
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      if (!pending.size) thread.unref();
      if (error) task.reject(Object.assign(new Error(error.message), error));
      else task.resolve(result);
    });
    thread.on('error', error => fail(thread, error));
    thread.on('exit', () => fail(thread));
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
    const scope = memoryScope(project, cwd, folder);
    if (closing) return Promise.resolve(requestAfterClose(userData, scope, op, data));
    const result = request(op, data, scope);
    return Object.hasOwn(readRunOps, op) || directReads.has(op) ? result.catch(() => unavailable(op)) : result;
  }
  async function close(capMs) {
    controlLocations.clear();
    pendingSync.clear();
    stageMarks.close();
    if (!worker) return;
    const thread = worker;
    let timeout;
    const drain = request('flush', capMs).finally(() => thread.terminate());
    try {
      await Promise.race([drain, new Promise(resolve => { timeout = setTimer(resolve, capMs); })]);
    } finally {
      clearTimer(timeout);
      // The records are let go only as the thread ends; one inside a long write is not waited for without end.
      if (worker === thread) {
        await Promise.race([thread.terminate(), new Promise(resolve => { timeout = setTimer(resolve, STOP_LIMIT); })]);
        clearTimer(timeout); thread.unref();
      }
    }
  }
  const flush = (capMs = QUIT_LIMIT) => closing ||= close(capMs);
  // The marks of markStage go to the memory thread like a turn's records. One that is lost is a gap in a report: the log hears of it, the owner does not.
  const stageMarks = createMarkBatches((cwd, marks) => openProjectMemory({ kind: 'local', path: cwd }, 'write', { marks }).then(result => {
    if (!result.available && !result.spooled) throw result;
  }), cause => log?.({ event: 'memory_write_failed', reason: failureCause(cause) }));
  // An app that closes has no window left for the notice; the log still tells what was not saved.
  const notSaved = cause => {
    log?.({ event: 'memory_write_failed', reason: failureCause(cause) });
    if (closing) return;
    // Every record meets a missing Git until the app is opened again: it is said once.
    const gitless = cause.reason === 'memory_git_missing';
    if (gitless && toldGitMissing) return;
    toldGitMissing ||= gitless;
    report?.(writeWarning(cause));
  };
  const record = (project, cwd, data, folder) => void openProjectMemory(project, 'write', data, cwd, folder).then(result => {
    if (result.reason && !result.available && !result.spooled) notSaved(result);
  }, notSaved);
  const pendingSync = new Map();
  const sync = (project, cwd) => {
    if (project?.kind !== 'local' || !(cwd || project.path) || closing) return;
    const key = `${project.id ?? ''}\0${path.resolve(cwd || project.path)}`;
    const active = pendingSync.get(key);
    if (active) { active.again = { project, cwd }; return; }
    const state = { projectId: project.id, again: null };
    pendingSync.set(key, state);
    const run = (target, dir) => {
      void openProjectMemory(target, 'git', null, dir).catch(() => {}).finally(() => {
        if (pendingSync.get(key) !== state) return;
        const next = !closing && state.again;
        state.again = null;
        if (next) run(next.project, next.cwd);
        else pendingSync.delete(key);
      });
    };
    run(project, cwd);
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
  function forgetControlLocation(project) {
    if (project) controlLocations.forgetScope(memoryScope(project));
  }
  function recordControlFact(project, cwd, fact) {
    if (project && spoolControlFact(userData, memoryScope(project, cwd), fact, controlLocations, storage)) {
      void openProjectMemory(project, 'control-fact', null, cwd).catch(() => {});
      return true;
    }
    return commitControlFact(() => openProjectMemory(project, 'control-fact', fact, cwd), report);
  }
  // A role's steps go to the memory thread like every other desktop write, so the main thread never opens the database
  // for them. They are a view, not evidence: no durable queue, and a closing or failed host gives null. So does a locked record,
  // whose steps the thread keeps and writes later: `onLater` then hears `{ runId, revision, current }` once for each such write, of any run.
  function appendRunSteps(runId, steps, { project, cwd, removed, onLater } = {}) {
    if (project?.kind !== 'local' || closing) return Promise.resolve(null);
    tellLater = onLater ?? tellLater;
    return openProjectMemory(project, 'run-steps', { runId, steps, ...(removed?.length && { removed }) }, cwd).catch(() => null);
  }
  // Called when a project leaves the workspace: the memory thread closes its database connections and file watches after the
  // requests that hold them, leaving queued writes on disk. A later request opens the project again. Resolves the number of
  // databases released, or 0 when nothing was open.
  function releaseProject(project) {
    forgetControlLocation(project);
    // A held-back sync would open the project again; a sync asked for after this starts anew.
    for (const [key, state] of pendingSync) if (state.projectId === project?.id) pendingSync.delete(key);
    if (!project || closing || !worker) return Promise.resolve(0);
    return request('release', null, memoryScope(project)).catch(() => 0);
  }
  return { openProjectMemory, flush, record, sync, recordGrade, recordControl, recordControlFact, appendRunSteps, releaseProject };
}

function createMemoryRecovery({ rebuildFromBackup, legacySources, onRecovered, report, warnReplay }) {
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
      onRecovered(dbPath);
      report(recoveredNotice);
      if (result.quarantined) warnReplay(spoolDir);
    }, error => {
      console.warn(`Memory could not be rebuilt from its backup (${error?.code ?? error?.name ?? 'unknown'}).`);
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
      if (!applied) continue;
      restored = true;
      storage.archiveWrite(spoolDir, filename, seq);
    } catch { /* Leave unproven or unavailable records in quarantine. */ }
  }
  return restored;
}

// The step batches a locked record refused, joined by run in arrival order, until the record takes them. They are a view of
// the run, so they wait in memory alone and the oldest go past the limits. `onLater` hears of each write of kept steps.
function createHeldSteps(appendRunSteps, onWritten, onLater) {
  const held = new Map();
  const trim = entries => { while (entries.size > HELD_STEPS) entries.delete(entries.keys().next().value); };
  function hold(dbPath, { runId, steps, removed = [] }, place) {
    const key = dbPath + '\0' + runId, run = held.get(key) ?? { dbPath, runId, steps: new Map(), removed: new Set() };
    if (!held.has(key) && held.size >= HELD_STEP_RUNS) held.delete(held.keys().next().value);
    held.set(key, Object.assign(run, { place }));
    for (const step of steps) { run.steps.set(step.id, step); run.removed.delete(step.id); }
    for (const id of removed) { run.steps.delete(id); run.removed.add(id); }
    trim(run.steps);
    trim(run.removed);
  }
  // False while the record still refuses them.
  function flush(db) {
    for (const [key, run] of held) {
      if (run.dbPath !== db.dbPath) continue;
      let result;
      try { result = appendRunSteps(db, run.runId, [...run.steps.values()], [...run.removed]); }
      catch { held.delete(key); continue; } // Refused for its content, as it would be each time.
      if (!result) return false;
      held.delete(key);
      onWritten(run.dbPath);
      onLater?.({ runId: run.runId, ...result });
    }
    return true;
  }
  return {
    flush,
    has: dbPath => [...held.values()].some(run => run.dbPath === dbPath),
    // Where the kept steps belong, also once their project left the workspace.
    places: () => [...held.values()].map(run => run.place),
    write(db, data, keep, place) {
      // Behind refused steps a batch is only checked, and waits with them.
      const result = appendRunSteps(flush(db) ? db : null, data.runId, data.steps, data.removed);
      if (result) onWritten(db.dbPath);
      else if (keep) hold(db.dbPath, data, place);
      return result;
    },
  };
}

function createMemoryScopeResolver({ userData, storage, dbs, backups, heldSteps, rebuildFromBackup, legacySources, applySpoolOperation, report, onOpened }) {
  const locations = createLocationCache(256), verified = new Map(), active = new Map(), warned = new Map(), touched = new Set(), retrying = new Set();
  // Worktrees and subdirectories share the same database. Even a project using only direct reads keeps it open.
  const projectKey = scope => scope.projectId ?? (scope.remote ? scope.folder : scope.cwd);
  const currentProject = state => state.users.get(state.lastWriter) ?? state.users.values().next().value;
  function remember(scope, location) {
    const { dbPath } = location;
    if (!active.has(dbPath)) active.set(dbPath, { users: new Map(), spoolDir: spoolDirectory(scope, location) });
    const state = active.get(dbPath);
    state.users.set(projectKey(scope), { scope, location });
    state.changed = true;
    return state;
  }
  // A read made without a project (a folder's past sessions) is registered by its path. It leaves with the project holding
  // that folder, or it would keep the database open for good.
  function unnamedWithin(scope, key, user) {
    if (scope.projectId == null || user.scope.projectId != null || !!user.scope.remote !== !!scope.remote) return false;
    return scope.remote ? sameOrWithinRemote(scope.folder, key) : isWithinLocal(scope.cwd, key);
  }
  const leavesWith = (scope, user) => projectKey(user.scope) === projectKey(scope) || unnamedWithin(scope, projectKey(user.scope), user);
  function detach(scope) {
    const paths = [];
    for (const [dbPath, state] of active) {
      let left = false;
      for (const [key, user] of state.users) if (leavesWith(scope, user)) left = state.users.delete(key);
      if (left && !state.users.size) paths.push([dbPath, state]);
    }
    locations.forgetScope(scope);
    return paths;
  }
  // Every project of this database was closed and only work under way still holds it.
  const abandoned = dbPath => active.get(dbPath)?.users.size === 0;
  function warnReplay(spoolDir, source = path.join(spoolDir, 'pending-writes'), reasons = ['recovery']) {
    if (!warned.has(spoolDir)) warned.set(spoolDir, new Set());
    const known = warned.get(spoolDir), next = [...reasons].filter(reason => !known.has(reason));
    if (!next.length) return;
    for (const reason of next) known.add(reason);
    const quarantine = storage.quarantinedWrites(spoolDir);
    if (next.some(isMemoryConflict)) console.warn(`Memory replay quarantined conflicting records in ${quarantine}.`);
    if (next.some(reason => !isMemoryConflict(reason))) report(replayWarning(source, quarantine));
  }
  const recovery = createMemoryRecovery({ rebuildFromBackup, legacySources, report, warnReplay,
    onRecovered(dbPath) { if (active.get(dbPath)?.users.size) backups.markDirty(dbPath); } });
  const locate = (scope, create = true) => locations.resolve(storage, userData, scope, create);
  function checkOncePerBusyOpen(dbPath, db, identity) {
    const checked = verified.get(dbPath);
    if (checked && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => checked[key] === identity[key])) return;
    storage.quickCheck(db);
    verified.set(dbPath, identity);
  }

  function recover(scope, location) {
    const { dbPath } = location;
    verified.delete(dbPath);
    const state = remember(scope, location);
    Object.assign(state, { lastWriter: projectKey(scope), busy: false, recovering: true });
    touched.add(dbPath);
    recovery.start(scope, location, state.spoolDir, path.join(state.spoolDir, 'backups'));
  }

  // The on-disk marker only covers the final rename. Protect the whole rebuild, including reads that replay queued writes.
  function blockForRecovery(scope, location) {
    const { dbPath } = location;
    if (!recovery.waiting(dbPath) && dbs.get(dbPath)?.reason !== 'memory_db_corrupt') return false;
    recover(scope, location);
    return true;
  }

  function open(scope, location = locate(scope), waitForLock = false) {
    if (!location) return null;
    const { dbPath } = location, spoolDir = spoolDirectory(scope, location);
    if (blockForRecovery(scope, location)) return { db: { dbPath, ...recovering() }, location, spoolDir, fresh: false };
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
        onOpened(dbPath);
        if (db.repairedInputs || db.repairedReplies) backups.markDirty(dbPath);
      }
    }
    const busy = storage.isBusy(db.error) || db.error?.code === 'EBUSY';
    if (!busy) verified.delete(dbPath);
    if (db.reason === 'memory_db_corrupt') recover(scope, location);
    else if (db.reason !== 'memory_db_self_guard') {
      const state = remember(scope, location);
      // A file that cannot be opened just now is still the damaged one.
      Object.assign(state, { lastWriter: projectKey(scope), busy, recovering: !db.available && state.recovering === true });
      // A healthy open has nothing to retry: a write it queues is found by the queue probe after its request.
      if (fresh || busy || !db.available) touched.add(dbPath);
    }
    return { db, location, spoolDir, fresh };
  }

  function replay({ db, spoolDir }) {
    // A run's refused steps go in before its queued end.
    if (!heldSteps.flush(db)) return { applied: 0, failed: 1 };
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

  // Only a project opened since the last look, or one still waiting for a retry, can have work to retry: the others
  // are not read again until a request opens them.
  function candidates() {
    for (const dbPath of touched) retrying.add(dbPath);
    touched.clear();
    return [...retrying];
  }
  function needsRetry() {
    for (const dbPath of candidates()) {
      const { spoolDir, busy, recovering } = active.get(dbPath);
      if (!busy && !recovering && !recovery.waiting(dbPath) && dbs.get(dbPath)?.available !== false
        && !heldSteps.has(dbPath) && !storage.hasQueuedWrites(spoolDir)) retrying.delete(dbPath);
    }
    return retrying.size > 0;
  }

  function retryProject(dbPath, onOpen, quitting = false) {
    const entry = active.get(dbPath);
    if (entry?.lastWriter == null || !entry.users.size || recovery.waiting(dbPath)) return;
    const { scope, location } = currentProject(entry), { spoolDir, busy, recovering } = entry;
    const queued = storage.hasQueuedWrites(spoolDir), held = heldSteps.has(dbPath);
    if (!queued && !held && !busy && !recovering && dbs.get(location.dbPath)?.available !== false) return;
    try {
      const opened = open(scope, location);
      // Throws at once while the record is locked: a batch would wait for the lock, and every other project with it.
      if (quitting && held && opened.db.available) storage.runInTx(opened.db, () => {});
      if (opened.db.available) queued ? replay(opened) : heldSteps.flush(opened.db);
      recoverHandbacks(opened);
      if (opened.fresh && opened.db.available) onOpen?.(opened.db, scope, location);
    } catch { /* The files remain available for another attempt. */ }
  }
  function sweep(onOpen) {
    for (const dbPath of candidates()) retryProject(dbPath, onOpen);
  }
  // At the quit every project is tried once, then those whose record still refuses kept steps, in turns until the one deadline.
  // A project that left the workspace with kept steps is opened again for them, unless its record is gone.
  async function lastSweep(deadline) {
    for (const { scope, location } of heldSteps.places()) {
      if (active.get(location.dbPath)?.users.size || !fs.existsSync(location.dbPath)) continue;
      remember(scope, location).lastWriter = projectKey(scope);
    }
    let left = [...active.keys()];
    for (;;) {
      for (const dbPath of left) retryProject(dbPath, undefined, true);
      left = left.filter(dbPath => heldSteps.has(dbPath) && !recovery.waiting(dbPath));
      if (!left.length || performance.now() >= deadline) return;
      await pause(LAST_STEPS_LOOK);
    }
  }
  // Where a database's run liveness is read: the team board beside a local project, never for an SSH copy.
  function placeOf(dbPath) {
    const entry = active.get(dbPath);
    if (!entry?.users.size) return null;
    const { scope, location } = currentProject(entry);
    return { remote: Boolean(scope.remote), cwd: scope.cwd, privateReceipt: id => privateReceipt(userData, scope.projectId, id), teamDir: scope.remote ? null : location.teamDir ?? null, spoolDir: entry.spoolDir };
  }
  // The connection the idle check reads. One a replaced file or a recovery marker made unavailable, or that a failed reopen
  // left closed, is opened again once no recovery runs here, no marker remains and the file exists (the check never creates
  // one); until then the check asks again after its interval.
  function idleConnection(dbPath) {
    const db = dbs.get(dbPath), entry = active.get(dbPath);
    if (db && db.reason !== 'memory_db_replaced' || entry?.lastWriter == null || !entry.users.size) return db;
    if (recovery.waiting(dbPath) || fs.existsSync(storage.recoveryMarkerOf(dbPath)) || !fs.existsSync(dbPath)) return db;
    const { scope, location } = currentProject(entry);
    const opened = open(scope, location);
    recoverHandbacks(opened);
    return opened.db;
  }
  // Whether a database that did not open was only locked or is being rebuilt.
  function opensLater(dbPath) {
    const entry = active.get(dbPath);
    return Boolean(entry?.busy || entry?.recovering);
  }
  // A write queued without opening a project here (the idle check's own failed write) makes it a candidate again, as refused steps do.
  function markQueued(dbPath) {
    const entry = active.get(dbPath);
    if (!entry || !heldSteps.has(dbPath) && !storage.hasQueuedWrites(entry.spoolDir)) return false;
    touched.add(dbPath);
    return true;
  }
  // Nothing retries or rechecks a released database: its queued writes wait on disk for the request that opens it again.
  function forget(dbPath) {
    const entry = active.get(dbPath);
    if (entry) warned.delete(entry.spoolDir);
    locations.forgetDbPath(dbPath);
    for (const set of [touched, retrying]) set.delete(dbPath);
    active.delete(dbPath);
    verified.delete(dbPath);
  }
  return { locate, open, replay, recover, blockForRecovery, recoverHandbacks, sweep, lastSweep, needsRetry, placeOf, idleConnection,
    opensLater, markQueued, remember, leavesWith, detach, abandoned, forget };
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

// The batch writes its recovery receipts before the write lock and only names them inside the transaction (db.cjs prepareReceipt).
function prepareBatchReceipts(storage, spoolDir, items) {
  for (const action of items) action.receipt = retryFileOperation(() => storage.prepareReceipt(spoolDir, action.op, action.payload));
}

function publishBatchReceipts(storage, db, items) {
  for (const action of items) {
    const seq = storage.rememberWrite(db, action.payload.id);
    retryFileOperation(() => storage.publishReceipt(action.receipt, seq));
  }
}

function settleBatchReceipts(storage, items, committed) {
  for (const action of items) {
    storage.settleReceipt(action.receipt, committed);
    action.receipt = null;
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
      prepareBatchReceipts(storage, spoolDir, [action]);
      storage.runInTx(db, () => {
        applyBatchAction(storage, applySpoolOperation, db, action, settleMissing);
        publishBatchReceipts(storage, db, [action]);
      });
      settleBatchReceipts(storage, [action], true);
    } catch (error) {
      settleBatchReceipts(storage, [action], false);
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
  if (data.marks?.length) actions.push({ op: 'stageMarks', args: [data.marks] });
  if (!actions.length) return { available: db.available, ...counts };
  const batch = actions.map(({ op, args }) => ({ op, payload: { at, id: randomUUID(), args }, file: null, receipt: null }));
  if (!db.available) {
    spoolBatchActions(storage, spoolDir, batch);
    return { available: false, reason: db.reason, spooled: true, ...counts };
  }
  // Pending work may add the referenced run. With no queued work, record the input without the link.
  const settleMissing = data.entries?.some(entry => entry.run_id != null || entry.runId != null) && !storage.hasQueuedWrites(spoolDir);
  try {
    prepareBatchReceipts(storage, spoolDir, batch);
    storage.runInTx(db, () => {
      for (const action of batch) applyBatchAction(storage, applySpoolOperation, db, action, settleMissing);
      // One SQLite commit accepts the whole turn with the same recovery receipts as the single-entry writer.
      publishBatchReceipts(storage, db, batch);
    });
  } catch (error) {
    settleBatchReceipts(storage, batch, false);
    if (isMemoryConflict(error.code)) {
      if (batch.length === 1) {
        logSkippedConflict(batch[0], error);
        return { available: true, ...counts };
      }
      return writeBatchIndividually(storage, applySpoolOperation, db, spoolDir, batch, settleMissing, counts);
    }
    return spoolBatchOnError(storage, db, spoolDir, batch, error, counts);
  }
  settleBatchReceipts(storage, batch, true);
  return { available: true, ...counts };
}

function createLegacyImports(userData, { importLegacyProject, listLegacyFiles, listDetachedFiles, cleanupLegacyFiles }, backups) {
  const jobs = new Map(), tried = new Set();
  const recall = (db, key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  const remember = (db, key, value) => db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .run(key, value, Date.now());
  // `unread` counts the retries of each receipt by file name. A retry is counted first, so one whose import fails ends too.
  async function retryReceipts(db, teamDir, key, unread) {
    const due = Object.keys(unread).filter(name => unread[name] < RECEIPT_RETRIES);
    if (!due.length) return;
    for (const name of due) unread[name]++;
    remember(db, key, JSON.stringify(unread));
    const result = await importLegacyProject(db, { teamDir, teamFiles: [], detachedFiles: due.map(name => ({ name })), watermark: false });
    const read = result.available === false ? [] : due.filter(name => !result.unread.includes(name));
    if (!read.length) return;
    for (const name of read) delete unread[name];
    remember(db, key, JSON.stringify(unread));
    backups.markDirty(db.dbPath);
  }
  const sources = (scope, location) => ({
    archiveFile: path.join(userData, 'memory', createHash('sha1').update(scope.remote || process.platform !== 'win32' ? scope.folder : scope.folder.toLowerCase())
      .digest('hex').slice(0, 20) + '.jsonl'),
    teamDir: scope.remote ? null : location.teamDir ?? location.dir,
    archiveRoot: scope.remote ? null : location.gitRoot ?? scope.cwd,
  });
  function refresh(db, scope, location, opening, reading = false) {
    const legacy = sources(scope, location);
    const key = 'desktop.legacy:' + path.basename(legacy.archiveFile), unreadKey = key.replace(':', '-unread:');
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
        const previous = recall(db, key), unread = JSON.parse(recall(db, unreadKey) ?? '{}');
        if ((!teamFiles.length && matchesLegacySources(previous, archiveStamp, detachedFiles)) || (!opening && previous === stamp)) {
          if (reading || tried.has(jobKey)) return;
          tried.add(jobKey);
          return await retryReceipts(db, legacy.teamDir, unreadKey, unread);
        }
        const result = await importLegacyProject(db, { ...legacy, teamFiles, detachedFiles });
        if (result?.available === false) return;
        // The import is done without a receipt another program held: only that receipt is tried again, at the next start.
        tried.add(jobKey);
        if (result.unread?.length || Object.keys(unread).length) {
          remember(db, unreadKey, JSON.stringify(Object.fromEntries(result.unread.map(name => [name, unread[name] ?? 0]))));
        }
        if (!result.files.some(file => ['read_failed', 'changed'].includes(file.reason))) remember(db, key, stamp);
        backups.markDirty(db.dbPath);
        return result.files;
      })().catch(() => {});
      // The legacy rows are visible after import. Copying the text backups can take longer than a reader's deadline.
      const cleanup = imported.then(files => files?.length && cleanupLegacyFiles(db, legacy.teamDir, files))
        .catch(() => {}).finally(() => jobs.delete(jobKey));
      jobs.set(jobKey, { dbPath: db.dbPath, imported, cleanup });
    }
    return jobs.get(jobKey).imported;
  }
  const pending = dbPath => [...jobs.values()].filter(job => !dbPath || job.dbPath === dbPath).map(job => job.cleanup);
  return { sources, refresh, pending, flush: () => Promise.all(pending()) };
}

function matchesLegacySources(previous, stamp, detachedFiles) {
  if (!previous) return false;
  try {
    const remembered = JSON.parse(previous);
    return Array.isArray(remembered) && JSON.stringify(remembered.slice(0, stamp.length)) === JSON.stringify(stamp)
      && JSON.stringify(remembered[stamp.length + 1] ?? []) === JSON.stringify(detachedFiles);
  } catch { return false; }
}

function createGitSync(backups, abandoned) {
  const jobs = new Map();
  const repoKey = (scope, location) => {
    const raw = path.resolve(location?.gitRoot ?? scope.cwd);
    return process.platform === 'win32' ? raw.toLowerCase() : raw;
  };
  return function gitSync(db, scope, writer, location) {
    const key = repoKey(scope, location);
    let entry = jobs.get(key);
    if (!entry) {
      const roots = new Set([scope.cwd]);
      const clear = () => { if (jobs.get(key) === entry) jobs.delete(key); };
      const job = syncNewCommits(db, scope.cwd, { writer, roots, onSynced: clear,
        onStored: () => backups.markDirty(db.dbPath), stopped: () => abandoned(db.dbPath) }).finally(clear);
      entry = { job, roots };
      jobs.set(key, entry);
    } else {
      entry.roots.add(scope.cwd);
    }
    return entry.job;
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

// A terminal receipt can also prove the end of a run recorded before helper PIDs were kept.
function closeOrphanRuns(db, place, rows, now, { createMemoryWriter, isAlive = processAlive }, restartBefore) {
  const { detachedEnd } = require('./import-legacy.cjs');
  const { spoolDir, teamDir } = place;
  const live = liveBoardRuns(teamDir, isAlive);
  const writer = createMemoryWriter(db, { spoolDir });
  let closed = 0;
  for (const { id, started_at, cwd, helper_pid } of rows) {
    try {
      if (!/^[\w.-]{1,160}$/.test(id) || live?.has(id) || helper_pid && isAlive(helper_pid) !== false) continue;
      if (!teamDir && cwd && path.relative(place.cwd, cwd)) continue;
      const receiptFile = !teamDir && place.privateReceipt(id)
        || path.join(teamDir ? path.join(teamDir, 'detached') : standaloneReceiptDirectory(place.cwd), id + '.json');
      const stat = fs.lstatSync(receiptFile, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) continue;
      const receipt = stat && JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
      if (receipt && (receipt.id !== id || receipt.helperPid && isAlive(receipt.helperPid) !== false)) continue;
      const end = (receipt?.ended || receipt?.startFailed) && detachedEnd(receipt, now);
      let result;
      if (end) {
        result = writer.finalizeRun({ run_id: id, ended_at: end.at, end_reason: end.reason, exit_code: end.exitCode ?? receipt.exitCode,
          end_detail: typeof end.detail === 'string' ? end.detail : null, stopped_by: ['lead', 'owner'].includes(end.stoppedBy) ? end.stoppedBy : null });
      } else {
        if (receipt?.ended || receipt?.settled || receipt?.startFailed || !live && !helper_pid) continue;
        const reason = started_at != null && started_at <= restartBefore ? RESTART_END_REASON : ORPHAN_END_REASON;
        result = writer.finalizeRun({ run_id: id, end_reason: reason, ended_at: now, note: 'The run was found without a living worker.' });
      }
      if (result.available !== false || result.spooled === true) closed++;
    } catch (error) { console.warn(`Memory left a run without a living worker open (${id}): ${error?.code ?? error?.message ?? error}`); }
  }
  return closed;
}

// Whether a role really runs in this project. An open run row counts only while its helper is alive. Rows whose helper
// is gone are closed when found, unless the durable queue still holds writes that may carry their real end.
// Standalone projects use the helper PID recorded on launch. An unknown probe leaves the run open.
function roleRunLive(db, place, now, deps, restartBefore = -1) {
  const open = db.prepare('SELECT id,started_at,cwd,helper_pid FROM runs WHERE ended_at IS NULL').all();
  if (!open.length) return false;
  if (!place || place.remote || deps.storage.hasQueuedWrites(place.spoolDir)) return true;
  return closeOrphanRuns(db, place, open, now, deps, restartBefore) < open.length;
}

// The idle check. Once a project has had no write for idleMs and no request is in flight or arriving, ask whether a role
// still runs there (roleRunning), which closes the run rows whose helper is gone. A project with a living role, or one
// that could not be asked, is asked again after idleMs; the others wait for their next write. Nothing derived is stored.
function createIdleScheduler({
  getDb, roleRunning, hasIncoming = () => false, idleMs = IDLE_CHECK_MS, warn = message => console.warn(message), clock = null, onTick = null,
}) {
  const dueAt = new Map();
  const nowOf = clock?.now ?? Date.now, setTimer = clock?.setTimeout ?? setTimeout, clearTimer = clock?.clearTimeout ?? clearTimeout;
  let timer = null, disposed = false, inFlight = 0;
  const stopTimer = () => { if (timer) { clearTimer(timer); timer = null; } };
  function schedule() {
    stopTimer();
    const times = [...dueAt.values()].filter(at => at != null);
    if (disposed || inFlight > 0 || !times.length) return;
    (timer = setTimer(() => { timer = null; tick(); }, Math.max(0, Math.min(...times) - nowOf())))?.unref?.();
  }
  function checkProject(dbPath, now) {
    try {
      const db = getDb(dbPath);
      if (!db || db.available === false || db.readOnly) return true;
      return roleRunning(dbPath, db, now);
    } catch (error) {
      warn(`Memory idle check skipped (${dbPath}): ${error?.message ?? error}`);
      return true;
    }
  }
  function tick() {
    if (disposed || inFlight > 0 || hasIncoming()) return;
    const now = nowOf();
    let running = false, asked = false;
    for (const [dbPath, at] of dueAt) {
      if (at == null || now < at) continue;
      const again = checkProject(dbPath, now);
      dueAt.set(dbPath, again ? now + idleMs : null);
      running ||= again;
      asked = true;
    }
    // A timer that fires a moment early asks no project: it reports nothing and is set again below.
    if (asked) onTick?.({ roleRunning: running });
    schedule();
  }
  return {
    track(dbPath, { written = false } = {}) {
      if (disposed || !dbPath) return;
      if (written || !dueAt.has(dbPath)) dueAt.set(dbPath, nowOf() + idleMs);
      if (inFlight === 0) schedule();
    },
    beginRequest() { inFlight++; stopTimer(); },
    endRequest() {
      if (inFlight > 0) inFlight--;
      if (inFlight === 0) schedule();
    },
    forget(dbPath) {
      dueAt.delete(dbPath);
      if (inFlight === 0) schedule();
    },
    dispose() { disposed = true; stopTimer(); dueAt.clear(); },
  };
}

// Adds the index of the room lookups to a database an earlier release made, some time after its project opened. The build is one
// transaction: a build that was cut short leaves nothing and the next opening starts it again. A request that is waiting
// goes first and a locked database is tried again later; until then, or after any other failure, the lookups read the rows.
function createRoomIndexBuild(storage, { getDb, hasIncoming = () => false, delayMs = ROOM_INDEX_DELAY_MS, clock }) {
  const waiting = new Set();
  let timer = null;
  function schedule() {
    if (!timer && waiting.size) (timer = clock.setTimeout(run, delayMs))?.unref?.();
  }
  function run() {
    timer = null;
    if (!hasIncoming()) {
      const [dbPath] = waiting;
      waiting.delete(dbPath);
      try { build(getDb(dbPath)); }
      catch (error) { if (storage.isBusy(error)) waiting.add(dbPath); }
    }
    schedule();
  }
  function build(db) {
    const { ROOM_INDEX_SQL, hasRoomIndex } = require('./room-records.cjs');
    if (db?.available && !hasRoomIndex(db)) storage.runInTx(db, () => db.exec(ROOM_INDEX_SQL));
  }
  return {
    add(dbPath) { waiting.add(dbPath); schedule(); },
    dispose() { waiting.clear(); clock.clearTimeout(timer); timer = null; },
  };
}

// The read-only connection each database's direct reads share. It is used while the file at its path is the one it opened
// and no recovery has begun there; otherwise it is closed and a new one opened. A read that fails closes it too. Its page
// cache is given back once the project has had no such read for idleMs.
function createReadConnections(storage, { idleMs = IDLE_CHECK_MS, clock }) {
  const open = new Map(), readAt = new Map();
  let timer = null;
  function schedule() {
    if (!timer && readAt.size) (timer = clock.setTimeout(rest, Math.max(0, Math.min(...readAt.values()) + idleMs - clock.now())))?.unref?.();
  }
  function rest() {
    timer = null;
    for (const [dbPath, at] of readAt) {
      if (clock.now() - at < idleMs) continue;
      readAt.delete(dbPath);
      try { open.get(dbPath).exec('PRAGMA shrink_memory'); } catch { drop(dbPath); }
    }
    schedule();
  }
  function drop(dbPath) {
    const db = open.get(dbPath);
    open.delete(dbPath);
    readAt.delete(dbPath);
    try { db?.close(); } catch { /* Already closed. */ }
  }
  function current(dbPath) {
    const db = open.get(dbPath);
    if (!db) return null;
    const file = fs.statSync(dbPath, { bigint: true, throwIfNoEntry: false });
    if (file && file.dev === db.fileIdentity.dev && file.ino === db.fileIdentity.ino && !fs.existsSync(storage.recoveryMarkerOf(dbPath))) return db;
    drop(dbPath);
    return null;
  }
  return {
    has: dbPath => open.has(dbPath),
    read(dbPath, use, { keep = true } = {}) {
      const db = current(dbPath) ?? storage.openMemoryDb(dbPath, { readOnly: true, waitForLock: false });
      if (keep && db.available && db.fileIdentity && !open.has(dbPath)) {
        db.exec('PRAGMA cache_size = -' + READ_CACHE_KB);
        open.set(dbPath, db);
      }
      const shared = open.get(dbPath) === db;
      if (shared) { readAt.set(dbPath, clock.now()); schedule(); }
      try { return use(db); }
      catch (error) { if (shared) drop(dbPath); throw error; }
      finally { if (!shared) db.close(); }
    },
    drop,
    dispose() {
      for (const dbPath of [...open.keys()]) drop(dbPath);
      clock.clearTimeout(timer);
      timer = null;
    },
  };
}

// Whether a durable queue may hold writes, for the direct reads, without listing its folders each time. Adding or removing a
// file changes its folder's modification and change times, so folders with the same identity and times as when they were last
// listed empty are still empty. A listing is trusted only when the folders last changed QUEUE_SETTLE_MS before it, which
// covers file systems that keep times in whole seconds or two.
const QUEUE_SETTLE_MS = 5000;
function createQueueProbe(storage) {
  const empty = new Map();
  const stampOf = dir => {
    const info = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
    return info ? { key: [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(':'), changedAt: Number(info.mtimeNs / 1_000_000n) } : { key: '-', changedAt: 0 };
  };
  return {
    queued(spoolDir) {
      let stamps;
      try { stamps = [path.join(spoolDir, 'pending-writes'), storage.recoveryOrphans(spoolDir)].map(stampOf); }
      catch { return storage.hasQueuedWrites(spoolDir); }
      const key = stamps.map(stamp => stamp.key).join('|');
      if (empty.get(spoolDir) === key) return false;
      empty.delete(spoolDir);
      const queued = storage.hasQueuedWrites(spoolDir);
      if (!queued && stamps.every(stamp => stamp.changedAt < Date.now() - QUEUE_SETTLE_MS)) empty.set(spoolDir, key);
      return queued;
    },
    forget(spoolDir) { empty.delete(spoolDir); },
  };
}

const BACKUP_ERROR_THROTTLE_MS = 5 * 60_000;

// A failed backup loses no record and is tried again, so the owner hears only of a cause to act on; the log has every one.
function createBackupErrorReporter(report, { now = Date.now, throttleMs = BACKUP_ERROR_THROTTLE_MS, warn = message => console.warn(message), log } = {}) {
  const reported = new Map();
  return {
    onError(id, error) {
      const message = knownWarning(error), reason = failureCause(error), key = id + '\0' + (message ?? reason), at = now();
      const previous = reported.get(key);
      if (previous != null && at - previous < throttleMs) return;
      reported.set(key, at);
      warn(`Memory backup failed (${id}): ${error?.code ?? error?.message ?? error}`);
      log?.({ event: 'memory_backup_failed', reason });
      if (message) report?.(message);
    },
    forget(id) {
      const prefix = id + '\0';
      for (const key of reported.keys()) if (key.startsWith(prefix)) reported.delete(key);
    },
    clear() { reported.clear(); },
  };
}

function createMemoryOperations(userData, modules, report, options = {}) {
  const { storage, applySpoolOperation, runFactRow, createMemoryWriter, createMemoryReader, createBackupScheduler,
    rebuildFromBackup: rebuild, appendRunSteps } = modules;
  const dbs = new Map();
  const backupErrors = createBackupErrorReporter(report, {
    now: options.clock?.now, throttleMs: options.backupErrorThrottleMs, warn: options.warn, log: options.log,
  });
  const onBackupError = (id, error) => {
    // A project recovered via direct reads may have no open writer in dbs when release flushes its dirty flag.
    if (error?.code === 'memory.backup_unavailable' && !dbs.get(id)) return;
    backupErrors.onError(id, error);
  };
  const backups = createBackupScheduler({ getDb: key => dbs.get(key), backupDirOf: key => dbs.get(key)?.backupDir, onError: onBackupError });
  const liveDeps = { storage, createMemoryWriter, isAlive: options.isAlive };
  let placeOf = () => null, markQueued = () => false, retry = null;
  // A run end the idle check could not write waits in the queue; the one-second retry replays it.
  const roleRunning = (dbPath, db, now = (options.clock?.now ?? Date.now)()) => {
    try { return roleRunLive(db, placeOf(dbPath), now, liveDeps); }
    finally { if (markQueued(dbPath)) retry?.sync(); }
  };
  const idle = createIdleScheduler({
    roleRunning, getDb: key => resolver.idleConnection(key), hasIncoming: options.hasIncoming,
    idleMs: options.idleMs, warn: options.warn, clock: options.clock, onTick: options.onTick,
  });
  const heldSteps = createHeldSteps(appendRunSteps, dbPath => idle.track(dbPath, { written: true }), options.onLateSteps);
  const gitSync = createGitSync(backups, dbPath => resolver.abandoned(dbPath));
  const imports = createLegacyImports(userData, modules, backups);
  const clock = { ...systemClock, ...options.clock };
  const reads = createReadConnections(storage, { idleMs: options.idleMs, clock }), queue = createQueueProbe(storage);
  const roomIndex = createRoomIndexBuild(storage, {
    getDb: key => dbs.get(key), hasIncoming: options.hasIncoming, delayMs: options.roomIndexDelayMs, clock,
  });
  const resolver = createMemoryScopeResolver({
    userData, storage, dbs, backups, heldSteps, legacySources: imports.sources, applySpoolOperation, report, onOpened: roomIndex.add,
    async rebuildFromBackup(dbPath, ...args) {
      reads.drop(dbPath);
      const writer = dbs.get(dbPath);
      dbs.delete(dbPath);
      // Wait for existing users of the writer. Only a project release should wait for the rebuild itself.
      const pending = pendingUses(dbPath);
      const done = hold(dbPath);
      try {
        if (pending.length) await Promise.all(pending);
        writer?.close();
        return await rebuild(dbPath, ...args);
      } finally { done(); }
    },
  });
  const { open, replay, recoverHandbacks, sweep, lastSweep, needsRetry } = resolver;
  // The requests that hold each database's connection across an await. A release closes the connection only once none does.
  const holds = new Map();
  const pendingUses = dbPath => [...(holds.get(dbPath) ?? []), ...imports.pending(dbPath)];
  function hold(dbPath) {
    let done;
    const held = new Promise(resolve => { done = resolve; });
    if (!holds.has(dbPath)) holds.set(dbPath, new Set());
    holds.get(dbPath).add(held);
    return () => {
      done();
      holds.get(dbPath)?.delete(held);
      if (!holds.get(dbPath)?.size) holds.delete(dbPath);
    };
  }
  ({ placeOf, markQueued } = resolver);
  retry = createRetryScheduler(() => sweep((db, scope, location) => {
    idle.track(db.dbPath, { written: true });
    imports.refresh(db, scope, location, true);
  }), needsRetry);

  // A role's final record waits in the queue when the database was busy at the role's end: the room's read of its handback writes the queue first,
  // waiting for the lock as an owner's write does, so the report has the role's words. A write that still fails leaves the queue to the retry.
  // Other direct reads write the queue without waiting for the lock, and only when a role's helper left writes there.
  function writeQueued(scope, waits) {
    try {
      const opened = open(scope, undefined, waits);
      if (opened?.db.available && storage.hasQueuedWrites(opened.spoolDir)
        && (waits ? storage.waitForMemoryWrite(opened.db, () => replay(opened)) : replay(opened)).applied) {
        idle.track(opened.db.dbPath, { written: true });
      }
    } catch { /* The queue stays for the retry. */ }
    retry.sync();
  }

  // Avoids opening a writable DB, backup watch, or idle timer when a git sync arrives for an idle, already-synced project.
  async function tryIdleGitSkip(scope) {
    const location = resolver.locate(scope, false);
    if (!location) return unavailable('git');
    if (!location.isGit) return { added: 0, head: null };
    if (dbs.has(location.dbPath) || fs.existsSync(storage.recoveryMarkerOf(location.dbPath))) return null;
    const spoolDir = spoolDirectory(scope, location);
    if (queue.queued(spoolDir)) return null;
    const state = await readHeadStateFromFiles(scope.cwd);
    if (!state) return null;
    const legacy = imports.sources(scope, location);
    // A folder that cannot be listed leaves the work to the full sync, as an unreadable archive does.
    const [archiveInfo, teamFiles, detachedFiles] = await Promise.all([
      stat(legacy.archiveFile, { bigint: true }).catch(error => error.code === 'ENOENT' ? null : false),
      modules.listLegacyFiles(legacy.teamDir), modules.listDetachedFiles(legacy.teamDir),
    ]).catch(() => [false]);
    if (archiveInfo === false || teamFiles.length) return null;
    if (!fs.existsSync(location.dbPath)) {
      return !state.head && !archiveInfo && !detachedFiles.length ? { added: 0, head: null } : null;
    }
    const fileStamp = archiveInfo && [archiveInfo.ino, archiveInfo.size, archiveInfo.mtimeNs, archiveInfo.ctimeNs].map(String);
    const archiveStamp = [LEGACY_IMPORT_VERSION, legacy.archiveRoot, fileStamp];
    const legacyKey = 'desktop.legacy:' + path.basename(legacy.archiveFile);
    const headKey = gitHeadKey(scope.cwd, state.branch);
    try {
      return reads.read(location.dbPath, db => {
        if (!db.available) return null;
        if (state.head && db.prepare('SELECT value FROM meta WHERE key = ?').get(headKey)?.value !== state.head) return null;
        if (db.prepare('SELECT 1 FROM runs WHERE ended_at IS NULL LIMIT 1').get()) return null;
        if (archiveInfo || detachedFiles.length) {
          const previous = db.prepare('SELECT value FROM meta WHERE key = ?').get(legacyKey)?.value;
          if (!matchesLegacySources(previous, archiveStamp, detachedFiles)) return null;
        }
        return { added: 0, head: state.head };
      }, { keep: false });
    } catch { return null; }
  }

  // A sync waits for files before it opens the project, so a release finds it here: it waits for the sync, and a sync
  // released before it opened the project leaves it closed.
  const syncs = new Set();
  async function syncGit(op, data, scope) {
    const done = Promise.withResolvers(), sync = { scope, released: false, done: done.promise };
    syncs.add(sync);
    try {
      const skipped = await tryIdleGitSkip(scope);
      return skipped ?? (sync.released ? unavailable(op) : await execute(op, data, scope));
    } finally { syncs.delete(sync); done.resolve(); }
  }

  async function execute(op, data, scope) {
    const waits = waitingWrites.has(op);
    const opened = open(scope, undefined, waits);
    if (!opened) return withoutPlace(op, data);
    if (opened.db.reason === 'memory_db_recovering' && op !== 'write' && op !== 'run-steps') return recovering(op);
    const done = hold(opened.db.dbPath);
    try { return await serve(op, data, scope, opened, waits); }
    finally {
      done();
      if (heldSteps.has(opened.db.dbPath) || queue.queued(opened.spoolDir)) markQueued(opened.db.dbPath);
    }
  }

  async function serve(op, data, scope, opened, waits) {
    const { db, location, spoolDir, fresh } = opened;
    if (db.available) idle.track(db.dbPath);
    const readRun = Object.hasOwn(readRunOps, op) && readRunOps[op];
    const opening = fresh || op === 'handoff' || op === 'git';
    // The probe answers an unchanged empty queue from the folder times; only a queue that may hold writes is listed.
    const hasQueued = dir => queue.queued(dir) && (opening ? storage.hasQueuedWrites : storage.hasPending)(dir);
    if (db.available && (opening || readRun || waits || op === 'write') && op !== 'control-fact' && hasQueued(spoolDir)) {
      const replayed = waits ? storage.waitForMemoryWrite(db, () => replay(opened)) : replay(opened);
      if (replayed.applied) idle.track(db.dbPath, { written: true });
    }
    if (op !== 'control-fact') recoverHandbacks(opened);
    // Opening a project closes the runs whose helper is gone, so start-up and every reader see them ended.
    if (fresh && db.available && !db.readOnly) {
      const now = Date.now();
      heldSteps.flush(db);
      try { roleRunLive(db, placeOf(db.dbPath), now, liveDeps, now - process.uptime() * 1000); } catch {}
    }
    const legacy = db.available && (opening || readRun) ? imports.refresh(db, scope, location, opening, !!readRun) : null;
    if (op === 'write') {
      const result = writeMemoryBatch(storage, applySpoolOperation, runFactRow, db, spoolDir, data);
      if (result.available && (data.entries?.length || data.change || data.marks?.length || Array.isArray(data.facts) && data.facts.length > result.dropped)) {
        backups.markDirty(db.dbPath);
        idle.track(db.dbPath, { written: true });
      }
      return result;
    }
    // Messages are taken in arrival order and this runs without awaiting, so one run's batches are written in order.
    if (op === 'run-steps') return heldSteps.write(db, data, db.available || resolver.opensLater(db.dbPath), { scope, location });
    if (!db.available) return unavailable(op);
    if (op === 'control-fact') {
      // null asks the worker to consume the already durable queue entry. A fact asks for a direct SQLite fallback.
      const result = data === null ? replay(opened) : createMemoryWriter(db, { spoolDir: null }).run_fact(data);
      if (result.added || result.applied) {
        if (result.added) backups.markDirty(db.dbPath);
        idle.track(db.dbPath, { written: true });
      }
      return { available: result.available !== false && !result.dropped && !result.failed };
    }
    if (op === 'lead-handoff') return require('./owner-inputs.cjs').readLeadHandoff(db, data);
    if (op === 'entries') {
      const listed = createMemoryReader(db).teamEntries({ lead: true, all: true }, { history: true, limit: 2000, countDrafts: true });
      return { available: true, ...listed };
    }
    if (op === 'rules') return { available: true, rules: createMemoryReader(db).listRules() };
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
      const result = await gitSync(db, scope, writer, location);
      if (result.added) idle.track(db.dbPath, { written: true });
      return result;
    }
    if (op === 'ci') {
      if (!location.isGit) return { available: false, checksAdded: 0, reason: 'git_unavailable' };
      const result = await syncGitHubCi(db, scope.cwd, { ...data, writer });
      if (result.available) { backups.markDirty(db.dbPath); idle.track(db.dbPath, { written: true }); }
      return result;
    }
    if (Object.hasOwn(ownerWrites, op)) {
      let result;
      try { result = storage.waitForMemoryWrite(db, () => ownerWrites[op](writer, data)); }
      catch (error) {
        if (op === 'accept' || op === 'entry-confirm' || !OWNER_REFUSALS.has(error.code)) throw error;
        return { available: false, reason: error.code.slice('memory.'.length) };
      }
      if (result.available) { backups.markDirty(db.dbPath); idle.track(db.dbPath, { written: true }); }
      return result;
    }
    return unavailable();
  }

  // Outside Git the record of a run lies in the folder it works in, which its receipt names: a run the project's own folder does not hold is read there.
  function readRunRecord(op, data, scope) {
    const result = directRead(op, data, scope);
    const file = !scope.remote && !result.view && privateReceipt(userData, scope.projectId, data?.runId);
    if (!file) return result;
    let cwd;
    try { ({ cwd } = JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* The helper is just writing it: the window reads again. */ }
    return typeof cwd === 'string' && path.isAbsolute(cwd) && path.relative(scope.cwd, cwd) ? directRead(op, data, { ...scope, cwd, folder: cwd }) : result;
  }

  function directRead(op, data, scope) {
    if (op === 'room-handback') writeQueued(scope, true);
    const location = resolver.locate(scope, false);
    if (!location) return unavailable(op);
    if (op !== 'room-handback' && queue.queued(spoolDirectory(scope, location))) writeQueued(scope, false);
    if (resolver.blockForRecovery(scope, location)) {
      retry.sync();
      return recovering(op);
    }
    const ephemeral = op === 'used-seats' && !dbs.has(location.dbPath) && !reads.has(location.dbPath);
    const read = db => {
      if (db.available && !ephemeral) resolver.remember(scope, location);
      if (op === 'lead-role-result') return db.available && !scope.remote ? createMemoryReader(db).leadRoleResult(data) : null;
      if (Object.hasOwn(runReads, op)) return { available: db.available, view: db.available ? require('./query.cjs')[runReads[op]](db, data?.runId) : null };
      if (op === 'used-seats') {
        if (!db.available) return { available: db.reason === 'memory_db_missing', seats: [] };
        return { available: true, seats: require('./query.cjs').listUsedSeats(db) };
      }
      if (db.reason === 'memory_db_missing') return { available: true, rows: [], matches: [] };
      if (!db.available) return unavailable(op);
      if (op === 'room-timeline') return require('./room-timeline.cjs').readRoomTimeline(db, data);
      const { readRoomRecords, readRoomHandback } = require('./room-records.cjs');
      return op === 'room-records' ? readRoomRecords(db, data) : readRoomHandback(db, data);
    };
    try {
      return reads.read(location.dbPath, db => {
        const result = read(db);
        // The reader can also mark an open connection corrupt when an individual query fails.
        if (db.reason === 'memory_db_corrupt') recover();
        return result;
      }, { keep: !ephemeral });
    } catch (error) {
      if (!storage.isCorruption(error)) throw error;
      recover();
      return read({ available: false });
    }
    function recover() {
      resolver.recover(scope, location);
      retry.sync();
    }
  }

  // An import can outlive its request. Check both again after every wait. A request during the last export cancels
  // the close, or starts another drain if that project was itself released before the export finished.
  async function drain(dbPath, state) {
    try {
      while (!state.users.size) {
        const pending = pendingUses(dbPath);
        if (pending.length) { await Promise.all(pending); continue; }
        state.changed = false;
        await backups.release(dbPath);
        if (state.changed) {
          if (state.users.size && dbs.get(dbPath)?.available) void backups.watch(dbPath);
          continue;
        }
        // No request can take the connection between the last check and close. Steps still refused wait for the next opening or the quit.
        const db = dbs.get(dbPath);
        if (db?.available && db.isOpen && heldSteps.has(dbPath)) storage.waitForMemoryWrite(db, () => heldSteps.flush(db), LAST_STEPS_WAIT);
        idle.forget(dbPath);
        backupErrors.forget(dbPath);
        resolver.forget(dbPath);
        queue.forget(state.spoolDir);
        reads.drop(dbPath);
        try { db?.close(); } catch { /* Already closed. */ }
        dbs.delete(dbPath);
        retry.sync();
        return true;
      }
      return false;
    } finally { state.releasing = null; }
  }

  async function release(scope) {
    const syncing = [...syncs].filter(sync => resolver.leavesWith(scope, sync));
    for (const sync of syncing) sync.released = true;
    const jobs = resolver.detach(scope).map(([dbPath, state]) => state.releasing ??= drain(dbPath, state));
    await Promise.all(syncing.map(sync => sync.done));
    return (await Promise.all(jobs)).filter(Boolean).length;
  }

  return async function operate(op, data, scope) {
    if (op === 'flush') {
      const deadline = performance.now() + LAST_STEPS_WAIT;
      idle.dispose();
      retry.dispose();
      roomIndex.dispose();
      try {
        await imports.flush();
        await lastSweep(deadline);
        await backups.flushAll(data);
      } finally { backups.dispose(); backupErrors.clear(); reads.dispose(); }
      return true;
    }
    if (op === 'release') return release(scope);
    idle.beginRequest();
    try {
      if (directReads.has(op)) return (Object.hasOwn(runReads, op) ? readRunRecord : directRead)(op, data, scope);
      try { return await (op === 'git' ? syncGit : execute)(op, data, scope); }
      finally { retry.sync(); }
    } finally { idle.endRequest(); }
  };
}

if (!isMainThread && workerData?.memoryHost) {
  const signal = workerData.requestSignal instanceof Int32Array ? workerData.requestSignal : null;
  let seenRequests = 0;
  const operate = createMemoryOperations(workerData.userData, { storage: require('./db.cjs'),
    ...require('./write.cjs'), ...require('./query.cjs'), ...require('./backup.cjs'), ...require('./import-legacy.cjs'),
    ...require('./legacy-files.cjs'), ...require('./legacy-cleanup.cjs') },
    warning => parentPort.postMessage({ warning }), {
      idleMs: workerData.idleCheckMs, log: line => parentPort.postMessage({ log: line }),
      onLateSteps: lateSteps => parentPort.postMessage({ lateSteps }),
      onTick: workerData.notifyIdleTick ? info => parentPort.postMessage({ type: 'memory_idle_tick', ...info }) : null,
      hasIncoming: () => Boolean(signal && Atomics.load(signal, 0) > seenRequests),
    });
  parentPort.on('message', async message => {
    if (!message || message.op === undefined) return;
    seenRequests++;
    const { id, op, data, scope } = message;
    try { parentPort.postMessage({ id, result: await operate(op, data, scope) }); }
    catch (error) {
      const { code, name, errcode, syscall } = error;
      parentPort.postMessage({ id, error: { code, name, errcode, syscall, message: code === 'owner_evidence_required' ? error.message : '协作记忆操作未能完成。' } });
    }
  });
}

module.exports = {
  createMainMemory, registerMemoryIpc, createIdleScheduler, createMemoryOperations, ORPHAN_END_REASON,
};
