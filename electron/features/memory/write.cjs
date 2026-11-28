const { randomUUID } = require('node:crypto');
const {
  archiveWrite, bytes, getRow, insertRow, isCorruption, isStorageError, isUnavailable, memoryError, prefixBytes,
  projectPath, rememberWrite, runInTx, spoolWrite, updateRow,
} = require('./db.cjs');

const RUN_COLUMNS = 'seat role_type task_kind agent requested_model observed_model effort routing_verdict provider_session_id cwd worktree_branch base_commit brief_text';
const END_COLUMNS = 'answer_source exit_code end_reason active_ms input_tokens cached_tokens output_tokens total_output_tokens reported_cost_usd';
const CHECK_COLUMNS = 'task_id run_id change_id commit_sha exit_code ci_run_id ci_job_name ci_url actor_seat actor_model started_at finished_at';
const CHANGE_COLUMNS = 'task_id run_id commit_sha parent_sha branch commit_subject out_of_scope_count supersedes_id committed_at';
const BUG_COLUMNS = 'found_by_seat found_by_model found_in_run_id found_in_check_id fixed_by_task_id fixed_by_change_id fixed_by_commit verified_by_check_id';
const TIMELINE_COLUMNS = 'speaker_seat speaker_agent speaker_model provider_session_id turn_id task_id run_id title supersedes_id';
const STARTED = new Set(['running', 'waiting', 'blocked']);
const LOCAL_EVIDENCE = new Set(['check_pass', 'review_pass']);
const USER_TRANSITIONS = new Set(['planned', 'verified', 'changes_requested', 'blocked', 'cancelled']);
const FINAL_STATES = {
  exit: 'handed_back', scope: 'changes_requested', permission: 'blocked', killed: 'cancelled',
  error: 'failed', capacity: 'failed', unconfirmed: 'failed', lost: 'failed',
};

const fail = (code, message) => { throw memoryError('memory.' + code, message); };
const text = (value, name) => typeof value === 'string' && value.trim() ? value : fail('invalid_input', name + ' must be a nonempty string');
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

function dependsOn(db, taskId, dependencies, at) {
  const cycle = db.prepare(
    'WITH RECURSIVE upstream(id) AS (SELECT ? UNION SELECT d.depends_on_task_id FROM task_deps d JOIN upstream u ON d.task_id=u.id)'
    + ' SELECT 1 AS cycle FROM upstream WHERE id=?',
  );
  for (const item of array(dependencies)) {
    const id = typeof item === 'string' ? item : item.depends_on_task_id ?? item.task_id ?? item.id;
    if (cycle.get(text(id, 'Dependency'), taskId)) fail('task_dependency_cycle', 'The dependency would create a cycle');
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
  const previous = getRow(db, 'tasks', id);
  if (previous) ensureDuplicate(previous, task, ['created_at', 'updated_at', 'status']);
  else insertRow(db, 'tasks', task);
  dependsOn(db, id, row.depends_on, at);
  taskEvent(db, previous ?? { ...task, realized_state: 'unverified' }, {
    id: 'plan:' + id, at, kind: 'plan_task', ref: id, actor: { kind: task.created_by }, initial: true,
  });
  return { task_id: id, status };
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
  if (row.task_id) dependsOn(db, taskId, row.depends_on, started);
  const run = {
    ...pick(row, RUN_COLUMNS), id, task_id: taskId, seat: row.seat ?? task.seat, role_type: row.role_type ?? row.role ?? task.role_type ?? 'unknown',
    agent: row.agent ?? 'unknown', requested_model: row.requested_model ?? row.model ?? null, observed_model: row.observed_model ?? 'unreported',
    worktree_branch: row.worktree_branch ?? row.branch ?? null, fast: bit(row.fast),
    allow_globs_json: listJson(row.allow_globs_json ?? row.allow_globs ?? row.allow ?? task.allow_globs_json),
    read_only: bit(row.read_only) ?? task.read_only, small: bit(row.small) ?? 0, brief_text: row.brief_text ?? row.brief ?? task.description, started_at: started,
  };
  insertRow(db, 'runs', run);
  taskEvent(db, task, {
    id: 'start-role:' + id, at: started, kind: 'start_role', ref: id, run,
    status: currentRun(db, run) ? 'queued' : task.status, actor: { kind: 'orchestrator', seat: run.seat },
  });
  return { run_id: id, task_id: taskId };
}

function currentRun(db, run) {
  return db.prepare('SELECT id FROM runs WHERE task_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(run.task_id)?.id === run.id;
}

function runTaskEvent(db, context, run, kind, status, note, actor) {
  const task = hadRecord(db, 'tasks', run.task_id);
  const writable = currentRun(db, run) && ['queued', 'running', 'waiting', 'blocked'].includes(task.status);
  taskEvent(db, task, {
    id: context.id, at: context.at, kind, status: writable && status ? status : task.status, ref: run.id, note, run, actor,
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
  if (row.fast != null || route.fast != null) patch.fast = bit(row.fast ?? route.fast);
  patch.confirmed_at = run.confirmed_at ?? stamp(row.confirmed_at ?? row.at, context.at);
  if (Object.entries(patch).every(([key, value]) => run[key] === value)) return;
  updateRow(db, 'runs', runId, patch);
  const task = hadRecord(db, 'tasks', run.task_id);
  runTaskEvent(db, { ...context, at: stamp(row.at, context.at) }, run, 'dispatch_started', task.status === 'queued' ? 'running' : null,
    JSON.stringify(patch), { kind: 'system', seat: run.seat, model: patch.observed_model ?? run.observed_model });
}

function updateRunWait(db, context, runId, waiting) {
  const run = hadRecord(db, 'runs', runId);
  if (run.ended_at != null) fail('run_ended', 'This role already handed back its result');
  const task = hadRecord(db, 'tasks', run.task_id);
  const next = waiting == null ? (task.status === 'waiting' ? (run.confirmed_at == null ? 'queued' : 'running') : null) : 'waiting';
  runTaskEvent(db, context, run, 'owner_wait', next, waiting == null ? null : text(waiting, 'Waiting message'));
}

function updateMyTask(db, context, binding, input) {
  const bound = shape(binding), row = shape(input), run = getRow(db, 'runs', bound.run_id);
  if (!run || run.task_id !== bound.task_id || !bound.seat || run.seat !== bound.seat || run.ended_at != null || !currentRun(db, run)) {
    fail('unbound_task', 'Role can only update its own current running task');
  }
  if (!STARTED.has(row.status)) fail('role_status_forbidden', 'The requested status is outside the role’s permission');
  const note = text(row.note, 'Progress note');
  if ([...note].length > 500) fail('invalid_input', 'Progress note exceeds 500 characters');
  if (row.blocked_by) hadRecord(db, 'tasks', row.blocked_by);
  const task = hadRecord(db, 'tasks', run.task_id);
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
    'SELECT c.* FROM checks c LEFT JOIN runs r ON r.id=c.run_id LEFT JOIN changes h ON h.id=c.change_id WHERE ' + where
    + ' AND (coalesce(c.task_id,r.task_id,h.task_id)=? OR EXISTS (SELECT 1 FROM changes v'
    + ' LEFT JOIN change_tasks ct ON ct.change_id=v.id'
    + " LEFT JOIN change_links l ON l.commit_change_id=v.id AND l.link_kind='commits' AND l.confidence='proven'"
    + ' LEFT JOIN changes edited ON edited.id=l.target_change_id LEFT JOIN runs worker ON worker.id=edited.run_id'
    + ' WHERE (v.commit_sha=c.commit_sha OR v.id=c.change_id) AND ? IN (v.task_id,ct.task_id,edited.task_id,worker.task_id)))'
    + ' ORDER BY c.recorded_at DESC,c.rowid DESC',
  ).all(...(exact ? [ref] : [ref, ref]), taskId, taskId);
}

function transitionEvidence(db, task, row) {
  const ref = text(row.evidence_ref, 'Evidence reference');
  const checks = checkEvidence(db, task.id, ref);
  const run = getRow(db, 'runs', ref);
  const relatedRun = run?.task_id === task.id ? run : undefined;
  if (row.evidence_kind === 'check_pass') {
    const hasFailures = db.prepare("SELECT 1 FROM checks WHERE run_id=? AND status IN ('fail','error') LIMIT 1");
    if (!checks.some(check => check.status === 'pass' && (!check.run_id || !hasFailures.get(check.run_id)))) {
      throw memoryError('unverified_task', 'A passing check with no failed checks in its run is required');
    }
  } else if (row.evidence_kind === 'check_fail') {
    if (!checks.some(check => ['fail', 'error'].includes(check.status))) fail('invalid_evidence', 'A failed check for this task is required');
  } else if (row.evidence_kind === 'ci_github') {
    const ci = checks.filter(check => check.source === 'ci_github' && check.ci_run_id);
    if (!ci.length) fail('invalid_evidence', 'A stored GitHub CI result for this task is required');
    const latest = db.prepare(
      "SELECT status FROM (SELECT status,row_number() OVER (PARTITION BY ci_job_name ORDER BY coalesce(finished_at,recorded_at) DESC,rowid DESC) AS n"
      + " FROM checks WHERE source='ci_github' AND ci_run_id=?) WHERE n=1",
    );
    const statuses = [...new Set(ci.map(check => check.ci_run_id))].flatMap(id => latest.all(id).map(check => check.status));
    if (row.status === 'verified' && (!statuses.length || statuses.some(status => status !== 'pass'))) {
      throw memoryError('unverified_task', 'CI must have passed before the task can be verified');
    }
    if (row.status === 'changes_requested' && !ci.some(check => ['fail', 'error'].includes(check.status))) {
      fail('invalid_evidence', 'Requesting changes requires failed CI evidence');
    }
  } else if (row.evidence_kind.startsWith('review_')) {
    if (!run || run.ended_at == null || !/^(review|审查)$/i.test(run.role_type)) fail('invalid_evidence', 'A completed review run is required');
    if (run.task_id !== task.id && !db.prepare(
      'SELECT 1 FROM task_deps WHERE task_id=? AND depends_on_task_id=? UNION SELECT 1 FROM tasks WHERE id=? AND parent_task_id=?',
    ).get(task.id, run.task_id, run.task_id, task.id)) fail('invalid_evidence', 'The review is not linked to this task');
    if (row.evidence_kind === 'review_pass' && run.end_reason !== 'exit') fail('invalid_evidence', 'The review did not complete successfully');
  } else if (!relatedRun) fail('invalid_evidence', 'A stored run for this task is required');
  return relatedRun;
}

function provesOwnerTaskAction(db, id, taskId, outcome) {
  const proof = db.prepare('SELECT kind,speaker_kind,provenance,metadata_json,task_id,occurred_at FROM timeline WHERE id=?').get(id);
  if (proof?.speaker_kind !== 'owner' || proof.task_id != null && proof.task_id !== taskId) return false;
  if (proof.task_id == null) {
    const { last_handback } = db.prepare('SELECT max(ended_at) AS last_handback FROM runs WHERE task_id=?').get(taskId);
    if (last_handback == null || proof.occurred_at <= last_handback) return false;
  }
  if (proof.kind === 'owner_ask') return ['ipc_send', 'hook_user_prompt'].includes(proof.provenance);
  if (proof.kind === 'owner_intervention') return proof.provenance === 'intervention_ipc';
  return proof.kind === 'owner_acceptance' && proof.provenance === 'grade_ipc' && decoded(proof.metadata_json)?.outcome === outcome;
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
  if (row.status === 'accepted' && !ownerAction) fail('owner_acceptance_required', 'Acceptance requires a recorded owner action');
  if (ownerAction) {
    const outcome = row.status === 'accepted' ? 'passed' : 'sent-back';
    if (!provesOwnerTaskAction(db, ref, task.id, outcome)) {
      fail('owner_acceptance_required', 'Acceptance requires a recorded owner action for this task');
    }
  }
  let realized = row.realized_state ?? task.realized_state;
  if (row.status === 'verified') {
    if (kind === 'ci_github') realized = 'verified_ci';
    else if (LOCAL_EVIDENCE.has(kind)) realized = 'verified_local';
    else throw memoryError('unverified_task', 'Verification requires a passing stored check, independent review or CI');
  } else if (row.status === 'accepted') realized = 'accepted';
  else if (row.realized_state === 'accepted' || row.realized_state === 'verified_ci' || row.realized_state === 'verified_local') {
    fail('invalid_evidence', 'The requested status cannot set this realization level');
  }
  const run = ownerAction ? undefined : transitionEvidence(db, task, row);
  taskEvent(db, task, { id: row.id ?? context.id, at: stamp(row.occurred_at, context.at), kind, ref, status: row.status, realized, run, actor, note: row.note });
}

function linkedRun(db, row) {
  if (row.run_id == null) return null;
  const run = hadRecord(db, 'runs', row.run_id);
  if (row.task_id != null && row.task_id !== run.task_id) fail('conflicting_record', 'Run and task do not match');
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
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) fail('invalid_input', 'Commit SHA must be the full Git object ID');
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
  return { change_id: id, linked };
}

function protectionCommandKey(command) {
  // Preserve quoted and escaped argument contents while folding separators.
  const words = command.match(/(?:\\[\s'"\\]|"(?:\\.|[^"\\])*"|'[^']*'|[^\s])+/gu) ?? [];
  return words.map(word => word.replace(/^(['"]?)\.\/(?=[^/"'\s])/, '$1')).join(' ');
}

function protectionCommands(db) {
  const commands = new Map();
  for (const { bug_id, command } of db.prepare('SELECT bug_id,command FROM bug_protections').iterate()) {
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
  const protections = db.prepare('SELECT command FROM bug_protections WHERE bug_id=?').all(row.bug_id);
  if (!protections.some(item => protectionCommandKey(item.command) === key)) fail('invalid_evidence', 'The failed command does not protect this bug');
  return appendRegression(db, row.bug_id, run, check.id, stamp(row.recorded_at, context.at));
}

function recordChecks(db, context, rows) {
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
    written += putAppend(db, 'checks', check, ['recorded_at']);
    for (const file of array(row.files)) insertRow(db, 'check_files', { check_id: id, file_path: repoPath(file) }, { duplicate: true });
    if (run && check.status === 'fail') {
      protections ??= protectionCommands(db);
      for (const bugId of protections.get(protectionCommandKey(command)) ?? []) appendRegression(db, bugId, run, id, context.at);
    }
  }
  return written;
}

function recordTaskRegression(db, at, run) {
  const regression = db.prepare('SELECT check_id FROM bug_regressions WHERE run_id=? ORDER BY rowid LIMIT 1').get(run.id);
  if (!regression || !currentRun(db, run)) return;
  const task = hadRecord(db, 'tasks', run.task_id);
  if (task.status === 'changes_requested' && task.realized_state === 'regressed') return;
  taskEvent(db, task, {
    id: 'role-regression:' + run.id, at, kind: 'check_fail', ref: regression.check_id, run,
    status: 'changes_requested', realized: 'regressed', actor: { kind: 'orchestrator' }, note: 'A check protecting a fixed defect failed.',
  });
}

function finalizeRun(db, context, input) {
  const row = shape(input), recorded = hadRecord(db, 'runs', row.run_id ?? row.id), task = hadRecord(db, 'tasks', recorded.task_id);
  if (row.task_id != null && row.task_id !== task.id) fail('conflicting_record', 'Run and task do not match');
  if (recorded.ended_at != null) {
    const answer = row.answer_text ?? row.answer, reason = row.end_reason ?? row.reason;
    if (answer != null && answer !== recorded.answer_text || reason != null && reason !== recorded.end_reason) {
      fail('run_already_finalized', 'A finalized run needs a new record to correct its evidence');
    }
    const prior = db.prepare("SELECT id FROM changes WHERE run_id=? AND change_kind='worker_diff' ORDER BY recorded_at DESC LIMIT 1").get(recorded.id);
    return { change_id: prior?.id ?? null, checks_written: 0 };
  }
  const ended = stamp(row.ended_at ?? row.at, context.at), at = { ...context, at: ended };
  const answer = row.answer_text ?? row.answer ?? null;
  if (answer != null && (typeof answer !== 'string' || bytes(answer) > 200 * 1024)) fail('invalid_input', 'Role answer exceeds 200 KiB');
  const reason = row.end_reason ?? row.reason ?? 'unknown';
  const decision = row.needs_decision_json == null ? row.needs_decision ?? null : decoded(row.needs_decision_json);
  const waiting = row.needs_decision ?? (Array.isArray(decision) ? decision.length > 0 : Boolean(decision));
  const findings = array(row.findings_json ?? row.findings);
  const finalRoute = pick(row, 'observed_model provider_session_id routing_verdict effort confirmed_at');
  if (finalRoute.observed_model === 'unreported' && recorded.observed_model !== 'unreported') delete finalRoute.observed_model;
  if (row.fast != null) finalRoute.fast = bit(row.fast);
  const observed = Object.fromEntries(Object.entries(finalRoute).filter(([, value]) => value != null));
  const run = { ...recorded, ...observed };
  updateRow(db, 'runs', run.id, observed);
  const source = shape(row.change);
  const files = array(source.files ?? row.files ?? row.changed_files ?? row.changed);
  const result = files.length || row.change ? recordChange(db, at, {
    ...source, run_id: run.id, files, id: source.id ?? source.change_id ?? 'run-change:' + run.id,
    attribution_confidence: source.attribution_confidence ?? row.attribution_confidence ?? 'unknown',
  }) : null;
  const reports = array(row.checks ?? row.verification?.ran);
  const checksWritten = recordChecks(db, at, reports.map((check, index) => {
    const value = shape(check);
    return { ...value, id: value.id ?? value.check_id ?? 'run-check:' + run.id + ':' + index, run_id: run.id, change_id: value.change_id ?? result?.change_id };
  }));
  updateRow(db, 'runs', run.id, {
    ...pick(row, END_COLUMNS), ended_at: ended, end_reason: reason, answer_text: answer, answer_source: row.answer_source ?? (answer == null ? 'none' : 'final-text'),
    findings_json: JSON.stringify(findings), needs_decision_json: decision == null ? null : JSON.stringify(decision),
    needs_approval_json: listJson(row.needs_approval_json ?? row.needs_approval), refused_json: listJson(row.refused_json ?? row.refused),
    unverified_json: listJson(row.unverified_json ?? row.unverified ?? row.verification?.unverified),
  });
  for (const [index, finding] of findings.entries()) appendTimeline(db, at, {
    id: 'finding:' + run.id + ':' + index, kind: 'role_finding', speaker_kind: 'role', speaker_seat: run.seat, speaker_agent: run.agent,
    speaker_model: run.observed_model, task_id: task.id, run_id: run.id, title: task.title, body: typeof finding === 'string' ? finding : JSON.stringify(finding),
    provenance: 'finish_role',
  });
  const status = reason === 'exit' && waiting ? 'waiting' : FINAL_STATES[reason] ?? 'failed';
  const evidence = { scope: 'scope_violation', permission: 'permission_refusal', killed: 'stop_signal', exit: 'finish_role' }[reason] ?? 'worker_error';
  runTaskEvent(db, at, run, evidence, status, row.note, { kind: 'system', seat: run.seat, model: run.observed_model });
  recordTaskRegression(db, ended, run);
  return { change_id: result?.change_id ?? null, checks_written: checksWritten };
}

function attribution(db, row) {
  const source = pick(row, 'introduced_by_change_id introduced_by_commit introduced_by_task_id introduced_by_run_id attribution_evidence');
  const { introduced_by_change_id: changeId, introduced_by_commit: sha, introduced_by_task_id: taskId, introduced_by_run_id: runId } = source;
  if (!changeId && !sha && !taskId && !runId) return source;
  text(row.attribution_evidence, 'Attribution evidence');
  const change = changeId == null ? null : hadRecord(db, 'changes', changeId);
  if (change?.commit_sha && sha && change.commit_sha !== sha) fail('invalid_evidence', 'The change has a different commit');
  const candidates = db.prepare(
    "SELECT DISTINCT w.* FROM runs w JOIN changes c ON c.run_id=w.id WHERE c.attribution_confidence='proven' AND (c.id=? OR c.commit_sha=?)"
    + " UNION SELECT DISTINCT w.* FROM runs w JOIN changes d ON d.run_id=w.id"
    + " JOIN change_links l ON l.target_change_id=d.id JOIN changes c ON c.id=l.commit_change_id"
    + " WHERE l.link_kind='commits' AND l.confidence='proven' AND d.attribution_confidence='proven' AND (c.id=? OR c.commit_sha=?)",
  ).all(changeId ?? null, sha ?? null, changeId ?? null, sha ?? null);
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

function reportBug(db, context, actor, input) {
  const row = shape(input), id = row.bug_id ?? row.id ?? context.id;
  const foundBy = row.found_by_kind ?? (actor?.kind === 'role' ? 'reviewer' : actor?.kind ?? 'orchestrator');
  const attrs = attribution(db, row);
  const bug = {
    ...pick(row, BUG_COLUMNS), ...attrs, id, title: text(row.title, 'Bug title'), description: text(row.description, 'Bug description'),
    severity: row.severity ?? 'unknown', status: 'open', found_by_kind: foundBy, found_by_seat: actor?.seat ?? row.found_by_seat ?? null,
    found_by_model: actor?.model ?? row.found_by_model ?? null, supersedes_id: row.supersedes_id ?? null,
    created_at: context.at, updated_at: context.at,
  };
  const old = getRow(db, 'bugs', id);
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
  bugEvent(db, context, bug, bug.supersedes_id ? 'corrected' : 'created', eventActor, { ...bug, files });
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
    bugEvent(db, context, bug, kind, actor ?? { kind: 'orchestrator' }, { ...updated, note: row.note });
    if (Object.keys(updated).some(key => key.startsWith('introduced_by_'))) linkRegression(db, context, { ...bug, ...updated }, actor ?? { kind: 'orchestrator' });
  }
  const commands = stringList(row.protection_commands ?? row.protects);
  const passed = row.verified_by_check_id ?? bug.verified_by_check_id;
  if (['fixed', 'verified'].includes(patch.status ?? bug.status) && passed != null) protectBug(db, context, { bug_id: bug.id, check_id: passed });
  for (const command of commands) protectBug(db, context, { bug_id: bug.id, command });
}

function appendTimeline(db, context, input) {
  const row = shape(input), id = row.id ?? context.id;
  const run = linkedRun(db, row);
  const entry = {
    ...pick(row, TIMELINE_COLUMNS), id, kind: row.kind, speaker_kind: row.speaker_kind ?? 'unknown',
    task_id: row.task_id ?? run?.task_id ?? null, body: typeof row.body === 'string' ? row.body : text(row.body, 'Timeline body'),
    files_json: JSON.stringify(array(row.files_json ?? row.files).map(repoPath)),
    metadata_json: JSON.stringify(decoded(row.metadata_json) ?? row.metadata ?? {}),
    provenance: row.provenance, occurred_at: stamp(row.occurred_at ?? row.at, context.at), recorded_at: stamp(row.recorded_at, context.at),
  };
  const inserted = Boolean(putAppend(db, 'timeline', entry, row.occurred_at == null && row.at == null ? ['occurred_at', 'recorded_at'] : ['recorded_at']));
  return { seq: getRow(db, 'timeline', id).seq, id, inserted };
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

const operations = {
  planTask: plan, createRun, confirmRun, updateRunWait, updateMyTask, transitionTask, finalizeRun, recordChange, linkCommit, recordChecks,
  reportBug, updateBug, appendTimeline, confirmRule, revokeRule, protectBug, recordRegression: protectionFailure,
};

function applySpoolOperation(db, op, payload) {
  if (!Object.hasOwn(operations, op) || !Array.isArray(payload?.args) || typeof payload.id !== 'string' || !Number.isSafeInteger(payload.at)) {
    fail('invalid_spool', 'Unknown or invalid memory write');
  }
  return operations[op](db, payload, ...payload.args);
}

function buffered(dir, op, payload, db, existingPath, error, onWarning) {
  try {
    if (!existingPath && !dir) throw memoryError('memory.no_spool_directory', 'Memory has no spool directory');
    const file = existingPath ?? spoolWrite(dir, op, payload, payload.id);
    try { onWarning?.({ code: 'memory_write_spooled', op, file }); } catch {}
    const task = op === 'createRun' ? { task_id: shape(payload.args[0]).task_id ?? payload.id } : {};
    return { available: false, reason: db?.reason ?? (isCorruption(error) ? 'memory_db_corrupt' : 'memory_write_spooled'), spooled: true, file, ...task };
  } catch (spoolError) {
    try { onWarning?.({ code: 'memory_spool_failed', op, error: spoolError }); } catch {}
    return { available: false, reason: 'memory_spool_failed', spooled: false, error: spoolError, pending: { op, payload } };
  }
}

function createMemoryWriter(db, { spoolDir = db?.spoolDir ?? db?.dir, onWarning } = {}) {
  const writer = { proposeRule() { fail('owner_confirmation_required', 'Rule proposals require owner confirmation before storage'); } };
  for (const op of Object.keys(operations)) {
    writer[op] = (...args) => {
      if (op === 'confirmRule' || op === 'revokeRule') ownerEvidence(args[0], op === 'revokeRule' ? 'revoked' : 'active');
      const payload = { id: randomUUID(), at: Date.now(), args };
      let file, seq;
      if (isUnavailable(db)) return buffered(spoolDir, op, payload, db, file, null, onWarning);
      if (db.isTransaction) fail('nested_write', 'Each memory writer operation owns its transaction');
      try {
        const result = runInTx(db, () => {
          const value = applySpoolOperation(db, op, payload);
          if (spoolDir) {
            file ??= spoolWrite(spoolDir, op, payload, payload.id);
            seq = rememberWrite(db, payload.id);
          }
          return value;
        });
        if (file) archiveWrite(spoolDir, file, seq);
        return result;
      } catch (error) {
        if (!file && !isStorageError(error)) throw error;
        if (isCorruption(error)) Object.assign(db, { available: false, reason: 'memory_db_corrupt', error });
        if (error.code === 'memory.db_replaced') Object.assign(db, { available: false, reason: 'memory_db_replaced', error });
        return buffered(spoolDir, op, payload, db, file, error, onWarning);
      }
    };
  }
  return writer;
}

module.exports = { createMemoryWriter, applySpoolOperation, provesOwnerTaskAction };
