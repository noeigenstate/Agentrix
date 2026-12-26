// Read-time predicates over evidence rows. Nothing here is stored: each answer is worked out again from the rows a reader holds.
const { FULL_COMMIT_ID, currentRepoHead, isCommitAncestor, rowStatement, validBugTitle } = require('./db.cjs');
const { latestCiChecks } = require('./write.cjs');

const SETTLED_TASK_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SETTLED_STATUSES = new Set(['handed_back', 'verified', 'accepted', 'cancelled']);

// Matches commandKey() of path-scopes.cjs for a value that may be missing, so check grouping and bug protection stay aligned.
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

function isStaleWaitingTask(task, hasActiveRun) {
  return Boolean(task && task.status === 'waiting' && !hasActiveRun);
}

// A task nobody is waiting on: closed or handed back a week ago, with no open run, bug or child task.
function isSettledTask(task, { hasActiveRun, hasOpenBug, hasOpenChild, now }) {
  return Boolean(task && SETTLED_STATUSES.has(task.status) && !hasActiveRun && !hasOpenBug && !hasOpenChild
    && now - task.updated_at >= SETTLED_TASK_AGE_MS);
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

// One context serves one evaluation: it reads the passed checks once. `since` is the oldest check it will be asked about.
function createCheckEvaluationContext(db, options = {}) {
  const skipGit = Boolean(options.skipGit);
  let headLoaded = options.repoHead !== undefined;
  let repoHead = options.repoHead;
  const ancestorCache = new Map();
  const ciLatestCache = new Map();
  const commandKeys = new Map();
  let activeCiSha, passes;
  const commandKey = command => {
    if (!commandKeys.has(command)) commandKeys.set(command, normalizeCommandKey(command));
    return commandKeys.get(command);
  };
  return {
    skipGit,
    // The passed checks of a command, oldest first.
    passesOf(command) {
      passes ??= Map.groupBy(db.prepare(`SELECT id, command, source, commit_sha, recorded_at, rowid FROM checks
        WHERE status='pass' AND recorded_at>=? ORDER BY recorded_at ASC, rowid ASC`).all(options.since ?? 0), pass => commandKey(pass.command));
      return passes.get(commandKey(command)) ?? [];
    },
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

function findLaterPassForCheck(check, ctx) {
  return ctx.passesOf(check.command).find(later => (later.recorded_at > check.recorded_at || later.recorded_at === check.recorded_at && later.rowid > check.rowid)
    && !(check.source === 'ci_github' && later.source === 'ci_github' && check.commit_sha && later.commit_sha && check.commit_sha !== later.commit_sha)) ?? null;
}

function supersededCheckVerdict(db, check, ctx) {
  if (!check || (check.status !== 'fail' && check.status !== 'error')) return null;
  const laterPass = findLaterPassForCheck(check, ctx);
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

module.exports = {
  SETTLED_TASK_AGE_MS, createCheckEvaluationContext, isPlaceholderBug, isSettledTask, isStaleWaitingTask,
  isSupersededFailedCheck, normalizeCommandKey, supersededCheckVerdict,
};
