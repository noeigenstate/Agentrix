const { createHash, randomUUID } = require('node:crypto');
const {
  FINAL_STATES, FULL_COMMIT_ID, RUN_FACT_TYPES, STAGE_KINDS, allowMissingTimelineRun, replayingTimeline, replayingHandback, replayingProgress,
  bytes, getRow, hasStageMarks, insertRow, isCorruption, isStorageError, isUnavailable, memoryError,
  normalizeTimelineKind, prefixBytes, projectPath, rememberWrite, resolveCommitId, rowStatement,
  prepareReceipt, publishReceipt, runInTx, settleReceipt, spoolWrite, timelineId, updateRow, validBugTitle,
} = require('./db.cjs');
const {
  checkProposal, checkSettlement, confirmEntry, entryOwnerEvidence, entryReason, invalidateEntry, lockEntry, promoteTaskEntries, proposeEntry,
  restoreEntry, revertEntries, settleEntries, storeDeadEnds, unlockEntry,
} = require('./team-entries.cjs');
const { anchorCommitToEntries, handbackState, missingChecksText, missingConstraintChecks, resolveCheckAnchors, runScopeFiles } = require('./team-evidence.cjs');
const { commandKey: protectionCommandKey } = require('./path-scopes.cjs');

const RUN_COLUMNS = 'seat role_type task_kind agent requested_model observed_model effort routing_verdict provider_session_id cwd worktree_branch base_commit brief_text lead_id helper_pid';
const END_COLUMNS = 'answer_source exit_code end_reason end_detail stopped_by active_ms input_tokens cached_tokens output_tokens total_output_tokens reported_cost_usd';
const CHECK_COLUMNS = 'task_id run_id change_id commit_sha exit_code ci_run_id ci_job_name ci_url actor_seat actor_model started_at finished_at';
const CHANGE_COLUMNS = 'task_id run_id commit_sha parent_sha branch commit_subject out_of_scope_count supersedes_id committed_at';
const BUG_COLUMNS = 'found_by_seat found_by_model found_in_run_id found_in_check_id fixed_by_task_id fixed_by_change_id fixed_by_commit verified_by_check_id';
const TIMELINE_COLUMNS = 'speaker_seat speaker_agent speaker_model provider_session_id turn_id title supersedes_id';
const STARTED = new Set(['running', 'waiting', 'blocked']);
const UNREADY_FOR_VERIFICATION = new Set(['queued', 'running', 'cancelled']);
const VERIFIED_REALIZATIONS = new Set(['verified_local', 'verified_ci', 'accepted']);
const LOCAL_EVIDENCE = new Set(['check_pass', 'review_pass']);
const USER_TRANSITIONS = new Set(['planned', 'verified', 'changes_requested', 'blocked', 'cancelled']);
const CURRENT_BUG = "b.status NOT IN ('wontfix','duplicate') AND NOT EXISTS (SELECT 1 FROM bugs newer WHERE newer.supersedes_id=b.id)";

const fail = (code, message) => { throw memoryError('memory.' + code, message); };
const text = (value, name) => typeof value === 'string' && value.trim() ? value : fail('invalid_input', name + ' must be a nonempty string');
function bugTitle(value) {
  const raw = text(value, 'Bug title');
  if (!validBugTitle(raw)) fail('invalid_input', 'Bug title must be descriptive');
  return raw;
}
const optional = (value, fallback) => typeof value === 'string' && value.trim() ? value : fallback;
const stamp = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const shape = row => Object.fromEntries(Object.entries(row || {}).map(([key, value]) => [
  key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase()), value,
]));

function hadRecord(db, table, id) {
  return getRow(db, table, id) || fail('unknown_record', 'Unknown ' + table + ' record');
}

function pick(row, names) {
  return Object.fromEntries(names.split(' ').filter(key => row[key] !== undefined).map(key => [key, row[key]]));
}

function bit(value) {
  if (value == null) return null;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  return fail('invalid_input', 'Expected a boolean');
}

// The run table records whether acceleration was active. Live routing receipts carry the exact tier.
const runFastBit = value => bit(value === 'ultrafast' ? true : value);

function decoded(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function array(value) {
  const list = decoded(value) ?? [];
  if (!Array.isArray(list)) return fail('invalid_input', 'Expected a list');
  return list;
}

const listJson = value => JSON.stringify(array(value));
const stringList = value => [...new Set(array(value).map(item => text(item, 'List item')))];

function repoPath(file) {
  return projectPath(file) || fail('invalid_path', 'Expected a repository-relative path');
}

function ensureDuplicate(previous, row, excluded = []) {
  for (const [key, value] of Object.entries(row)) {
    if (!excluded.includes(key) && previous[key] !== value) fail('conflicting_record', 'The record ID already has different evidence');
  }
}

function putAppend(db, table, row, excluded) {
  const previous = getRow(db, table, row.id);
  if (!previous) return insertRow(db, table, row);
  ensureDuplicate(previous, row, excluded);
  return 0;
}

const UPSTREAM_CYCLE = 'WITH RECURSIVE upstream(id) AS (SELECT ? UNION SELECT d.depends_on_task_id FROM task_deps d JOIN upstream u ON d.task_id=u.id)'
  + ' SELECT 1 AS cycle FROM upstream WHERE id=?';
const UNMET = "(t.status NOT IN ('handed_back','verified','accepted') OR EXISTS (SELECT 1 FROM runs r WHERE r.task_id=t.id AND r.ended_at IS NULL))";

// A dependency is named by its task or by a run of it.
const dependencyTask = (db, id) => getRow(db, 'tasks', id) || getRow(db, 'tasks', getRow(db, 'runs', id)?.task_id ?? id);

function dependsOn(db, taskId, dependencies, at) {
  const cycle = db.prepare(UPSTREAM_CYCLE);
  for (const item of array(dependencies)) {
    const given = typeof item === 'string' ? item : item.depends_on_task_id ?? item.task_id ?? item.id;
    const { id } = dependencyTask(db, text(given, 'Dependency')) || fail('unknown_record', 'Unknown tasks record');
    if (cycle.get(id, taskId)) fail('task_dependency_cycle', 'The dependency would create a cycle');
    insertRow(db, 'task_deps', { task_id: taskId, depends_on_task_id: id, kind: item.kind ?? 'blocks', created_at: at }, { duplicate: true });
  }
}

function taskEvent(db, task, event) {
  const { id, at, kind, ref, run, note = null, actor = { kind: 'system' }, status = task.status, realized = task.realized_state } = event;
  const prior = getRow(db, 'task_events', id);
  if (prior) return;
  insertRow(db, 'task_events', {
    id, task_id: task.id, run_id: run?.id ?? null, from_status: event.initial ? null : task.status, to_status: status,
    realized_state: realized, actor_kind: actor.kind, actor_seat: actor.seat ?? null, actor_model: actor.model ?? null,
    evidence_kind: kind, evidence_ref: ref ?? null, note, occurred_at: at,
  });
  if (status !== task.status || realized !== task.realized_state || at > task.updated_at) {
    updateRow(db, 'tasks', task.id, { status, realized_state: realized, updated_at: Math.max(task.updated_at, at) });
  }
}

function plan(db, context, input, status = 'planned') {
  const row = shape(input), id = row.task_id ?? row.id ?? context.id;
  const at = stamp(row.created_at, context.at);
  const task = {
    id, parent_task_id: row.parent_task_id ?? null, title: text(row.title, 'Task title'),
    description: text(row.description ?? row.brief_text ?? row.brief ?? 'unknown', 'Task description'),
    seat: row.seat ?? null, role_type: row.role_type ?? row.role ?? null,
    allow_globs_json: listJson(row.allow_globs_json ?? row.allow_globs ?? row.allow),
    read_only: bit(row.read_only) ?? 0, status, created_by: row.created_by ?? 'orchestrator', created_at: at, updated_at: at,
  };
  if (task.parent_task_id != null) hadRecord(db, 'tasks', task.parent_task_id);
  const previous = getRow(db, 'tasks', id);
  if (previous) ensureDuplicate(previous, task, ['created_at', 'updated_at', 'status']);
  else insertRow(db, 'tasks', task);
  dependsOn(db, id, row.depends_on, at);
  taskEvent(db, previous ?? { ...task, realized_state: 'unverified' }, {
    id: 'plan:' + id, at, kind: 'plan_task', ref: id, actor: { kind: task.created_by }, initial: true,
  });
  return { task_id: id, status };
}

function activeRun(db, taskId) {
  return db.prepare('SELECT id FROM runs WHERE task_id=? AND ended_at IS NULL').get(taskId);
}

function latestRun(db, taskId) {
  return db.prepare('SELECT id,started_at FROM runs WHERE task_id=? ORDER BY ended_at IS NULL DESC,ended_at DESC,rowid DESC LIMIT 1').get(taskId);
}

function checkBlockingDependencies(db, taskId) {
  const unmet = db.prepare(`
    SELECT t.id FROM task_deps d JOIN tasks t ON t.id=d.depends_on_task_id
    WHERE d.task_id=? AND d.kind='blocks' AND ${UNMET}
    ORDER BY t.id LIMIT 1
  `).get(taskId);
  if (unmet) fail('unmet_dependency', 'A blocking dependency has not been handed back: ' + unmet.id);
}

// What createRun would refuse a start for, read before it: each unknown id, circle and unmet task among the given
// dependencies and those its task was planned with.
function startBlockers(db, taskId, dependencies) {
  const planned = db.prepare("SELECT depends_on_task_id AS id FROM task_deps WHERE task_id=? AND kind='blocks'").all(taskId ?? null);
  const cycle = db.prepare(UPSTREAM_CYCLE), unmet = db.prepare('SELECT 1 FROM tasks t WHERE t.id=? AND ' + UNMET), found = new Map();
  for (const given of [...planned.map(row => row.id), ...dependencies]) {
    const task = dependencyTask(db, given);
    if (!task) { found.set(given, { id: given }); continue; }
    const { id, title, status } = task;
    if (taskId && cycle.get(id, taskId)) found.set(id, { id, title, cycle: true });
    else if (unmet.get(id)) found.set(id, { id, title, status, running: !!activeRun(db, id) });
  }
  return [...found.values()];
}

function createRun(db, context, input) {
  const row = shape(input), id = row.run_id ?? row.id ?? context.id;
  const previous = getRow(db, 'runs', id);
  if (previous) {
    if (row.task_id && row.task_id !== previous.task_id) fail('conflicting_record', 'This run already belongs to a different task');
    if (row.seat != null && row.seat !== previous.seat) fail('conflicting_record', 'This run already has a different seat');
    return { run_id: id, task_id: previous.task_id };
  }
  const started = stamp(row.started_at, context.at);
  const taskId = row.task_id ?? context.id;
  if (!row.task_id) plan(db, context, { ...row, task_id: taskId }, 'queued');
  const task = hadRecord(db, 'tasks', taskId);
  if (activeRun(db, taskId)) fail('task_already_running', 'This task already has an active run');
  if (row.task_id) {
    if (row.parent_task_id != null) hadRecord(db, 'tasks', row.parent_task_id);
    dependsOn(db, taskId, row.depends_on, started);
  }
  checkBlockingDependencies(db, taskId);
  const run = {
    ...pick(row, RUN_COLUMNS), id, task_id: taskId, seat: row.seat ?? task.seat, role_type: row.role_type ?? row.role ?? task.role_type ?? 'unknown',
    agent: row.agent ?? 'unknown', requested_model: row.requested_model ?? row.model ?? null, observed_model: row.observed_model ?? 'unreported',
    worktree_branch: row.worktree_branch ?? row.branch ?? null, fast: runFastBit(row.fast),
    allow_globs_json: listJson(row.allow_globs_json ?? row.allow_globs ?? row.allow ?? task.allow_globs_json),
    read_only: bit(row.read_only) ?? task.read_only, small: bit(row.small) ?? 0, brief_text: row.brief_text ?? row.brief ?? task.description, started_at: started,
  };
  insertRow(db, 'runs', run);
  taskEvent(db, task, {
    id: 'start-role:' + id, at: started, kind: 'start_role', ref: id, run,
    status: 'queued', realized: 'unverified', actor: { kind: 'orchestrator', seat: run.seat },
  });
  return { run_id: id, task_id: taskId };
}

function runTaskEvent(db, context, run, kind, status, note, actor, importedFinish) {
  const task = hadRecord(db, 'tasks', run.task_id);
  const writable = importedFinish
    ? ['planned', 'queued'].includes(importedFinish.from_status) || STARTED.has(importedFinish.from_status)
    : task.status === 'queued' || STARTED.has(task.status);
  const taskMovedOn = importedFinish && rowStatement(db, 'SELECT 1 FROM task_events WHERE task_id=? AND seq>? LIMIT 1').get(task.id, importedFinish.seq);
  taskEvent(db, task, {
    id: context.id, at: context.at, kind, status: writable && !taskMovedOn && status ? status : task.status, ref: run.id, note, run, actor,
  });
}

function confirmRun(db, context, runId, evidence) {
  const run = hadRecord(db, 'runs', runId), row = shape(evidence);
  if (run.ended_at != null) fail('run_ended', 'This role already handed back its result');
  const route = shape(row.routing);
  const patch = pick({ ...route, ...row }, 'observed_model effort routing_verdict provider_session_id');
  if (row.model != null || route.model != null) patch.observed_model ??= row.model ?? route.model;
  if (row.session != null) patch.provider_session_id ??= row.session;
  if (route.verdict != null) patch.routing_verdict ??= route.verdict;
  if (row.fast != null || route.fast != null) patch.fast = runFastBit(row.fast ?? route.fast);
  patch.confirmed_at = run.confirmed_at ?? stamp(row.confirmed_at ?? row.at, context.at);
  if (Object.entries(patch).every(([key, value]) => run[key] === value)) return;
  updateRow(db, 'runs', runId, patch);
  const task = hadRecord(db, 'tasks', run.task_id);
  runTaskEvent(db, { ...context, at: stamp(row.at, context.at) }, run, 'dispatch_started', task.status === 'queued' ? 'running' : null,
    JSON.stringify(patch), { kind: 'system', seat: run.seat, model: patch.observed_model ?? run.observed_model });
}

function updateMyTask(db, context, binding, input) {
  const bound = shape(binding), row = shape(input), run = getRow(db, 'runs', bound.run_id);
  const ended = run?.ended_at != null;
  if (!run || run.task_id !== bound.task_id || (run.seat || null) !== (bound.seat || null) || (ended && !context[replayingProgress])) {
    fail('unbound_task', 'Role can only update its own current running task');
  }
  if (!STARTED.has(row.status)) fail('role_status_forbidden', 'The requested status is outside the role’s permission');
  const note = text(row.note, 'Progress note');
  if ([...note].length > 500) fail('invalid_input', 'Progress note exceeds 500 characters');
  if (row.blocked_by) hadRecord(db, 'tasks', row.blocked_by);
  const task = hadRecord(db, 'tasks', run.task_id);
  if (ended) fail('run_already_finalized', 'Queued progress belongs to a finalized run');
  if (!STARTED.has(task.status)) fail('role_status_forbidden', 'Task is outside the role’s progress states');
  taskEvent(db, task, {
    id: context.id, at: context.at, kind: 'role_progress', status: row.status, ref: row.blocked_by ?? run.id, run,
    actor: { kind: 'role', seat: run.seat, model: run.observed_model }, note,
  });
  return { task_id: run.task_id, status: row.status };
}

function checkEvidence(db, taskId, ref) {
  const exact = getRow(db, 'checks', ref);
  const where = exact ? 'c.id=?' : '(c.run_id=? OR c.commit_sha=?)';
  return db.prepare(
    'SELECT c.*,r.task_id AS evidence_run_task_id FROM checks c LEFT JOIN runs r ON r.id=c.run_id LEFT JOIN changes h ON h.id=c.change_id WHERE ' + where
    + ' AND (coalesce(c.task_id,r.task_id,h.task_id)=? OR EXISTS (SELECT 1 FROM changes v'
    + ' LEFT JOIN change_tasks ct ON ct.change_id=v.id'
    + " LEFT JOIN change_links l ON l.commit_change_id=v.id AND l.link_kind='commits' AND l.confidence='proven'"
    + ' LEFT JOIN changes edited ON edited.id=l.target_change_id LEFT JOIN runs worker ON worker.id=edited.run_id'
    + ' WHERE (v.commit_sha=c.commit_sha OR v.id=c.change_id) AND ? IN (v.task_id,ct.task_id,edited.task_id,worker.task_id)))'
    + ' ORDER BY c.recorded_at DESC,c.rowid DESC',
  ).all(...(exact ? [ref] : [ref, ref]), taskId, taskId);
}

// A failure the role reported counts against its run. One the program observed counts only on the code that was handed
// back and while no later run of the same command passed: an earlier failure is the history of the work, not its result.
function hasFailedChecks(db, runId) {
  if (runId == null) return false;
  const failed = db.prepare(`SELECT c.source,c.code_fingerprint FROM checks c WHERE c.run_id=? AND c.status IN ('fail','error') AND NOT EXISTS (
    SELECT 1 FROM checks p WHERE p.run_id=c.run_id AND p.source='tool_observation' AND c.source='tool_observation' AND p.command=c.command
      AND p.status='pass' AND p.rowid>c.rowid)`).all(runId);
  if (!failed.length) return false;
  const state = handbackState(db, runId);
  return failed.some(check => check.source !== 'tool_observation' || check.code_fingerprint === state);
}

function latestCiChecks(db, sha) {
  return db.prepare(`
    WITH observations AS (
      SELECT rowid,id,command,ci_run_id,ci_job_name,status,coalesce(finished_at,started_at,recorded_at) AS checked_at
      FROM checks WHERE source='ci_github' AND commit_sha=? AND ci_run_id IS NOT NULL
    ), workflows AS (
      SELECT command,ci_run_id,row_number() OVER (
        PARTITION BY command ORDER BY max(checked_at) DESC,cast(ci_run_id AS INTEGER) DESC,max(rowid) DESC
      ) AS attempt
      FROM observations GROUP BY command,ci_run_id
    ), results AS (
      SELECT o.id,o.command,o.ci_job_name,o.status,row_number() OVER (PARTITION BY o.command,o.ci_job_name ORDER BY o.checked_at DESC,o.rowid DESC) AS version
      FROM observations o JOIN workflows w USING (command,ci_run_id) WHERE w.attempt=1
    )
    SELECT id,command,ci_job_name,status FROM results WHERE version=1
  `).all(sha);
}

function checkCiEvidence(db, checks, status) {
  const ci = checks.filter(check => check.source === 'ci_github' && check.ci_run_id && check.commit_sha);
  const commits = new Set(ci.map(check => check.commit_sha));
  if (commits.size !== 1) fail('invalid_evidence', 'Stored GitHub CI results for one linked commit are required');
  const latest = latestCiChecks(db, ci[0].commit_sha);
  const referenced = new Set(ci.map(check => check.id));
  if (status === 'verified' && (!ci.some(check => check.status === 'pass') || !latest.length || latest.some(check => check.status !== 'pass'))) {
    fail('unverified_task', 'The latest results of all workflows on the commit must pass before verification');
  }
  if (status === 'changes_requested' && !latest.some(check => referenced.has(check.id) && ['fail', 'error'].includes(check.status))) {
    fail('unverified_task', 'Requesting changes requires a current failed workflow result');
  }
}

function transitionEvidence(db, task, row) {
  const { evidence_ref: ref, evidence_kind: kind } = row;
  const run = getRow(db, 'runs', ref);
  const relatedRun = run?.task_id === task.id ? run : undefined;
  if (kind === 'check_pass') {
    const latest = latestRun(db, task.id);
    const passing = checkEvidence(db, task.id, ref).some(check => {
      if (check.status !== 'pass' || check.source === 'ci_github' || hasFailedChecks(db, check.run_id)) return false;
      if (!latest) return true;
      if (check.evidence_run_task_id === task.id && check.run_id !== latest.id) return false;
      return latest.started_at == null || (check.started_at ?? check.finished_at ?? check.recorded_at) >= latest.started_at;
    });
    if (!passing) fail('unverified_task', 'A current passing check with no failed checks in its run is required');
  } else if (kind === 'check_fail') {
    if (!checkEvidence(db, task.id, ref).some(check => ['fail', 'error'].includes(check.status))) {
      fail('invalid_evidence', 'A failed check for this task is required');
    }
  } else if (kind === 'ci_github') {
    checkCiEvidence(db, checkEvidence(db, task.id, ref), row.status);
  } else if (kind.startsWith('review_')) {
    if (!run || run.ended_at == null || !/^(review|审查)$/i.test(run.role_type)) fail('invalid_evidence', 'A completed review run is required');
    if (run.task_id !== task.id && !db.prepare(
      'SELECT 1 FROM task_deps WHERE (task_id=? AND depends_on_task_id=?) OR (task_id=? AND depends_on_task_id=?)'
      + ' UNION SELECT 1 FROM tasks WHERE id=? AND parent_task_id=?',
    ).get(task.id, run.task_id, run.task_id, task.id, run.task_id, task.id)) fail('invalid_evidence', 'The review is not linked to this task');
    if (kind === 'review_pass' && (run.end_reason !== 'exit' || hasFailedChecks(db, run.id))) {
      fail('invalid_evidence', 'The review did not complete successfully');
    }
  } else if (kind === 'stop_signal') {
    const latest = latestRun(db, task.id);
    if (!latest && task.status === 'planned' && row.status === 'cancelled' && ref === task.id) return;
    if (relatedRun?.ended_at == null || relatedRun.end_reason !== 'killed' || latest.id !== ref || activeRun(db, task.id)) {
      fail('invalid_evidence', 'Stopping a task requires its latest stopped run');
    }
  } else if (!relatedRun) fail('invalid_evidence', 'A stored run for this task is required');
  return relatedRun;
}

function provesOwnerTaskAction(db, id, taskId, outcome) {
  const proof = db.prepare('SELECT kind,speaker_kind,provenance,metadata_json,task_id,occurred_at FROM timeline WHERE id=?').get(timelineId(db, id));
  if (proof?.speaker_kind !== 'owner' || proof.task_id != null && proof.task_id !== taskId) return false;
  if (activeRun(db, taskId)) return false;
  const { last_handback } = db.prepare('SELECT max(ended_at) AS last_handback FROM runs WHERE task_id=?').get(taskId);
  if (last_handback == null || proof.occurred_at <= last_handback) return false;
  if (proof.kind === 'owner_ask') return knownOwnerInput(proof);
  if (proof.kind === 'owner_intervention') return outcome === 'sent-back' && proof.provenance === 'intervention_ipc';
  return proof.kind === 'owner_acceptance' && proof.provenance === 'grade_ipc' && roundMetadata(proof).outcome === outcome;
}

function transitionTask(db, context, actor, input) {
  const row = shape(input), task = hadRecord(db, 'tasks', row.task_id);
  const owner = actor?.kind === 'owner', ci = actor?.kind === 'ci', orchestrator = actor?.kind === 'orchestrator';
  if (!owner && !ci && !orchestrator) fail('task_actor_forbidden', 'Task status requires the owner, orchestrator or CI');
  const kind = text(row.evidence_kind, 'Evidence kind');
  const ownerAction = owner && ['owner_grade', 'owner_action'].includes(kind)
    || orchestrator && kind === 'owner_action' && row.status === 'accepted';
  if (!USER_TRANSITIONS.has(row.status) && !(row.status === 'accepted' && (owner || ownerAction))) {
    fail('task_status_forbidden', 'Status is outside this actor’s permission');
  }
  if (ci && kind !== 'ci_github') fail('invalid_evidence', 'CI status requires GitHub CI evidence');
  if (orchestrator && !ownerAction && !['check_pass', 'check_fail', 'review_pass', 'review_reject', 'ci_github', 'stop_signal'].includes(kind)) {
    fail('invalid_evidence', 'Evidence kind is outside the orchestrator’s permission');
  }
  const ref = text(row.evidence_ref, 'Evidence reference');
  if (row.status === 'accepted' && (!ownerAction || UNREADY_FOR_VERIFICATION.has(task.status))) {
    fail('owner_acceptance_required', 'Acceptance requires a handed-back task and a recorded owner action');
  }
  if (ownerAction) {
    const outcome = row.status === 'accepted' ? 'passed' : 'sent-back';
    if (!provesOwnerTaskAction(db, ref, task.id, outcome)) {
      fail('owner_acceptance_required', 'Acceptance requires a recorded owner action for this task');
    }
  }
  let realized = row.realized_state ?? task.realized_state;
  if (row.status === 'verified') {
    if (UNREADY_FOR_VERIFICATION.has(task.status) || activeRun(db, task.id)) fail('unverified_task', 'The task must be handed back before verification');
    // A constraint that names a check is held by the program: no check, review or CI verifies the task without its observed pass.
    const missing = missingConstraintChecks(db, task.id);
    if (missing.length) fail('unverified_task', missingChecksText(missing));
    if (kind === 'ci_github') realized = 'verified_ci';
    else if (LOCAL_EVIDENCE.has(kind)) realized = 'verified_local';
    else fail('unverified_task', 'Verification requires a passing stored check, independent review or CI');
  } else if (row.status === 'accepted') realized = 'accepted';
  else if (VERIFIED_REALIZATIONS.has(row.realized_state)) {
    fail('invalid_evidence', 'The requested status cannot set this realization level');
  } else if (row.status === 'changes_requested' && VERIFIED_REALIZATIONS.has(realized)) realized = 'regressed';
  const run = ownerAction ? undefined : transitionEvidence(db, task, row);
  const id = row.id ?? context.id, recorded = Boolean(getRow(db, 'task_events', id));
  taskEvent(db, task, { id, at: stamp(row.occurred_at, context.at), kind, ref, status: row.status, realized, run, actor, note: row.note });
  // The evidence that verified the task is the evidence that promotes its memory drafts, in the same transaction.
  if (row.status === 'verified' && !recorded) promoteTaskEntries(db, context, task.id, { kind, ref, actor: actor.kind });
}

function acceptTask(db, context, input) {
  let { taskId, outcome, evidenceId, note } = input ?? {};
  if (typeof taskId !== 'string' || !['passed', 'sent-back'].includes(outcome)) fail('invalid_input', 'Invalid task acceptance');
  if (!getRow(db, 'tasks', taskId)) throw memoryError('task_missing', '任务不存在。');
  if (evidenceId) {
    if (!provesOwnerTaskAction(db, evidenceId, taskId, outcome)) throw memoryError('owner_evidence_required', '验收依据须为已确认的主人发言或评分。');
  } else {
    evidenceId = 'grade:' + context.id;
    appendTimeline(db, context, { id: evidenceId, task_id: taskId, kind: 'owner_acceptance', speaker_kind: 'owner', provenance: 'grade_ipc',
      body: note ?? (outcome === 'passed' ? '通过' : '打回'), metadata: { outcome } });
  }
  const status = outcome === 'passed' ? 'accepted' : 'changes_requested';
  transitionTask(db, context, { kind: 'owner' }, { task_id: taskId, status, realized_state: outcome === 'passed' ? 'accepted' : 'regressed',
    evidence_kind: 'owner_grade', evidence_ref: evidenceId, note });
  return { available: true, taskId, status };
}

function linkedRun(db, row, allowMissing = false) {
  if (row.run_id == null) return null;
  const run = allowMissing ? getRow(db, 'runs', row.run_id) : hadRecord(db, 'runs', row.run_id);
  if (run && row.task_id != null && row.task_id !== run.task_id) fail('conflicting_record', 'Run and task do not match');
  return run;
}

function recordChange(db, context, input) {
  const row = shape(input), run = linkedRun(db, row), id = row.change_id ?? row.id ?? context.id;
  const item = {
    ...pick(row, CHANGE_COLUMNS), id, task_id: row.task_id ?? run?.task_id ?? null,
    change_kind: row.change_kind ?? row.kind ?? (run ? 'worker_diff' : 'lead_edit'), seat: run?.seat ?? row.seat ?? 'unknown',
    agent: run?.agent ?? row.agent ?? 'unknown', model: run?.observed_model ?? row.model ?? 'unreported', summary: row.summary ?? '',
    attribution_confidence: row.attribution_confidence ?? 'unknown', recorded_at: stamp(row.recorded_at, context.at),
  };
  putAppend(db, 'changes', item, ['recorded_at']);
  for (const file of array(row.files)) {
    const detail = typeof file === 'string' ? { file_path: file } : shape(file);
    const path = repoPath(detail.file_path ?? detail.path);
    const values = {
      change_id: id, file_path: path, old_path: detail.old_path == null ? null : repoPath(detail.old_path), op: detail.op ?? 'U',
      lines_added: detail.lines_added ?? detail.added ?? null,
      lines_deleted: detail.lines_deleted ?? detail.deleted ?? null, in_scope: bit(detail.in_scope),
    };
    const old = db.prepare('SELECT * FROM change_files WHERE change_id=? AND file_path=?').get(id, path);
    if (old) ensureDuplicate(old, values);
    else insertRow(db, 'change_files', values);
  }
  for (const taskId of stringList(row.task_ids)) insertRow(db, 'change_tasks', { change_id: id, task_id: taskId }, { duplicate: true });
  return { change_id: id };
}

function linkCommit(db, context, input) {
  const row = shape(input), change = { ...row, ...shape(row.change) };
  const sha = text(change.commit_sha ?? change.sha, 'Commit SHA').toLowerCase();
  if (!FULL_COMMIT_ID.test(sha)) fail('invalid_input', 'Commit SHA must be the full Git object ID');
  const known = db.prepare("SELECT id FROM changes WHERE commit_sha=? AND change_kind IN ('legacy_commit','commit') ORDER BY recorded_at DESC LIMIT 1").get(sha);
  const id = change.change_id ?? change.id ?? known?.id ?? 'commit:' + sha;
  if (!known || known.id !== id) recordChange(db, context, { ...change, id, commit_sha: sha, change_kind: 'commit' });
  for (const taskId of stringList(row.task_ids)) insertRow(db, 'change_tasks', { change_id: id, task_id: taskId }, { duplicate: true });
  const changes = new Set(stringList(row.change_ids ?? row.target_change_ids));
  for (const runId of stringList(row.run_ids)) {
    const run = hadRecord(db, 'runs', runId);
    insertRow(db, 'change_tasks', { change_id: id, task_id: run.task_id }, { duplicate: true });
    for (const target of db.prepare("SELECT id FROM changes WHERE run_id=? AND change_kind='worker_diff'").all(runId)) changes.add(target.id);
  }
  let linked = 0;
  for (const target of changes) {
    if (target === id) fail('invalid_input', 'A change cannot link to itself');
    linked += insertRow(db, 'change_links', {
      commit_change_id: id, target_change_id: target, link_kind: row.link_kind ?? 'commits',
      confidence: row.confidence ?? 'proven', evidence: row.evidence ?? row.note ?? sha, created_at: context.at,
    }, { duplicate: true });
  }
  // Memory follows the code in the same transaction: a proven revert invalidates the entries tied only to reverted commits,
  // and a commit recorded for a task is anchored to the entries that task already promoted.
  if (row.link_kind === 'reverts' && (row.confidence ?? 'proven') === 'proven') {
    for (const target of changes) revertEntries(db, context, hadRecord(db, 'changes', target).commit_sha, sha);
  }
  anchorCommitToEntries(db, id);
  return { change_id: id, linked };
}

function protectionCommands(db, bugId = null) {
  const commands = new Map();
  const query = 'SELECT p.bug_id,p.command FROM bug_protections p JOIN bugs b ON b.id=p.bug_id WHERE ' + CURRENT_BUG;
  const rows = bugId == null ? db.prepare(query).iterate() : db.prepare(query + ' AND p.bug_id=?').iterate(bugId);
  for (const { bug_id, command } of rows) {
    const key = protectionCommandKey(command);
    if (!commands.has(key)) commands.set(key, new Set());
    commands.get(key).add(bug_id);
  }
  return commands;
}

function appendRegression(db, bugId, run, checkId, at) {
  const id = 'regression:' + bugId + ':' + checkId;
  const inserted = insertRow(db, 'bug_regressions', {
    id, bug_id: bugId, run_id: run.id, check_id: checkId, seat: optional(run.seat, 'unknown'),
    model: run.observed_model === 'unreported' ? 'unknown' : optional(run.observed_model, 'unknown'),
    recorded_at: at,
  }, { duplicate: true });
  return { regression_id: id, inserted: Boolean(inserted) };
}

function protectionFailure(db, context, input) {
  const row = shape(input), run = hadRecord(db, 'runs', row.run_id), check = hadRecord(db, 'checks', row.check_id);
  if (check.run_id !== run.id || check.status !== 'fail') fail('invalid_evidence', 'A failed protection check from the specified run is required');
  const key = protectionCommandKey(check.command);
  if (!protectionCommands(db, row.bug_id ?? '').has(key)) fail('invalid_evidence', 'The failed command does not protect this bug');
  return appendRegression(db, row.bug_id, run, check.id, stamp(row.recorded_at, context.at));
}

// protect false records a failure the same run later saw pass: it is evidence of the attempt and no regression of a fix.
function recordChecks(db, context, rows, protect = true) {
  let written = 0, protections;
  for (const [index, input] of array(rows).entries()) {
    const row = shape(input), run = linkedRun(db, row), id = row.check_id ?? row.id ?? context.id + ':check:' + index;
    const command = text(row.command, 'Check command');
    const check = {
      ...pick(row, CHECK_COLUMNS), id, task_id: row.task_id ?? run?.task_id ?? null,
      source: row.source ?? 'finish_role', command, status: row.status ?? row.result,
      summary: row.summary == null && row.note == null ? null : prefixBytes(String(row.summary ?? row.note), 4096),
      code_fingerprint: row.code_fingerprint ?? null, code_fingerprint_inferred: row.code_fingerprint ? bit(row.code_fingerprint_inferred) ?? 0 : 0,
      recorded_at: stamp(row.recorded_at, context.at),
    };
    if (check.source === 'ci_github' && !row.ci_run_id) fail('invalid_evidence', 'A GitHub result requires a CI run ID');
    if (check.ci_run_id != null) check.ci_run_id = String(check.ci_run_id);
    if (run) {
      check.actor_seat = run.seat;
      check.actor_model = run.observed_model;
    }
    // GitHub can return job details after the workflow result is already visible.
    const excluded = check.source === 'ci_github' ? ['recorded_at', 'summary'] : ['recorded_at'];
    written += putAppend(db, 'checks', check, excluded);
    for (const file of array(row.files)) insertRow(db, 'check_files', { check_id: id, file_path: repoPath(file) }, { duplicate: true });
    if (run && protect && check.status === 'fail') {
      protections ??= protectionCommands(db);
      for (const bugId of protections.get(protectionCommandKey(command)) ?? []) appendRegression(db, bugId, run, id, context.at);
    }
  }
  return written;
}

function recordTaskRegression(db, at, run) {
  const regression = db.prepare('SELECT r.check_id FROM bug_regressions r JOIN bugs b ON b.id=r.bug_id WHERE r.run_id=? AND '
    + CURRENT_BUG + ' ORDER BY r.rowid LIMIT 1').get(run.id);
  if (!regression) return;
  const task = hadRecord(db, 'tasks', run.task_id);
  taskEvent(db, task, {
    id: 'role-regression:' + run.id, at, kind: 'check_fail', ref: regression.check_id, run,
    status: 'changes_requested', realized: 'regressed', actor: { kind: 'orchestrator' }, note: 'A check protecting a fixed defect failed.',
  });
}

function detachedFinishWithoutHandback(db, run, placeholder) {
  if (run.ended_at == null || !placeholder && run.origin_source !== 'live') return null;
  return rowStatement(db, `SELECT imported.seq,imported.from_status FROM task_events imported
    WHERE imported.run_id=? AND imported.actor_kind='legacy' AND imported.evidence_kind='legacy_import' AND (imported.from_status IS NOT NULL OR ?)
      AND NOT EXISTS (SELECT 1 FROM task_events written WHERE written.run_id=imported.run_id AND written.actor_kind='system'
        AND written.evidence_kind IN ('finish_role','worker_exit','scope_violation','permission_refusal','worker_error','stop_signal'))
    ORDER BY imported.seq DESC LIMIT 1`).get(run.id, Number(placeholder));
}

function matchesDetachedHandback(db, row, run, task) {
  // The detached import supplies a placeholder task. Only restore evidence for the same confirmed run and outcome.
  return run.origin_source === 'legacy_detached' && task.id === 'legacy:jrn:' + run.id && task.archived === 1
    && task.origin_source === 'legacy_detached' && run.confirmed_at != null && run.answer_source === 'none' && run.answer_text == null
    && typeof row.task_id === 'string' && row.task_id && row.task_id !== task.id && !getRow(db, 'tasks', row.task_id)
    && typeof row.provider_session_id === 'string' && row.provider_session_id && row.provider_session_id === run.provider_session_id
    && (row.end_reason ?? row.reason) === run.end_reason && Number.isSafeInteger(row.exit_code) && row.exit_code === run.exit_code;
}

function handbackChecks(db, context, row, run, changeId) {
  const reports = array(row.checks ?? row.verification?.ran);
  return recordChecks(db, context, reports.map((check, index) => {
    const value = shape(check);
    return { ...value, id: value.id ?? value.check_id ?? 'run-check:' + run.id + ':' + index, run_id: run.id, change_id: value.change_id ?? changeId };
  }));
}

function handbackFindings(db, context, run, task, findings, start = 0) {
  for (const [index, finding] of findings.entries()) {
    if (index < start) continue;
    appendTimeline(db, context, {
      id: 'finding:' + run.id + ':' + index, kind: 'role_finding', speaker_kind: 'role', speaker_seat: run.seat, speaker_agent: run.agent,
      speaker_model: run.observed_model, task_id: task.id, run_id: run.id, title: task.title,
      body: typeof finding === 'string' ? finding : JSON.stringify(finding), provenance: 'finish_role',
    });
  }
}

function handbackChange(db, context, row, run) {
  const source = shape(row.change), files = array(source.files ?? row.files ?? row.changed_files ?? row.changed);
  return files.length || row.change ? recordChange(db, context, {
    ...source, run_id: run.id, files, id: source.id ?? source.change_id ?? 'run-change:' + run.id,
    attribution_confidence: source.attribution_confidence ?? row.attribution_confidence ?? 'unknown',
  }) : null;
}

// What the program itself saw at handback, apart from what the role reported: the commands it observed the role run, the
// code state it read and the files that changed in the run's scope (no change row: it cannot name their author). The dead
// ends the role stated become drafts of its task, and a check its drafts only named is resolved against those observations.
// Returns the dead ends the write gate refused.
function handbackEvidence(db, context, run, row, changeId) {
  const observed = array(row.observed_checks).slice(0, 64).map(shape);
  const passedLater = index => observed.slice(index + 1).some(later => later.status === 'pass'
    && protectionCommandKey(String(later.command)) === protectionCommandKey(String(observed[index].command)));
  for (const [index, check] of observed.entries()) {
    const stored = { ...check, id: 'run-observed:' + run.id + ':' + index, run_id: run.id, change_id: changeId, source: 'tool_observation' };
    // An observed failure regresses a fixed defect only as the result on the handed-back code, never as an attempt along the way.
    recordChecks(db, context, [stored], check.code_fingerprint === row.code_state && !passedLater(index));
  }
  if (typeof row.code_state === 'string' && row.code_state) recordRunFact(db, { type: 'handback-state', id: run.id, at: context.at, codeState: row.code_state });
  const files = runScopeFiles(run, row.run_changed_files);
  if (files.length) recordRunFact(db, { type: 'changed-files', id: run.id, at: context.at, files });
  const refused = storeDeadEnds(db, context, run, row.dead_ends);
  resolveCheckAnchors(db, run.id);
  return refused;
}

// A handed-back task whose changed files fall under a checked constraint goes back for changes when the program did not
// see that check pass on the handed-back code. The same rule refuses its verification in transitionTask.
function requireConstraintChecks(db, at, run) {
  const task = hadRecord(db, 'tasks', run.task_id), missing = task.status === 'handed_back' ? missingConstraintChecks(db, task.id) : [];
  if (!missing.length) return;
  taskEvent(db, task, { id: 'constraint-check:' + run.id, at, kind: 'check_fail', ref: missing[0].id, run, status: 'changes_requested',
    note: missingChecksText(missing) });
}

function replayHandback(db, context, row, run, task, changeId) {
  const at = { ...context, at: run.ended_at };
  const stored = array(run.findings_json), incoming = array(row.findings_json ?? row.findings);
  for (let index = 0; index < Math.min(stored.length, incoming.length); index++) {
    if (JSON.stringify(stored[index]) !== JSON.stringify(incoming[index])) fail('conflicting_record', 'Role findings disagree');
  }
  if (incoming.length > stored.length) {
    handbackFindings(db, at, run, task, incoming, stored.length);
    updateRow(db, 'runs', run.id, { findings_json: JSON.stringify(incoming) });
  }
  changeId = handbackChange(db, at, row, run)?.change_id ?? changeId;
  const checks_written = handbackChecks(db, at, row, run, changeId);
  if (checks_written) recordTaskRegression(db, at.at, run);
  return { change_id: changeId ?? null, checks_written };
}

function saveRunHandback(db, context, input) {
  const row = shape(input), run = hadRecord(db, 'runs', row.run_id);
  if (run.task_id !== row.task_id) fail('conflicting_record', 'Run and task do not match');
  if (typeof row.answer !== 'string' || bytes(row.answer) > 200 * 1024 || !Number.isSafeInteger(row.calls) || row.calls < 1) {
    fail('invalid_input', 'Invalid role handback');
  }
  if (run.ended_at == null && (JSON.parse(run.pending_handback_json ?? 'null')?.calls ?? 0) < row.calls) {
    updateRow(db, 'runs', run.id, { pending_handback_json: JSON.stringify(row) });
  }
  recordStageMarks(db, [{ subject: run.id, kind: 'handback-ready', n: row.calls, at: stamp(row.at, context.at) }]);
  return { run_id: run.id };
}

function finalizeRun(db, context, input) {
  const received = shape(input), recorded = hadRecord(db, 'runs', received.run_id ?? received.id), task = hadRecord(db, 'tasks', recorded.task_id);
  const handback = JSON.parse(recorded.pending_handback_json ?? 'null');
  const row = handback && received.answer_source !== 'finish-role' ? { ...received, answer_text: handback.answer, answer_source: 'finish-role',
    needs_decision: handback.needs_decision, needs_approval: handback.needs_approval, findings: handback.findings, verification: handback.verification,
    dead_ends: handback.dead_ends } : received;
  const replay = context[replayingHandback];
  const placeholder = Boolean(replay && matchesDetachedHandback(db, row, recorded, task));
  const importedFinish = detachedFinishWithoutHandback(db, recorded, placeholder);
  const restoring = placeholder && importedFinish;
  if (!restoring && (replay === 'quarantined' || row.task_id != null && row.task_id !== task.id)) fail('conflicting_record', 'Run and task do not match');
  if (recorded.ended_at != null && !importedFinish) {
    const answer = row.answer_text ?? row.answer, reason = row.end_reason ?? row.reason;
    if (answer != null && answer !== recorded.answer_text || reason != null && reason !== recorded.end_reason) {
      fail('run_already_finalized', 'A finalized run needs a new record to correct its evidence');
    }
    const prior = db.prepare("SELECT id FROM changes WHERE run_id=? AND change_kind='worker_diff' ORDER BY recorded_at DESC LIMIT 1").get(recorded.id);
    if (replay) return replayHandback(db, context, row, recorded, task, prior?.id);
    return { change_id: prior?.id ?? null, checks_written: 0 };
  }
  const ended = stamp(row.ended_at ?? row.at, context.at), at = { ...context, at: ended };
  const answer = row.answer_text ?? row.answer ?? null;
  const answerSource = row.answer_source ?? (answer == null ? 'none' : 'final-text');
  if (answer != null && (typeof answer !== 'string' || bytes(answer) > 200 * 1024)) fail('invalid_input', 'Role answer exceeds 200 KiB');
  const reason = row.end_reason ?? row.reason ?? 'unknown';
  const decision = row.needs_decision_json == null ? row.needs_decision ?? null : decoded(row.needs_decision_json);
  const findings = array(row.findings_json ?? row.findings);
  const finalRoute = pick(row, 'observed_model provider_session_id routing_verdict effort confirmed_at');
  if (finalRoute.observed_model === 'unreported' && recorded.observed_model !== 'unreported') delete finalRoute.observed_model;
  if (row.fast != null) finalRoute.fast = runFastBit(row.fast);
  const observed = Object.fromEntries(Object.entries(finalRoute).filter(([, value]) => value != null));
  const run = { ...recorded, ...observed };
  updateRow(db, 'runs', run.id, observed);
  const result = handbackChange(db, at, row, run);
  const checksWritten = handbackChecks(db, at, row, run, result?.change_id);
  const unstored = handbackEvidence(db, at, run, row, result?.change_id);
  updateRow(db, 'runs', run.id, {
    ...pick(row, END_COLUMNS), pending_handback_json: null, ended_at: ended, end_reason: reason, answer_text: answer, answer_source: answerSource,
    findings_json: JSON.stringify(findings), needs_decision_json: decision == null ? null : JSON.stringify(decision),
    needs_approval_json: listJson(row.needs_approval_json ?? row.needs_approval), refused_json: listJson(row.refused_json ?? row.refused),
    unverified_json: JSON.stringify([...array(row.unverified_json ?? row.unverified ?? row.verification?.unverified), ...unstored]),
  });
  handbackFindings(db, at, run, task, findings);
  const status = FINAL_STATES[reason] ?? 'failed';
  const evidence = {
    scope: 'scope_violation', permission: 'permission_refusal', killed: 'stop_signal', exit: answerSource === 'finish-role' ? 'finish_role' : 'worker_exit',
  }[reason] ?? 'worker_error';
  runTaskEvent(db, at, run, evidence, status, row.note, { kind: 'system', seat: run.seat, model: run.observed_model },
    restoring ? { ...importedFinish, from_status: null } : importedFinish);
  recordTaskRegression(db, ended, run);
  requireConstraintChecks(db, ended, run);
  return { change_id: result?.change_id ?? null, checks_written: checksWritten };
}

function attribution(db, row) {
  const source = pick(row, 'introduced_by_change_id introduced_by_commit introduced_by_task_id introduced_by_run_id attribution_evidence');
  const { introduced_by_change_id: changeId, introduced_by_commit: supplied, introduced_by_task_id: taskId, introduced_by_run_id: runId } = source;
  if (!changeId && !supplied && !taskId && !runId) return source;
  const evidence = text(row.attribution_evidence, 'Attribution evidence');
  const sha = resolveCommitId(db, supplied), unresolved = sha && !FULL_COMMIT_ID.test(sha);
  if (supplied) {
    const note = '\nUnresolved Git commit ID: ' + supplied;
    const base = evidence.endsWith(note) ? evidence.slice(0, -note.length) : evidence;
    source.attribution_evidence = unresolved ? base + note : base;
  }
  const change = changeId == null ? null : hadRecord(db, 'changes', changeId);
  if (change?.commit_sha && sha && change.commit_sha !== sha) {
    const matchingPrefix = unresolved && /^[a-f\d]{4,63}$/i.test(sha) && change.commit_sha.startsWith(sha.toLowerCase());
    if (!matchingPrefix) fail('invalid_evidence', 'The change has a different commit');
  }
  const commit = unresolved ? null : sha ?? null;
  const candidates = db.prepare(
    "SELECT DISTINCT w.* FROM runs w JOIN changes c ON c.run_id=w.id WHERE c.attribution_confidence='proven' AND (c.id=? OR c.commit_sha=?)"
    + " UNION SELECT DISTINCT w.* FROM runs w JOIN changes d ON d.run_id=w.id"
    + " JOIN change_links l ON l.target_change_id=d.id JOIN changes c ON c.id=l.commit_change_id"
    + " WHERE l.link_kind='commits' AND l.confidence='proven' AND d.attribution_confidence='proven' AND (c.id=? OR c.commit_sha=?)",
  ).all(changeId ?? null, commit, changeId ?? null, commit);
  const explicit = runId == null ? null : hadRecord(db, 'runs', runId);
  if (explicit && (change?.run_id && change.run_id !== runId || taskId && explicit.task_id !== taskId)) {
    fail('invalid_evidence', 'The attributed run does not match the change or task');
  }
  const run = explicit ?? (candidates.length === 1 && (taskId == null || taskId === candidates[0].task_id) ? candidates[0] : null);
  return {
    ...source, introduced_by_task_id: taskId ?? run?.task_id ?? change?.task_id ?? null,
    introduced_by_run_id: runId ?? run?.id ?? null, introduced_by_commit: sha ?? change?.commit_sha ?? null,
    introduced_by_seat: optional(run?.seat, 'unknown'),
    introduced_by_model: run?.observed_model === 'unreported' ? 'unknown' : optional(run?.observed_model, 'unknown'),
  };
}

function bugEvent(db, context, bug, kind, actor, data) {
  insertRow(db, 'bug_events', {
    id: context.id + ':' + kind, bug_id: bug.id, event_kind: kind, payload_json: JSON.stringify(data),
    actor_kind: actor.kind, actor_seat: actor.seat ?? null, occurred_at: context.at,
  }, { duplicate: true });
}

function linkRegression(db, context, bug, actor) {
  if (!bug.introduced_by_task_id) return;
  const task = hadRecord(db, 'tasks', bug.introduced_by_task_id);
  taskEvent(db, task, {
    id: 'bug-linked:' + context.id, at: context.at, kind: 'bug_linked', ref: bug.id, realized: 'regressed',
    run: getRow(db, 'runs', bug.introduced_by_run_id), actor,
  });
}

const unresolvedFix = sha => sha && !FULL_COMMIT_ID.test(sha) ? { unresolved_fixed_by_commit: sha } : {};

function reportBug(db, context, actor, input) {
  const row = shape(input), id = row.bug_id ?? row.id ?? context.id;
  const foundBy = row.found_by_kind ?? (actor?.kind === 'role' ? 'reviewer' : actor?.kind ?? 'orchestrator');
  const attrs = attribution(db, row);
  const old = getRow(db, 'bugs', id), byLead = (actor?.kind ?? 'orchestrator') === 'orchestrator';
  if ('fixed_by_commit' in row) row.fixed_by_commit = resolveCommitId(db, row.fixed_by_commit);
  const bug = {
    ...pick(row, BUG_COLUMNS), ...attrs, id, title: bugTitle(row.title), description: text(row.description, 'Bug description'),
    severity: row.severity ?? 'unknown', status: 'open', found_by_kind: foundBy,
    found_by_seat: actor?.seat ?? row.found_by_seat ?? (old ? old.found_by_seat : byLead ? 'orchestrator' : null),
    found_by_model: actor?.model ?? row.found_by_model ?? (old ? old.found_by_model : byLead ? 'unreported' : null),
    supersedes_id: row.supersedes_id ?? null,
    created_at: context.at, updated_at: context.at,
  };
  if (old) {
    ensureDuplicate(old, bug, ['status', 'created_at', 'updated_at']);
    return { bug_id: id };
  }
  insertRow(db, 'bugs', bug);
  const files = array(row.files);
  for (const input of files) {
    const file = typeof input === 'string' ? { file_path: input } : shape(input);
    insertRow(db, 'bug_files', {
      bug_id: id, file_path: repoPath(file.file_path ?? file.path), line_start: file.line_start ?? null, line_end: file.line_end ?? null,
    }, { duplicate: true });
  }
  const eventActor = actor ?? { kind: 'orchestrator' };
  bugEvent(db, context, bug, bug.supersedes_id ? 'corrected' : 'created', eventActor, { ...bug, files, ...unresolvedFix(bug.fixed_by_commit) });
  linkRegression(db, context, bug, eventActor);
  return { bug_id: id };
}

function protectBug(db, context, input) {
  const row = shape(input), bug = hadRecord(db, 'bugs', row.bug_id);
  if (!['fixed', 'verified'].includes(bug.status)) fail('bug_not_fixed', 'Only a fixed defect can have a protection check');
  const check = row.check_id == null ? null : hadRecord(db, 'checks', row.check_id);
  const command = text(row.command ?? check?.command, 'Protection command');
  if (check && (check.status !== 'pass' || protectionCommandKey(check.command) !== protectionCommandKey(command))) {
    fail('invalid_evidence', 'Protection evidence must be a pass of the same command');
  }
  const inserted = insertRow(db, 'bug_protections', {
    bug_id: bug.id, command, check_id: check?.id ?? null, created_at: context.at,
  }, { duplicate: true });
  return { inserted: Boolean(inserted) };
}

function updateBug(db, context, actor, input) {
  const row = shape(input), bug = hadRecord(db, 'bugs', row.bug_id);
  const attrs = attribution(db, { ...bug, ...row });
  if ('fixed_by_commit' in row) row.fixed_by_commit = resolveCommitId(db, row.fixed_by_commit);
  const patch = { ...pick(row, 'status fixed_by_task_id fixed_by_change_id fixed_by_commit verified_by_check_id'), ...attrs };
  const updated = Object.fromEntries(Object.entries(patch).filter(([key, value]) => value !== bug[key]));
  if (updated.verified_by_check_id != null && hadRecord(db, 'checks', updated.verified_by_check_id).status !== 'pass') {
    fail('invalid_evidence', 'Verifying a defect fix requires a passing check');
  }
  if (patch.status === 'verified' && !(patch.verified_by_check_id ?? bug.verified_by_check_id)) {
    fail('invalid_evidence', 'Verified defect requires a passing check');
  }
  if (Object.keys(updated).length || row.note != null) {
    updateRow(db, 'bugs', bug.id, { ...updated, updated_at: Math.max(bug.updated_at, context.at) });
    const kind = { fixed: 'fixed', verified: 'verified', open: 'reopened' }[updated.status]
      ?? (updated.introduced_by_task_id || updated.introduced_by_change_id || updated.introduced_by_commit ? 'attributed' : 'status_changed');
    bugEvent(db, context, bug, kind, actor ?? { kind: 'orchestrator' }, { ...updated, note: row.note, ...unresolvedFix(updated.fixed_by_commit) });
    if (Object.keys(updated).some(key => key.startsWith('introduced_by_'))) linkRegression(db, context, { ...bug, ...updated }, actor ?? { kind: 'orchestrator' });
  }
  const commands = stringList(row.protection_commands ?? row.protects);
  const passed = row.verified_by_check_id ?? bug.verified_by_check_id;
  if (['fixed', 'verified'].includes(patch.status ?? bug.status) && passed != null) protectBug(db, context, { bug_id: bug.id, check_id: passed });
  for (const command of commands) protectBug(db, context, { bug_id: bug.id, command });
}

const terminalReply = "kind='orchestrator_reply' AND provenance IN ('native_event','transcript_backfill')"
  + " AND (id GLOB 'terminal:*:reply' OR id GLOB 'native:*:reply')";
const legacyRound = "kind='legacy_round' AND provenance='legacy_import' AND json_valid(metadata_json)";
// Every text that starts with a prefix ending in a colon lies between these two, so an index can find it.
const prefixRange = prefix => [prefix, prefix.slice(0, -1) + ';'];
const missingTerminalAgent = /^terminal(?:-in)?:(undefined|unknown):/;
const providerAgent = value => typeof value === 'string' && /^[a-z][\w-]*$/i.test(value) && !['null', 'undefined', 'unknown'].includes(value) ? value : null;
const onlyAgent = values => {
  const agents = new Set(values.map(providerAgent).filter(Boolean));
  return agents.size === 1 ? agents.values().next().value : null;
};

function roundMetadata(row) {
  try { return JSON.parse(row.metadata_json) ?? {}; } catch { return {}; }
}

function timelineInTurn(db, row) {
  if (!row.provider_session_id || !row.turn_id) return [];
  return rowStatement(db, 'SELECT * FROM timeline WHERE provider_session_id=? AND turn_id=? AND id<>?').all(row.provider_session_id, row.turn_id, row.id);
}

const promptHash = row => createHash('sha1').update(`${row.occurred_at}\n${row.body}`).digest('hex').slice(0, 16);
const gatheredKey = key => typeof key === 'string' && /^([^:]+):(.+):([0-9a-f]{16})$/.exec(key);

function legacyTextMatches(live, old, lastPart = false) {
  if (!old.body) return false;
  if (live.body === old.body) return true;
  const part = '\n\n' + old.body;
  if (old.possiblyTruncatedAt4000 && old.body.length === 4000) {
    return live.body.startsWith(old.body) || lastPart && live.body.includes(part);
  }
  return lastPart && live.body.endsWith(part);
}

function legacyByTime(db, row, candidates, prompts) {
  // The archive timestamps the prompt, while a live reply is timestamped when the turn ends.
  let start = -Infinity, next = Infinity;
  for (const old of candidates) {
    if (old.occurred_at == null) continue;
    if (old.occurred_at <= row.occurred_at) start = Math.max(start, old.occurred_at);
    else next = Math.min(next, old.occurred_at);
  }
  const matches = candidates.filter(old => old.part === 'reply' && old.occurred_at === start)
    .filter(old => legacyTextMatches(row, { ...old, body: getRow(db, 'timeline', old.id).body }));
  if (matches.length !== 1 || prompts.some(prompt => prompt.occurred_at >= start && prompt.occurred_at <= row.occurred_at)) return [];
  const others = rowStatement(db, `SELECT body FROM timeline WHERE provider_session_id=? AND ${terminalReply}
    AND occurred_at>=? AND occurred_at<? AND id<>?`).all(row.provider_session_id, start, Number.isFinite(next) ? next : Number.MAX_SAFE_INTEGER, row.id);
  const found = { ...matches[0], body: getRow(db, 'timeline', matches[0].id).body };
  return others.some(other => legacyTextMatches(other, found)) ? [] : matches;
}

function archivedRound(db, row, peers, agent) {
  const key = row.id.slice(0, -':reply'.length);
  const lookup = rowStatement(db, `SELECT * FROM timeline WHERE ${legacyRound} AND json_extract(metadata_json,'$.key')=?`);
  const direct = lookup.all(key);
  if (agent && missingTerminalAgent.test(key)) direct.push(...lookup.all(key.replace(missingTerminalAgent, `terminal:${agent}:`)));
  const compatible = old => (!row.provider_session_id || !old.provider_session_id || row.provider_session_id === old.provider_session_id)
    && (!agent || !providerAgent(old.speaker_agent) || agent === old.speaker_agent);
  if (direct.some(old => compatible(old) && roundMetadata(old).part === 'reply')) return direct.filter(compatible);
  if (!row.provider_session_id) return [];
  // SQLite would read every row of the conversation on each reply. The key names the agent and the session, and its index holds archived rounds alone.
  const [index, range, keys] = agent ? ['INDEXED BY idx_timeline_archive_key', "AND json_extract(metadata_json,'$.key')>? AND json_extract(metadata_json,'$.key')<?",
    prefixRange(`${agent}:${row.provider_session_id}:`)] : ['', '', []];
  const candidates = rowStatement(db, `SELECT id, speaker_agent, occurred_at, json_extract(metadata_json,'$.key') AS key,
    json_extract(metadata_json,'$.part') AS part, json_extract(metadata_json,'$.possiblyTruncatedAt4000') AS possiblyTruncatedAt4000
    FROM timeline ${index} WHERE provider_session_id=? AND ${legacyRound} ${range}`).all(row.provider_session_id, ...keys)
    .filter(compatible).filter(old => {
      const parts = gatheredKey(old.key);
      return parts && parts[2] === row.provider_session_id && (!agent || parts[1] === agent);
    });
  const prompts = peers.filter(peer => peer.body && peer.occurred_at != null
    && (peer.kind === 'owner_ask' || peer.kind === 'session_input' || peer.kind === 'system_notice' && /^(?:terminal-in:|native-in:|terminal:[\s\S]*:in:)/.test(peer.id)));
  const hashes = new Set(prompts.map(promptHash));
  const byPrompt = candidates.filter(old => hashes.has(old.key.slice(-16)) && old.occurred_at != null && old.occurred_at <= row.occurred_at);
  // A transcript can contain an empty placeholder for a prompt before capturing its actual reply.
  const promptReplies = byPrompt.filter(old => old.part === 'reply' && legacyTextMatches(row, { ...old, body: getRow(db, 'timeline', old.id).body }, true));
  const matches = byPrompt.filter(old => old.part === 'ask');
  if (promptReplies.length === 1) matches.push(promptReplies[0]);
  else if (promptReplies.length === 0) matches.push(...legacyByTime(db, row, candidates, prompts));
  return matches.map(old => getRow(db, 'timeline', old.id));
}

function redirectTimeline(db, from, to) {
  rowStatement(db, 'UPDATE timeline SET supersedes_id=CASE WHEN id=? THEN NULL ELSE ? END WHERE supersedes_id=?').run(to, to, from);
  rowStatement(db, 'UPDATE timeline_aliases SET timeline_id=? WHERE timeline_id=?').run(to, from);
  insertRow(db, 'timeline_aliases', { id: from, timeline_id: to }, { duplicate: true });
}

function repairTimelineRow(db, row, patch, copyId) {
  db.exec("INSERT INTO meta(key,value,updated_at) VALUES('memory.reconcile_timeline','1',0)");
  try {
    const id = patch.id ?? row.id;
    if (id !== row.id) db.exec('PRAGMA defer_foreign_keys=ON');
    updateRow(db, 'timeline', row.id, patch);
    if (id !== row.id) redirectTimeline(db, row.id, id);
    if (copyId) {
      redirectTimeline(db, copyId, id);
      rowStatement(db, 'DELETE FROM timeline WHERE id=?').run(copyId);
    }
    return getRow(db, 'timeline', id);
  } finally { db.exec("DELETE FROM meta WHERE key='memory.reconcile_timeline'"); }
}

function mergeTimelineCopy(db, kept, copy, fields = {}) {
  const meta = roundMetadata(kept), archived = roundMetadata(copy), isLegacy = kept.kind === 'legacy_round';
  const body = isLegacy ? copy.body : kept.body || copy.body;
  const files = JSON.stringify([...new Set([...JSON.parse(kept.files_json), ...JSON.parse(copy.files_json)])]);
  const capture = { ...meta.roundCapture };
  for (const key of Object.keys(fields)) if (!Object.hasOwn(capture, key)) capture[key] = kept[key];
  if (body !== kept.body && !Object.hasOwn(capture, 'body')) capture.body = kept.body;
  if (files !== kept.files_json) capture.files_json ??= kept.files_json;
  const evidence = {
    id: copy.id, at: copy.occurred_at, agent: copy.speaker_agent, model: copy.speaker_model, provenance: copy.provenance,
    ...(copy.provenance === 'transcript_backfill' && { turn_id: copy.turn_id }),
    metadata: archived, files: JSON.parse(copy.files_json),
  };
  if (isLegacy || !body.includes(copy.body)) evidence.body = copy.body;
  if (isLegacy) meta.possiblyTruncatedAt4000 = archived.possiblyTruncatedAt4000;
  const metadata = { ...meta, roundCapture: capture, archivedReplies: [...(meta.archivedReplies ?? []), evidence] };
  return repairTimelineRow(db, kept, { ...fields, body, files_json: files, metadata_json: JSON.stringify(metadata) }, copy.id);
}

function registerLegacyReply(db, id, key) {
  if (!key) return;
  // A legacy round can be rewritten with a later reply under the same key.
  const stableId = 'legacy:round:' + key + ':reply', known = timelineId(db, stableId);
  if (known === stableId) insertRow(db, 'timeline_aliases', { id: stableId, timeline_id: id });
  else if (known !== id) mergeTimelineCopy(db, getRow(db, 'timeline', known), getRow(db, 'timeline', id));
}

function fixTerminalAgent(db, row, agent) {
  if (!missingTerminalAgent.test(row.id)) return row;
  const speaker_agent = agent ?? providerAgent(row.speaker_agent) ?? 'unknown';
  const prefix = missingTerminalAgent.exec(row.id)[0];
  let id = prefix.replace(/:[^:]+:$/, `:${speaker_agent}:`) + row.id.slice(prefix.length);
  if (row.id === id) return row.speaker_agent === speaker_agent ? row : repairTimelineRow(db, row, { speaker_agent });
  const existing = getRow(db, 'timeline', id);
  if (existing) {
    if (existing.provider_session_id === row.provider_session_id && existing.turn_id === row.turn_id && existing.kind === row.kind
      && existing.provenance === row.provenance && existing.body === row.body) return mergeTimelineCopy(db, existing, row);
    // Keep both observations if a repaired ID would overwrite different evidence.
    id += ':recovered:' + row.seq;
  }
  return repairTimelineRow(db, row, { id, speaker_agent });
}

function reconcileLiveReply(db, row) {
  const peers = timelineInTurn(db, row);
  const observed = [row.speaker_agent, getRow(db, 'runs', row.run_id)?.agent, ...peers.map(peer => peer.speaker_agent)];
  const archive = archivedRound(db, row, peers, providerAgent(row.speaker_agent) ?? onlyAgent(observed));
  const agent = onlyAgent([...observed, ...archive.map(old => providerAgent(old.speaker_agent) ?? gatheredKey(roundMetadata(old).key)?.[1])]);
  for (const copy of archive) if (roundMetadata(copy).part === 'reply') row = mergeTimelineCopy(db, row, copy);
  row = fixTerminalAgent(db, row, agent);
  if (agent) for (const peer of peers) {
    if (!missingTerminalAgent.test(peer.id)) continue;
    const repaired = fixTerminalAgent(db, peer, agent);
    if (repaired.id === row.id) row = repaired;
  }
  return row;
}

function affectedReplies(db, scopes) {
  const sameSession = rowStatement(db, `SELECT id FROM timeline WHERE provider_session_id=? AND ${terminalReply}`);
  const direct = rowStatement(db, `SELECT id FROM timeline WHERE id=? AND ${terminalReply}`);
  const ids = new Set(), sessions = new Set();
  for (const { key, session } of scopes) {
    if (session) sessions.add(session);
    if (key && /^(?:terminal|native):/.test(key)) {
      const found = direct.get(key + ':reply');
      if (found) ids.add(found.id);
    }
  }
  for (const session of sessions) for (const row of sameSession.all(session)) ids.add(row.id);
  return ids;
}

function repairTimelineRounds(db, scopes) {
  if (!scopes) {
    const revisions = db.prepare(`SELECT id, json_extract(metadata_json,'$.key') AS key FROM timeline
      WHERE ${legacyRound} AND json_extract(metadata_json,'$.part')='reply' ORDER BY seq`).all();
    for (const { id, key } of revisions) registerLegacyReply(db, id, key);
  }
  const ids = scopes ? affectedReplies(db, scopes) : db.prepare(`SELECT id FROM timeline WHERE ${terminalReply} ORDER BY seq`).all().map(row => row.id);
  for (const id of ids) {
    const row = getRow(db, 'timeline', id);
    if (row) reconcileLiveReply(db, row);
  }
  if (!scopes) {
    const malformed = db.prepare("SELECT * FROM timeline WHERE id GLOB 'terminal-in:undefined:*' OR id GLOB 'terminal:undefined:*'").all();
    for (const row of malformed) {
      fixTerminalAgent(db, row, onlyAgent([row.speaker_agent, ...timelineInTurn(db, row).map(peer => peer.speaker_agent)]));
    }
  }
}

const knownOwnerInput = row => row.kind === 'owner_ask' && row.speaker_kind === 'owner' && ['ipc_send', 'hook_user_prompt'].includes(row.provenance);
const knownSystemInput = row => row.kind === 'system_notice' && row.speaker_kind === 'system' && ['native_event', 'transcript_backfill'].includes(row.provenance);
const inputObservation = row => knownOwnerInput(row) || knownSystemInput(row) || row.kind === 'session_input';
const replyObservation = row => row.kind === 'orchestrator_reply' && ['native_event', 'transcript_backfill'].includes(row.provenance);

function sameTimelineScope(previous, next) {
  return ['provider_session_id', 'turn_id', 'speaker_agent', 'task_id', 'run_id']
    .every(key => previous[key] == null || next[key] == null || previous[key] === next[key]);
}

function inputPatch(previous, next, { alias = false, final = previous } = {}) {
  if (!inputObservation(previous) || !inputObservation(next) || previous.body !== next.body || !sameTimelineScope(previous, next)) return;
  if (alias && (!previous.provider_session_id || previous.provider_session_id !== next.provider_session_id)) return;
  const before = previous.speaker_kind, after = next.speaker_kind;
  if (before === after ? !alias : before !== 'unknown' && after !== 'unknown') return;
  const source = before === 'unknown' && after !== 'unknown' ? next : previous;
  const retainedQueue = roundMetadata(final).claudeQueue;
  const observedQueue = next.id === final.id ? roundMetadata(next).claudeQueue : null;
  const queue = retainedQueue ?? observedQueue;
  const enqueueId = retainedQueue?.enqueueId ?? observedQueue?.enqueueId;
  return {
    ...pick(source, 'kind speaker_kind provenance occurred_at metadata_json task_id run_id'),
    ...(queue && { metadata_json: JSON.stringify({ ...roundMetadata(source), claudeQueue: { ...queue, enqueueId } }) }),
    speaker_agent: previous.speaker_agent ?? next.speaker_agent ?? null,
    provider_session_id: previous.provider_session_id ?? next.provider_session_id ?? null,
    turn_id: final.turn_id ?? previous.turn_id ?? next.turn_id ?? null,
  };
}

const terminalInputPrefix = row => `terminal-in:${row.speaker_agent}:${row.provider_session_id}:`;
// The unary pluses keep SQLite off the kind and task indexes, which hold most of the timeline: every use names the inputs by ID.
const claudeQueueBackfill = "speaker_agent='claude' AND +kind IN ('session_input','owner_ask','system_notice')"
  + " AND provider_session_id IS NOT NULL AND +task_id IS NULL AND run_id IS NULL AND body<>''";

function claudeQueueObservation(row) {
  if (!inputObservation(row) || !row.provider_session_id || row.task_id || row.run_id || row.supersedes_id || !row.body) return null;
  const inputPrefix = terminalInputPrefix(row);
  if (!row.id.startsWith('terminal-in:claude:') || !row.id.startsWith(inputPrefix)) return null;
  const queue = roundMetadata(row).claudeQueue;
  if (queue?.enqueueId) return null;
  if (Number.isSafeInteger(queue?.at) && ['enqueue', 'attachment', 'user'].includes(queue.format)) {
    return { ...queue, form: queue.format === 'enqueue' ? 'enqueue' : 'delivery', row };
  }
  if (row.kind !== 'session_input' || row.provenance !== 'transcript_backfill') return null;
  const key = row.id.slice(inputPrefix.length);
  const at = row.occurred_at, prefix = `queue-operation:${at}:`;
  if (row.turn_id == null && key.startsWith(prefix) && key.slice(prefix.length) === createHash('sha256').update(row.body).digest('hex').slice(0, 16)) {
    return { at, form: 'enqueue', legacy: true, row };
  }
  // The older round writer assigned the opening input's ID to the turn. Only a later input can be this queued delivery.
  if (row.metadata_json === '{}' && row.turn_id && row.turn_id !== key && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(key)) {
    return { at, form: 'delivery', legacy: true, row };
  }
  return null;
}

function sameClaudeQueueInput(enqueue, delivery) {
  const ids = ['commandUuid', 'deliveryId'].filter(key => typeof enqueue[key] === 'string' && typeof delivery[key] === 'string');
  if (ids.length) return ids.every(key => enqueue[key] === delivery[key]);
  if (enqueue.row.kind !== 'session_input' || delivery.row.kind !== 'session_input') return false;
  const gap = enqueue.at - delivery.at;
  if (enqueue.legacy || delivery.legacy) return gap > 0 && gap <= 100;
  return Math.abs(gap) <= 200;
}

function reconcileClaudeBackfills(db, observed) {
  const select = `SELECT * FROM timeline WHERE ${claudeQueueBackfill}`;
  // The IDs of a session's inputs share a prefix, so its replies are not read.
  const rows = observed ? rowStatement(db, select + ' AND +provider_session_id=? AND body=? AND id>? AND id<?')
    .all(observed.provider_session_id, observed.body, ...prefixRange(terminalInputPrefix(observed)))
    : rowStatement(db, select + " AND id GLOB 'terminal-in:claude:*'").all();
  const groups = new Map();
  for (const row of rows) {
    const input = claudeQueueObservation(row);
    if (!input) continue;
    const key = JSON.stringify([row.provider_session_id, row.body]);
    if (!groups.has(key)) groups.set(key, { enqueue: [], delivery: [] });
    groups.get(key)[input.form].push(input);
  }
  let repaired = 0;
  for (const { enqueue, delivery } of groups.values()) {
    for (const copy of enqueue) {
      const candidates = delivery.filter(row => sameClaudeQueueInput(copy, row));
      if (candidates.length !== 1 || enqueue.filter(row => sameClaudeQueueInput(row, candidates[0])).length !== 1) continue;
      const kept = candidates[0].row;
      const patch = inputPatch(kept, copy.row, { alias: true });
      if (!patch) continue;
      const metadata = roundMetadata(patch);
      const queue = metadata.claudeQueue ?? { format: 'attachment', at: candidates[0].at };
      patch.metadata_json = JSON.stringify({ ...metadata, claudeQueue: { ...queue, enqueueId: copy.row.id } });
      repairTimelineRow(db, kept, patch, copy.row.id);
      repaired++;
    }
  }
  return repaired;
}

function repairTimelineOnce(db, key, repair) {
  const marked = rowStatement(db, 'SELECT 1 FROM meta WHERE key=?');
  if (marked.get(key)) return 0;
  return runInTx(db, () => {
    if (marked.get(key)) return 0;
    const repaired = repair(db);
    insertRow(db, 'meta', { key, value: '1', updated_at: Date.now() });
    return repaired;
  });
}

function repairClaudeBackfills(db) {
  return repairTimelineOnce(db, 'memory.claude_queue_backfill_repaired_v2', () => reconcileClaudeBackfills(db) + repairClaudeContinuations(db));
}

function repairClaudeContinuations(db) {
  // Older restarts could save the automatic continuation under both its hook and transcript IDs.
  const rows = db.prepare(`SELECT * FROM timeline WHERE speaker_agent='claude' AND provenance='transcript_backfill' AND body=?
    AND provider_session_id IS NOT NULL AND run_id IS NULL AND task_id IS NULL AND supersedes_id IS NULL
    AND json_extract(metadata_json,'$.claudeQueue') IS NULL AND kind IN ('system_notice','session_input')`).all('\u7ee7\u7eed');
  const receipts = rows.filter(row => row.kind === 'system_notice' && row.turn_id == null && row.id.startsWith(
    'input-receipt:claude-terminal:' + createHash('sha256').update(row.provider_session_id).digest('hex') + ':'));
  const transcripts = rows.filter(row => row.kind === 'session_input' && row.id.startsWith(terminalInputPrefix(row)));
  const same = (receipt, input) => receipt.provider_session_id === input.provider_session_id && Number.isSafeInteger(receipt.occurred_at)
    && Number.isSafeInteger(input.occurred_at) && Math.abs(receipt.occurred_at - input.occurred_at) <= 200
    && roundMetadata(receipt).terminalId && roundMetadata(receipt).terminalId === roundMetadata(input).terminalId;
  let repaired = 0;
  for (const receipt of receipts) {
    const matches = transcripts.filter(input => same(receipt, input));
    if (matches.length !== 1 || receipts.filter(row => same(row, matches[0])).length !== 1) continue;
    const kept = matches[0], patch = inputPatch(kept, receipt, { alias: true });
    if (patch) { repairTimelineRow(db, kept, patch, receipt.id); repaired++; }
  }
  return repaired;
}

const transcriptReplyRows = "kind='orchestrator_reply' AND provenance='transcript_backfill' AND speaker_kind IN ('orchestrator','unknown')"
  + " AND provider_session_id<>'' AND body<>'' AND occurred_at IS NOT NULL";
const backfilledReply = row => replyObservation(row) && row.provenance === 'transcript_backfill' && ['orchestrator', 'unknown'].includes(row.speaker_kind)
  && row.provider_session_id && row.body && Number.isSafeInteger(row.occurred_at);

function sameBackfilledReply(kept, copy) {
  // A transcript tail can start after the opening prompt, so its derived turn ID can change on restore.
  return backfilledReply(kept) && backfilledReply(copy) && kept.provider_session_id === copy.provider_session_id
    && kept.occurred_at === copy.occurred_at && kept.body === copy.body && sameTimelineScope(kept, { ...copy, turn_id: null });
}

function backfilledReplyPeers(db, row) {
  return rowStatement(db, `SELECT * FROM timeline WHERE ${transcriptReplyRows} AND provider_session_id=? AND occurred_at=? AND body=? ORDER BY seq`)
    .all(row.provider_session_id, row.occurred_at, row.body);
}

function mergeBackfilledReply(db, kept, copy) {
  const fields = Object.fromEntries(['speaker_agent', 'speaker_model', 'task_id', 'run_id']
    .filter(key => kept[key] == null && copy[key] != null).map(key => [key, copy[key]]));
  return mergeTimelineCopy(db, kept, copy, fields);
}

function repairTranscriptReplies(db) {
  return repairTimelineOnce(db, 'memory.transcript_reply_duplicates_repaired', () => {
    const groups = db.prepare(`SELECT provider_session_id,occurred_at,body FROM timeline WHERE ${transcriptReplyRows}
      GROUP BY provider_session_id,occurred_at,body HAVING count(*)>1`).all();
    let repaired = 0;
    for (const group of groups) {
      const canonical = [];
      for (const copy of backfilledReplyPeers(db, group)) {
        const candidates = canonical.filter(kept => sameBackfilledReply(kept, copy));
        if (candidates.length !== 1) { canonical.push(copy); continue; }
        canonical[canonical.indexOf(candidates[0])] = mergeBackfilledReply(db, candidates[0], copy);
        repaired++;
      }
    }
    return repaired;
  });
}

function queuedReplyExtension(stored, next) {
  return replyObservation(stored) && replyObservation(next) && next.provider_session_id && next.turn_id
    && stored.id === next.id && stored.provider_session_id === next.provider_session_id && stored.turn_id === next.turn_id
    && sameTimelineScope(stored, next) && stored.body && next.body.length > stored.body.length && next.body.startsWith(stored.body);
}

function replyPatch(stored, previous, next, replaying) {
  const extension = replaying && queuedReplyExtension(stored, next);
  if (extension) previous = stored;
  if (!replyObservation(previous) || !replyObservation(next) || !sameTimelineScope(previous, next)) return;
  if (![previous.speaker_kind, next.speaker_kind].every(kind => kind === 'orchestrator' || kind === 'unknown')) return;
  const partial = extension || roundMetadata(previous).possiblyIncomplete === true, incoming = roundMetadata(next).possiblyIncomplete === true;
  if (!extension && partial === incoming) return;
  const complete = partial ? next : previous, incomplete = partial ? previous : next;
  if (!complete.body.includes(incomplete.body)) return;
  if (!partial) return {};
  const metadata = roundMetadata(complete), { archivedReplies, roundCapture } = roundMetadata(stored);
  const files = JSON.stringify([...new Set([...JSON.parse(stored.files_json), ...JSON.parse(complete.files_json)])]);
  const scopeFields = 'speaker_agent speaker_model speaker_seat turn_id provider_session_id task_id run_id';
  const fields = Object.entries(pick(complete, scopeFields));
  const retained = Object.fromEntries(fields.filter(([, value]) => value != null));
  const capture = Object.fromEntries(fields.filter(([key, value]) => value == null && stored[key] != null));
  const speaker = complete.speaker_kind === 'unknown' ? previous.speaker_kind : complete.speaker_kind;
  if (speaker !== complete.speaker_kind) capture.speaker_kind = complete.speaker_kind;
  if (files !== complete.files_json) capture.files_json = complete.files_json;
  if (extension) Object.assign(capture, pick(stored, 'body occurred_at provenance speaker_kind metadata_json files_json ' + scopeFields), roundCapture);
  if (archivedReplies) metadata.archivedReplies = archivedReplies;
  if (archivedReplies || Object.keys(capture).length) metadata.roundCapture = capture;
  return {
    ...retained, body: complete.body, occurred_at: complete.occurred_at, provenance: complete.provenance, speaker_kind: speaker,
    files_json: files, metadata_json: JSON.stringify(metadata),
  };
}

function replayTimeline(db, prior, entry, hasTime, replaying) {
  const { roundCapture, archivedReplies, ...meta } = roundMetadata(prior);
  const original = roundCapture ? { ...prior, metadata_json: JSON.stringify(meta), ...roundCapture } : prior;
  const alias = prior.id !== entry.id;
  if (!alias && roundCapture?.metadata_json && Object.entries(entry).every(([key, value]) => key === 'recorded_at'
    || !hasTime && key === 'occurred_at' || (key === 'metadata_json' ? JSON.stringify(meta) : prior[key]) === value)) return prior;
  if (alias && hasTime && sameBackfilledReply(prior, entry)) return prior;
  const terminalReplay = !alias && providerAgent(entry.speaker_agent) && entry.provider_session_id && entry.id.startsWith(terminalInputPrefix(entry));
  // A tail read can begin mid-turn, and the restored terminal has its own ID. The transcript ID still names the same input.
  const observation = terminalReplay && prior.turn_id != null ? { ...entry, turn_id: prior.turn_id } : entry;
  const patch = inputPatch(original, observation, { alias: terminalReplay || alias && !missingTerminalAgent.test(entry.id) })
    ?? replyPatch(prior, original, entry, replaying);
  if (patch) {
    return Object.entries(patch).some(([key, value]) => prior[key] !== value) ? repairTimelineRow(db, prior, patch) : prior;
  }
  const excluded = hasTime ? ['recorded_at'] : ['occurred_at', 'recorded_at'];
  if (alias && missingTerminalAgent.test(entry.id)) excluded.push('id', 'speaker_agent');
  if (inputObservation(original) && inputObservation(entry) && entry.turn_id == null) excluded.push('turn_id');
  ensureDuplicate(original, entry, excluded);
  return prior;
}

function provisionalInput(db, entry, id, canonicalId) {
  if (!inputObservation(entry) || !entry.provider_session_id || id === entry.id) fail('invalid_input', 'A final transcript input needs a distinct receipt ID and a session');
  const resolved = timelineId(db, id);
  if (resolved !== id && resolved !== canonicalId) fail('conflicting_record', 'The receipt already belongs to another transcript input');
  return getRow(db, 'timeline', resolved);
}

function appendTimeline(db, context, input) {
  const row = shape(input), id = row.id ?? context.id;
  const run = linkedRun(db, row, true);
  if (row.run_id != null && !run && !context[allowMissingTimelineRun]) fail('run_link_pending', 'The referenced run has not arrived yet');
  const speaker = row.speaker_kind ?? 'unknown', kind = normalizeTimelineKind(row.kind, speaker, row.provenance);
  if (kind === 'session_input' && speaker !== 'unknown') fail('invalid_input', 'A session input requires an unconfirmed speaker');
  const entry = {
    ...pick(row, TIMELINE_COLUMNS), id, kind, speaker_kind: speaker,
    task_id: row.task_id ?? run?.task_id ?? null, run_id: run?.id ?? null,
    body: typeof row.body === 'string' ? row.body : text(row.body, 'Timeline body'),
    files_json: JSON.stringify(array(row.files_json ?? row.files).map(repoPath)),
    metadata_json: JSON.stringify(decoded(row.metadata_json) ?? row.metadata ?? {}),
    provenance: row.provenance, occurred_at: stamp(row.occurred_at ?? row.at, context.at), recorded_at: stamp(row.recorded_at, context.at),
  };
  if (entry.supersedes_id) entry.supersedes_id = timelineId(db, entry.supersedes_id);
  const canonicalId = timelineId(db, id), at = row.occurred_at ?? row.at;
  const receiptId = row.provisional_id == null ? null : text(row.provisional_id, 'Receipt ID');
  const receipt = receiptId ? provisionalInput(db, entry, receiptId, canonicalId) : null;
  let stored = getRow(db, 'timeline', canonicalId);
  if (stored) stored = replayTimeline(db, stored, entry, at != null, context[replayingTimeline]);
  if (receipt && receipt.id !== stored?.id) {
    const final = stored ?? entry, patch = inputPatch(receipt, final, { alias: true, final });
    if (!patch) fail('conflicting_record', 'The receipt does not match this transcript input');
    stored = stored ? repairTimelineRow(db, stored, patch, receipt.id) : repairTimelineRow(db, receipt, { ...patch, id });
  }
  let inserted = !stored;
  if (!stored) {
    insertRow(db, 'timeline', entry);
    stored = getRow(db, 'timeline', id);
    if (replyObservation(entry) && /^(?:terminal|native):.*:reply$/.test(id)) stored = reconcileLiveReply(db, stored);
    else if (missingTerminalAgent.test(id)) stored = fixTerminalAgent(db, stored, onlyAgent(timelineInTurn(db, stored).map(peer => peer.speaker_agent)));
    if (Number.isSafeInteger(at) && at === stored.occurred_at && backfilledReply(stored)) {
      const matches = backfilledReplyPeers(db, stored).filter(peer => peer.seq < stored.seq && sameBackfilledReply(peer, stored));
      if (matches.length === 1) { stored = mergeBackfilledReply(db, matches[0], stored); inserted = false; }
    }
  }
  if (claudeQueueObservation(stored) && reconcileClaudeBackfills(db, stored)) {
    stored = getRow(db, 'timeline', timelineId(db, id));
    inserted &&= stored.id === id;
  }
  if (receiptId && !receipt) insertRow(db, 'timeline_aliases', { id: receiptId, timeline_id: stored.id });
  return { seq: stored.seq, id: stored.id, inserted };
}

function ownerEvidence(proof, status = 'active') {
  const row = shape(proof);
  const evidence = row.evidence ?? row.confirm_evidence;
  const action = typeof evidence === 'string' && /^ipc:memory:rule-(confirm|create|revoke):[^\s]+$/.exec(evidence)?.[1];
  if (row.kind !== 'owner' || !action || (status === 'revoked') !== (action === 'revoke')) {
    fail('owner_confirmation_required', 'Only a verified owner confirmation may write a rule');
  }
  return evidence;
}

function confirmRule(db, context, proof, input, status = 'active') {
  const evidence = ownerEvidence(proof, status), row = shape(input);
  const known = db.prepare('SELECT id AS rule_id, version FROM rules WHERE confirm_evidence=?').get(evidence);
  if (known) return { ...known };
  const base = row.rule_id == null ? null : hadRecord(db, 'rules', row.rule_id);
  const key = base?.rule_key ?? row.rule_key ?? context.id;
  const latest = db.prepare('SELECT * FROM rules WHERE rule_key=? ORDER BY version DESC LIMIT 1').get(key);
  if (base && latest.id !== base.id) fail('stale_rule', 'The rule has a newer version');
  const version = (latest?.version ?? 0) + 1, id = context.id;
  insertRow(db, 'rules', {
    id, rule_key: key, version, status, scope: row.scope ?? base?.scope ?? 'project',
    scope_paths_json: JSON.stringify(stringList(row.scope_paths ?? row.scope_paths_json ?? base?.scope_paths_json).map(repoPath)),
    title: text(row.title ?? base?.title, 'Rule title'), body: text(row.body ?? base?.body, 'Rule body'),
    proposed_by_kind: base?.proposed_by_kind ?? 'owner', proposed_by_seat: base?.proposed_by_seat ?? null, proposed_by_run: base?.proposed_by_run ?? null,
    confirmed_by: 'owner', confirmed_at: context.at, confirm_evidence: evidence, supersedes_id: latest?.id ?? null, created_at: context.at,
  });
  return { rule_id: id, version };
}

function revokeRule(db, context, proof, ruleId, reason) {
  const rule = hadRecord(db, 'rules', ruleId);
  confirmRule(db, context, proof, { rule_id: ruleId }, 'revoked');
  if (reason) appendTimeline(db, context, {
    id: 'rule-revoked:' + ownerEvidence(proof, 'revoked'), kind: 'decision', speaker_kind: 'owner', title: rule.title, body: reason, provenance: 'ipc_send',
  });
}

const runFactTypes = Object.freeze([...RUN_FACT_TYPES]);
// The memory gate's own bookkeeping: which contract versions a run was shown, the code state read at its handback and the
// files that changed in its scope.
const gateFactTypes = Object.freeze(['contracts-delivered', 'handback-state', 'changed-files']);
const contractVersions = list => Array.isArray(list) && list.length <= 200
  && list.every(item => factText(item?.key) && Number.isSafeInteger(item.version) && item.version >= 0);
const roleResultReadSources = Object.freeze([
  'finish-role', 'final-text', 'legacy-heading', 'answer-file', 'memory',
  'running', 'missing', 'lost', 'cleanup-removed', 'not-found',
]);
const receiptStatuses = ['queued', 'delivered', 'consumed', 'rejected', 'unknown'];
const factText = value => typeof value === 'string' && !!value.trim();

function runFactId(fact) {
  const { type, id, sessionId, entryId, inputId, origin, ownerMessageIds, messageId, callId, found, source, empty, status, reason, at } = fact;
  if (type === 'contracts-delivered') {
    return factText(id) && Number.isSafeInteger(at) && ['brief', 'refresh'].includes(source) && contractVersions(fact.contracts) ? ['cd', id, source, at].join(':') : null;
  }
  if (type === 'handback-state') return factText(id) && Number.isSafeInteger(at) && factText(fact.codeState) ? 'hs:' + id : null;
  if (type === 'changed-files') {
    return factText(id) && Number.isSafeInteger(at) && Array.isArray(fact.files) && fact.files.length <= 300 && fact.files.every(factText) ? 'cf:' + id : null;
  }
  if (!runFactTypes.includes(type) || !factText(id)) return null;
  if (!(type === 'withdrawn' && at === undefined) && (!Number.isSafeInteger(at) || at < 0)) return null;
  if (type === 'dispatch-input') {
    if (![sessionId, entryId, origin].every(factText) || inputId !== null && !factText(inputId)
      || !Array.isArray(ownerMessageIds) || !Array.from(ownerMessageIds).every(factText)) return null;
    return ['in', id, sessionId, entryId].join(':');
  }
  if (type === 'role-result-read') {
    if (!factText(callId) || typeof found !== 'boolean' || typeof empty !== 'boolean' || !roleResultReadSources.includes(source)) return null;
    if ('answer' in fact || 'answer_text' in fact || 'text' in fact || 'body' in fact) return null;
    return ['rr', id, callId].join(':');
  }
  if (!factText(messageId)) return null;
  if (type === 'control-receipt') {
    if (!receiptStatuses.includes(status) || reason !== undefined && typeof reason !== 'string') return null;
    return ['rc', id, messageId, status].join(':');
  }
  return [type === 'withdrawn' ? 'wd' : 'ct', id, messageId].join(':');
}

function runFactRow(fact) {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return null;
  try {
    const id = runFactId(fact);
    if (!id || typeof fact.toJSON === 'function') return null;
    const fact_json = JSON.stringify(fact);
    if (bytes(fact_json) > 64 * 1024) return null;
    return {
      id, run_id: fact.id, provider_session_id: factText(fact.sessionId) ? fact.sessionId : null, type: fact.type,
      message_id: fact.type === 'dispatch-input' ? null : fact.type === 'role-result-read' ? fact.callId : fact.messageId ?? null,
      occurred_at: fact.at ?? null, fact_json,
    };
  } catch { return null; }
}

function recordRunFact(db, fact) {
  const row = runFactRow(fact);
  if (!row) return { added: 0, dropped: 1 };
  if (isUnavailable(db)) return { added: 0, dropped: 0, available: false, reason: db?.reason ?? 'memory_db_unavailable' };
  return { added: insertRow(db, 'run_facts', row, { duplicate: true }), dropped: 0 };
}

// Of a mark only ids, times, codes of its kind, counters and a seat or model name are kept, never words.
const MARK_ID = /^[\w:.#~-]{1,200}$/, MARK_NAME = /^[\w:./@-]{1,100}$/;
const MARK_NAMES = new Set(['seat', 'model']);
const MARK_COUNTS = new Set(['queue', 'turn', 'memory', 'cpu', 'input', 'cached', 'output', 'costUsd', 'shared']);
const MARK_COLUMNS = ['subject', 'kind', 'n', 'parent', 'at', 'until', 'code', 'ref', 'stats'];
const INSERT_MARK = `INSERT INTO stage_marks(${MARK_COLUMNS}) VALUES (${MARK_COLUMNS.map(() => '?')}) ON CONFLICT(subject,kind,n) DO `;
const KEEP_MARK = INSERT_MARK + 'NOTHING', EARLIER_MARK = INSERT_MARK
  + `UPDATE SET ${MARK_COLUMNS.slice(3).map(name => `${name}=excluded.${name}`)} WHERE excluded.at<stage_marks.at`;

const isMarkStat = ([name, value]) => MARK_NAMES.has(name) ? MARK_NAME.test(value) : MARK_COUNTS.has(name) && Number.isFinite(value) && value >= 0;
// The stored columns of a mark, or null for one that holds anything else. n tells occurrences of a kind apart and is the same on a replay.
function stageMarkRow(mark) {
  const { subject, kind, n = 1, parent = null, at, until = null, code = null, ref = null, stats = null } = mark ?? {};
  const isTime = value => Number.isSafeInteger(value) && value >= 0, isId = value => typeof value === 'string' && MARK_ID.test(value);
  if (!Object.hasOwn(STAGE_KINDS, kind) || !isId(subject) || !isTime(n) || !isTime(at) || until !== null && !(isTime(until) && until >= at)
    || code !== null && !STAGE_KINDS[kind].codes?.includes(code) || [parent, ref].some(id => id !== null && !isId(id))) return null;
  const counters = Object.entries(stats ?? {});
  return counters.every(isMarkStat) ? [subject, kind, n, parent, at, until, code, ref, counters.length ? JSON.stringify(Object.fromEntries(counters)) : null] : null;
}

function storeStageMark(db, row) {
  const [subject, kind, n, , at] = row, { first } = STAGE_KINDS[kind];
  if (rowStatement(db, first ? EARLIER_MARK : KEEP_MARK).run(...row).changes) return 'added';
  const stored = first ? row : Object.values(rowStatement(db, `SELECT ${MARK_COLUMNS} FROM stage_marks WHERE subject=? AND kind=? AND n=?`).get(subject, kind, n));
  if (stored.every((value, index) => value === row[index])) return null;
  rowStatement(db, KEEP_MARK).run(subject, 'conflict', n, null, at, null, kind, null, null);
  return 'conflicts';
}

// The one writer of the marks. It costs nobody anything: without the table, or with one that refuses a row, the mark is dropped and the
// write it came with goes on. Only a record that cannot be written at all is told, as for every other write.
function recordStageMarks(db, marks) {
  const counts = { added: 0, dropped: 0, conflicts: 0 };
  const isKept = hasStageMarks(db);
  for (const mark of marks) {
    const row = isKept ? stageMarkRow(mark) : null;
    if (!row) { counts.dropped++; continue; }
    try {
      const change = storeStageMark(db, row);
      if (change) counts[change]++;
    } catch (error) {
      if (isStorageError(error) || !db.isTransaction) throw error;
      counts.dropped++;
    }
  }
  return counts;
}

// A result somebody was given, while a revision of the handback is there: the first one of each revision is its proven read.
function markResultRead(db, { type, id, found, empty, at }) {
  if (type !== 'role-result-read' || !found || empty || !hasStageMarks(db)) return;
  const revision = rowStatement(db, "SELECT max(n) AS n FROM stage_marks WHERE subject=? AND kind='handback-ready'").get(id).n;
  if (revision !== null) recordStageMarks(db, [{ subject: id, kind: 'handback-read', n: revision, at, code: 'tool' }]);
}

// A run's steps, as run-steps.mjs folds them (already redacted there). They are a view of the run, not evidence: a busy
// or unavailable database refuses a batch instead of queuing it, and the role keeps working.
const STEP_LIMIT = 300;
// Wait briefly for another writer, then refuse the batch; the desktop's memory thread keeps it and writes it later (ipc.cjs).
const STEP_WAIT_MS = 50;
const STEP_TEXT = 1000;
const STEP_ITEMS = 20;
const STEP_ACTS = new Set(['read', 'search', 'list', 'web', 'edit', 'run', 'check', 'look', 'ask', 'say', 'report', 'tool']);
const STEP_STATUSES = new Set(['running', 'ok', 'failed', 'interrupted', 'done']);
const STEP_COLUMNS = ['run_id', 'id', 'at', 'ended_at', 'act', 'phase', 'status', 'count', 'area', 'phrase', 'check_json', 'items_json', 'said', 'detail', 'memory_json'];
const UPSERT_STEP = `INSERT INTO run_steps(${STEP_COLUMNS}) VALUES (${STEP_COLUMNS.map(() => '?')})
  ON CONFLICT(run_id,id) DO UPDATE SET ${STEP_COLUMNS.slice(2).map(name => `${name}=excluded.${name}`)}
  WHERE (${STEP_COLUMNS.slice(2).map(name => 'run_steps.' + name)}) IS NOT (${STEP_COLUMNS.slice(2).map(name => 'excluded.' + name)})`;
let runStepRules;
// The one loader of the step rules for memory. The dispatch helper carries them as run-steps.cjs, since plain Node beside
// it cannot load the app's .mjs. The app itself loads the .mjs.
function runSteps() {
  if (runStepRules) return runStepRules;
  const fs = require('node:fs'), path = require('node:path'), carried = path.join(__dirname, '../run-steps/run-steps.cjs');
  return runStepRules = require(fs.existsSync(carried) ? carried : path.join(__dirname, '../run-steps/run-steps.mjs'));
}

const stepText = (value, name) => value == null ? null
  : typeof value === 'string' && value.length <= STEP_TEXT ? value : fail('invalid_input', name + ' must be text up to ' + STEP_TEXT + ' characters');
const stepTally = value => value === null || Number.isSafeInteger(value) && value >= 0;

function stepCheck(check) {
  if (check == null) return null;
  if (typeof check.key !== 'string' || !stepTally(check.passed) || !stepTally(check.failed)
    || check.atEnd !== undefined && check.atEnd !== true) fail('invalid_input', 'Invalid step check');
  return JSON.stringify({ key: stepText(check.key, 'Check key'), passed: check.passed, failed: check.failed, atEnd: check.atEnd });
}

function stepRow(runId, step) {
  if (!step || typeof step !== 'object') fail('invalid_input', 'A step must be an object');
  const { at, endedAt = null, act, phase = null, status, count, items } = step;
  if (!STEP_ACTS.has(act) || !STEP_STATUSES.has(status) || !Number.isFinite(at) || endedAt !== null && !Number.isFinite(endedAt)
    || !Number.isSafeInteger(count) || count < 1 || phase !== null && !runSteps().PHASES.includes(phase)
    || !Array.isArray(items) || items.length > STEP_ITEMS) fail('invalid_input', 'Invalid step');
  return [runId, stepText(text(step.id, 'Step id'), 'Step id'), at, endedAt, act, phase, status, count, stepText(step.area, 'Step area'),
    stepText(step.phrase, 'Step phrase'), stepCheck(step.check), JSON.stringify(items.map(item => text(stepText(item, 'Step item'), 'Step item'))),
    stepText(step.said, 'Step text'), stepText(step.detail, 'Step detail'), act === 'tool' && step.memory ? JSON.stringify(step.memory) : null];
}

const stepOf = row => ({ id: row.id, at: row.at, endedAt: row.ended_at, act: row.act, phase: row.phase, status: row.status, count: row.count,
  area: row.area, phrase: row.phrase, check: row.check_json === null ? null : JSON.parse(row.check_json), items: JSON.parse(row.items_json),
  said: row.said, detail: row.detail, ...(row.memory_json && { memory: JSON.parse(row.memory_json) }) });

// Steps in time order, equal times in the order they were first written.
const readRunSteps = (db, runId) => rowStatement(db, 'SELECT * FROM run_steps WHERE run_id=? ORDER BY at,rowid').all(runId).map(stepOf);

// Learn steps next to each other become one, the earliest first, as far as the limit needs.
function mergedLearn(steps) {
  const first = steps[0], status = runSteps().mergedStatus(steps);
  return { ...first, status, endedAt: status === 'running' ? null : Math.max(first.at, ...steps.map(step => step.endedAt ?? step.at)),
    count: steps.reduce((sum, step) => sum + step.count, 0), area: steps.every(step => step.area === first.area) ? first.area : null,
    items: [...new Set(steps.flatMap(step => step.items))].slice(0, STEP_ITEMS), detail: steps.findLast(step => step.detail)?.detail ?? null };
}

const EVICTED_RUNS = 64, EVICTED_IDS = 4096;
const evictedSteps = new WeakMap();
function evictedFor(db, runId) {
  let runs = evictedSteps.get(db);
  if (!runs) evictedSteps.set(db, runs = new Map());
  let ids = runs.get(runId);
  if (ids) { runs.delete(runId); runs.set(runId, ids); return ids; }
  if (runs.size >= EVICTED_RUNS) runs.delete(runs.keys().next().value);
  runs.set(runId, ids = new Set());
  return ids;
}
function rememberEvicted(set, id) {
  if (set.has(id)) return;
  if (set.size >= EVICTED_IDS) set.delete(set.values().next().value);
  set.add(id);
}

const rowTuple = row => STEP_COLUMNS.map(column => row[column] === undefined ? null : row[column]);
const sameTuple = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
const tupleStep = row => ({ id: row[1], at: row[2], endedAt: row[3], act: row[4], phase: row[5], status: row[6], count: row[7],
  area: row[8], phrase: row[9], check: row[10] === null ? null : JSON.parse(row[10]), items: JSON.parse(row[11]),
  said: row[12], detail: row[13], ...(row[14] && { memory: JSON.parse(row[14]) }) });

// Over the limit, merge earliest neighbouring finished learn steps first, then evict in run-steps.mjs order:
// earliest finished steps first (preferring non-merging), and earliest running steps only when every step is running.
function boundSteps(steps) {
  const list = [...steps], merged = [], dropped = [];
  let excess = list.length - STEP_LIMIT;
  for (let from = 0; excess > 0 && from < list.length; from++) {
    let to = from;
    while (to < list.length && list[to].phase === 'learn' && list[to].status !== 'running') to++;
    if (to - from >= 2) {
      const count = Math.min(to - from, excess + 1), group = list.slice(from, from + count);
      list.splice(from, count, mergedLearn(group));
      for (const step of group.slice(1)) merged.push(step.id);
      excess -= count - 1;
    }
  }
  const { evictIndex } = runSteps();
  while (list.length > STEP_LIMIT) {
    const pick = evictIndex(list);
    if (pick < 0) break;
    dropped.push(list.splice(pick, 1)[0].id);
  }
  return { steps: list, merged, dropped };
}

const removeRunStep = (db, runId, id) => rowStatement(db, 'DELETE FROM run_steps WHERE run_id=? AND id=?').run(runId, id).changes;

function storeRunSteps(db, runId, rows, removed) {
  const evicted = evictedFor(db, runId);
  const existing = rowStatement(db, 'SELECT * FROM run_steps WHERE run_id=? ORDER BY at,rowid').all(runId);
  const before = new Map(), next = new Map();
  for (const row of existing) {
    const tuple = rowTuple(row);
    before.set(row.id, tuple);
    next.set(row.id, { step: stepOf(row), tuple });
  }
  for (const tuple of rows) {
    if (evicted.has(tuple[1])) continue;
    next.set(tuple[1], { step: tupleStep(tuple), tuple });
  }
  for (const id of removed) next.delete(id);
  const ordered = [...next.values()].map(entry => entry.step).sort((a, b) => a.at - b.at);
  const { steps: kept, merged, dropped } = boundSteps(ordered);
  const keptIds = new Set(kept.map(step => step.id));
  let changed = 0;
  for (const id of before.keys()) if (!keptIds.has(id)) changed += removeRunStep(db, runId, id);
  for (const step of kept) {
    const prev = before.get(step.id), entry = next.get(step.id);
    const tuple = entry?.step === step ? entry.tuple : stepRow(runId, step);
    if (!prev || !sameTuple(prev, tuple)) changed += rowStatement(db, UPSERT_STEP).run(...tuple).changes;
  }
  const omitted = changed ? dropped.length : 0;
  const head = changed ? rowStatement(db, `INSERT INTO run_step_heads(run_id,revision,omitted,updated_at) VALUES (?,1,?,?)
    ON CONFLICT(run_id) DO UPDATE SET revision=revision+1,omitted=omitted+excluded.omitted,updated_at=excluded.updated_at RETURNING revision`)
    .get(runId, omitted, Date.now()) : rowStatement(db, 'SELECT revision FROM run_step_heads WHERE run_id=?').get(runId);
  for (const id of [...merged, ...dropped]) rememberEvicted(evicted, id);
  const live = rowStatement(db, 'SELECT ended_at FROM runs WHERE id=?').get(runId)?.ended_at == null;
  return { revision: head?.revision ?? 0, current: runSteps().progressOf(kept, { live, failed: false }).current };
}

// Stores or updates a run's steps by id and drops the ids in removed. Returns { revision, current } (current: the phase
// a live run is in, or null), or null when the database cannot take the batch now.
function appendRunSteps(db, runId, steps, removed = []) {
  text(runId, 'Run id');
  if (!Array.isArray(steps) || !Array.isArray(removed)) fail('invalid_input', 'Steps and removed ids must be lists');
  const rows = steps.map(step => stepRow(runId, step)), gone = removed.map(id => text(id, 'Removed step id'));
  if (isUnavailable(db) || db.readOnly || !db.isOpen) return null;
  const { timeout } = rowStatement(db, 'PRAGMA busy_timeout').get(), waiting = db.waitForLock === false && timeout < STEP_WAIT_MS;
  try {
    if (waiting) db.exec('PRAGMA busy_timeout = ' + STEP_WAIT_MS);
    return runInTx(db, () => storeRunSteps(db, runId, rows, gone));
  } catch (error) {
    if (!isStorageError(error)) throw error;
    if (isCorruption(error)) Object.assign(db, { available: false, reason: 'memory_db_corrupt', error });
    if (error.code === 'memory.db_replaced') Object.assign(db, { available: false, reason: 'memory_db_replaced', error });
    return null;
  } finally {
    if (waiting && db.isOpen) db.exec('PRAGMA busy_timeout = ' + timeout);
  }
}

const operations = {
  planTask: plan, createRun, confirmRun, updateMyTask, transitionTask, saveRunHandback, finalizeRun, recordChange, linkCommit, recordChecks,
  reportBug, updateBug, appendTimeline, acceptTask, confirmRule, revokeRule, protectBug, recordRegression: protectionFailure,
  proposeEntry, confirmEntry, lockEntry, unlockEntry, invalidateEntry, restoreEntry, settleEntries,
  run_fact: (db, _payload, fact) => {
    const result = recordRunFact(db, fact);
    if (result.dropped) fail('invalid_spool', 'Invalid run fact');
    markResultRead(db, fact);
    return result;
  },
  stageMarks: (db, _payload, marks) => recordStageMarks(db, array(marks)),
};

// A durable queue written by an older release can still hold writes to the removed keyed memories: replay drops them.
const RETIRED_OPERATIONS = new Set(['remember']);

function applySpoolOperation(db, op, payload) {
  if (RETIRED_OPERATIONS.has(op)) return null;
  if (!Object.hasOwn(operations, op) || !Array.isArray(payload?.args) || typeof payload.id !== 'string' || !Number.isSafeInteger(payload.at)) {
    fail('invalid_spool', 'Unknown or invalid memory write');
  }
  return operations[op](db, payload, ...payload.args);
}

const HELD_FILE = new Set(['EBUSY', 'EPERM', 'EACCES']);
const waitCell = new Int32Array(new SharedArrayBuffer(4));
// The rule of file-retry.cjs, which the dispatch helper does not carry beside this file (ssh-runtime.cjs).
function retryHeldFile(action) {
  for (let attempt = 0; ; attempt++) {
    try { return action(); }
    catch (error) {
      if (attempt >= 4 || process.platform !== 'win32' || !HELD_FILE.has(error.code)) throw error;
      Atomics.wait(waitCell, 0, 0, (attempt + 1) * 10);
    }
  }
}

function buffered(dir, op, payload, db, error, onWarning) {
  try {
    if (!dir) throw memoryError('memory.no_spool_directory', 'Memory has no spool directory');
    const file = retryHeldFile(() => spoolWrite(dir, op, payload, payload.id));
    try { onWarning?.({ code: 'memory_write_spooled', op, file }); } catch {}
    const task = op === 'createRun' ? { task_id: shape(payload.args[0]).task_id ?? payload.id } : {};
    return { available: false, reason: db?.reason ?? (isCorruption(error) ? 'memory_db_corrupt' : 'memory_write_spooled'), spooled: true, file, ...task };
  } catch (spoolError) {
    try { onWarning?.({ code: 'memory_spool_failed', op, error: spoolError }); } catch {}
    return { available: false, reason: 'memory_spool_failed', spooled: false, error: spoolError, pending: { op, payload } };
  }
}

// What a write must prove before it is queued: a refusal reaches the caller and never waits in the durable queue.
const PRECHECKS = {
  confirmRule: proof => ownerEvidence(proof, 'active'),
  revokeRule: proof => ownerEvidence(proof, 'revoked'),
  proposeEntry: checkProposal,
  confirmEntry: proof => entryOwnerEvidence(proof, 'confirm'),
  lockEntry: proof => entryOwnerEvidence(proof, 'lock'),
  unlockEntry: proof => entryOwnerEvidence(proof, 'unlock'),
  restoreEntry: proof => entryOwnerEvidence(proof, 'restore'),
  invalidateEntry: (proof, input) => { entryOwnerEvidence(proof, 'invalidate'); entryReason(input?.reason); },
};

// With queue false a write the database cannot take now is thrown, not queued: the caller needs its checks to have run.
function createMemoryWriter(db, { spoolDir = db?.spoolDir ?? db?.dir, onWarning, queue = true } = {}) {
  const writer = { proposeRule() { fail('owner_confirmation_required', 'Rule proposals require owner confirmation before storage'); } };
  for (const op of Object.keys(operations)) {
    writer[op] = (...args) => {
      PRECHECKS[op]?.(...args);
      if (op === 'run_fact' && !runFactRow(args[0])) return { added: 0, dropped: 1 };
      const payload = { id: randomUUID(), at: Date.now(), args };
      if (isUnavailable(db)) return buffered(spoolDir, op, payload, db, null, onWarning);
      if (db.isTransaction) fail('nested_write', 'Each memory writer operation owns its transaction');
      let receipt = null;
      try {
        // The receipt is written before the lock; the transaction only names it by the sequence it commits with.
        if (spoolDir) receipt = prepareReceipt(spoolDir, op, payload);
        const result = runInTx(db, () => {
          const value = applySpoolOperation(db, op, payload);
          if (receipt) publishReceipt(receipt, rememberWrite(db, payload.id));
          return value;
        });
        settleReceipt(receipt, true);
        return result;
      } catch (error) {
        settleReceipt(receipt, false);
        if (!isStorageError(error) && !(spoolDir && error.code === 'memory.run_link_pending')) throw error;
        if (isCorruption(error)) Object.assign(db, { available: false, reason: 'memory_db_corrupt', error });
        if (error.code === 'memory.db_replaced') Object.assign(db, { available: false, reason: 'memory_db_replaced', error });
        if (!queue) throw error;
        return buffered(spoolDir, op, payload, db, error, onWarning);
      }
    };
  }
  const settle = writer.settleEntries;
  // Each item is a write of its own. Once the database cannot take one, the rest wait behind it in the queue: an entry in
  // neither list of the answer is queued.
  writer.settleEntries = input => {
    const { by, items, refused } = checkSettlement(db, input), settled = [], waiting = [];
    for (const item of items) {
      const one = { by, items: [item] };
      const result = waiting.length ? buffered(spoolDir, 'settleEntries', { id: randomUUID(), at: Date.now(), args: [one] }, db, null, onWarning) : settle(one);
      if (result.available === false) waiting.push(result);
      else { settled.push(...result.settled); refused.push(...result.refused); }
    }
    return { ...(waiting.find(result => !result.spooled) ?? waiting[0] ?? { available: true }), settled, refused };
  };
  // Steps skip the durable queue: a view of the run is not worth an fsync per batch or a replay after a restart.
  writer.appendRunSteps = (runId, steps, removed) => appendRunSteps(db, runId, steps, removed);
  return writer;
}

module.exports = {
  createMemoryWriter, startBlockers, applySpoolOperation, provesOwnerTaskAction, latestCiChecks, registerLegacyReply, repairTimelineRounds, repairClaudeBackfills,
  repairTranscriptReplies, recordRunFact, runFactRow, runFactTypes, gateFactTypes, appendRunSteps, readRunSteps, runSteps,
};
