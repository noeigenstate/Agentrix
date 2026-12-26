const { execFile: runFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { waitForMemoryWrite } = require('./db.cjs');
const { createMemoryWriter, latestCiChecks } = require('./write.cjs');

const exec = promisify(runFile);
const realpathNative = promisify(fs.realpath.native);
const SHA = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const SPECIAL_CONFIG = /^\s*(?:bare\b(?!\s*=\s*false\s*$)|worktree\s*=|worktreeConfig\b|refstorage\b|\[include|\[extensions\][^\n]*\brefstorage\b)/im;
const MAX_PACKED_REFS = 8 * 1024 * 1024;
const GIT_ENV = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GH_REPO']);
const ciFields = 'databaseId,headSha,workflowName,status,conclusion,url,startedAt,updatedAt';
const MAX_WATCH_RUNS = 100;
// Commits read by one git log; their ids fit a Windows command line.
const COMMIT_BATCH = 200;
const LOG_ARGS = ['log', '--diff-merges=first-parent', '--full-diff', '--format=commit:%H%x00%P%x00%ct%x00%s', '--raw', '--numstat', '--no-abbrev',
  '--no-relative', '--no-ext-diff', '--no-textconv', '--find-renames', '--find-copies', '-z', '--no-walk=unsorted'];
const overLimit = error => error?.killed === true || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
const hash = value => createHash('sha256').update(value).digest('hex');
const dateOf = value => Date.parse(value) || null;

function isValidBranchName(branch) {
  if (!branch || branch === '@' || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
  if (/[\x00-\x1f\x7f ~^:?*[\\]/.test(branch)) return false;
  return branch.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

async function lstatKind(target) {
  try {
    const info = await fsp.lstat(target);
    if (info.isSymbolicLink()) return 'link';
    if (info.isDirectory()) return 'dir';
    if (info.isFile()) return info.size ? 'file' : 'empty';
    return 'other';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function resolveGitDirsFromFiles(dotGit, kind) {
  let gitDir = dotGit;
  if (kind === 'file') {
    const match = /^gitdir:\s*([^\r\n]+)/.exec(await fsp.readFile(dotGit, 'utf8'));
    if (!match) return null;
    gitDir = path.resolve(path.dirname(dotGit), match[1].trim());
  } else if (kind !== 'dir') return null;
  let commonDir = gitDir;
  try {
    const common = (await fsp.readFile(path.join(gitDir, 'commondir'), 'utf8')).replace(/[\r\n]+$/, '');
    if (common) commonDir = path.resolve(gitDir, common);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  return { gitDir, commonDir };
}

async function resolveBranchSha(commonDir, branch) {
  const refPath = path.join(commonDir, 'refs', 'heads', ...branch.split('/'));
  try {
    const loose = (await fsp.readFile(refPath, 'utf8')).trim();
    if (SHA.test(loose)) return { found: true, head: loose.toLowerCase() };
    return null;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
  }
  const packedFile = path.join(commonDir, 'packed-refs');
  try {
    const info = await fsp.lstat(packedFile);
    if (!info.isFile() || info.size > MAX_PACKED_REFS) return null;
    const text = await fsp.readFile(packedFile, 'utf8');
    const suffix = ' refs/heads/' + branch;
    for (const raw of text.split(/\r?\n/)) {
      if (!raw || raw[0] === '#' || raw[0] === '^') continue;
      if (raw.endsWith(suffix)) {
        const oid = raw.slice(0, raw.length - suffix.length);
        if (SHA.test(oid)) return { found: true, head: oid.toLowerCase() };
      }
    }
    return { found: true, head: null };
  } catch (error) {
    return error.code === 'ENOENT' ? { found: true, head: null } : null;
  }
}

const normDir = value => (process.platform === 'win32' ? value.toLowerCase() : value);

async function gitCeilingSet() {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return null;
  const parts = raw.split(path.delimiter);
  if (parts.some(part => !part || !path.isAbsolute(part))) return false;
  const set = new Set();
  for (const part of parts) {
    set.add(normDir(path.resolve(part)));
    try { set.add(normDir(await realpathNative(part))); } catch {}
  }
  return set;
}

// Reads HEAD commit SHA and branch directly from .git files without spawning git.
// Returns { head, branch } when certain (head: null for unborn branch), or null to fall back to git.
async function readHeadStateFromFiles(folder) {
  try {
    const ceilings = await gitCeilingSet();
    if (ceilings === false) return null;
    for (let dir = await realpathNative(folder), parent; ; dir = parent) {
      const dotGit = path.join(dir, '.git');
      const kind = await lstatKind(dotGit);
      if (kind) {
        const dirs = await resolveGitDirsFromFiles(dotGit, kind);
        if (!dirs) return null;
        const [headKind, objKind, refsKind] = await Promise.all([
          lstatKind(path.join(dirs.gitDir, 'HEAD')),
          lstatKind(path.join(dirs.commonDir, 'objects')),
          lstatKind(path.join(dirs.commonDir, 'refs')),
        ]);
        if (headKind !== 'file' || objKind !== 'dir' || refsKind !== 'dir') return null;
        const config = await fsp.readFile(path.join(dirs.commonDir, 'config'), 'utf8');
        if (SPECIAL_CONFIG.test(config)) return null;
        const head = (await fsp.readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).replace(/[\r\n]+$/, '');
        if (head.startsWith('ref: refs/heads/')) {
          const branch = head.slice('ref: refs/heads/'.length);
          if (!isValidBranchName(branch)) return null;
          const resolved = await resolveBranchSha(dirs.commonDir, branch);
          return resolved ? { head: resolved.head, branch } : null;
        }
        return SHA.test(head) ? { head: head.toLowerCase(), branch: null } : null;
      }
      if (await lstatKind(path.join(dir, 'HEAD')) && await lstatKind(path.join(dir, 'objects'))) return null;
      parent = path.dirname(dir);
      if (parent === dir || ceilings?.has(normDir(parent))) return { head: null, branch: null };
    }
  } catch { return null; }
}

async function command(execFile, cwd, file, args) {
  const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  for (const key of Object.keys(env)) if (GIT_ENV.has(key.toUpperCase())) delete env[key];
  const { stdout } = await execFile(file, args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 10000 });
  return stdout;
}

function git(execFile, cwd, args) {
  return command(execFile, cwd, 'git', ['--no-pager', '-c', 'log.showSignature=false', '-c', 'i18n.logOutputEncoding=UTF-8', ...args]);
}

async function revision(execFile, cwd, name) {
  const value = await git(execFile, cwd, ['rev-parse', '--verify', '--quiet', name + '^{commit}']).catch(error => {
    if (error.code === 1 || /not a git repository|gitfile does not point to a valid/.test(error.stderr || '')) return '';
    throw error;
  });
  return SHA.test(value.trim()) ? value.trim().toLowerCase() : null;
}

async function isAncestor(execFile, cwd, ancestor, descendant) {
  try {
    await git(execFile, cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch { return false; }
}

function commitsOf(output, branch) {
  const parts = output.split('\0'), commits = [];
  let change, files;
  for (let i = 0; i < parts.length; i++) {
    const field = parts[i].replace(/^\n+/, '');
    if (!field) continue;
    if (field.startsWith('commit:') && SHA.test(field.slice(7))) {
      const sha = field.slice(7), parents = parts[++i], timestamp = Number(parts[++i]), subject = parts[++i];
      if (!Number.isSafeInteger(timestamp) || subject === undefined) throw new Error('Invalid Git commit record');
      files = new Map();
      change = { change_kind: 'commit', commit_sha: sha, parent_sha: parents.split(' ')[0] || null, branch, commit_subject: subject,
        committed_at: timestamp * 1000, attribution_confidence: 'unknown', files: [] };
      commits.push(change);
      continue;
    }
    if (!change) throw new Error('Git returned file statistics without a commit');
    const raw = /^:.* ([AMDRCTU])\d*$/.exec(field);
    if (raw) {
      const op = raw[1], old = parts[++i], filename = ['R', 'C'].includes(op) ? parts[++i] : old;
      const file = { file_path: filename, op: op === 'T' ? 'M' : op, lines_added: null, lines_deleted: null,
        ...(old !== filename && { old_path: old }) };
      files.set(filename, file);
      change.files.push(file);
      continue;
    }
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!stat) throw new Error('Invalid Git file statistics');
    let filename = stat[3];
    if (!filename) { i++; filename = parts[++i]; }
    const file = files.get(filename);
    if (!file) throw new Error('Git file statistics are missing a file status');
    file.lines_added = stat[1] === '-' ? null : Number(stat[1]);
    file.lines_deleted = stat[2] === '-' ? null : Number(stat[2]);
  }
  return commits;
}

// A commit's own changes as text that reads the same for the commit and for its exact undoing: no context lines, no path
// prefixes, no line numbers and, unless a binary file is involved, no object names.
async function patchText(execFile, cwd, sha, reversed) {
  const text = await git(execFile, cwd, ['diff-tree', '-p', '-U0', '--no-commit-id', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--no-prefix', '--full-index', ...(reversed ? ['-R'] : []), sha + '^', sha]);
  const plain = /^Binary files /m.test(text) ? text : text.replace(/^index .*$/gm, 'index');
  return plain.replace(/^@@ [^@]* @@.*$/gm, '@@');
}

// The reverts among new commits that Git itself proves. The message only names the candidate ("This reverts commit <sha>");
// the proof is that the commit's changes are exactly the named commit's changes undone. Anything else is no revert here.
async function provenReverts(execFile, cwd, changes) {
  const reverts = [];
  for (const { commit_sha: sha, commit_subject: subject } of changes) {
    if (!/^(Revert|Reapply) "/.test(subject)) continue;
    try {
      const body = await git(execFile, cwd, ['show', '-s', '--format=%B', sha]);
      const targets = [...body.matchAll(/^This reverts commit ([a-f\d]{40}|[a-f\d]{64})\b/gm)].map(match => match[1]);
      if (targets.length !== 1) continue;
      const undone = await patchText(execFile, cwd, sha, true);
      if (undone.trim() && undone === await patchText(execFile, cwd, targets[0], false)) reverts.push({ sha, target: targets[0] });
    } catch { /* A commit Git cannot compare proves no revert. */ }
  }
  return reverts;
}

const gitHeadKey = (root, branch) => 'git.head:' + hash(JSON.stringify([root, branch]));

function writeHeadKeys(db, roots, branch, head) {
  const upsert = db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
  const now = Date.now();
  for (const root of roots) upsert.run(gitHeadKey(root, branch), head, now);
}

// History is read and stored in batches, parents first, so a history of any size fits git's limits and an interrupted sync goes on
// from its last batch. `stopped` ends it between two batches; `onStored` follows each batch that added commits.
async function syncNewCommits(db, repoRoot, { execFile = exec, writer = createMemoryWriter(db), roots = null, onSynced = null,
  onStored = null, stopped = () => false } = {}) {
  const fast = execFile === exec ? await readHeadStateFromFiles(repoRoot) : null;
  let head, branch;
  if (fast) {
    ({ head, branch } = fast);
    if (!head) return { added: 0, head: null };
  } else {
    head = await revision(execFile, repoRoot, 'HEAD');
    if (!head) return { added: 0, head };
    branch = (await git(execFile, repoRoot, ['symbolic-ref', '--short', '--quiet', 'HEAD'])
      .catch(error => { if (error.code === 1) return ''; throw error; })).trim() || null;
  }
  const allRoots = () => roots ? new Set([repoRoot, ...roots]) : new Set([repoRoot]);
  const key = gitHeadKey(repoRoot, branch);
  const last = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  if (last === head) {
    const select = db.prepare('SELECT value FROM meta WHERE key = ?');
    const missing = [...allRoots()].filter(root => select.get(gitHeadKey(root, branch))?.value !== head);
    if (missing.length) waitForMemoryWrite(db, () => writeHeadKeys(db, missing, branch, head));
    onSynced?.();
    return { added: 0, head };
  }
  const previous = SHA.test(last) && await revision(execFile, repoRoot, last);
  const shas = (await git(execFile, repoRoot, ['rev-list', '--topo-order', '--reverse', head, ...(previous ? ['^' + previous] : []), '--']))
    .split('\n').filter(Boolean);
  if (!shas.length) waitForMemoryWrite(db, () => writeHeadKeys(db, allRoots(), branch, head));
  let added = 0, cursor = previous, size = COMMIT_BATCH;
  for (let at = 0; at < shas.length && !stopped();) {
    const batch = shas.slice(at, at + size);
    let changes;
    try { changes = commitsOf(await git(execFile, repoRoot, [...LOG_ARGS, ...batch, '--']), branch); }
    catch (error) {
      if (batch.length === 1 || !overLimit(error)) throw error;
      size = Math.ceil(batch.length / 4);
      continue;
    }
    const reverts = await provenReverts(execFile, repoRoot, changes);
    const last = batch.at(-1);
    // Every ancestor of a batch's last commit is stored by then. A side branch's commit does not take the place of a later one.
    if (last === head || !cursor || await isAncestor(execFile, repoRoot, cursor, last)) cursor = last;
    const result = waitForMemoryWrite(db, () => storeCommits(db, writer, changes, reverts, allRoots(), branch, cursor));
    added += result.added;
    if (result.added) onStored?.();
    if (!result.stored) break;
    at += batch.length;
    size = Math.min(COMMIT_BATCH, size * 2);
  }
  onSynced?.();
  return { added, head };
}

function storeCommits(db, writer, changes, reverts, roots, branch, cursor) {
  const existing = db.prepare('SELECT id FROM changes WHERE commit_sha = ?');
  let added = 0;
  for (const change of changes) {
    if (existing.get(change.commit_sha)) continue;
    const result = writer.recordChange({ ...change, id: 'commit:' + change.commit_sha });
    if (result?.change_id) added++;
  }
  // The link and what it does to team memory are one write: the entries tied only to reverted commits are invalidated with it.
  for (const { sha, target } of reverts) {
    const reverted = existing.get(target);
    if (reverted && existing.get(sha)) {
      writer.linkCommit({ commit_sha: sha, change_ids: [reverted.id], link_kind: 'reverts', confidence: 'proven', evidence: 'git diff-tree: exact inverse of ' + target });
    }
  }
  // A deferred write can be retried from Git while the cursor still names the old head.
  const stored = changes.every(change => existing.get(change.commit_sha));
  if (stored) writeHeadKeys(db, roots, branch, cursor);
  return { added, stored };
}

function checkStatus(run) {
  if (run.status !== 'completed') return 'running';
  if (run.conclusion === 'success') return 'pass';
  if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(run.conclusion)) return 'fail';
  return ['neutral', 'skipped', 'cancelled'].includes(run.conclusion) ? 'skipped' : 'error';
}

async function failedJobs(working, run) {
  try {
    const result = JSON.parse(await working(['run', 'view', String(run.databaseId), '--json', 'headSha,jobs']));
    if (result.headSha !== run.headSha || !Array.isArray(result.jobs)) return [];
    return result.jobs.filter(job => checkStatus(job) === 'fail' && typeof job.name === 'string').map(job => job.name);
  } catch { return []; }
}

function linkedTasks(db, sha) {
  return db.prepare(`
    SELECT DISTINCT t.id, t.status, t.realized_state FROM tasks t
    JOIN changes c ON c.commit_sha = ?
    LEFT JOIN change_tasks ct ON ct.change_id = c.id
    LEFT JOIN change_links l ON l.commit_change_id = c.id AND l.link_kind = 'commits' AND l.confidence = 'proven'
    LEFT JOIN changes edited ON edited.id = l.target_change_id
    LEFT JOIN runs r ON r.id = COALESCE(edited.run_id, c.run_id)
    WHERE t.id IN (c.task_id, ct.task_id, edited.task_id, r.task_id)`).all(sha);
}

function updateTaskFromCi(db, writer, sha, rows, completeList) {
  const currentIds = new Set(latestCiChecks(db, sha).map(row => row.id));
  const current = rows.filter(row => currentIds.has(row.id));
  const failed = current.find(row => row.status === 'fail'), passed = completeList && current.length && current.every(row => row.status === 'pass');
  if (!failed && !passed) return;
  let deferred = false;
  for (const task of linkedTasks(db, sha)) {
    const status = failed ? 'changes_requested' : 'verified';
    const realized = failed ? 'regressed' : 'verified_ci';
    if (task.status === 'cancelled' || (!failed && task.status === 'accepted') || task.status === status && task.realized_state === realized) continue;
    try {
      const result = writer.transitionTask({ kind: 'ci' }, { task_id: task.id, status, realized_state: realized, evidence_kind: 'ci_github',
        evidence_ref: (failed ?? current[0]).id });
      deferred ||= result?.available === false;
    } catch (error) {
      if (error.code !== 'memory.unverified_task') throw error;
      deferred = true;
    }
  }
  return deferred;
}

// A full response or a discarded run leaves the commit's completion unconfirmed.
function runSummary(commit, statuses, runs, received) {
  const count = status => statuses.filter(value => value === status).length;
  const incomplete = received > MAX_WATCH_RUNS || statuses.length !== received;
  return { commit, total: statuses.length, running: count('running'), passed: count('pass'), failed: count('fail'), skipped: count('skipped'),
    runs, ...(incomplete && { incomplete: true }) };
}

// details adds the run summary and HEAD supersession state for the CI watch; callers without it keep the plain write result.
async function syncGitHubCi(db, repoRoot, { sha, limit = 10, details = false, execFile = exec, writer = createMemoryWriter(db) } = {}) {
  if (sha !== undefined && (typeof sha !== 'string' || !SHA.test(sha))) return { available: false, checksAdded: 0, reason: 'invalid_commit' };
  const commit = await revision(execFile, repoRoot, sha || 'HEAD').catch(() => null);
  if (!commit) return { available: false, checksAdded: 0, reason: 'commit_unavailable' };
  const head = details ? (sha ? await revision(execFile, repoRoot, 'HEAD').catch(() => null) : commit) : undefined;
  const superseded = details ? Boolean(head && head !== commit && await isAncestor(execFile, repoRoot, commit, head)) : undefined;
  const detailState = details ? { head, superseded } : {};
  const count = Number.isSafeInteger(limit) ? Math.min(30, Math.max(1, limit)) : 10;
  const listLimit = (details ? MAX_WATCH_RUNS : count) + 1;
  const gh = args => command(execFile, repoRoot, 'gh', args);
  let runs;
  try { runs = JSON.parse(await gh(['run', 'list', '--commit', commit, '--limit', String(listLimit), '--json', ciFields])); }
  catch (error) {
    const reason = error.code === 'ENOENT' ? 'gh_unavailable' : 'github_ci_unavailable';
    return { available: false, checksAdded: 0, reason, ...(details && { commit, ...detailState }) };
  }
  if (!Array.isArray(runs)) return { available: false, checksAdded: 0, reason: 'invalid_ci_results', ...(details && { commit, ...detailState }) };
  const rows = [], observed = [], statuses = [];
  for (const [index, run] of runs.entries()) {
    if (run?.headSha !== commit || !Number.isSafeInteger(run.databaseId) || run.databaseId <= 0) continue;
    const status = checkStatus(run);
    if (details) statuses.push(status);
    // Only the displayed runs need job details and memory writes.
    if (index >= count) continue;
    const at = dateOf(run.updatedAt);
    const workflow = typeof run.workflowName === 'string' && run.workflowName ? run.workflowName : 'GitHub Actions';
    const url = typeof run.url === 'string' && /^https:\/\//.test(run.url) ? run.url : null;
    const jobs = status === 'fail' ? await failedJobs(gh, run) : [];
    observed.push({ id: String(run.databaseId), workflow, status, conclusion: typeof run.conclusion === 'string' && run.conclusion || null, url,
      failedJobs: jobs });
    if (status === 'running') continue;
    rows.push({ id: `github:${commit}:${run.databaseId}:${status}:${at ?? 0}`, commit_sha: commit, source: 'ci_github',
      command: workflow, status, ci_run_id: String(run.databaseId), ci_url: url, started_at: dateOf(run.startedAt), finished_at: at,
      summary: [run.conclusion, ...jobs].filter(Boolean).join('\n') });
  }
  const summary = details ? { ...runSummary(commit, statuses, observed, runs.length), ...detailState } : {};
  return waitForMemoryWrite(db, () => {
    const checksAdded = rows.length ? writer.recordChecks(rows) : 0;
    if (typeof checksAdded !== 'number') return { available: false, checksAdded: 0, reason: checksAdded?.reason || 'memory_write_failed', ...summary };
    const deferred = rows.length && updateTaskFromCi(db, writer, commit, rows, runs.length === rows.length);
    return { available: true, checksAdded, ...(deferred && { reason: 'ci_task_update_deferred' }), ...summary };
  });
}

module.exports = { syncNewCommits, syncGitHubCi, readHeadStateFromFiles, gitHeadKey };
