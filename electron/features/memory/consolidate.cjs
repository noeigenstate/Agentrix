const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const {
  FULL_COMMIT_ID, currentRepoHead, ensureConsolidationSchema, gitExecOptions, hasConsolidation, hasExtractions,
  insertRow, isBusy, isCommitAncestor, isUnavailable, posixPath, prefixBytes, projectPath, resolveGitDir,
  rowStatement, runInTx, validBugTitle,
} = require('./db.cjs');
const { latestCiChecks } = require('./write.cjs');
const { DREAM_STATE_PREFIX, reapplyDreamDecisions } = require('./dream.cjs');
const {
  COMMITMENT_TTL_MS, extractOwnerBatch, extractRoleBatch, loadRetractedKeys, wipeExtractionTablesInTx,
} = require('./extract.cjs');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PERIOD_AGE_MS = 7 * DAY;
const SETTLED_TASK_AGE_MS = 7 * DAY;
const RULE_WINDOW_MS = 14 * DAY;
const RULE_THRESHOLD = 3;
const DEFAULT_MAX_ROWS = 200;
const DEFAULT_MAX_MS = 150;
const DEFAULT_BUSY_TIMEOUT_MS = 50;
const MAX_REBUILD_SLICES = 500;
const MAX_COCHANGE_FILES = 30;
const MAX_CACHE_HEADS = 16;

const CONVERSATION_KINDS = ['owner_ask', 'orchestrator_reply', 'owner_intervention', 'session_input', 'legacy_round', 'decision'];
const OWNER_REPLY_KINDS = ['owner_ask', 'owner_intervention', 'owner_acceptance', 'decision'];
const SETTLED_STATUSES = new Set(['handed_back', 'verified', 'accepted', 'cancelled']);
const TERMINAL_TASK_STATUSES = new Set(['verified', 'accepted', 'failed', 'cancelled']);
const BROAD_SEGMENTS = new Set(['*', '**', '.', 'src', 'electron', 'tests', 'scripts', 'docs', 'resources', 'package.json', 'package-lock.json', 'AGENTS.md']);

const repoFilesCache = new Map();

function json(value, fallback = null) {
  if (typeof value !== 'string') return value ?? fallback;
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
}

function clip(value, max = 200) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const prefix = prefixBytes(flat, max);
  return prefix === flat ? flat : prefixBytes(prefix, max - 3) + '…';
}

const shortHash = value => createHash('sha1').update(String(value)).digest('hex').slice(0, 16);
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
const utcStamp = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const placeholders = values => values.map(() => '?').join(',');

// Matches write.cjs protectionCommandKey() so check grouping and bug protection stay aligned.
function normalizeCommandKey(command) {
  const words = String(command ?? '').trim().match(/(?:\\[\s'"\\]|"(?:\\.|[^"\\])*"|'[^']*'|[^\s])+/gu) ?? [];
  return words.map((word, index) => {
    if (/^(--test-(name|skip)-pattern|--grep|-g)$/.test(words[index - 1])) return word;
    const relative = word.replace(/^(['"]?)\.[\\/](?=[^/"'\s])/, '$1');
    if (!/^['"]/.test(relative) && /\\[\s'"\\]/.test(relative)) return relative;
    const file = /^(['"]?)(?:[a-z]:[\\/])?(?:[\p{L}\p{N}._@ -]+[\\/])+[\p{L}\p{N}._@ -]+\.[\p{L}\p{N}]+\1$/iu;
    return file.test(relative) ? relative.replaceAll('\\', '/') : relative;
  }).join(' ');
}

function tokenizeTitle(text) {
  const cleaned = String(text ?? '').toLowerCase()
    .replace(/^[（(](?:接着做|重新开始|放开范围[^）)]*|继续做|补派)[）)]\s*/, '');
  const tokens = new Set();
  for (const word of cleaned.match(/[a-z0-9_.-]{2,}/g) || []) tokens.add(word);
  const cjk = cleaned.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk.slice(i, i + 2));
  return tokens;
}

function jaccardSimilarity(left, right) {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / (left.size + right.size - shared);
}

function extractMentionedPaths(text) {
  if (!text) return [];
  const stripped = String(text).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  const pattern = /(?:^|[\s(`'"[,;:])((?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z][a-zA-Z0-9]{0,7})(?=$|[\s)`'"\],;:#?])/g;
  const found = new Set();
  for (const match of stripped.matchAll(pattern)) {
    const normalized = projectPath(match[1]);
    if (normalized && !normalized.includes('*')) found.add(normalized);
  }
  return [...found].sort();
}

function cleanScopePath(raw) {
  const normalized = posixPath(raw)?.replace(/\/+$/, '');
  if (!normalized) return null;
  if (normalized.endsWith('/**')) return projectPath(normalized.slice(0, -3));
  if (normalized.includes('*')) return null;
  return projectPath(normalized);
}

function moduleDirOf(filePath) {
  const clean = projectPath(filePath);
  if (!clean) return null;
  const dir = path.posix.dirname(clean);
  return dir && dir !== '.' ? dir : null;
}

function isBroadPath(filePath) {
  const clean = cleanScopePath(filePath);
  if (!clean || BROAD_SEGMENTS.has(clean)) return true;
  return !clean.includes('/');
}

// Shared predicates aligned with query.cjs (handoffOpenBugs, handoffFailedChecks, taskBoard).
function isStaleWaitingTask(task, hasActiveRun) {
  return Boolean(task && task.status === 'waiting' && !hasActiveRun);
}

function isPlaceholderBug(bug) {
  if (!bug || typeof bug !== 'object') return true;
  if (!validBugTitle(bug.title)) return true;
  return typeof bug.description !== 'string' || !bug.description.trim();
}

function isSupersededFailedCheck(check, context = {}) {
  if (!check || (check.status !== 'fail' && check.status !== 'error')) return null;
  if (context.laterPass) {
    return {
      reason: 'later_pass', evidenceType: 'check', evidenceId: context.laterPass.id, repoHead: context.repoHead ?? null,
      detail: { reason: 'later_pass', command: check.command, passing_check_id: context.laterPass.id },
    };
  }
  if (context.ciRerun) {
    return {
      reason: 'ci_rerun', evidenceType: 'check', evidenceId: context.ciRerun.id, repoHead: context.repoHead ?? null,
      detail: { reason: 'ci_rerun', command: check.command, commit_sha: check.commit_sha, replacing_check_id: context.ciRerun.id },
    };
  }
  const sha = check.commit_sha, target = context.activeCommit;
  if (sha && FULL_COMMIT_ID.test(sha) && target && sha !== target
    && (context.isAncestor?.(sha, target) || (check.source === 'ci_github' && context.ciCommitSuperseded))) {
    return {
      reason: 'commit_superseded', evidenceType: context.commitChangeId ? 'change' : null,
      evidenceId: context.commitChangeId ?? null, repoHead: target,
      detail: { reason: 'commit_superseded', command: check.command, commit_sha: sha, superseded_by_commit: target },
    };
  }
  return null;
}

function hasPendingDecision(run) {
  if (!run) return false;
  const decisions = json(run.needs_decision_json, null);
  const approvals = json(run.needs_approval_json, []);
  const hasDec = Array.isArray(decisions) ? decisions.length > 0 : Boolean(decisions && Object.keys(decisions).length);
  const hasApp = Array.isArray(approvals) && approvals.length > 0;
  return hasDec || hasApp;
}

function buildRepoIndex(fileList) {
  const files = new Set(), dirs = new Set();
  for (const raw of fileList || []) {
    const clean = projectPath(raw);
    if (!clean) continue;
    files.add(clean);
    let dir = path.posix.dirname(clean);
    while (dir && dir !== '.') {
      if (dirs.has(dir)) break;
      dirs.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  return { files, dirs };
}

function loadRepoIndex(db, repoHead, options) {
  if (options.repoFiles) return buildRepoIndex(options.repoFiles);
  if (options.skipGit || !repoHead) return null;
  const gitDir = resolveGitDir(db);
  if (!gitDir) return null;
  const cacheKey = gitDir + ':' + repoHead;
  if (repoFilesCache.has(cacheKey)) return repoFilesCache.get(cacheKey);
  try {
    const out = execFileSync('git', ['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', repoHead], {
      ...gitExecOptions(), maxBuffer: 32 * 1024 * 1024,
    });
    const index = buildRepoIndex(out.split(/\r?\n/).filter(Boolean));
    if (repoFilesCache.size >= MAX_CACHE_HEADS) repoFilesCache.delete(repoFilesCache.keys().next().value);
    repoFilesCache.set(cacheKey, index);
    return index;
  } catch { return null; }
}

function clearRepoFilesCache() {
  repoFilesCache.clear();
}

function findRenameTarget(db, missingPath, repoIndex) {
  let current = missingPath, changeId = null;
  const stmt = rowStatement(db, 'SELECT file_path, change_id FROM change_files WHERE old_path=? ORDER BY rowid DESC LIMIT 1');
  for (let hop = 0; hop < 5; hop++) {
    const row = stmt.get(current);
    if (!row || row.file_path === current) break;
    current = row.file_path;
    changeId = row.change_id;
    if (repoIndex.files.has(current) || repoIndex.dirs.has(current)) return { to: current, changeId };
  }
  return current !== missingPath ? { to: current, changeId } : null;
}

function getState(db, key, fallback = null) {
  const row = rowStatement(db, 'SELECT value FROM consolidation_state WHERE key=?').get(key);
  if (!row) return fallback;
  return json(row.value, row.value);
}

function setState(db, key, value, now) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  rowStatement(db, `INSERT INTO consolidation_state(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(key, raw, now);
}

function getConsolidationState(db) {
  if (isUnavailable(db) || !hasConsolidation(db)) return {};
  const rows = db.prepare('SELECT key, value, updated_at FROM consolidation_state ORDER BY key').all();
  return Object.fromEntries(rows.map(row => [row.key, { value: json(row.value, row.value), updated_at: row.updated_at }]));
}

function upsertAnnotation(db, row) {
  const detail = JSON.stringify(row.detail ?? {});
  const existing = rowStatement(db, `SELECT status, detail_json, evidence_type, evidence_id, repo_head FROM memory_annotations
    WHERE entity_type=? AND entity_id=? AND annotation_kind=?`).get(row.entity_type, row.entity_id, row.annotation_kind);
  const nextStatus = row.status ?? 'active';
  if (existing && existing.status === nextStatus && existing.detail_json === detail
    && (existing.evidence_type ?? null) === (row.evidence_type ?? null)
    && (existing.evidence_id ?? null) === (row.evidence_id ?? null)
    && (existing.repo_head ?? null) === (row.repo_head ?? null)) return false;
  rowStatement(db, `INSERT INTO memory_annotations
    (entity_type,entity_id,annotation_kind,status,detail_json,evidence_type,evidence_id,repo_head,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(entity_type,entity_id,annotation_kind) DO UPDATE SET
      status=excluded.status, detail_json=excluded.detail_json, evidence_type=excluded.evidence_type,
      evidence_id=excluded.evidence_id, repo_head=excluded.repo_head, updated_at=excluded.updated_at`)
    .run(row.entity_type, row.entity_id, row.annotation_kind, nextStatus, detail,
      row.evidence_type ?? null, row.evidence_id ?? null, row.repo_head ?? null, row.updated_at);
  return true;
}

function clearAnnotation(db, entityType, entityId, kind, now, repoHead = null) {
  const existing = rowStatement(db, `SELECT status FROM memory_annotations
    WHERE entity_type=? AND entity_id=? AND annotation_kind=?`).get(entityType, entityId, kind);
  if (!existing || existing.status === 'cleared') return false;
  rowStatement(db, `UPDATE memory_annotations SET status='cleared', repo_head=coalesce(?,repo_head), updated_at=?
    WHERE entity_type=? AND entity_id=? AND annotation_kind=?`).run(repoHead, now, entityType, entityId, kind);
  return true;
}

function dedupeSources(sources) {
  const seen = new Set(), result = [];
  for (const src of sources || []) {
    if (!src?.source_type || !src?.source_id || !src?.role) continue;
    const key = src.source_type + '\0' + src.source_id + '\0' + src.role;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ source_type: src.source_type, source_id: src.source_id, role: src.role, source_at: src.source_at ?? null });
  }
  result.sort((a, b) => (a.source_type < b.source_type ? -1 : a.source_type > b.source_type ? 1
    : a.source_id < b.source_id ? -1 : a.source_id > b.source_id ? 1 : a.role.localeCompare(b.role)));
  return result;
}

function upsertDigest(db, digest, sources, { preserveOwnerStatus = false } = {}) {
  const uniqueSources = dedupeSources(sources);
  if (!uniqueSources.length) return false;
  const existing = rowStatement(db, 'SELECT status, title, body, paths_json, meta_json, model_id, created_at FROM memory_digests WHERE id=?')
    .get(digest.id);
  const keepOwner = preserveOwnerStatus && existing && (existing.status === 'dismissed' || existing.status === 'promoted');
  // Only the memory model sets model_id. Its merge or drop holds until new evidence changes the digest's text.
  const keepModel = existing?.model_id != null && (existing.status === 'superseded' || existing.status === 'stale')
    && existing.title === digest.title && existing.body === digest.body;
  const status = keepOwner || keepModel ? existing.status : (digest.status ?? 'active');
  const pathsJson = JSON.stringify(digest.paths ?? []);
  const metaJson = JSON.stringify(digest.meta ?? {});
  const createdAt = existing?.created_at ?? digest.created_at ?? digest.updated_at;
  rowStatement(db, `INSERT INTO memory_digests
    (id,kind,tier,scope_key,status,title,body,paths_json,meta_json,confidence,source_watermark,superseded_by,promoted_rule_id,model_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      scope_key=excluded.scope_key, status=excluded.status, title=excluded.title, body=excluded.body,
      paths_json=excluded.paths_json, meta_json=excluded.meta_json, confidence=excluded.confidence,
      source_watermark=excluded.source_watermark, updated_at=excluded.updated_at`)
    .run(digest.id, digest.kind, digest.tier ?? 1, digest.scope_key, status, digest.title, digest.body, pathsJson, metaJson,
      digest.confidence ?? 1, digest.source_watermark ?? null, null, null, null, createdAt, digest.updated_at);
  rowStatement(db, 'DELETE FROM memory_digest_sources WHERE digest_id=?').run(digest.id);
  const insertSource = rowStatement(db, `INSERT OR IGNORE INTO memory_digest_sources(digest_id,source_type,source_id,role,source_at)
    VALUES(?,?,?,?,?)`);
  for (const src of uniqueSources) insertSource.run(digest.id, src.source_type, src.source_id, src.role, src.source_at);
  return true;
}

function pruneObsoleteDigests(db, kind, activeIds, { keepOwnerDecisions = false } = {}) {
  const rows = db.prepare('SELECT id, status FROM memory_digests WHERE kind=? AND tier=1').all(kind);
  const del = rowStatement(db, 'DELETE FROM memory_digests WHERE id=?');
  for (const row of rows) {
    if (activeIds.has(row.id)) continue;
    if (keepOwnerDecisions && (row.status === 'dismissed' || row.status === 'promoted')) continue;
    del.run(row.id);
  }
}

function withShortBusyTimeout(db, timeoutMs, fn) {
  const prev = db.prepare('PRAGMA busy_timeout').get()?.timeout ?? 0;
  db.exec('PRAGMA busy_timeout = ' + Math.max(0, Math.trunc(timeoutMs)));
  try { return fn(); }
  finally {
    try { db.exec('PRAGMA busy_timeout = ' + Math.max(0, Math.trunc(prev))); } catch {}
  }
}

function makeBudget(options) {
  const maxRows = Number.isSafeInteger(options.maxRows) && options.maxRows > 0 ? options.maxRows : DEFAULT_MAX_ROWS;
  const maxMs = Number.isFinite(options.maxMs) && options.maxMs > 0 ? options.maxMs : DEFAULT_MAX_MS;
  const started = performance.now();
  return {
    maxRows, maxMs, started, processed: 0, digestsWritten: 0, annotationsWritten: 0, hitLimit: false, stage: 'init',
    remainingRows() { return Math.max(0, this.maxRows - this.processed); },
    expired() {
      if (this.processed >= this.maxRows) { this.hitLimit = true; return true; }
      if (performance.now() - this.started >= this.maxMs) { this.hitLimit = true; return true; }
      if (options.shouldYield?.()) { this.hitLimit = true; return true; }
      return false;
    },
  };
}

function createCheckEvaluationContext(db, options = {}) {
  const skipGit = Boolean(options.skipGit);
  let headLoaded = options.repoHead !== undefined;
  let repoHead = options.repoHead;
  const ancestorCache = new Map();
  const ciLatestCache = new Map();
  let activeCiSha;
  return {
    skipGit,
    get repoHead() {
      if (!headLoaded) { headLoaded = true; repoHead = skipGit ? null : currentRepoHead(db); }
      return repoHead;
    },
    isAncestor(ancestor, descendant) {
      if (skipGit || !ancestor || !descendant || ancestor === descendant) return false;
      const key = ancestor + ':' + descendant;
      if (!ancestorCache.has(key)) ancestorCache.set(key, isCommitAncestor(db, ancestor, descendant));
      return ancestorCache.get(key);
    },
    latestCiFor(commit) {
      if (!commit) return [];
      if (!ciLatestCache.has(commit)) ciLatestCache.set(commit, latestCiChecks(db, commit));
      return ciLatestCache.get(commit);
    },
    activeCiCommit() {
      if (activeCiSha !== undefined) return activeCiSha;
      const latest = db.prepare(`SELECT commit_sha FROM checks WHERE source='ci_github' AND commit_sha IS NOT NULL AND commit_sha<>''
        ORDER BY coalesce(finished_at,started_at,recorded_at) DESC,recorded_at DESC,rowid DESC LIMIT 1`).get()?.commit_sha ?? null;
      const head = this.repoHead;
      if (!head) { activeCiSha = latest; return activeCiSha; }
      if (!latest || head === latest) { activeCiSha = head; return activeCiSha; }
      const headHasCi = db.prepare("SELECT 1 FROM checks WHERE source='ci_github' AND commit_sha=? LIMIT 1").get(head);
      activeCiSha = headHasCi || this.isAncestor(latest, head) ? head : latest;
      return activeCiSha;
    },
  };
}

function createRunContext(db, options) {
  const now = Number.isFinite(options.now) ? Math.trunc(options.now) : Date.now();
  const checkCtx = createCheckEvaluationContext(db, options);
  const repoHead = checkCtx.repoHead;
  let repoIndexLoaded = false, repoIndex = null;
  return {
    now, skipGit: checkCtx.skipGit, repoHead, options, budget: makeBudget(options),
    getRepoIndex() {
      if (!repoIndexLoaded) { repoIndexLoaded = true; repoIndex = loadRepoIndex(db, repoHead, options); }
      return repoIndex;
    },
    isAncestor: (a, b) => checkCtx.isAncestor(a, b),
    latestCiFor: commit => checkCtx.latestCiFor(commit),
    activeCiCommit: () => checkCtx.activeCiCommit(),
  };
}

// --- Phase A: Annotations (stale_path, superseded, stale_waiting, settled_task, placeholder_bug, resolved_decision) ---

function evaluateStalePaths(db, entityType, entityId, rawPaths, ctx) {
  const repoIndex = ctx.getRepoIndex();
  if (!repoIndex) return false;
  const missing = [], renamed = {};
  let evidenceChangeId = null;
  for (const raw of rawPaths) {
    const clean = cleanScopePath(raw);
    if (!clean) continue;
    if (repoIndex.files.has(clean) || repoIndex.dirs.has(clean)) continue;
    missing.push(clean);
    const move = findRenameTarget(db, clean, repoIndex);
    if (move) {
      renamed[clean] = move.to;
      if (!evidenceChangeId && move.changeId) evidenceChangeId = move.changeId;
    }
  }
  const uniqueMissing = [...new Set(missing)].sort();
  if (!uniqueMissing.length) return clearAnnotation(db, entityType, entityId, 'stale_path', ctx.now, ctx.repoHead);
  const detail = { missing_paths: uniqueMissing, ...(Object.keys(renamed).length ? { renamed } : {}) };
  return upsertAnnotation(db, {
    entity_type: entityType, entity_id: entityId, annotation_kind: 'stale_path', status: 'active',
    detail, evidence_type: evidenceChangeId ? 'change' : null, evidence_id: evidenceChangeId,
    repo_head: ctx.repoHead, updated_at: ctx.now,
  });
}

function findLaterPassForCheck(db, check) {
  const key = normalizeCommandKey(check.command);
  const rows = rowStatement(db, `SELECT id, command, source, commit_sha, recorded_at, rowid FROM checks
    WHERE status='pass' AND (recorded_at>? OR (recorded_at=? AND rowid>?))
    ORDER BY recorded_at ASC, rowid ASC`).all(check.recorded_at, check.recorded_at, check.rowid);
  for (const later of rows) {
    if (later.command !== check.command && normalizeCommandKey(later.command) !== key) continue;
    if (check.source === 'ci_github' && later.source === 'ci_github' && check.commit_sha && later.commit_sha
      && check.commit_sha !== later.commit_sha) continue;
    return later;
  }
  return null;
}

function supersededCheckVerdict(db, check, ctx) {
  if (!check || (check.status !== 'fail' && check.status !== 'error')) return null;
  const laterPass = findLaterPassForCheck(db, check);
  let ciRerun = null;
  if (!laterPass && check.source === 'ci_github' && check.commit_sha && check.ci_run_id) {
    const latest = ctx.latestCiFor(check.commit_sha);
    const same = latest.find(item => item.id !== check.id && (item.command === check.command
      || (check.ci_job_name && item.ci_job_name === check.ci_job_name)));
    if (same) ciRerun = same;
  }
  const activeCommit = check.source === 'ci_github' ? (ctx.activeCiCommit() ?? ctx.repoHead) : ctx.repoHead;
  const commitChangeId = activeCommit
    ? rowStatement(db, 'SELECT id FROM changes WHERE commit_sha=? ORDER BY recorded_at DESC LIMIT 1').get(activeCommit)?.id ?? null
    : null;
  const ciCommitSuperseded = check.source === 'ci_github' && Boolean(activeCommit && check.commit_sha && check.commit_sha !== activeCommit);
  return isSupersededFailedCheck(check, {
    laterPass, ciRerun, activeCommit, commitChangeId, ciCommitSuperseded, repoHead: ctx.repoHead,
    isAncestor: (a, b) => ctx.isAncestor(a, b),
  });
}

function evaluateFailedCheck(db, check, ctx) {
  const verdict = supersededCheckVerdict(db, check, ctx);
  if (!verdict) return clearAnnotation(db, 'check', check.id, 'superseded', ctx.now, ctx.repoHead);
  return upsertAnnotation(db, {
    entity_type: 'check', entity_id: check.id, annotation_kind: 'superseded', status: 'active',
    detail: verdict.detail, evidence_type: verdict.evidenceType, evidence_id: verdict.evidenceId,
    repo_head: verdict.repoHead ?? ctx.repoHead, updated_at: ctx.now,
  });
}

function supersedeEarlierFailuresOnPass(db, passCheck, ctx) {
  const key = normalizeCommandKey(passCheck.command);
  const earlier = rowStatement(db, `SELECT rowid, id, command, source, commit_sha, status, recorded_at FROM checks
    WHERE status IN ('fail','error') AND (recorded_at<? OR (recorded_at=? AND rowid<?))
    ORDER BY recorded_at DESC, rowid DESC LIMIT 200`).all(passCheck.recorded_at, passCheck.recorded_at, passCheck.rowid);
  let count = 0;
  for (const fail of earlier) {
    if (fail.command !== passCheck.command && normalizeCommandKey(fail.command) !== key) continue;
    if (fail.source === 'ci_github' && passCheck.source === 'ci_github' && fail.commit_sha && passCheck.commit_sha
      && fail.commit_sha !== passCheck.commit_sha) continue;
    const changed = upsertAnnotation(db, {
      entity_type: 'check', entity_id: fail.id, annotation_kind: 'superseded', status: 'active',
      detail: { reason: 'later_pass', command: fail.command, passing_check_id: passCheck.id },
      evidence_type: 'check', evidence_id: passCheck.id, repo_head: ctx.repoHead, updated_at: ctx.now,
    });
    if (changed) count++;
  }
  return count;
}

function runAnnotateChecks(db, ctx) {
  ctx.budget.stage = 'annotate_checks';
  let cursor = Number(getState(db, 'tier1.cursor.checks', 0)) || 0;
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return;
  const rows = db.prepare(`SELECT rowid, id, command, source, status, commit_sha, ci_run_id, ci_job_name, recorded_at
    FROM checks WHERE rowid>? ORDER BY rowid ASC LIMIT ?`).all(cursor, limit);
  if (!rows.length) return;
  runInTx(db, () => {
    for (const row of rows) {
      if (row.status === 'pass') ctx.budget.annotationsWritten += supersedeEarlierFailuresOnPass(db, row, ctx);
      else if (evaluateFailedCheck(db, row, ctx)) ctx.budget.annotationsWritten++;
      cursor = row.rowid;
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
    setState(db, 'tier1.cursor.checks', cursor, ctx.now);
  });
}

function runAnnotateBugs(db, ctx) {
  ctx.budget.stage = 'annotate_bugs';
  let cursor = getState(db, 'tier1.cursor.bugs', { at: -1, id: '' });
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return;
  const rows = db.prepare(`SELECT id, title, description, status, introduced_by_task_id, fixed_by_task_id, updated_at FROM bugs
    WHERE updated_at>? OR (updated_at=? AND id>?) ORDER BY updated_at ASC, id ASC LIMIT ?`)
    .all(cursor.at, cursor.at, cursor.id, limit);
  if (!rows.length) return;
  const bugFiles = rowStatement(db, 'SELECT file_path FROM bug_files WHERE bug_id=?');
  runInTx(db, () => {
    for (const bug of rows) {
      if (isPlaceholderBug(bug)) {
        if (upsertAnnotation(db, {
          entity_type: 'bug', entity_id: bug.id, annotation_kind: 'placeholder_bug', status: 'active',
          detail: { title: bug.title, blank_description: !String(bug.description ?? '').trim() },
          evidence_type: 'bug', evidence_id: bug.id, repo_head: ctx.repoHead, updated_at: ctx.now,
        })) ctx.budget.annotationsWritten++;
      } else if (clearAnnotation(db, 'bug', bug.id, 'placeholder_bug', ctx.now, ctx.repoHead)) {
        ctx.budget.annotationsWritten++;
      }
      const paths = [...bugFiles.all(bug.id).map(r => r.file_path), ...extractMentionedPaths(bug.description)];
      if (evaluateStalePaths(db, 'bug', bug.id, paths, ctx)) ctx.budget.annotationsWritten++;
      if (bug.status === 'open' || bug.status === 'investigating') {
        for (const tid of [bug.introduced_by_task_id, bug.fixed_by_task_id]) {
          if (tid && clearAnnotation(db, 'task', tid, 'settled_task', ctx.now, ctx.repoHead)) ctx.budget.annotationsWritten++;
        }
      }
      cursor = { at: bug.updated_at, id: bug.id };
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
    setState(db, 'tier1.cursor.bugs', cursor, ctx.now);
  });
}

function evaluateTaskRow(db, task, ctx) {
  let written = 0;
  const activeRun = rowStatement(db, 'SELECT id FROM runs WHERE task_id=? AND ended_at IS NULL LIMIT 1').get(task.id);
  if (isStaleWaitingTask(task, Boolean(activeRun))) {
    const latest = rowStatement(db, 'SELECT id, end_reason FROM runs WHERE task_id=? ORDER BY ended_at DESC, rowid DESC LIMIT 1').get(task.id);
    if (upsertAnnotation(db, {
      entity_type: 'task', entity_id: task.id, annotation_kind: 'stale_waiting', status: 'active',
      detail: { task_status: task.status, latest_run_id: latest?.id ?? null, latest_end_reason: latest?.end_reason ?? null },
      evidence_type: latest ? 'run' : 'task', evidence_id: latest?.id ?? task.id, repo_head: ctx.repoHead, updated_at: ctx.now,
    })) written++;
  } else if (clearAnnotation(db, 'task', task.id, 'stale_waiting', ctx.now, ctx.repoHead)) written++;

  const openBugs = rowStatement(db, `SELECT 1 FROM bugs WHERE (introduced_by_task_id=? OR fixed_by_task_id=?)
    AND status IN ('open','investigating') LIMIT 1`).get(task.id, task.id);
  const openChild = rowStatement(db, `SELECT 1 FROM tasks WHERE parent_task_id=?
    AND status NOT IN ('handed_back','verified','accepted','failed','cancelled') LIMIT 1`).get(task.id);
  const settled = SETTLED_STATUSES.has(task.status) && !activeRun && !openBugs && !openChild
    && (ctx.now - task.updated_at >= SETTLED_TASK_AGE_MS);
  if (settled) {
    if (upsertAnnotation(db, {
      entity_type: 'task', entity_id: task.id, annotation_kind: 'settled_task', status: 'active',
      detail: { task_status: task.status, realized_state: task.realized_state, updated_at: task.updated_at },
      evidence_type: 'task', evidence_id: task.id, repo_head: ctx.repoHead, updated_at: ctx.now,
    })) written++;
  } else if (clearAnnotation(db, 'task', task.id, 'settled_task', ctx.now, ctx.repoHead)) written++;

  const paths = [...json(task.allow_globs_json, []), ...extractMentionedPaths(task.description)];
  if (evaluateStalePaths(db, 'task', task.id, paths, ctx)) written++;
  if (TERMINAL_TASK_STATUSES.has(task.status)) written += resolveTaskPendingDecisions(db, task, ctx);
  return written;
}

function resolveTaskPendingDecisions(db, task, ctx) {
  const runs = rowStatement(db, `SELECT id, task_id, needs_decision_json, needs_approval_json, started_at, ended_at
    FROM runs WHERE task_id=? AND (needs_decision_json IS NOT NULL OR needs_approval_json<>'[]')`).all(task.id);
  let written = 0;
  for (const run of runs) {
    if (!hasPendingDecision(run)) continue;
    if (upsertAnnotation(db, {
      entity_type: 'run', entity_id: run.id, annotation_kind: 'resolved_decision', status: 'active',
      detail: { reason: 'task_completed', task_id: task.id, task_status: task.status, resolved_at: task.updated_at },
      evidence_type: 'task', evidence_id: task.id, repo_head: ctx.repoHead, updated_at: ctx.now,
    })) written++;
  }
  return written;
}

function runAnnotateTasks(db, ctx) {
  ctx.budget.stage = 'annotate_tasks';
  let cursor = getState(db, 'tier1.cursor.tasks', { at: -1, id: '' });
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return;
  const rows = db.prepare(`SELECT id, title, description, status, realized_state, allow_globs_json, updated_at FROM tasks
    WHERE updated_at>? OR (updated_at=? AND id>?) ORDER BY updated_at ASC, id ASC LIMIT ?`)
    .all(cursor.at, cursor.at, cursor.id, limit);
  if (rows.length) {
    runInTx(db, () => {
      for (const task of rows) {
        ctx.budget.annotationsWritten += evaluateTaskRow(db, task, ctx);
        cursor = { at: task.updated_at, id: task.id };
        ctx.budget.processed++;
        if (ctx.budget.expired()) break;
      }
      setState(db, 'tier1.cursor.tasks', cursor, ctx.now);
    });
  }
  if (ctx.budget.expired()) return;
  const agedLimit = ctx.budget.remainingRows();
  const cutoff = ctx.now - SETTLED_TASK_AGE_MS;
  const aged = db.prepare(`SELECT t.id, t.title, t.description, t.status, t.realized_state, t.allow_globs_json, t.updated_at
    FROM tasks t WHERE t.status IN ('handed_back','verified','accepted','cancelled') AND t.updated_at<=?
      AND NOT EXISTS (SELECT 1 FROM memory_annotations a WHERE a.entity_type='task' AND a.entity_id=t.id
        AND a.annotation_kind='settled_task' AND a.status='active')
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id=t.id AND r.ended_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM bugs b WHERE (b.introduced_by_task_id=t.id OR b.fixed_by_task_id=t.id)
        AND b.status IN ('open','investigating'))
    ORDER BY t.updated_at ASC, t.id ASC LIMIT ?`).all(cutoff, agedLimit);
  if (!aged.length) return;
  runInTx(db, () => {
    for (const task of aged) {
      ctx.budget.annotationsWritten += evaluateTaskRow(db, task, ctx);
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
  });
}

function findDecisionResolution(db, run) {
  const decisionAt = run.ended_at ?? run.started_at ?? 0;
  const ownerReply = rowStatement(db, `SELECT id, occurred_at FROM timeline
    WHERE (kind IN (${placeholders(OWNER_REPLY_KINDS)}) OR speaker_kind='owner') AND occurred_at>?
    ORDER BY occurred_at ASC, seq ASC LIMIT 1`).get(...OWNER_REPLY_KINDS, decisionAt);
  if (ownerReply) return { reason: 'owner_replied', evidenceType: 'timeline', evidenceId: ownerReply.id, at: ownerReply.occurred_at };
  const newerRun = rowStatement(db, 'SELECT id, started_at FROM runs WHERE task_id=? AND id<>? AND started_at>? ORDER BY started_at ASC LIMIT 1')
    .get(run.task_id, run.id, decisionAt);
  if (newerRun) return { reason: 'task_progressed', evidenceType: 'run', evidenceId: newerRun.id, at: newerRun.started_at };
  const task = rowStatement(db, 'SELECT id, status, updated_at FROM tasks WHERE id=?').get(run.task_id);
  if (task && TERMINAL_TASK_STATUSES.has(task.status)) {
    return { reason: 'task_completed', evidenceType: 'task', evidenceId: task.id, at: task.updated_at };
  }
  const event = rowStatement(db, `SELECT id, occurred_at FROM task_events WHERE task_id=? AND occurred_at>?
    AND (run_id IS NULL OR run_id<>?)
    AND evidence_kind IN ('owner_action','owner_grade','start_role','review_pass','check_pass')
    ORDER BY occurred_at ASC, seq ASC LIMIT 1`).get(run.task_id, decisionAt, run.id);
  if (event) return { reason: 'task_progressed', evidenceType: 'task', evidenceId: run.task_id, at: event.occurred_at };
  return null;
}

function evaluateRunDecision(db, run, ctx) {
  if (!hasPendingDecision(run)) return clearAnnotation(db, 'run', run.id, 'resolved_decision', ctx.now, ctx.repoHead);
  const resolved = findDecisionResolution(db, run);
  if (!resolved) return clearAnnotation(db, 'run', run.id, 'resolved_decision', ctx.now, ctx.repoHead);
  return upsertAnnotation(db, {
    entity_type: 'run', entity_id: run.id, annotation_kind: 'resolved_decision', status: 'active',
    detail: { reason: resolved.reason, task_id: run.task_id, resolved_at: resolved.at },
    evidence_type: resolved.evidenceType, evidence_id: resolved.evidenceId, repo_head: ctx.repoHead, updated_at: ctx.now,
  });
}

function runAnnotateRuns(db, ctx) {
  ctx.budget.stage = 'annotate_runs';
  let cursor = getState(db, 'tier1.cursor.runs', { at: -1, id: '' });
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return;
  const rows = db.prepare(`SELECT id, task_id, needs_decision_json, needs_approval_json, started_at, ended_at,
      coalesce(ended_at, confirmed_at, started_at, 0) AS run_at FROM runs
    WHERE coalesce(ended_at, confirmed_at, started_at, 0)>?
      OR (coalesce(ended_at, confirmed_at, started_at, 0)=? AND id>?)
    ORDER BY run_at ASC, id ASC LIMIT ?`).all(cursor.at, cursor.at, cursor.id, limit);
  if (!rows.length) return;
  runInTx(db, () => {
    for (const run of rows) {
      if (evaluateRunDecision(db, run, ctx)) ctx.budget.annotationsWritten++;
      const earlier = rowStatement(db, `SELECT id, task_id, needs_decision_json, needs_approval_json, started_at, ended_at
        FROM runs WHERE task_id=? AND id<>? AND (needs_decision_json IS NOT NULL OR needs_approval_json<>'[]')`).all(run.task_id, run.id);
      for (const prev of earlier) if (evaluateRunDecision(db, prev, ctx)) ctx.budget.annotationsWritten++;
      cursor = { at: run.run_at, id: run.id };
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
    setState(db, 'tier1.cursor.runs', cursor, ctx.now);
  });
}

function runAnnotateTimeline(db, ctx) {
  ctx.budget.stage = 'annotate_timeline';
  let cursor = Number(getState(db, 'tier1.cursor.timeline', 0)) || 0;
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return;
  const rows = db.prepare(`SELECT seq, id, kind, speaker_kind, task_id, body, files_json, occurred_at FROM timeline
    WHERE seq>? ORDER BY seq ASC LIMIT ?`).all(cursor, limit);
  if (!rows.length) return;
  let ownerReplyAt = null;
  runInTx(db, () => {
    for (const row of rows) {
      const paths = [...json(row.files_json, []), ...extractMentionedPaths(row.body)];
      if (evaluateStalePaths(db, 'timeline', row.id, paths, ctx)) ctx.budget.annotationsWritten++;
      if ((OWNER_REPLY_KINDS.includes(row.kind) || row.speaker_kind === 'owner') && row.occurred_at != null) {
        ownerReplyAt = Math.max(ownerReplyAt ?? -Infinity, row.occurred_at);
      }
      cursor = row.seq;
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
    if (ownerReplyAt != null) {
      const pendingRuns = db.prepare(`SELECT id, task_id, needs_decision_json, needs_approval_json, started_at, ended_at
        FROM runs WHERE (needs_decision_json IS NOT NULL OR needs_approval_json<>'[]')
          AND coalesce(ended_at, started_at, 0)<?`).all(ownerReplyAt);
      for (const run of pendingRuns) if (evaluateRunDecision(db, run, ctx)) ctx.budget.annotationsWritten++;
    }
    setState(db, 'tier1.cursor.timeline', cursor, ctx.now);
  });
}

function runHeadRecheck(db, ctx) {
  if (ctx.skipGit || !ctx.repoHead) return;
  const checked = getState(db, 'tier1.head.checked', null);
  if (checked === ctx.repoHead) return;
  if (checked === null) {
    runInTx(db, () => setState(db, 'tier1.head.checked', ctx.repoHead, ctx.now));
    return;
  }
  ctx.budget.stage = 'head_recheck';
  let stage = getState(db, 'tier1.head.recheck', { phase: 'checks', cursor: 0 });
  if (stage.phase === 'checks') stage = recheckHeadChecks(db, ctx, stage);
  if (!ctx.budget.expired() && stage.phase === 'bugs') stage = recheckHeadEntities(db, ctx, stage, 'bug', 'tasks');
  if (!ctx.budget.expired() && stage.phase === 'tasks') stage = recheckHeadEntities(db, ctx, stage, 'task', 'timeline');
  if (!ctx.budget.expired() && stage.phase === 'timeline') stage = recheckHeadEntities(db, ctx, stage, 'timeline', 'done');
  if (stage.phase === 'done') {
    runInTx(db, () => {
      setState(db, 'tier1.head.checked', ctx.repoHead, ctx.now);
      setState(db, 'tier1.head.recheck', { phase: 'checks', cursor: 0 }, ctx.now);
    });
  }
}

function recheckHeadChecks(db, ctx, stage) {
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return stage;
  const rows = db.prepare(`SELECT rowid, id, command, source, status, commit_sha, ci_run_id, ci_job_name, recorded_at
    FROM checks WHERE status IN ('fail','error') AND commit_sha IS NOT NULL AND rowid>? ORDER BY rowid ASC LIMIT ?`)
    .all(stage.cursor, limit);
  let next = stage;
  runInTx(db, () => {
    for (const row of rows) {
      if (evaluateFailedCheck(db, row, ctx)) ctx.budget.annotationsWritten++;
      next = { phase: 'checks', cursor: row.rowid };
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
    if (rows.length < limit && !ctx.budget.expired()) next = { phase: 'bugs', cursor: '' };
    setState(db, 'tier1.head.recheck', next, ctx.now);
  });
  return next;
}

function recheckHeadEntities(db, ctx, stage, entityType, nextPhase) {
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return stage;
  const table = entityType === 'bug' ? 'bugs' : entityType === 'task' ? 'tasks' : 'timeline';
  const rows = db.prepare(`SELECT id FROM ${table} WHERE id>? ORDER BY id ASC LIMIT ?`).all(String(stage.cursor || ''), limit);
  let next = stage;
  runInTx(db, () => {
    for (const { id } of rows) {
      const paths = loadEntityPathsForRecheck(db, entityType, id);
      if (evaluateStalePaths(db, entityType, id, paths, ctx)) ctx.budget.annotationsWritten++;
      next = { phase: stage.phase, cursor: id };
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
    if (rows.length < limit && !ctx.budget.expired()) next = { phase: nextPhase, cursor: '' };
    setState(db, 'tier1.head.recheck', next, ctx.now);
  });
  return next;
}

function loadEntityPathsForRecheck(db, entityType, entityId) {
  if (entityType === 'timeline') {
    const row = rowStatement(db, 'SELECT body, files_json FROM timeline WHERE id=?').get(entityId);
    return row ? [...json(row.files_json, []), ...extractMentionedPaths(row.body)] : [];
  }
  if (entityType === 'bug') {
    const row = rowStatement(db, 'SELECT description FROM bugs WHERE id=?').get(entityId);
    const files = rowStatement(db, 'SELECT file_path FROM bug_files WHERE bug_id=?').all(entityId).map(r => r.file_path);
    return row ? [...files, ...extractMentionedPaths(row.description)] : files;
  }
  if (entityType === 'task') {
    const row = rowStatement(db, 'SELECT description, allow_globs_json FROM tasks WHERE id=?').get(entityId);
    return row ? [...json(row.allow_globs_json, []), ...extractMentionedPaths(row.description)] : [];
  }
  return [];
}

// --- Phase A (part 2): Period Compression (period_summary, > 7 days) ---

function rebuildPeriodDay(db, dayKey, cutoff, now) {
  const startMs = Date.parse(dayKey + 'T00:00:00.000Z');
  const endMs = Math.min(cutoff, startMs + DAY);
  const timelineRows = db.prepare(`SELECT id, kind, speaker_kind, speaker_seat, body, files_json,
      coalesce(occurred_at, recorded_at) AS at FROM timeline
    WHERE kind IN (${placeholders(CONVERSATION_KINDS)})
      AND coalesce(occurred_at, recorded_at)>=? AND coalesce(occurred_at, recorded_at)<?
    ORDER BY at ASC, seq ASC`).all(...CONVERSATION_KINDS, startMs, endMs);
  const runRows = db.prepare(`SELECT r.id, r.seat, r.end_reason, r.answer_text, r.allow_globs_json, r.ended_at, t.title AS task_title
    FROM runs r LEFT JOIN tasks t ON t.id=r.task_id
    WHERE r.ended_at IS NOT NULL AND r.ended_at>=? AND r.ended_at<?
    ORDER BY r.ended_at ASC, r.id ASC`).all(startMs, endMs);
  if (!timelineRows.length && !runRows.length) return false;
  const runFilesStmt = rowStatement(db, `SELECT DISTINCT f.file_path FROM changes c JOIN change_files f ON f.change_id=c.id
    WHERE c.run_id=? ORDER BY f.file_path LIMIT 3`);
  const entries = [], sources = [], allPaths = new Set();
  for (const row of timelineRows) {
    const files = [...new Set([...json(row.files_json, []), ...extractMentionedPaths(row.body)])].slice(0, 3);
    for (const f of files) allPaths.add(f);
    const role = row.speaker_seat || row.speaker_kind || 'unknown';
    entries.push({
      at: row.at, id: row.id,
      line: `- ${utcStamp(row.at)} | ${role} | ${files.join(', ') || '-'} | ${row.kind}: ${clip(row.body, 140)} | [timeline:${row.id}]`,
    });
    sources.push({ source_type: 'timeline', source_id: row.id, role: 'member', source_at: row.at });
  }
  for (const run of runRows) {
    const changed = runFilesStmt.all(run.id).map(r => r.file_path);
    const files = (changed.length ? changed : json(run.allow_globs_json, []).slice(0, 3)).filter(Boolean);
    for (const f of files) allPaths.add(f);
    const summary = clip(run.answer_text || run.task_title || 'no summary', 140);
    entries.push({
      at: run.ended_at, id: run.id,
      line: `- ${utcStamp(run.ended_at)} | ${run.seat || 'role'} | ${files.join(', ') || '-'} | ${run.end_reason || 'ended'}: ${summary} | [run:${run.id}]`,
    });
    sources.push({ source_type: 'run', source_id: run.id, role: 'member', source_at: run.ended_at });
  }
  entries.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const id = 'digest:period_summary:' + dayKey;
  return upsertDigest(db, {
    id, kind: 'period_summary', tier: 1, scope_key: 'period:' + dayKey, status: 'active',
    title: `Period summary ${dayKey} (${entries.length} items)`,
    body: entries.map(e => e.line).join('\n'),
    paths: [...allPaths].sort().slice(0, 20),
    meta: {
      day: dayKey, conversation_count: timelineRows.length, run_count: runRows.length,
      item_count: entries.length, first_at: entries[0].at, last_at: entries.at(-1).at,
    },
    source_watermark: entries.at(-1).at, updated_at: now,
  }, sources);
}

function runCompressPeriod(db, ctx) {
  ctx.budget.stage = 'compress_period';
  const cutoff = ctx.now - PERIOD_AGE_MS;
  const limit = ctx.budget.remainingRows();
  if (limit <= 0) return;
  const oldTimeline = db.prepare(`SELECT id, coalesce(occurred_at, recorded_at) AS at FROM timeline
    WHERE kind IN (${placeholders(CONVERSATION_KINDS)}) AND coalesce(occurred_at, recorded_at)<?
      AND NOT EXISTS (SELECT 1 FROM memory_digest_sources s JOIN memory_digests d ON d.id=s.digest_id
        WHERE d.kind='period_summary' AND s.source_type='timeline' AND s.source_id=timeline.id)
    ORDER BY at ASC, seq ASC LIMIT ?`).all(...CONVERSATION_KINDS, cutoff, limit);
  const remAfterTimeline = Math.max(0, limit - oldTimeline.length);
  const oldRuns = remAfterTimeline > 0 ? db.prepare(`SELECT id, ended_at AS at FROM runs
    WHERE ended_at IS NOT NULL AND ended_at<?
      AND NOT EXISTS (SELECT 1 FROM memory_digest_sources s JOIN memory_digests d ON d.id=s.digest_id
        WHERE d.kind='period_summary' AND s.source_type='run' AND s.source_id=runs.id)
    ORDER BY ended_at ASC, id ASC LIMIT ?`).all(cutoff, remAfterTimeline) : [];
  if (!oldTimeline.length && !oldRuns.length) return;
  const days = new Set();
  for (const row of oldTimeline) days.add(utcDay(row.at));
  for (const row of oldRuns) days.add(utcDay(row.at));
  const sortedDays = [...days].sort();
  runInTx(db, () => {
    for (const dayKey of sortedDays) {
      if (rebuildPeriodDay(db, dayKey, cutoff, ctx.now)) ctx.budget.digestsWritten++;
      ctx.budget.processed++;
      if (ctx.budget.expired()) break;
    }
  });
}

// --- Phase B: Synthesis Stages (issue_cluster, topic_summary, rule_candidate, module_hotspot) ---

function computeSignatures(db, now) {
  const row = db.prepare(`SELECT
    (SELECT count(*) || ':' || coalesce(max(updated_at),0) FROM tasks) AS tasks,
    (SELECT count(*) || ':' || coalesce(max(rowid),0) || ':' || coalesce(max(ended_at),0) FROM runs) AS runs,
    (SELECT count(*) || ':' || coalesce(max(rowid),0) FROM changes) AS changes,
    (SELECT count(*) || ':' || coalesce(max(rowid),0) FROM checks) AS checks,
    (SELECT count(*) || ':' || coalesce(max(updated_at),0) FROM bugs) AS bugs,
    (SELECT count(*) || ':' || coalesce(max(seq),0) FROM timeline) AS timeline,
    (SELECT count(*) FROM task_deps) AS deps,
    (SELECT count(*) FROM task_events WHERE evidence_kind='scope_violation') AS scope_events,
    (SELECT count(*) FROM bug_protections) AS protections,
    (SELECT count(*) FROM bug_regressions) AS regressions`).get();
  const extSig = hasExtractions(db)
    ? db.prepare(`SELECT count(*) || ':' || coalesce(max(updated_at),0) || ':' ||
        coalesce(sum(CASE WHEN status='active' THEN 1 ELSE 0 END),0) AS v FROM memory_extractions`).get().v
    : 'none';
  const dayBucket = Math.floor(now / DAY);
  return {
    issue_cluster: `${row.checks}|${row.bugs}`,
    topic_summary: `${row.tasks}|${row.runs}|${row.changes}|${row.checks}|${row.bugs}|${row.timeline}|${row.deps}`,
    rule_candidate: `${row.checks}|${row.changes}|${row.scope_events}|${row.regressions}|${extSig}|${dayBucket}`,
    module_hotspot: `${row.changes}|${row.bugs}|${row.protections}|${row.regressions}`,
  };
}

function makeUnionFind(ids) {
  const parent = new Map(ids.map(id => [id, id]));
  const find = x => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) { const p = parent.get(x); parent.set(x, r); x = p; }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent.set(rb, ra); else parent.set(ra, rb);
  };
  return { find, union };
}

function collectCheckClusters(db) {
  const rows = db.prepare(`SELECT rowid, id, command, status, summary, recorded_at FROM checks
    WHERE status IN ('fail','error') ORDER BY recorded_at ASC, rowid ASC`).all();
  const groups = new Map();
  for (const row of rows) {
    const key = normalizeCommandKey(row.command);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const filesStmt = rowStatement(db, 'SELECT file_path FROM check_files WHERE check_id=?');
  const clusters = [];
  for (const [cmdKey, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (items.length < 2) continue;
    const canonical = items.at(-1), firstAt = items[0].recorded_at, lastAt = canonical.recorded_at;
    const laterPass = findLaterPassForCheck(db, canonical);
    const latestStatus = laterPass ? 'pass' : canonical.status;
    const paths = new Set();
    for (const item of items) for (const f of filesStmt.all(item.id)) paths.add(f.file_path);
    const id = 'digest:issue_cluster:check:' + shortHash(cmdKey);
    const errorHead = clip(canonical.summary, 140);
    const body = `Command: ${canonical.command}\nOccurrences: ${items.length} (${utcStamp(firstAt)} .. ${utcStamp(lastAt)})\n`
      + `Latest status: ${latestStatus}` + (errorHead ? `\nLatest error: ${errorHead}` : '');
    const sources = [
      { source_type: 'check', source_id: canonical.id, role: 'evidence', source_at: canonical.recorded_at },
      ...items.slice(0, -1).map(item => ({ source_type: 'check', source_id: item.id, role: 'member', source_at: item.recorded_at })),
      ...(laterPass ? [{ source_type: 'check', source_id: laterPass.id, role: 'invalidated_by', source_at: laterPass.recorded_at }] : []),
    ];
    clusters.push({
      digest: {
        id, kind: 'issue_cluster', tier: 1, scope_key: 'check:' + cmdKey.slice(0, 160), status: 'active',
        title: `Repeated check failure: ${clip(canonical.command, 120)} (${items.length}x)`,
        body, paths: [...paths].sort().slice(0, 20),
        meta: {
          cluster_type: 'check', command_key: cmdKey, command: canonical.command, occurrence_count: items.length,
          first_at: firstAt, last_at: lastAt, latest_status: latestStatus, canonical_id: canonical.id, error_head: errorHead,
        },
        source_watermark: lastAt,
      },
      sources,
      duplicateType: 'check',
      canonicalId: canonical.id,
      duplicateIds: items.slice(0, -1).map(item => item.id),
    });
  }
  return clusters;
}

function collectBugClusters(db) {
  const bugs = db.prepare(`SELECT id, title, description, severity, status, supersedes_id, created_at, updated_at
    FROM bugs WHERE status<>'wontfix' ORDER BY created_at ASC, id ASC`).all().filter(bug => !isPlaceholderBug(bug));
  if (bugs.length < 2) return [];
  const filesByBug = new Map(), tokensByBug = new Map();
  const fileStmt = rowStatement(db, 'SELECT file_path FROM bug_files WHERE bug_id=?');
  for (const bug of bugs) {
    filesByBug.set(bug.id, new Set(fileStmt.all(bug.id).map(r => r.file_path)));
    tokensByBug.set(bug.id, tokenizeTitle(bug.title));
  }
  const uf = makeUnionFind(bugs.map(b => b.id));
  const byId = new Map(bugs.map(b => [b.id, b]));
  for (const bug of bugs) if (bug.supersedes_id && byId.has(bug.supersedes_id)) uf.union(bug.id, bug.supersedes_id);
  for (let i = 0; i < bugs.length; i++) {
    for (let j = i + 1; j < bugs.length; j++) {
      const a = bugs[i], b = bugs[j];
      const sim = jaccardSimilarity(tokensByBug.get(a.id), tokensByBug.get(b.id));
      const filesA = filesByBug.get(a.id), filesB = filesByBug.get(b.id);
      const sharedFile = filesA.size > 0 && [...filesA].some(f => filesB.has(f));
      if (sim >= 0.6 || (sharedFile && sim >= 0.35)) uf.union(a.id, b.id);
    }
  }
  const groups = new Map();
  for (const bug of bugs) {
    const root = uf.find(bug.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(bug);
  }
  const clusters = [];
  for (const [, members] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (members.length < 2) continue;
    const byRecent = [...members].sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : -1));
    const canonical = byRecent.find(b => b.status !== 'duplicate') ?? byRecent[0];
    const anchor = [...members].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))[0];
    const firstAt = Math.min(...members.map(b => b.created_at)), lastAt = Math.max(...members.map(b => b.updated_at));
    const paths = new Set();
    for (const m of members) for (const f of filesByBug.get(m.id)) paths.add(f);
    const id = 'digest:issue_cluster:bug:' + shortHash(anchor.id);
    const others = members.filter(m => m.id !== canonical.id);
    const sources = [
      { source_type: 'bug', source_id: canonical.id, role: 'evidence', source_at: canonical.updated_at },
      ...others.map(m => ({ source_type: 'bug', source_id: m.id, role: 'member', source_at: m.updated_at })),
    ];
    clusters.push({
      digest: {
        id, kind: 'issue_cluster', tier: 1, scope_key: 'bug:' + anchor.id, status: 'active',
        title: `Similar issue cluster: ${clip(canonical.title, 120)} (${members.length}x)`,
        body: `Canonical: ${canonical.title} (${canonical.status}, ${canonical.severity})\n`
          + `Occurrences: ${members.length} (${utcStamp(firstAt)} .. ${utcStamp(lastAt)})\n`
          + `Members: ${members.map(m => m.id).join(', ')}`,
        paths: [...paths].sort().slice(0, 20),
        meta: {
          cluster_type: 'bug', occurrence_count: members.length, first_at: firstAt, last_at: lastAt,
          latest_status: canonical.status, canonical_id: canonical.id, severity: canonical.severity,
        },
        source_watermark: lastAt,
      },
      sources,
      duplicateType: 'bug',
      canonicalId: canonical.id,
      duplicateIds: others.map(m => m.id),
    });
  }
  return clusters;
}

function runSlicedDigestStage(db, ctx, { kind, sig, loadItems, keepOwnerDecisions = false, afterUpsert }) {
  if (getState(db, 'tier1.sig.' + kind, null) === sig) return;
  ctx.budget.stage = kind;
  const items = loadItems();
  let offset = Number(getState(db, 'tier1.offset.' + kind, 0)) || 0;
  if (offset > items.length) offset = 0;
  runInTx(db, () => {
    for (; offset < items.length; offset++) {
      const item = items[offset];
      if (upsertDigest(db, { ...item.digest, updated_at: ctx.now }, item.sources, { preserveOwnerStatus: keepOwnerDecisions })) {
        ctx.budget.digestsWritten++;
      }
      afterUpsert?.(item);
      ctx.budget.processed++;
      if (ctx.budget.expired()) { offset++; break; }
    }
    if (offset >= items.length) {
      pruneObsoleteDigests(db, kind, new Set(items.map(i => i.digest.id)), { keepOwnerDecisions });
      setState(db, 'tier1.offset.' + kind, 0, ctx.now);
      setState(db, 'tier1.sig.' + kind, sig, ctx.now);
    } else {
      setState(db, 'tier1.offset.' + kind, offset, ctx.now);
    }
  });
}

function runIssueClusters(db, ctx, sig) {
  runSlicedDigestStage(db, ctx, {
    kind: 'issue_cluster', sig,
    loadItems: () => [...collectCheckClusters(db), ...collectBugClusters(db)],
    afterUpsert(item) {
      if (clearAnnotation(db, item.duplicateType, item.canonicalId, 'duplicate_of', ctx.now, ctx.repoHead)) {
        ctx.budget.annotationsWritten++;
      }
      for (const dupId of item.duplicateIds) {
        if (upsertAnnotation(db, {
          entity_type: item.duplicateType, entity_id: dupId, annotation_kind: 'duplicate_of', status: 'active',
          detail: { digest_id: item.digest.id, canonical_id: item.canonicalId },
          evidence_type: item.duplicateType, evidence_id: item.canonicalId, repo_head: ctx.repoHead, updated_at: ctx.now,
        })) ctx.budget.annotationsWritten++;
      }
    },
  });
}

function gatherTaskPaths(db, tasks) {
  const byTask = new Map(tasks.map(t => [t.id, new Set()]));
  const add = (taskId, raw) => {
    const set = byTask.get(taskId);
    if (!set) return;
    const clean = cleanScopePath(raw);
    if (clean && !isBroadPath(clean)) set.add(clean);
  };
  for (const task of tasks) {
    for (const p of json(task.allow_globs_json, [])) add(task.id, p);
    for (const p of extractMentionedPaths(task.description)) add(task.id, p);
  }
  for (const row of db.prepare(`SELECT c.task_id, f.file_path FROM changes c JOIN change_files f ON f.change_id=c.id
    WHERE c.task_id IS NOT NULL`).all()) add(row.task_id, row.file_path);
  for (const row of db.prepare(`SELECT ct.task_id, f.file_path FROM change_tasks ct JOIN change_files f ON f.change_id=ct.change_id`).all()) {
    add(row.task_id, row.file_path);
  }
  for (const row of db.prepare(`SELECT coalesce(c.task_id, r.task_id) AS task_id, f.file_path
    FROM checks c LEFT JOIN runs r ON r.id=c.run_id JOIN check_files f ON f.check_id=c.id
    WHERE coalesce(c.task_id, r.task_id) IS NOT NULL`).all()) add(row.task_id, row.file_path);
  for (const row of db.prepare(`SELECT coalesce(b.fixed_by_task_id, b.introduced_by_task_id) AS task_id, f.file_path
    FROM bugs b JOIN bug_files f ON f.bug_id=b.id WHERE coalesce(b.fixed_by_task_id, b.introduced_by_task_id) IS NOT NULL`).all()) {
    add(row.task_id, row.file_path);
  }
  return byTask;
}

function linkTasksBySharedKeys(uf, keyToTasks, maxGroupSize = Infinity) {
  for (const list of keyToTasks.values()) {
    if (list.length < 2 || list.length > maxGroupSize) continue;
    for (let i = 1; i < list.length; i++) uf.union(list[0], list[i]);
  }
}

function collectTopicClusters(db) {
  const tasks = db.prepare(`SELECT id, parent_task_id, title, description, seat, status, realized_state,
    allow_globs_json, created_at, updated_at FROM tasks WHERE archived=0 ORDER BY created_at ASC, id ASC`).all();
  if (!tasks.length) return [];
  const taskSet = new Set(tasks.map(t => t.id));
  const uf = makeUnionFind(tasks.map(t => t.id));
  for (const t of tasks) if (t.parent_task_id && taskSet.has(t.parent_task_id)) uf.union(t.id, t.parent_task_id);
  for (const dep of db.prepare('SELECT task_id, depends_on_task_id FROM task_deps').all()) {
    if (taskSet.has(dep.task_id) && taskSet.has(dep.depends_on_task_id)) uf.union(dep.task_id, dep.depends_on_task_id);
  }
  const byCommit = new Map(), byBug = new Map(), byPath = new Map(), byDir = new Map();
  const pushMap = (map, key, id) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(id);
  };
  for (const row of db.prepare(`SELECT task_id, commit_sha FROM changes WHERE task_id IS NOT NULL AND commit_sha IS NOT NULL
    UNION SELECT ct.task_id, c.commit_sha FROM change_tasks ct JOIN changes c ON c.id=ct.change_id WHERE c.commit_sha IS NOT NULL`).all()) {
    if (taskSet.has(row.task_id)) pushMap(byCommit, row.commit_sha, row.task_id);
  }
  for (const row of db.prepare('SELECT id, introduced_by_task_id, fixed_by_task_id FROM bugs').all()) {
    if (row.introduced_by_task_id && taskSet.has(row.introduced_by_task_id)) pushMap(byBug, row.id, row.introduced_by_task_id);
    if (row.fixed_by_task_id && taskSet.has(row.fixed_by_task_id)) pushMap(byBug, row.id, row.fixed_by_task_id);
  }
  const pathsByTask = gatherTaskPaths(db, tasks);
  const freqCap = tasks.length >= 10 ? Math.floor(tasks.length * 0.5) : Infinity;
  for (const [taskId, paths] of pathsByTask) {
    const dirs = new Set();
    for (const p of paths) {
      pushMap(byPath, p, taskId);
      const dir = moduleDirOf(p);
      if (dir && dir.includes('/')) dirs.add(dir);
    }
    for (const dir of dirs) pushMap(byDir, dir, taskId);
  }
  linkTasksBySharedKeys(uf, byCommit);
  linkTasksBySharedKeys(uf, byBug);
  linkTasksBySharedKeys(uf, byPath, freqCap);
  linkTasksBySharedKeys(uf, byDir, freqCap);
  linkSimilarTitles(uf, tasks);

  const groups = new Map();
  for (const task of tasks) {
    const root = uf.find(task.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(task);
  }
  const clusters = [];
  for (const [, members] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const built = buildTopicDigest(db, members, pathsByTask);
    if (built) clusters.push(built);
  }
  return clusters;
}

function linkSimilarTitles(uf, tasks) {
  const tokenIndex = new Map(), tokensById = new Map();
  for (const task of tasks) {
    const tokens = tokenizeTitle(task.title);
    tokensById.set(task.id, tokens);
    for (const token of tokens) {
      if (!tokenIndex.has(token)) tokenIndex.set(token, []);
      tokenIndex.get(token).push(task.id);
    }
  }
  for (const task of tasks) {
    const tokens = tokensById.get(task.id);
    if (tokens.size < 2) continue;
    const candidates = new Set();
    for (const token of tokens) {
      const list = tokenIndex.get(token);
      if (list.length > 40) continue;
      for (const other of list) if (other > task.id) candidates.add(other);
    }
    for (const otherId of candidates) {
      if (jaccardSimilarity(tokens, tokensById.get(otherId)) >= 0.55) uf.union(task.id, otherId);
    }
  }
}

function buildTopicDigest(db, members, pathsByTask) {
  const taskIds = members.map(m => m.id), inClause = placeholders(taskIds);
  const latestCommit = db.prepare(`SELECT id, commit_sha, commit_subject, coalesce(committed_at, recorded_at) AS at FROM (
    SELECT rowid AS seq, id, commit_sha, commit_subject, committed_at, recorded_at FROM changes WHERE task_id IN (${inClause}) AND commit_sha IS NOT NULL
    UNION ALL SELECT c.rowid, c.id, c.commit_sha, c.commit_subject, c.committed_at, c.recorded_at FROM change_tasks ct JOIN changes c ON c.id=ct.change_id
      WHERE ct.task_id IN (${inClause}) AND c.commit_sha IS NOT NULL
  ) ORDER BY at DESC, seq DESC LIMIT 1`).get(...taskIds, ...taskIds) ?? null;
  const latestCheck = db.prepare(`SELECT c.id, c.command, c.status, c.summary, c.recorded_at FROM checks c
    LEFT JOIN runs r ON r.id=c.run_id LEFT JOIN changes v ON v.id=c.change_id
    WHERE coalesce(c.task_id, r.task_id, v.task_id) IN (${inClause})
    ORDER BY c.recorded_at DESC, c.rowid DESC LIMIT 1`).get(...taskIds) ?? null;
  const findings = db.prepare(`SELECT id, speaker_seat, occurred_at, body FROM timeline
    WHERE kind='role_finding' AND task_id IN (${inClause}) AND length(trim(body))>0
    ORDER BY occurred_at DESC, seq DESC LIMIT 3`).all(...taskIds);
  const bugs = db.prepare(`SELECT id, status, updated_at FROM bugs
    WHERE introduced_by_task_id IN (${inClause}) OR fixed_by_task_id IN (${inClause})
    ORDER BY updated_at DESC, id DESC`).all(...taskIds, ...taskIds);
  const linkedCount = Number(Boolean(latestCommit)) + Number(Boolean(latestCheck)) + findings.length + bugs.length;
  if (members.length < 2 && linkedCount < 2) return null;

  const byRecent = [...members].sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : -1));
  const latestTask = byRecent[0];
  const anchor = [...members].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || (a.id < b.id ? -1 : 1))[0];
  const pathSet = new Set();
  for (const m of members) for (const p of pathsByTask.get(m.id) || []) pathSet.add(p);
  const paths = [...pathSet].sort().slice(0, 20);
  const scopeKey = 'topic:' + anchor.id;
  const lines = [`Latest task: ${latestTask.title} [${latestTask.status}/${latestTask.realized_state}] (${members.length} tasks)`];
  if (latestCommit) lines.push(`Latest commit: ${latestCommit.commit_sha.slice(0, 12)} ${clip(latestCommit.commit_subject || '', 100)}`.trim());
  if (latestCheck) lines.push(`Latest check: ${latestCheck.status} — ${clip(latestCheck.command, 100)}`);
  for (const f of findings) lines.push(`Finding [timeline:${f.id}]: ${clip(f.body, 140)}`);

  const sources = [
    { source_type: 'task', source_id: latestTask.id, role: 'evidence', source_at: latestTask.updated_at },
    ...byRecent.slice(1).map(m => ({ source_type: 'task', source_id: m.id, role: 'member', source_at: m.updated_at })),
    ...(latestCommit ? [{ source_type: 'change', source_id: latestCommit.id, role: 'evidence', source_at: latestCommit.at }] : []),
    ...(latestCheck ? [{ source_type: 'check', source_id: latestCheck.id, role: 'evidence', source_at: latestCheck.recorded_at }] : []),
    ...findings.map(f => ({ source_type: 'timeline', source_id: f.id, role: 'evidence', source_at: f.occurred_at })),
    ...bugs.map(b => ({ source_type: 'bug', source_id: b.id, role: 'member', source_at: b.updated_at })),
  ];
  return {
    digest: {
      id: 'digest:topic_summary:' + shortHash(scopeKey), kind: 'topic_summary', tier: 1, scope_key: scopeKey, status: 'active',
      title: clip(latestTask.title, 160), body: lines.join('\n'), paths,
      meta: {
        task_count: members.length,
        latest_task: { id: latestTask.id, title: clip(latestTask.title, 140), status: latestTask.status, realized_state: latestTask.realized_state, updated_at: latestTask.updated_at },
        latest_commit: latestCommit ? { id: latestCommit.id, commit_sha: latestCommit.commit_sha, subject: clip(latestCommit.commit_subject || '', 120), at: latestCommit.at } : null,
        latest_check: latestCheck ? { id: latestCheck.id, command: latestCheck.command, status: latestCheck.status, recorded_at: latestCheck.recorded_at } : null,
        recent_findings: findings.map(f => ({ id: f.id, seat: f.speaker_seat, occurred_at: f.occurred_at, summary: clip(f.body, 140) })),
        open_bug_ids: bugs.filter(b => b.status === 'open' || b.status === 'investigating').map(b => b.id),
      },
      source_watermark: Math.max(latestTask.updated_at, latestCommit?.at ?? 0, latestCheck?.recorded_at ?? 0),
    },
    sources,
  };
}

function runTopicSummaries(db, ctx, sig) {
  runSlicedDigestStage(db, ctx, { kind: 'topic_summary', sig, loadItems: () => collectTopicClusters(db) });
}

function collectCheckRuleCandidates(db, since14d) {
  const failed = db.prepare(`SELECT id, run_id, command, recorded_at FROM checks
    WHERE status IN ('fail','error') AND recorded_at>=? ORDER BY recorded_at ASC, rowid ASC`).all(since14d);
  const byCmd = new Map();
  for (const row of failed) {
    const key = normalizeCommandKey(row.command);
    if (!key) continue;
    if (!byCmd.has(key)) byCmd.set(key, []);
    byCmd.get(key).push(row);
  }
  const checkFiles = rowStatement(db, 'SELECT file_path FROM check_files WHERE check_id=?');
  const out = [];
  for (const [cmdKey, items] of [...byCmd.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (items.length < RULE_THRESHOLD) continue;
    const scopeKey = 'rule_candidate:check:' + cmdKey.slice(0, 140);
    const paths = new Set(), sources = [];
    for (const item of items) {
      for (const f of checkFiles.all(item.id)) paths.add(f.file_path);
      sources.push({ source_type: 'check', source_id: item.id, role: 'evidence', source_at: item.recorded_at });
      if (item.run_id) sources.push({ source_type: 'run', source_id: item.run_id, role: 'evidence', source_at: item.recorded_at });
    }
    out.push({
      digest: {
        id: 'digest:rule_candidate:' + shortHash(scopeKey), kind: 'rule_candidate', tier: 1, scope_key: scopeKey, status: 'active',
        title: `Candidate rule: verify ${clip(items.at(-1).command, 100)} before handback`,
        body: `Check "${items.at(-1).command}" failed ${items.length} times within 14 days. Require running and passing it before handback (awaiting owner confirmation).`,
        paths: [...paths].sort().slice(0, 20),
        meta: {
          cause_type: 'failed_check', cause_signature: 'check:' + cmdKey, command: items.at(-1).command,
          count: items.length, window_days: 14, first_at: items[0].recorded_at, last_at: items.at(-1).recorded_at,
        },
        source_watermark: items.at(-1).recorded_at,
      },
      sources,
    });
  }
  return out;
}

function collectScopeRuleCandidates(db, since14d) {
  const oos = db.prepare(`SELECT f.file_path, c.id AS change_id, c.run_id, c.recorded_at
    FROM change_files f JOIN changes c ON c.id=f.change_id
    WHERE f.in_scope=0 AND c.recorded_at>=? ORDER BY c.recorded_at ASC, c.rowid ASC`).all(since14d);
  const byPath = new Map(), coveredRuns = new Set();
  for (const row of oos) {
    if (row.run_id) coveredRuns.add(row.run_id);
    if (!byPath.has(row.file_path)) byPath.set(row.file_path, []);
    byPath.get(row.file_path).push({ source_type: 'change', source_id: row.change_id, run_id: row.run_id, at: row.recorded_at });
  }
  const events = db.prepare(`SELECT task_id, run_id, note, occurred_at FROM task_events
    WHERE evidence_kind='scope_violation' AND occurred_at>=? ORDER BY occurred_at ASC, seq ASC`).all(since14d);
  for (const ev of events) {
    if (ev.run_id && coveredRuns.has(ev.run_id)) continue;
    for (const filePath of extractMentionedPaths(ev.note)) {
      if (!byPath.has(filePath)) byPath.set(filePath, []);
      byPath.get(filePath).push({ source_type: ev.run_id ? 'run' : 'task', source_id: ev.run_id || ev.task_id, run_id: ev.run_id, at: ev.occurred_at });
    }
  }
  const out = [];
  for (const [filePath, items] of [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (items.length < RULE_THRESHOLD) continue;
    const scopeKey = 'rule_candidate:scope:' + filePath;
    const sources = [];
    for (const item of items) {
      sources.push({ source_type: item.source_type, source_id: item.source_id, role: 'evidence', source_at: item.at });
      if (item.run_id && item.source_type !== 'run') sources.push({ source_type: 'run', source_id: item.run_id, role: 'evidence', source_at: item.at });
    }
    out.push({
      digest: {
        id: 'digest:rule_candidate:' + shortHash(scopeKey), kind: 'rule_candidate', tier: 1, scope_key: scopeKey, status: 'active',
        title: `Candidate rule: account for ${clip(filePath, 100)} in dispatch scope`,
        body: `Path "${filePath}" had ${items.length} out-of-scope edits within 14 days. Include or guard it explicitly before dispatch (awaiting owner confirmation).`,
        paths: [filePath],
        meta: {
          cause_type: 'scope_violation', cause_signature: 'scope:' + filePath, file_path: filePath,
          count: items.length, window_days: 14, first_at: items[0].at, last_at: items.at(-1).at,
        },
        source_watermark: items.at(-1).at,
      },
      sources,
    });
  }
  return out;
}

function collectBugRuleCandidates(db, since14d) {
  const regs = db.prepare(`SELECT r.bug_id, r.run_id, r.check_id, r.recorded_at, b.title
    FROM bug_regressions r JOIN bugs b ON b.id=r.bug_id
    WHERE r.recorded_at>=? ORDER BY r.recorded_at ASC, r.rowid ASC`).all(since14d);
  const byBug = new Map();
  for (const row of regs) {
    if (!byBug.has(row.bug_id)) byBug.set(row.bug_id, []);
    byBug.get(row.bug_id).push(row);
  }
  const bugFiles = rowStatement(db, 'SELECT file_path FROM bug_files WHERE bug_id=?');
  const bugProts = rowStatement(db, 'SELECT command FROM bug_protections WHERE bug_id=? ORDER BY command');
  const out = [];
  for (const [bugId, items] of [...byBug.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (items.length < RULE_THRESHOLD) continue;
    const scopeKey = 'rule_candidate:bug:' + bugId;
    const paths = bugFiles.all(bugId).map(r => r.file_path).sort().slice(0, 20);
    const protCmds = bugProts.all(bugId).map(r => r.command);
    const sources = [{ source_type: 'bug', source_id: bugId, role: 'evidence', source_at: items.at(-1).recorded_at }];
    for (const item of items) {
      sources.push({ source_type: 'check', source_id: item.check_id, role: 'evidence', source_at: item.recorded_at });
      sources.push({ source_type: 'run', source_id: item.run_id, role: 'evidence', source_at: item.recorded_at });
    }
    out.push({
      digest: {
        id: 'digest:rule_candidate:' + shortHash(scopeKey), kind: 'rule_candidate', tier: 1, scope_key: scopeKey, status: 'active',
        title: `Candidate rule: prevent regression of ${clip(items[0].title, 100)}`,
        body: `Bug "${items[0].title}" regressed ${items.length} times within 14 days.`
          + (protCmds.length ? ` Protection checks: ${protCmds.join(', ')}.` : '') + ' (awaiting owner confirmation).',
        paths,
        meta: {
          cause_type: 'bug_regression', cause_signature: 'bug:' + bugId, bug_id: bugId,
          count: items.length, window_days: 14, first_at: items[0].recorded_at, last_at: items.at(-1).recorded_at,
          protection_commands: protCmds,
        },
        source_watermark: items.at(-1).recorded_at,
      },
      sources,
    });
  }
  return out;
}

function collectOwnerExtractionRuleCandidates(db) {
  if (!hasExtractions(db)) return [];
  const rows = db.prepare(`
    SELECT id, category, authority, scope_type, scope_seat, scope_paths_json, topic_key,
      title, summary, verbatim_quote, source_type, source_id, source_at, created_at, updated_at
    FROM memory_extractions
    WHERE status='active' AND authority='owner_said'
      AND category IN ('owner_requirement','owner_correction')
      AND promoted_rule_id IS NULL
    ORDER BY coalesce(source_at, created_at) ASC, id ASC
  `).all();
  const srcStmt = rowStatement(db, 'SELECT source_type, source_id, role, source_at FROM memory_extraction_sources WHERE extraction_id=?');
  const out = [];
  for (const row of rows) {
    const scopeKey = 'rule_candidate:extraction:' + row.id;
    const sources = [{ source_type: row.source_type, source_id: row.source_id, role: 'evidence', source_at: row.source_at ?? row.created_at }];
    for (const src of srcStmt.all(row.id)) {
      const role = src.role === 'supersedes' ? 'supersedes' : src.role === 'invalidated_by' ? 'invalidated_by' : 'evidence';
      sources.push({ source_type: src.source_type, source_id: src.source_id, role, source_at: src.source_at });
    }
    out.push({
      digest: {
        id: 'digest:rule_candidate:' + shortHash(scopeKey),
        kind: 'rule_candidate',
        tier: 1,
        scope_key: scopeKey,
        status: 'active',
        title: `Candidate rule: ${clip(row.title, 120)}`,
        body: `${row.summary}\nOwner quote: "${clip(row.verbatim_quote, 240)}" (awaiting owner confirmation).`,
        paths: json(row.scope_paths_json, []).slice(0, 20),
        meta: {
          cause_type: 'owner_extraction',
          cause_signature: 'extraction:' + row.id,
          extraction_id: row.id,
          category: row.category,
          authority: row.authority,
          scope_type: row.scope_type,
          scope_seat: row.scope_seat,
          topic_key: row.topic_key,
          verbatim_quote: row.verbatim_quote,
          source_type: row.source_type,
          source_id: row.source_id,
        },
        source_watermark: row.source_at ?? row.updated_at,
      },
      sources,
    });
  }
  return out;
}

function collectRuleCandidates(db, since14d) {
  return [
    ...collectCheckRuleCandidates(db, since14d),
    ...collectScopeRuleCandidates(db, since14d),
    ...collectBugRuleCandidates(db, since14d),
    ...collectOwnerExtractionRuleCandidates(db),
  ];
}

function runRuleCandidates(db, ctx, sig) {
  runSlicedDigestStage(db, ctx, {
    kind: 'rule_candidate', sig, keepOwnerDecisions: true,
    loadItems: () => collectRuleCandidates(db, ctx.now - RULE_WINDOW_MS),
  });
}

function ensureModuleBucket(map, dir) {
  if (!map.has(dir)) {
    map.set(dir, {
      protections: new Map(), regressions: [], bugIds: new Set(),
      coChanges: new Map(), changeSources: new Map(), lastAt: 0,
    });
  }
  return map.get(dir);
}

function collectModuleHotspots(db) {
  const modules = new Map();
  const bugPaths = db.prepare(`SELECT b.id AS bug_id, f.file_path FROM bugs b JOIN bug_files f ON f.bug_id=b.id
    WHERE b.status NOT IN ('wontfix','duplicate')
    UNION SELECT b.id, f.file_path FROM bugs b JOIN change_files f ON f.change_id=b.fixed_by_change_id
    WHERE b.status NOT IN ('wontfix','duplicate')`).all();
  const dirsByBug = new Map();
  for (const row of bugPaths) {
    const dir = moduleDirOf(row.file_path);
    if (!dir) continue;
    if (!dirsByBug.has(row.bug_id)) dirsByBug.set(row.bug_id, new Set());
    dirsByBug.get(row.bug_id).add(dir);
  }
  for (const row of db.prepare('SELECT bug_id, command, check_id, created_at FROM bug_protections').all()) {
    for (const dir of dirsByBug.get(row.bug_id) || []) {
      const b = ensureModuleBucket(modules, dir);
      b.protections.set(normalizeCommandKey(row.command), { command: row.command, check_id: row.check_id, bug_id: row.bug_id, at: row.created_at });
      b.bugIds.add(row.bug_id);
      b.lastAt = Math.max(b.lastAt, row.created_at);
    }
  }
  for (const row of db.prepare('SELECT bug_id, check_id, run_id, recorded_at FROM bug_regressions').all()) {
    for (const dir of dirsByBug.get(row.bug_id) || []) {
      const b = ensureModuleBucket(modules, dir);
      b.regressions.push(row);
      b.bugIds.add(row.bug_id);
      b.lastAt = Math.max(b.lastAt, row.recorded_at);
    }
  }
  accumulateCoChanges(db, modules);
  return formatModuleHotspots(modules);
}

function accumulateCoChanges(db, modules) {
  const rows = db.prepare(`SELECT c.id AS change_id, c.recorded_at, f.file_path
    FROM changes c JOIN change_files f ON f.change_id=c.id ORDER BY c.id, f.file_path`).all();
  const byChange = new Map();
  for (const row of rows) {
    if (!byChange.has(row.change_id)) byChange.set(row.change_id, { at: row.recorded_at, files: [] });
    byChange.get(row.change_id).files.push(row.file_path);
  }
  for (const [changeId, { at, files }] of byChange) {
    if (files.length < 2 || files.length > MAX_COCHANGE_FILES) continue;
    const dirs = new Set(files.map(moduleDirOf).filter(Boolean));
    for (const dir of dirs) {
      const others = files.filter(f => moduleDirOf(f) !== dir);
      if (!others.length) continue;
      const b = ensureModuleBucket(modules, dir);
      for (const other of others) {
        if (!b.coChanges.has(other)) b.coChanges.set(other, new Set());
        b.coChanges.get(other).add(changeId);
      }
      b.changeSources.set(changeId, at);
      b.lastAt = Math.max(b.lastAt, at);
    }
  }
}

function formatModuleHotspots(modules) {
  const result = [];
  for (const [dir, b] of [...modules.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const coChanged = [...b.coChanges.entries()]
      .filter(([, ids]) => ids.size >= 2)
      .map(([filePath, ids]) => ({ path: filePath, count: ids.size, changeIds: [...ids].sort() }))
      .sort((a, c) => c.count - a.count || a.path.localeCompare(c.path))
      .slice(0, 8);
    const prots = [...b.protections.values()].sort((a, c) => a.command.localeCompare(c.command));
    if (!prots.length && !b.regressions.length && !coChanged.length) continue;
    const sources = [];
    for (const bugId of b.bugIds) sources.push({ source_type: 'bug', source_id: bugId, role: 'evidence', source_at: b.lastAt });
    for (const p of prots) if (p.check_id) sources.push({ source_type: 'check', source_id: p.check_id, role: 'evidence', source_at: p.at });
    for (const r of b.regressions) sources.push({ source_type: 'check', source_id: r.check_id, role: 'evidence', source_at: r.recorded_at });
    const changeIds = new Set();
    for (const item of coChanged) for (const cid of item.changeIds) changeIds.add(cid);
    for (const cid of [...changeIds].sort().slice(0, 20)) {
      sources.push({ source_type: 'change', source_id: cid, role: 'evidence', source_at: b.changeSources.get(cid) ?? b.lastAt });
    }
    const lines = [];
    if (prots.length) lines.push('Protection checks: ' + prots.map(p => p.command).join('; '));
    if (b.regressions.length) lines.push(`Historical regressions: ${b.regressions.length}`);
    if (coChanged.length) lines.push('Co-changed files: ' + coChanged.map(c => `${c.path} (${c.count}x)`).join(', '));
    const scopeKey = 'module:' + dir;
    result.push({
      digest: {
        id: 'digest:module_hotspot:' + shortHash(scopeKey), kind: 'module_hotspot', tier: 1, scope_key: scopeKey, status: 'active',
        title: `Module hotspot: ${dir}`,
        body: lines.join('\n'),
        paths: [dir, ...coChanged.map(c => c.path)].slice(0, 20),
        meta: {
          module_dir: dir, protection_commands: prots.map(p => p.command), regression_count: b.regressions.length,
          bug_count: b.bugIds.size, co_changed_files: coChanged.map(({ path: filePath, count }) => ({ path: filePath, count })),
        },
        source_watermark: b.lastAt,
      },
      sources,
    });
  }
  return result;
}

function runModuleHotspots(db, ctx, sig) {
  runSlicedDigestStage(db, ctx, { kind: 'module_hotspot', sig, loadItems: () => collectModuleHotspots(db) });
}

// --- Extraction Maintenance (dedupe topic, stale project_fact paths, fulfilled/expired open_commitment) ---

function computeExtractionMaintSig(db, ctx) {
  if (!hasExtractions(db)) return null;
  const row = db.prepare(`SELECT
    (SELECT count(*) || ':' || coalesce(max(updated_at),0) || ':' ||
      coalesce(sum(CASE WHEN status='active' THEN 1 ELSE 0 END),0) FROM memory_extractions) AS exts,
    (SELECT count(*) || ':' || coalesce(max(updated_at),0) FROM tasks) AS tasks,
    (SELECT count(*) || ':' || coalesce(max(coalesce(ended_at,started_at,0)),0) FROM runs) AS runs,
    (SELECT count(*) || ':' || coalesce(max(occurred_at),0) FROM task_events) AS events`).get();
  return `${row.exts}|${row.tasks}|${row.runs}|${row.events}|${ctx.repoHead ?? ''}|${Math.floor(ctx.now / HOUR)}`;
}

function dedupeTopicExtractions(db, ctx) {
  const rows = db.prepare(`
    SELECT id, category, authority, scope_type, scope_seat, topic_key, source_type, source_id, source_at, created_at
    FROM memory_extractions
    WHERE status='active' AND topic_key IS NOT NULL AND topic_key<>''
  `).all();
  const groups = new Map();
  for (const row of rows) {
    const key = [row.category, row.topic_key, row.scope_type, row.scope_seat ?? ''].join('\0');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const updateOld = rowStatement(db, "UPDATE memory_extractions SET status='superseded', superseded_by=?, updated_at=? WHERE id=?");
  let changed = 0;
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort((a, b) => (b.authority === 'owner_said' ? 1 : 0) - (a.authority === 'owner_said' ? 1 : 0)
      || (b.source_at ?? b.created_at) - (a.source_at ?? a.created_at)
      || b.created_at - a.created_at
      || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
    const survivor = members[0];
    for (const old of members.slice(1)) {
      updateOld.run(survivor.id, ctx.now, old.id);
      insertRow(db, 'memory_extraction_sources', {
        extraction_id: old.id, source_type: survivor.source_type, source_id: survivor.source_id,
        role: 'invalidated_by', source_at: survivor.source_at,
      }, { duplicate: true });
      insertRow(db, 'memory_extraction_sources', {
        extraction_id: survivor.id, source_type: old.source_type, source_id: old.source_id,
        role: 'supersedes', source_at: old.source_at,
      }, { duplicate: true });
      changed++;
      ctx.budget.processed++;
    }
  }
  return changed;
}

function markStaleProjectFacts(db, ctx) {
  const repoIndex = ctx.getRepoIndex();
  if (!repoIndex) return 0;
  const rows = db.prepare(`
    SELECT id, scope_paths_json, summary, verbatim_quote, meta_json
    FROM memory_extractions WHERE status='active' AND category='project_fact'
  `).all();
  const updateFact = rowStatement(db, `UPDATE memory_extractions
    SET status='stale', repo_head=coalesce(?,repo_head), meta_json=?, updated_at=? WHERE id=?`);
  let changed = 0;
  for (const row of rows) {
    const rawPaths = [
      ...json(row.scope_paths_json, []),
      ...extractMentionedPaths(row.summary),
      ...extractMentionedPaths(row.verbatim_quote),
    ];
    const missing = [];
    for (const raw of rawPaths) {
      const clean = cleanScopePath(raw);
      if (!clean) continue;
      if (!repoIndex.files.has(clean) && !repoIndex.dirs.has(clean)) missing.push(clean);
    }
    const uniqueMissing = [...new Set(missing)].sort();
    if (!uniqueMissing.length) continue;
    const meta = { ...(json(row.meta_json, {}) || {}), stale_paths: uniqueMissing };
    updateFact.run(ctx.repoHead, JSON.stringify(meta), ctx.now, row.id);
    changed++;
    ctx.budget.processed++;
  }
  return changed;
}

function linkedTaskIdsForExtraction(db, row) {
  const ids = new Set();
  if (row.source_type === 'task' && row.source_id) ids.add(row.source_id);
  else if (row.source_type === 'run' && row.source_id) {
    const r = rowStatement(db, 'SELECT task_id FROM runs WHERE id=?').get(row.source_id);
    if (r?.task_id) ids.add(r.task_id);
  } else if (row.source_type === 'timeline' && row.source_id) {
    const tl = rowStatement(db, 'SELECT task_id, run_id FROM timeline WHERE id=?').get(row.source_id);
    if (tl?.task_id) ids.add(tl.task_id);
    if (tl?.run_id) {
      const r = rowStatement(db, 'SELECT task_id FROM runs WHERE id=?').get(tl.run_id);
      if (r?.task_id) ids.add(r.task_id);
    }
  } else if (row.source_type === 'bug' && row.source_id) {
    const b = rowStatement(db, 'SELECT fixed_by_task_id FROM bugs WHERE id=?').get(row.source_id);
    if (b?.fixed_by_task_id) ids.add(b.fixed_by_task_id);
  }
  for (const src of rowStatement(db, "SELECT source_id FROM memory_extraction_sources WHERE extraction_id=? AND source_type='task'").all(row.id)) {
    ids.add(src.source_id);
  }
  const meta = json(row.meta_json, {}) || {};
  if (typeof meta.task_id === 'string' && meta.task_id) ids.add(meta.task_id);
  if (typeof meta.taskId === 'string' && meta.taskId) ids.add(meta.taskId);
  return [...ids];
}

function latestTaskActivityAt(db, taskId, taskUpdatedAt) {
  let latest = Number.isFinite(taskUpdatedAt) ? taskUpdatedAt : 0;
  const ev = rowStatement(db, 'SELECT max(occurred_at) AS at FROM task_events WHERE task_id=?').get(taskId);
  if (Number.isFinite(ev?.at)) latest = Math.max(latest, ev.at);
  const run = rowStatement(db, 'SELECT max(coalesce(ended_at, started_at, 0)) AS at FROM runs WHERE task_id=?').get(taskId);
  if (Number.isFinite(run?.at)) latest = Math.max(latest, run.at);
  return latest;
}

function maintainOpenCommitments(db, ctx) {
  const rows = db.prepare(`
    SELECT id, source_type, source_id, source_at, meta_json, expires_at, created_at
    FROM memory_extractions WHERE status='active' AND category='open_commitment'
  `).all();
  const taskStmt = rowStatement(db, 'SELECT id, status, realized_state, updated_at FROM tasks WHERE id=?');
  const markStatus = rowStatement(db, 'UPDATE memory_extractions SET status=?, updated_at=? WHERE id=?');
  let changed = 0;
  for (const row of rows) {
    const taskIds = linkedTaskIdsForExtraction(db, row);
    const baseAt = row.source_at ?? row.created_at;
    let acceptedTask = null, lastProgressAt = baseAt;
    for (const taskId of taskIds) {
      const task = taskStmt.get(taskId);
      if (!task) continue;
      if (task.status === 'accepted' || task.realized_state === 'accepted') { acceptedTask = task; break; }
      lastProgressAt = Math.max(lastProgressAt, latestTaskActivityAt(db, taskId, task.updated_at));
    }
    if (acceptedTask) {
      markStatus.run('fulfilled', ctx.now, row.id);
      insertRow(db, 'memory_extraction_sources', {
        extraction_id: row.id, source_type: 'task', source_id: acceptedTask.id,
        role: 'fulfilled_by', source_at: acceptedTask.updated_at,
      }, { duplicate: true });
      changed++;
      ctx.budget.processed++;
      continue;
    }
    const expired = lastProgressAt > baseAt
      ? (ctx.now - lastProgressAt >= COMMITMENT_TTL_MS)
      : Number.isFinite(row.expires_at)
        ? ctx.now >= row.expires_at
        : (ctx.now - baseAt >= COMMITMENT_TTL_MS);
    if (expired) {
      markStatus.run('stale', ctx.now, row.id);
      changed++;
      ctx.budget.processed++;
    }
  }
  return changed;
}

function runMaintainExtractions(db, ctx) {
  const sig = computeExtractionMaintSig(db, ctx);
  if (!sig || getState(db, 'tier1.sig.maintain_extractions', null) === sig) return;
  ctx.budget.stage = 'maintain_extractions';
  runInTx(db, () => {
    dedupeTopicExtractions(db, ctx);
    markStaleProjectFacts(db, ctx);
    maintainOpenCommitments(db, ctx);
    const afterSig = computeExtractionMaintSig(db, ctx);
    setState(db, 'tier1.sig.maintain_extractions', afterSig ?? sig, ctx.now);
  });
}

function recordErrorBestEffort(db, error, now) {
  try {
    if (isUnavailable(db) || db.readOnly || !hasConsolidation(db)) return;
    runInTx(db, () => {
      setState(db, 'tier1.last_error', String(error?.message ?? error), now);
      setState(db, 'tier1.last_error_at', now, now);
    });
  } catch {}
}

function hasPendingWork(db, ctx, sigs) {
  if (ctx.budget.hitLimit) return true;
  const checksCursor = Number(getState(db, 'tier1.cursor.checks', 0)) || 0;
  if (db.prepare('SELECT 1 FROM checks WHERE rowid>? LIMIT 1').get(checksCursor)) return true;
  const timelineCursor = Number(getState(db, 'tier1.cursor.timeline', 0)) || 0;
  if (db.prepare('SELECT 1 FROM timeline WHERE seq>? LIMIT 1').get(timelineCursor)) return true;
  const bugsCursor = getState(db, 'tier1.cursor.bugs', { at: -1, id: '' });
  if (db.prepare('SELECT 1 FROM bugs WHERE updated_at>? OR (updated_at=? AND id>?) LIMIT 1')
    .get(bugsCursor.at, bugsCursor.at, bugsCursor.id)) return true;
  const tasksCursor = getState(db, 'tier1.cursor.tasks', { at: -1, id: '' });
  if (db.prepare('SELECT 1 FROM tasks WHERE updated_at>? OR (updated_at=? AND id>?) LIMIT 1')
    .get(tasksCursor.at, tasksCursor.at, tasksCursor.id)) return true;
  const runsCursor = getState(db, 'tier1.cursor.runs', { at: -1, id: '' });
  if (db.prepare('SELECT 1 FROM runs WHERE coalesce(ended_at,confirmed_at,started_at,0)>? OR (coalesce(ended_at,confirmed_at,started_at,0)=? AND id>?) LIMIT 1')
    .get(runsCursor.at, runsCursor.at, runsCursor.id)) return true;
  if (!ctx.skipGit && ctx.repoHead && getState(db, 'tier1.head.checked', null) !== ctx.repoHead) return true;
  const cutoff = ctx.now - PERIOD_AGE_MS;
  if (db.prepare(`SELECT 1 FROM timeline WHERE kind IN (${placeholders(CONVERSATION_KINDS)}) AND coalesce(occurred_at,recorded_at)<?
    AND NOT EXISTS (SELECT 1 FROM memory_digest_sources s JOIN memory_digests d ON d.id=s.digest_id
      WHERE d.kind='period_summary' AND s.source_type='timeline' AND s.source_id=timeline.id) LIMIT 1`)
    .get(...CONVERSATION_KINDS, cutoff)) return true;
  if (db.prepare(`SELECT 1 FROM runs WHERE ended_at IS NOT NULL AND ended_at<?
    AND NOT EXISTS (SELECT 1 FROM memory_digest_sources s JOIN memory_digests d ON d.id=s.digest_id
      WHERE d.kind='period_summary' AND s.source_type='run' AND s.source_id=runs.id) LIMIT 1`).get(cutoff)) return true;
  const extMaintSig = computeExtractionMaintSig(db, ctx);
  if (extMaintSig && getState(db, 'tier1.sig.maintain_extractions', null) !== extMaintSig) return true;
  for (const [kind, sig] of Object.entries(sigs)) {
    if (getState(db, 'tier1.sig.' + kind, null) !== sig) return true;
  }
  return false;
}

function consolidateStep(db, options = {}) {
  const started = performance.now();
  const now = Number.isFinite(options.now) ? Math.trunc(options.now) : Date.now();
  if (isUnavailable(db) || db.readOnly) {
    return {
      ok: false, hasMore: false, processed: 0, elapsedMs: 0, digestsWritten: 0, annotationsWritten: 0,
      stage: 'unavailable', error: db?.readOnly ? 'memory_db_readonly' : (db?.reason ?? 'memory_db_unavailable'),
    };
  }
  const timeoutMs = Number.isSafeInteger(options.busyTimeoutMs) ? options.busyTimeoutMs : DEFAULT_BUSY_TIMEOUT_MS;
  const ctx = createRunContext(db, options);
  try {
    return withShortBusyTimeout(db, timeoutMs, () => {
      ensureConsolidationSchema(db);
      const phases = [
        runAnnotateChecks, runAnnotateBugs, runAnnotateTasks, runAnnotateRuns,
        runAnnotateTimeline, runHeadRecheck, runCompressPeriod, runMaintainExtractions,
      ];
      for (const phase of phases) {
        if (ctx.budget.expired()) break;
        phase(db, ctx);
      }
      const sigs = computeSignatures(db, ctx.now);
      const synth = [
        [runIssueClusters, sigs.issue_cluster],
        [runTopicSummaries, sigs.topic_summary],
        [runRuleCandidates, sigs.rule_candidate],
        [runModuleHotspots, sigs.module_hotspot],
      ];
      for (const [fn, sig] of synth) {
        if (ctx.budget.expired()) break;
        fn(db, ctx, sig);
      }
      const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
      const more = hasPendingWork(db, ctx, sigs);
      runInTx(db, () => {
        setState(db, 'tier1.last_run_at', ctx.now, ctx.now);
        setState(db, 'tier1.last_duration_ms', elapsedMs, ctx.now);
        setState(db, 'tier1.last_processed', ctx.budget.processed, ctx.now);
        setState(db, 'watermark.tier1', ctx.now, ctx.now);
      });
      return {
        ok: true, hasMore: more, processed: ctx.budget.processed, elapsedMs,
        digestsWritten: ctx.budget.digestsWritten, annotationsWritten: ctx.budget.annotationsWritten,
        stage: ctx.budget.stage, error: null,
      };
    });
  } catch (error) {
    const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
    recordErrorBestEffort(db, error, now);
    return {
      ok: false, hasMore: true, busy: isBusy(error), processed: ctx.budget.processed, elapsedMs,
      digestsWritten: ctx.budget.digestsWritten, annotationsWritten: ctx.budget.annotationsWritten,
      stage: ctx.budget.stage, error: String(error?.message ?? error),
    };
  }
}

function wipeConsolidation(db, options = {}) {
  if (isUnavailable(db) || db.readOnly) {
    return { ok: false, error: db?.readOnly ? 'memory_db_readonly' : (db?.reason ?? 'memory_db_unavailable') };
  }
  const timeoutMs = Number.isSafeInteger(options.busyTimeoutMs) ? options.busyTimeoutMs : DEFAULT_BUSY_TIMEOUT_MS;
  try {
    return withShortBusyTimeout(db, timeoutMs, () => {
      const hasCons = hasConsolidation(db);
      const hasExt = hasExtractions(db);
      if (!hasCons && !hasExt) return { ok: true, error: null };
      runInTx(db, () => {
        if (hasCons) {
          db.exec(`
            UPDATE memory_digests SET superseded_by=NULL WHERE superseded_by IS NOT NULL;
            DELETE FROM memory_digest_sources;
            DELETE FROM memory_digests;
            DELETE FROM digest_search_index;
            DELETE FROM memory_annotations;
            DELETE FROM consolidation_state WHERE key NOT LIKE '${DREAM_STATE_PREFIX}%';
          `);
        }
        // The model's run log stays: the rebuild makes its decisions again (reapplyDreamDecisions).
        if (hasExt) wipeExtractionTablesInTx(db);
      });
      return { ok: true, error: null };
    });
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

function reapplyDreamLog(db, options) {
  const now = typeof options.now === 'function' ? options.now() : Number.isFinite(options.now) ? options.now : Date.now();
  return reapplyDreamDecisions(db, { now });
}

function runTier1RebuildLoop(db, options) {
  const maxSlices = Number.isSafeInteger(options.maxSlices) && options.maxSlices > 0 ? options.maxSlices : MAX_REBUILD_SLICES;
  let slices = 0, processed = 0, digestsWritten = 0, annotationsWritten = 0, last = null;
  while (slices < maxSlices) {
    last = consolidateStep(db, options);
    slices++;
    processed += last.processed;
    digestsWritten += last.digestsWritten;
    annotationsWritten += last.annotationsWritten;
    if (!last.ok || !last.hasMore) break;
  }
  return { ok: Boolean(last?.ok), hasMore: Boolean(last?.hasMore), slices, processed, digestsWritten, annotationsWritten, error: last?.error ?? null };
}

async function rebuildExtractionsLoop(db, batchFn, options, retractedKeys) {
  const maxBatches = Number.isSafeInteger(options.maxExtractBatches) && options.maxExtractBatches > 0 ? options.maxExtractBatches : 50;
  let inserted = 0, retractedSkipped = 0;
  const nowFn = typeof options.now === 'function' ? options.now : Number.isFinite(options.now) ? () => options.now : undefined;
  for (let i = 0; i < maxBatches; i++) {
    const res = await batchFn(db, {
      runModel: options.runModel,
      scrubText: options.scrubText,
      scrubContext: options.scrubContext,
      skipGit: options.skipGit,
      repoHead: options.repoHead,
      now: nowFn,
      retractedKeys,
    });
    inserted += res.inserted ?? 0;
    retractedSkipped += res.dropped?.retracted ?? 0;
    if (!res.ok || res.skipped) break;
  }
  return { inserted, retractedSkipped };
}

async function rebuildConsolidationAsync(db, options, started) {
  const wiped = wipeConsolidation(db, options);
  if (!wiped.ok) {
    return {
      ok: false, hasMore: false, slices: 0, processed: 0, elapsedMs: 0,
      digestsWritten: 0, annotationsWritten: 0, extractedOwner: 0, extractedRole: 0, retractedSkipped: 0, error: wiped.error,
    };
  }
  const retractedKeys = loadRetractedKeys(db);
  const owner = await rebuildExtractionsLoop(db, extractOwnerBatch, options, retractedKeys);
  const role = await rebuildExtractionsLoop(db, extractRoleBatch, options, retractedKeys);
  const tier1 = runTier1RebuildLoop(db, options);
  const dream = reapplyDreamLog(db, options);
  const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
  return {
    ...tier1,
    dreamReapplied: dream.reapplied,
    elapsedMs,
    extractedOwner: owner.inserted,
    extractedRole: role.inserted,
    retractedSkipped: owner.retractedSkipped + role.retractedSkipped,
  };
}

function rebuildConsolidation(db, options = {}) {
  const started = performance.now();
  if (typeof options.runModel === 'function') {
    return rebuildConsolidationAsync(db, options, started);
  }
  const wiped = wipeConsolidation(db, options);
  if (!wiped.ok) {
    return { ok: false, slices: 0, processed: 0, elapsedMs: 0, digestsWritten: 0, annotationsWritten: 0, error: wiped.error };
  }
  const tier1 = runTier1RebuildLoop(db, options);
  const dream = reapplyDreamLog(db, options);
  const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
  return { ...tier1, dreamReapplied: dream.reapplied, elapsedMs };
}

module.exports = {
  consolidateStep, wipeConsolidation, rebuildConsolidation, getConsolidationState, clearRepoFilesCache,
  isStaleWaitingTask, isPlaceholderBug, isSupersededFailedCheck,
  createCheckEvaluationContext, supersededCheckVerdict, findLaterPassForCheck,
  normalizeCommandKey, extractMentionedPaths, tokenizeTitle, jaccardSimilarity, moduleDirOf,
  DREAM_STATE_PREFIX, PERIOD_AGE_MS, SETTLED_TASK_AGE_MS, RULE_WINDOW_MS, RULE_THRESHOLD, DEFAULT_MAX_ROWS, DEFAULT_MAX_MS,
};
