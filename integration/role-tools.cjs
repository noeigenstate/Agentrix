// The conductor's tools, served over MCP stdio to the lead session: the Claude SDK, Claude Code in a terminal and Codex
// all start it as `dispatch.cjs mcp`. A tool call runs Agentrix's worker engine in this process with its output collected,
// so the model never runs the engine itself. Each role takes its seat's model, effort and fast setting from the routing.
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { validateSmallScope, seatUnavailable, routedSeat, detachedRuns,
  renderDispatchLine, renderDispatchStart, loweredText, openDispatchMemory, readCodeFingerprint } = require('./dispatch.cjs');
const { createRoleArtifacts, bindRoleArtifacts, checkResultFolder, stampRoleArtifacts, sweepRoleArtifacts, readRoleResultFile, roleResultFields,
  RETENTION, ORPHAN_RETENTION, validInput, words, PLACE, sameFile, contains } = require('./role-artifacts.cjs');

const runtime = path.join(__dirname, fs.existsSync(path.join(__dirname, 'electron')) ? 'electron' : '../electron');
const { directTestsFor } = require(path.join(runtime, 'boundaries.cjs'));
const { suggestScope, checkoutConflicts } = require(path.join(runtime, 'features/agents/dispatch-scope.cjs'));
const { launchSeat, canonicalSeat, liveSeatMap, MAX_SEAT_REPLICAS, baseSeatId, replicaOfSeat, formatSeatReplica } = require(path.join(runtime, 'features/agents/call-seat.cjs'));
const { workerOf, agentOfModel, readOnlyNotice } = require(path.join(runtime, 'features/cli-adapters/workers.cjs'));
const { readSessionMode, validRefusals, roleOutcome, placeAnchor } = require(path.join(runtime, 'features/agents/dispatch-events.cjs'));
const { requestControl } = require(path.join(runtime, 'features/agents/dispatch-control.cjs'));
const { readHelperLogTail } = require(path.join(runtime, 'features/agents/start-failure.cjs'));
const { runId } = require(path.join(runtime, 'features/team/inbox.cjs'));
const { projectTeam, coordinationTeam, roomToolCatalog, openRoomRoleServer, callRoomRole } = require(path.join(runtime, 'features/team/team.cjs'));
const REVIEWING = /^(reviewer|qa|security|a11y)(\/|$)/;
const PROTOCOL = '2025-06-18';
const RECENT_END_MS = 10 * 60 * 1000;
const RECENT_END_LIMIT = 10;
const LOCAL_WAIT_LIMIT = 15;
const END_TURN_ADVICE = 'End your turn now; Agentrix will wake you when a role finishes or waits.';
const REST_QUESTION = 'Is any part of the task not started yet that needs no earlier result? If so, start it now against its written interface.';
const SUMMARY_TITLE_LIMIT = 64;
const exec = promisify(execFile);
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;

const text = description => ({ type: 'string', description });
const str = { type: 'string', minLength: 1 };
const flag = { type: 'boolean' };
const strings = { type: 'array', items: str, maxItems: 100 };
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const oneOf = (...values) => ({ ...str, enum: values });
const kinds = oneOf('task', 'run', 'change', 'check', 'bug', 'timeline', 'rule', 'entry');
const definition = (name, description, properties, required = [], readOnly = false) => ({ name, description,
  ...(readOnly && { annotations: { readOnlyHint: true } }),
  inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const { createRoomRoleHandler, createRoomRoleTools } = roomToolCatalog(definition, validInput);

const MEMORY_READS = [
  definition('memory_search', 'Search the project records; kind entry is team memory (a draft is UNVERIFIED 待核实). Use offset to continue.',
    { query: str, kinds: { ...strings, items: kinds }, seat: str, file: str, status: str, since_ms: integer(0), limit: integer(1, 30), offset: integer(0) }, ['query'], true),
  definition('memory_get', 'Read one memory record. Continue with next_byte_offset when present.',
    { entity_type: kinds, entity_id: str, byte_offset: integer(0) }, ['entity_type', 'entity_id'], true),
  definition('task_board', 'Read project tasks and upstream status. Imported tasks are hidden by default.',
    { status: strings, parent_task_id: str, seat: str, include_done_limit: integer(0, 50), include_archived: flag }, [], true),
  definition('file_history', 'Read recorded changes, checks and bugs for a path or task. Pass next_offset as offset when has_more is true.',
    { path: str, task_id: str, include_bugs: flag, include_checks: flag, limit: integer(1, 50), offset: integer(0) }, [], true),
  definition('check_result', 'Look up the last result of an exact command at the current code state. Skip a rerun only when check.reusable is true.',
    { command: str }, ['command'], true),
];
// One tool writes team memory and it only proposes: the input has no state, layer, author or verification, and the entry is stored
// as a draft. The schema is written here, as an SSH helper carries no project memory, and a test holds it equal to the shape the
// write gate checks (electron/features/memory/entry-shape.cjs), beside place,
// which goes to the gate as a file anchor. The gate names the key or field it refuses.
const listOf = (items, maxItems, minItems = 0) => ({ type: 'array', items, minItems, maxItems });
const part = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const proposalFields = lead => ({
  kind: { type: 'string', enum: ['decision', 'contract', 'constraint', 'pitfall', 'dead_end'] }, title: words(160), key: words(80), paths: listOf(words(200), 20),
  anchors: listOf(part({ type: { type: 'string', enum: ['commit', 'check', 'file', 'run'] }, ref: words(300), detail: words(300) }, ['type', 'ref']), 8),
  statement: words(600), reason: words(600), alternatives: listOf(part({ option: words(200), rejected_because: words(300) }, ['option', 'rejected_because']), 5),
  subject: words(200), provider_paths: listOf(words(200), 20, 1), consumer_paths: listOf(words(200), 20), terms: listOf(words(300), 12, 1),
  rule: words(600), check: part({ command: words(300) }, ['command']), symptom: words(600), cause: words(600), avoid: words(600),
  tried: words(600), failed_because: words(600), constraint: words(600), ...(lead && { task_id: words(200) }), place: PLACE,
});
const proposeMemory = lead => definition('propose_memory',
  'Propose team memory: an UNVERIFIED 待核实 draft the lead settles. '
  + 'Only what a later task on these files would repeat, no refused commands or typos. '
  + 'place: the exact line that shows it. Give only the fields of the kind: '
  + 'decision statement, reason, alternatives; contract subject, provider_paths, consumer_paths, terms; constraint rule, check (a command each task '
  + 'on its paths must pass); pitfall symptom, cause, avoid; dead_end tried, failed_because, constraint. paths (required for constraint, pitfall and dead_end): '
  + 'where it applies. Proof in anchors: a check Agentrix observed passing on the code you hand back (its id or exact command; a dead_end’s may fail) '
  + 'or a commit of the task. Reuse key for a new version.',
  proposalFields(lead), ['kind', 'title']);
const ROLE_MEMORY = [...MEMORY_READS, proposeMemory(false),
  definition('my_task', 'Read the task and upstream status.', {}, [], true),
  definition('update_my_task', 'Record progress on this role’s own running task.',
    { status: oneOf('running', 'waiting', 'blocked'), note: { ...str, maxLength: 500 }, blocked_by: str }, ['status', 'note']),
];
const attributionFields = { introduced_by_commit: str, attribution_evidence: str };
const LEAD_MEMORY = [...MEMORY_READS, proposeMemory(true),
  definition('plan_task', 'Add a planned task to the project board.',
    { title: str, description: str, seat: str, parent_task_id: str, depends_on: strings, allow: strings, read_only: flag }, ['title', 'description']),
  definition('update_task', 'Change task status using recorded evidence. For acceptance, cite an owner_action linked to this task or received after its last handback.', {
    task_id: str, status: oneOf('planned', 'verified', 'changes_requested', 'blocked', 'cancelled', 'accepted'),
    realized_state: oneOf('unverified', 'partial', 'verified_local', 'verified_ci', 'accepted', 'regressed'),
    evidence_kind: oneOf('check_pass', 'check_fail', 'review_pass', 'review_reject', 'ci_github', 'stop_signal', 'owner_action'), evidence_ref: str, note: str,
  }, ['task_id', 'status', 'evidence_kind', 'evidence_ref']),
  definition('record_commit', 'Read a commit from this Git repository and link it to recorded tasks and role changes.',
    { sha: str, task_ids: strings, run_ids: strings, note: str }, ['sha']),
  definition('report_bug', 'Record a defect. Linking its introduction needs evidence Agentrix can trace.', {
    title: str, description: str, severity: oneOf('critical', 'high', 'medium', 'low'), files: strings, found_in_run_id: str, found_in_check_id: str,
    found_by_model: str,
    ...attributionFields, introduced_by_change_id: str, introduced_by_task_id: str,
  }, ['title', 'description']),
  definition('update_bug', 'Update a defect and add the checks that protect its fix.', {
    bug_id: str, status: oneOf('open', 'investigating', 'fixed', 'verified', 'wontfix', 'duplicate'), ...attributionFields,
    fixed_by_task_id: str, fixed_by_change_id: str, verified_by_check_id: str, protection_commands: strings, note: str,
  }, ['bug_id']),
  definition('sync_ci', 'Fetch GitHub Actions results for a commit using the local gh installation.', { commit_sha: str, limit: integer(1, 30) }),
];
const WAIVE = definition('waive_check', 'Record why these high-risk handbacks need no further check in this owner task.',
  { runIds: listOf(words(36), 100, 1), reason: words(1000) }, ['runIds', 'reason']);
// Who settles is filled in from the bound conversation. The writer refuses an item by itself, so the schema asks only for its shape.
const SETTLE = definition('settle_memory',
  'Settle team memory notes. keep: true in the code and saves a later member time; give place, the exact line that proves it. '
  + 'drop: the rest, with a reason. same_as: a double of into. If two cannot both be true and the code does not settle it, '
  + 'ask the owner one question first, then settle.',
  { items: listOf(part({ id: str, verdict: oneOf('keep', 'drop', 'same_as'), into: str, reason: str, place: part({ file: str, line_text: str }, ['file', 'line_text']) },
    ['id', 'verdict']), 200, 1) }, ['items']);
const editFile = path.join(runtime, 'features/team/edit-team.cjs');
const EDIT = fs.existsSync(editFile) && require(editFile).editTeamTool(definition, validInput);
// The model a start of a discussion names for its run alone, and that discussion: { agent, model, effort, discussion }. No argument of a model can hold a symbol.
const ROUTE = Symbol.for('route');
const discussFile = path.join(runtime, 'features/team/discuss-tool.cjs');
const CI_WATCH_TOOLS = [
  definition('watch_ci', 'Watch GitHub Actions for a commit (default HEAD), then end your turn: Agentrix wakes you once when it ends.',
    { commit_sha: str, timeout_seconds: integer(60, 7200), limit: integer(1, 30) }),
  definition('cancel_ci_watch', 'Stop CI watches by watch_id or commit_sha, or all of this conversation.', { watch_id: str, commit_sha: str }),
];
const SUGGEST_SCOPE_TOOL = definition(
  'suggest_scope',
  'Suggest allow globs, direct tests, modules and running conflicts for a task; pass the ones you confirm in start_role allow.',
  {
    title: str, brief: { type: 'string' }, seat: { type: 'string' },
    files: { ...strings, description: 'Candidate paths or globs' },
    cwd: { type: 'string' },
  },
  ['title'],
  true,
);
// Claude Code lists these with their schemas from the first turn instead of behind ToolSearch (the Agent SDK's per-tool alwaysLoad).
// The lead's server is always loaded (claude-sdk/query.cjs), so every other tool says it stays behind ToolSearch.
const ALWAYS_LOAD = { _meta: { 'anthropic/alwaysLoad': true } };
const OWNER_MESSAGE = 'Attach the owner\'s words verbatim with images; in an automatic turn, the latest owner message. '
  + 'Use brief only for this role\'s part. SSH and terminal leads put the task in brief.';
const option = description => ({ ...flag, description });
const OWNER_SECTIONS = 'With ownerMessage, words of the #, ## or ### headings to hand over, with their subsections, ancestor headings and introductions. '
  + 'Omit it when shared rules may sit outside.';
const START_FIELDS = {
  seat: text('Seat id from the team table'),
  title: text('One line'),
  brief: text('The task only, short: the goal, what was wrong, what must keep working, done-when. '
    + 'Required unless toOwner or ownerMessage; never copy the owner\'s message into it'),
  ownerMessage: option(OWNER_MESSAGE),
  ownerSections: { ...strings, description: OWNER_SECTIONS },
  shared: text('Text every role started this turn reads before its brief (contracts, common rules): later calls reuse it, a new one replaces it, '
    + 'an empty string leaves it out. Over SSH or in a terminal it reaches this call only.'),
  readOnly: option('Leave project files untouched. Claude roles can run commands and tests.'),
  small: option('A short brief, for a precise lookup or an edit to one or two named files.'),
  toOwner: option('The role answers the owner directly; once per turn. Without brief its task is the owner\'s message.'),
  wakeAlone: option('Wake you for this role\'s end alone (its result feeds the next role).'),
  allow: { type: 'array', items: { type: 'string' }, description: 'Globs of the files it may change; required unless readOnly' },
  autoAllowTests: option('Also allow direct tests of the allowed files (default true).'),
  cwd: text('Folder to work in'),
  worktree: text('Suffix of a new work/<suffix> worktree for a writable role'),
  from: text('The worktree\'s base branch or commit. Default: HEAD of cwd, else of the last role, else of the project.'),
  task_id: text('Existing task UUID'),
  parent_task_id: text('Parent of a new task'),
  depends_on: { ...strings, description: 'Task or run ids of work that has handed back. Unfinished work refuses the start.' },
};
// start_role, always loaded beside start_roles, describes the fields both take; here only their types are told again.
const { ownerMessage: _o, shared: _s, toOwner: _t, ...ROLE_FIELDS } = Object.fromEntries(Object.entries(START_FIELDS)
  .map(([name, { description, ...schema }]) => [name, name === 'ownerSections' ? { ...schema, description } : schema]));
const START_ROLES = { type: 'object', required: ['roles'], properties: { shared: { type: 'string' }, ownerMessage: option(OWNER_MESSAGE),
  roles: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', required: ['seat', 'title'], properties: ROLE_FIELDS } } } };
const BY_ID = { type: 'object', required: ['id'], properties: { id: text('Run id') } };
const TOOLS = [
  { name: 'start_role', ...ALWAYS_LOAD,
    description: 'Start a role. A failed start shows in role_result. A role waiting for system resources starts by itself; never start it again. '
      + 'Claude roles can run commands and decide whether to run tests and which task-related tests to run. '
      + 'They must never commit, push, or run git reset --hard. Read-only roles must leave project files untouched. '
      + 'Reuse a busy seat for up to 4 parallel runs. Replicas are automatic. Give writers non-overlapping allow paths. '
      + 'Locally, Agentrix wakes you as soon as any role ends (briefly coalescing simultaneous ends) so you can assign work to idle roles immediately.',
    inputSchema: { type: 'object', required: ['seat', 'title'], properties: START_FIELDS } },
  { name: 'start_roles', ...ALWAYS_LOAD, inputSchema: START_ROLES,
    description: 'Start 1-20 roles, each with start_role\'s fields, up to 4 per seat with non-overlapping writes. shared and ownerMessage apply to all.' },
  SUGGEST_SCOPE_TOOL,
  { name: 'roles_status',
    description: 'Show running roles and the newest endings of the last 10 minutes.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} } },
  { name: 'wait_roles',
    description: 'Wait for a role to end or wait for the owner.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {
      ids: { type: 'array', items: { type: 'string' }, description: 'Defaults to all running roles' },
      seconds: { type: 'integer', minimum: 0, maximum: 540, description: 'Local: 0 by default, 15 at most. SSH: 240 by default.' },
    } } },
  { name: 'role_result', ...ALWAYS_LOAD, inputSchema: BY_ID, description: 'Read a role’s status, refusals and final answer.',
    annotations: { readOnlyHint: true } },
  { name: 'stop_role', description: 'Stop a running role.', inputSchema: BY_ID },
  ...LEAD_MEMORY,
  ...CI_WATCH_TOOLS,
  WAIVE, SETTLE, ...EDIT ? [EDIT.tool] : [],
].map(tool => tool._meta ? tool : { ...tool, _meta: { 'anthropic/alwaysLoad': false } });

const leadActor = Object.freeze({ kind: 'orchestrator' });
const readOps = { memory_search: 'search', memory_get: 'getEntry', task_board: 'taskBoard', file_history: 'fileHistory' };
const writeOps = { update_task: 'transitionTask', update_bug: 'updateBug' };
const memoryStatus = reason => ({ available: false, reason });
const queuedTask = () => ({ ...memoryStatus('memory_write_spooled'), spooled: true });

function readBoundTask(memory, binding, reopen) {
  const task = memory?.reader?.getMyTask(binding);
  if (task?.task_id) return task;
  if (!memory?.pendingRunWrites?.(binding.runId).has('createRun')) {
    // Replay may have moved the admission out of the queue after the first read.
    return (task === null ? memory.reader.getMyTask(binding) : task) ?? (memory?.available ? null : memoryStatus(memory?.reason ?? 'memory_db_unavailable'));
  }
  const replay = reopen();
  try {
    const recovered = replay?.reader?.getMyTask(binding);
    return recovered?.task_id ? recovered : queuedTask();
  } finally { replay?.close?.(); }
}

function updateBoundTask(memory, binding, args) {
  const run = binding.seat == null ? memory.reader?.getMyTask(binding)?.run : null;
  if (!run && binding.seat == null) return memoryStatus(memory.reason ?? 'role_seat_unavailable');
  const pending = memory.pendingRunWrites?.(binding.runId);
  if (pending?.has('finalizeRun')) return memoryStatus('role_run_ended');
  const writer = pending?.size ? memory.deferWrites() : memory.writer;
  return writer.updateMyTask(run ? { ...binding, seat: run.seat } : binding, args);
}

// The place of a proposal reaches the write gate as one more file anchor.
function withPlace(args) {
  if (args?.place === undefined) return args;
  const { place, ...rest } = args, { anchors = [] } = rest;
  if (!validInput(place, PLACE)) throw new Error('Memory proposal refused: place is { file, line_text }, each of 1 to 300 characters.');
  return { ...rest, anchors: Array.isArray(anchors) ? [...anchors, placeAnchor(place)] : anchors };
}

// The lead's verdicts on notes, signed with the pane and the conversation this tool server is bound to.
function settleEntries(memory, conversation, { items }) {
  if (!conversation) return memoryStatus('lead_conversation_unbound');
  return memory.writer.settleEntries({ by: { terminal_id: conversation.projectId, session_id: conversation.id }, items });
}

// The author of a proposal is never an argument: a role's is its bound run, the lead's the orchestrator seat of this conversation.
function proposeEntry(memory, { binding, env, cwd }, args) {
  const advice = 'Stored as an UNVERIFIED draft. Agentrix promotes it when its task is verified and it cites an observed check or a commit of the task, '
    + 'on a review by another model family, or when the lead keeps it.';
  let result;
  if (binding) {
    const pending = memory.pendingRunWrites?.(binding.runId);
    if (pending?.has('finalizeRun')) return memoryStatus('role_run_ended');
    const author = { kind: 'role', run_id: binding.runId, task_id: binding.taskId, root: binding.gitRoot ?? binding.cwd };
    result = (pending?.size ? memory.deferWrites() : memory.writer).proposeEntry(author, args);
  } else {
    const model = liveSeatMap(env.AGENTRIX_BOOTSTRAP)?.orchestrator?.model ?? null;
    result = memory.writer.proposeEntry({ kind: 'orchestrator', model, agent: model && agentOfModel(model), root: cwd }, args);
  }
  return result?.available === false ? result : { ...result, next: advice };
}

function checkedMemoryTools(definitions, { cwd, env, ssh, unavailable, binding, openMemory, fingerprint, observedCheck, conductor, gitTools, conversation }) {
  // Team memory is read as the caller: the lead sees every entry, a role what its bound run may see (team-projection.cjs).
  const viewer = conductor ? { lead: true } : { runId: binding?.runId, taskId: binding?.taskId };
  return Object.fromEntries(definitions.map(({ name, inputSchema, annotations }) => [name, async (args = {}) => {
    const proposal = name === 'propose_memory';
    // A proposal is checked by the write gate, whose refusal names the key or field; the generic check here cannot.
    if (!proposal && !validInput(args, inputSchema)) throw new Error(`Invalid ${name} arguments`);
    if (ssh) return memoryStatus('ssh_memory_on_desktop');
    if (unavailable) return memoryStatus(unavailable);
    if (!cwd && proposal) throw new Error('Memory proposal refused: this role has no bound task.');
    if (!cwd) return memoryStatus('role_task_unbound');
    const readOnly = annotations?.readOnlyHint === true;
    if (conductor && !readOnly && !conductor()) throw new Error('Conductor mode is off: project memory cannot be changed.');
    const options = { env, dbPath: binding?.dbPath, readOnly, waitForLock: false };
    const memory = openMemory(cwd, options);
    try {
      if (name === 'my_task') return readBoundTask(memory, binding, () => openMemory(cwd, { ...options, readOnly: false }));
      if (readOnly ? !memory?.available : !memory?.writer) return memoryStatus(memory?.reason ?? 'memory_db_unavailable');
      if (!memory.available && ((name === 'record_commit' && args.run_ids?.length) ||
        (name === 'report_bug' || name === 'update_bug') && Object.keys(args).some(key => key.startsWith('introduced_by_')))) {
        return memoryStatus(memory.reason ?? 'memory_db_unavailable');
      }
      let result;
      if (Object.hasOwn(readOps, name)) result = await memory.reader[readOps[name]](args, viewer);
      else if (proposal) result = proposeEntry(memory, { binding, env, cwd }, withPlace(args));
      else if (name === SETTLE.name) result = settleEntries(memory, conversation(), args);
      else if (name === 'check_result') {
        const state = await fingerprint(cwd, env);
        if (!state) return memoryStatus('code_fingerprint_unavailable');
        const check = memory.reader.findCheckResult({ command: args.command, code_fingerprint: state });
        if (check?.available !== false) observedCheck?.(args.command, state);
        return check?.available === false ? check : { found: Boolean(check), code_fingerprint: state, check };
      } else if (name === 'update_my_task') result = updateBoundTask(memory, binding, args);
      else if (name === 'record_commit' || name === 'sync_ci') result = await gitTools[name](memory, cwd, args);
      else if (name === 'report_bug') {
        const { found_by_model, ...bug } = args;
        result = memory.writer.reportBug({ ...leadActor, model: found_by_model?.trim() || undefined }, bug);
      } else if (name === 'plan_task') result = memory.writer.planTask(args);
      else result = memory.writer[writeOps[name]](leadActor, args);
      if (result?.available === false) {
        // Of a settling cut off by a busy database: what was done and refused before it. The items in neither list are queued.
        const { reason, spooled, settled, refused } = result;
        return { available: false, reason, ...(spooled && { spooled: true }), ...(settled && { settled, refused }) };
      }
      if (name === 'memory_get' && result) return boundedEntry(result, args.byte_offset ?? 0);
      return result ?? (readOnly ? null : { saved: true });
    } finally { memory?.close?.(); }
  }]));
}

function createRoleMemoryTools({ binding, env = process.env, ssh = env.AGENTRIX_REMOTE_ROLE_TOOLS === '1', unavailable,
  openMemory = openDispatchMemory, fingerprint = readCodeFingerprint, observedCheck }) {
  return { list: () => ROLE_MEMORY,
    tools: checkedMemoryTools(ROLE_MEMORY, { cwd: binding?.cwd, binding, env, ssh, unavailable, openMemory, fingerprint, observedCheck }) };
}

const fullSha = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const revision = /^[a-f\d]{4,64}$/i;

async function gitOutput(folder, args, execute) {
  const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|(?:ALTERNATE_)?OBJECT_DIRECTOR(?:Y|IES))$/i.test(key)) delete env[key];
  }
  return (await execute('git', ['--no-pager', '-c', 'log.showSignature=false', ...args], {
    cwd: folder, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 10_000,
  })).stdout;
}

async function verifyCommit(folder, sha, execute) {
  if (sha !== undefined && !revision.test(sha)) throw new Error('Expected a Git commit SHA');
  const output = await gitOutput(folder, ['rev-parse', '--verify', '--end-of-options', `${sha ?? 'HEAD'}^{commit}`], execute).catch(() => '');
  if (!fullSha.test(output.trim())) throw new Error('The commit was not found in this Git repository');
  return output.trim().toLowerCase();
}

function commitFiles(fields) {
  const files = new Map();
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i].replace(/^\n+/, '');
    if (!field) continue;
    const status = /^:.* ([AMDRCTU])\d*$/.exec(field)?.[1];
    if (status) {
      const old = fields[++i], name = ['R', 'C'].includes(status) ? fields[++i] : old;
      files.set(name, { file_path: name, old_path: name !== old ? old : null, op: status === 'T' ? 'M' : status,
        lines_added: null, lines_deleted: null });
      continue;
    }
    const stats = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!stats) throw new Error('Git returned invalid commit file statistics');
    const name = stats[3] || fields[i += 2], file = files.get(name);
    if (!file) throw new Error('Git returned file statistics without a file status');
    Object.assign(file, { lines_added: stats[1] === '-' ? null : Number(stats[1]), lines_deleted: stats[2] === '-' ? null : Number(stats[2]) });
  }
  return [...files.values()];
}

async function recordCommit(memory, folder, args, execute) {
  const sha = await verifyCommit(folder, args.sha, execute);
  const raw = await gitOutput(folder, ['show', '--format=%H%x00%P%x00%ct%x00%s', '--diff-merges=first-parent', '--raw', '--numstat', '--no-abbrev',
    '--no-relative', '--no-ext-diff', '--no-textconv', '--find-renames', '--find-copies', '-z', sha, '--'], execute);
  const [commit, parents, timestamp, subject, ...stats] = raw.split('\0');
  if (commit !== sha || !/^\d+$/.test(timestamp)) throw new Error('Git did not return the requested commit');
  const files = commitFiles(stats);
  const paths = new Set(files.flatMap(file => [file.file_path, file.old_path].filter(Boolean)));
  if (args.run_ids?.length) {
    const roleFiles = memory.db.prepare("SELECT f.file_path,f.old_path FROM change_files f JOIN changes c ON c.id=f.change_id WHERE c.run_id=? AND c.change_kind='worker_diff'");
    for (const runId of args.run_ids) {
      if (roleFiles.all(runId).some(file => !paths.has(file.file_path) || file.old_path && !paths.has(file.old_path))) {
        throw new Error('The commit does not contain the recorded paths for run ' + runId);
      }
    }
  }
  return memory.writer.linkCommit({ ...args, commit_sha: sha, parent_sha: parents.split(' ')[0] || null,
    committed_at: Number(timestamp) * 1000, commit_subject: subject, summary: args.note ?? '', files, evidence: 'git show ' + sha });
}

function ciStatus(value) {
  if (value.status !== 'completed') return 'running';
  if (value.conclusion === 'success') return 'pass';
  if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(value.conclusion)) return 'fail';
  return ['skipped', 'cancelled', 'neutral'].includes(value.conclusion) ? 'skipped' : 'error';
}

function applyCiTaskStatus(memory, sha, rows, complete) {
  const currentIds = new Set(memory.latestCiChecks(sha).map(row => row.id));
  const current = rows.filter(row => currentIds.has(row.id));
  const failed = current.find(row => row.status === 'fail');
  if (!failed && (!complete || !current.length || !current.every(row => row.status === 'pass'))) return;
  const tasks = memory.db.prepare('SELECT DISTINCT t.id, t.status, t.realized_state FROM tasks t JOIN changes c ON c.commit_sha=? '
    + "LEFT JOIN change_tasks ct ON ct.change_id=c.id LEFT JOIN change_links l ON l.commit_change_id=c.id AND l.link_kind='commits' AND l.confidence='proven' "
    + 'LEFT JOIN changes work ON work.id=l.target_change_id WHERE t.id IN (c.task_id, ct.task_id, work.task_id)').all(sha);
  const status = failed ? 'changes_requested' : 'verified', realized = failed ? 'regressed' : 'verified_ci';
  let deferred;
  for (const task of tasks) {
    if (task.status === 'cancelled' || (!failed && task.status === 'accepted') || task.status === status && task.realized_state === realized) continue;
    try {
      const result = memory.writer.transitionTask({ kind: 'ci' }, { task_id: task.id, status, realized_state: realized,
        evidence_kind: 'ci_github', evidence_ref: (failed ?? current[0]).id });
      if (result?.available === false && (!deferred || !result.spooled)) deferred = result;
    } catch (error) {
      if (error.code !== 'memory.unverified_task') throw error;
    }
  }
  return deferred;
}

async function syncCi(memory, folder, { commit_sha, limit = 10 }, execute) {
  const sha = await verifyCommit(folder, commit_sha, execute).catch(() => null);
  if (!sha) return memoryStatus('commit_unavailable');
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  for (const key of Object.keys(env)) if (/^(?:GH_REPO|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)$/i.test(key)) delete env[key];
  const gh = async args => JSON.parse((await execute('gh', args, { cwd: folder, env, encoding: 'utf8', windowsHide: true, timeout: 10_000 })).stdout);
  let runs;
  try {
    const fields = 'databaseId,headSha,workflowName,name,status,conclusion,url,startedAt,updatedAt';
    runs = await gh(['run', 'list', '--commit', sha, '--limit', String(limit + 1), '--json', fields]);
  } catch (error) { return memoryStatus(error.code === 'ENOENT' ? 'gh_unavailable' : 'github_ci_unavailable'); }
  if (!Array.isArray(runs)) return memoryStatus('invalid_ci_results');
  const rows = [];
  let running = 0;
  for (const [index, run] of runs.entries()) {
    if (run?.headSha !== sha || !Number.isSafeInteger(run.databaseId) || run.databaseId <= 0) continue;
    const status = ciStatus(run);
    if (status === 'running') { running++; continue; }
    if (index >= limit) continue;
    const finished = Date.parse(run.updatedAt) || null;
    const detail = status === 'fail' ? await gh(['run', 'view', String(run.databaseId), '--json', 'headSha,jobs']).catch(() => null) : null;
    const jobs = detail?.headSha === sha && Array.isArray(detail.jobs)
      ? detail.jobs.filter(job => ciStatus(job) === 'fail' && typeof job.name === 'string').map(job => job.name) : [];
    rows.push({ id: `github:${sha}:${run.databaseId}:${status}:${finished ?? 0}`, source: 'ci_github', commit_sha: sha,
      command: typeof run.workflowName === 'string' && run.workflowName ? run.workflowName : 'GitHub Actions', status, ci_run_id: String(run.databaseId),
      ci_url: typeof run.url === 'string' && /^https:\/\//.test(run.url) ? run.url : null,
      started_at: Date.parse(run.startedAt) || null, finished_at: finished, summary: [run.conclusion, ...jobs].filter(Boolean).join('\n') });
  }
  const checksAdded = rows.length ? memory.writer.recordChecks(rows) : 0;
  if (checksAdded?.available === false) return checksAdded;
  const complete = rows.length === runs.length;
  const deferred = rows.length ? applyCiTaskStatus(memory, sha, rows, complete) : null;
  const advice = running ? 'Runs are in progress' : !complete ? 'CI results are incomplete' : null;
  return deferred ?? { available: true, checksAdded, running, ...(advice && { advice: advice + ': call watch_ci and end your turn.' }) };
}

// The desktop runs the watch; this process resolves the commit and makes one authenticated request.
function ciWatchTools({ cwd, env, ssh, conductor, gitExec, control }) {
  const hint = 'Call sync_ci once later; do not poll on a timer.';
  const request = (name, method, payload) => async (args = {}) => {
    if (!validInput(args, CI_WATCH_TOOLS.find(tool => tool.name === name).inputSchema)) throw new Error(`Invalid ${name} arguments`);
    if (ssh) return { ...memoryStatus('ssh_ci_watch_unsupported'), hint };
    if (!conductor()) throw new Error('Conductor mode is off: CI watch is unavailable.');
    const body = await payload(args);
    return body.available === false ? body : control(env.AGENTRIX_BOOTSTRAP, { cwd, leadControl: true }, method, body)
      .catch(error => ({ ...memoryStatus('ci_watch_control_unavailable'), code: error.category, hint }));
  };
  return {
    watch_ci: request('watch_ci', 'ci.watch', async args => {
      const sha = await verifyCommit(cwd, args.commit_sha, gitExec).catch(() => null);
      return sha ? { commitSha: sha, timeoutSeconds: args.timeout_seconds, limit: args.limit } : memoryStatus('commit_unavailable');
    }),
    cancel_ci_watch: request('cancel_ci_watch', 'ci.cancel', async args => ({ watchId: args.watch_id, commitSha: args.commit_sha })),
  };
}

function excludeDependencies(exclude) {
  let contents = '';
  try { contents = fs.readFileSync(exclude, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (contents.split(/\r?\n/).some(line => line === 'node_modules' || line === '/node_modules')) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, (contents && !contents.endsWith('\n') ? '\n' : '') + 'node_modules\n');
}

async function copyWorktreeDependencies(modules, destination) {
  if (await fsp.lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error; })) return;
  const source = await fsp.realpath(modules);
  const links = [];
  await fsp.cp(source, destination, {
    recursive: true,
    mode: fs.constants.COPYFILE_FICLONE,
    async filter(from, to) {
      if (!(await fsp.lstat(from)).isSymbolicLink()) return true;
      const target = await fsp.realpath(from).catch(error => {
        if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error;
      });
      if (target && contains(source, target)) {
        links.push([to, path.join(destination, path.relative(source, target)), (await fsp.stat(target)).isDirectory()]);
      }
      return false;
    },
  });
  // Relative links remain inside this copy. Windows directory links use a private junction.
  for (const [file, target, directory] of links) {
    if (process.platform === 'win32' && directory) await fsp.symlink(target, file, 'junction');
    else if (process.platform === 'win32') await fsp.copyFile(target, file, fs.constants.COPYFILE_FICLONE);
    else await fsp.symlink(path.relative(path.dirname(file), target) || '.', file);
  }
}

async function worktreeBaseFolder(git, root, folder) {
  if (!folder) return;
  const commonArgs = ['--git-common-dir'];
  const source = await git(['rev-parse', '--is-inside-work-tree', ...commonArgs], folder).catch(() => null);
  const [inside, sourceCommon] = source?.stdout.trim().split(/\r?\n/) ?? [];
  if (inside !== 'true' || !sourceCommon) return;
  const { stdout } = await git(['rev-parse', ...commonArgs], root);
  const [projectGit, sourceGit] = await Promise.all([path.resolve(root, stdout.trim()), path.resolve(folder, sourceCommon)].map(dir => fsp.realpath(dir)));
  if (path.relative(projectGit, sourceGit) === '') return folder;
}

async function resolveWorktreeCommit(git, from, folder) {
  const revision = from ?? 'HEAD';
  const invalid = () => new Error(from === undefined ? 'Git could not resolve HEAD to create the worktree.' : 'from must resolve to a Git commit in this project.');
  // One positional argv word, with no option or revision-set syntax.
  if (revision.startsWith('-') || revision.includes('\0')) throw invalid();
  await git(['check-ref-format', '--allow-onelevel', revision], folder).catch(() => { throw invalid(); });
  return git(['rev-parse', '--verify', `${revision}^{commit}`], folder).catch(() => { throw invalid(); });
}

async function createWorktree(cwd, suffix, folder, from, lastRoleCwd) {
  if (typeof suffix !== 'string' || !suffix.trim()) throw new Error('worktree must be a non-empty branch suffix.');
  const branch = `work/${suffix}`;
  const ref = `refs/heads/${branch}`;
  const git = (args, folder = cwd) => exec('git', args, { cwd: folder, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
  let root;
  try { root = (await git(['rev-parse', '--show-toplevel'])).stdout.trim(); }
  catch (error) {
    if (error.stderr?.includes('not a git repository')) throw new Error('The project is not a Git repository.');
    throw new Error('Could not determine the project Git root.');
  }
  const useLastRole = from === undefined && folder === undefined;
  const baseFolder = from === undefined || from === 'HEAD'
    ? await worktreeBaseFolder(git, root, useLastRole ? lastRoleCwd : folder) : undefined;
  const baseSource = { kind: baseFolder ? (useLastRole ? 'last-role' : 'cwd') : 'project', cwd: baseFolder ?? root, ref: from ?? 'HEAD' };
  const { stdout: commitOutput } = await resolveWorktreeCommit(git, from, baseSource.cwd);
  const commit = commitOutput.trim();
  const { stdout: shortCommit } = await git(['rev-parse', '--short', commit], root);
  const branchExists = () => git(['show-ref', '--verify', '--quiet', ref], root).then(() => true, error => {
    if (error.code === 1) return false;
    throw new Error('Could not check whether the worktree branch already exists.');
  });
  const duplicate = `Branch ${branch} already exists.`;
  if (await branchExists()) throw new Error(duplicate);

  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentrix-role-worktree-'));
  // Reserve the ref separately so a failed checkout can only roll back its own branch.
  try { await git(['branch', '--', branch, commit], root); }
  catch (error) {
    await fsp.rmdir(work).catch(() => {});
    const stderr = error.stderr ?? '';
    // Git can report the duplicate during its initial check or during the ref update.
    if (stderr.includes(`a branch named '${branch}' already exists`)
      || stderr.includes(`cannot lock ref '${ref}': reference already exists`)
      || (stderr.includes(`cannot lock ref '${ref}':`) && await branchExists())) {
      throw new Error(duplicate);
    }
    if (stderr.includes('is not a valid branch name')) throw new Error('The worktree suffix is not a valid Git branch name.');
    throw new Error('Git could not create the worktree branch.');
  }
  const modules = path.join(root, 'node_modules');
  const rollback = async () => {
    await git(['worktree', 'remove', '--force', work], root).catch(() => fsp.rmdir(work).catch(() => {}));
    await git(['branch', '-D', '--', branch], root);
  };
  try {
    await git(['worktree', 'add', '--quiet', work, branch], root).catch(cause => {
      throw new Error('Git could not check out the worktree branch.', { cause });
    });
    if ((await fsp.stat(modules).catch(error => { if (error.code !== 'ENOENT') throw error; }))?.isDirectory()) {
      const { stdout } = await git(['rev-parse', '--git-path', 'info/exclude'], work);
      excludeDependencies(path.resolve(work, stdout.trim()));
      await copyWorktreeDependencies(modules, path.join(work, 'node_modules'));
    }
  } catch (error) {
    await rollback().catch(() => {});
    throw error;
  }
  return { cwd: work, branch, base: shortCommit.trim(), baseSource, rollback };
}

async function readRoleAnswer(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const handle = await fsp.open(file, 'r').catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!handle) return null;
  try { return sameFile(stat, await handle.stat()) ? await handle.readFile('utf8') : null; }
  finally { await handle.close(); }
}

async function readHandback({ id, artifacts, out }, binding) {
  if (binding) await checkResultFolder(artifacts.folder, id, binding);
  const result = await readRoleResultFile(artifacts.folder, id);
  const answer = !result?.answer?.trim() ? await readRoleAnswer(out) : null;
  if (!result && answer === null) return null;
  await stampRoleArtifacts(artifacts, 'read');
  if (!result) return { answer };
  return { ...roleResultFields(result), ...(answer?.trim() && { answer, answerSource: 'answer-file' }) };
}

const handedBack = (status, result) => ({ ...status, ...result,
  ...(result?.needsApproval?.length && { outcome: roleOutcome({ ...status, ...result }) }) });

function elapsedSeconds(run) {
  const end = run.endedAt ?? run.observedEndAt;
  const measured = run.startedAt !== undefined && (!run.end || run.endedAt !== undefined);
  const elapsed = measured ? (end ?? Date.now()) - run.startedAt : (run.observedEndAt ?? Date.now()) - run.observedStartAt;
  return Math.max(0, Math.round(elapsed / 1000));
}

const ownerCalled = run => runId(run.ownerMessageId);

const ROUTING_SOURCES = new Set(['observed', 'configured', 'pending']);
const hasObservedModel = value => typeof value === 'string' && value.length > 0 && value !== 'unreported';
const routeTriple = value => value && typeof value === 'object'
  ? { model: value.model ?? null, effort: value.effort ?? null, fast: value.fast ?? null }
  : null;

function buildStartRouting(started, choice) {
  const requested = { model: choice.model ?? null, effort: choice.effort ?? null, fast: choice.fast ?? false };
  if (!started) return { model: null, effort: null, fast: null, source: 'pending', requested, effective: null, observed: null, verdict: null };
  const effective = routeTriple(started.effective), observed = hasObservedModel(started.model) ? routeTriple(started) : null;
  const source = ROUTING_SOURCES.has(started.modelSource) ? started.modelSource : (observed ? 'observed' : 'pending');
  const active = source === 'observed' ? observed : source === 'configured' ? effective : null;
  return { model: active?.model ?? null, effort: active?.effort ?? started.effort ?? null, fast: active?.fast ?? started.fast ?? null,
    source, requested, effective, observed, verdict: started.routing?.verdict ?? null };
}

function mergeRouting(current, incoming) {
  if (!incoming || !current?.source) return incoming ?? current;
  if (!hasObservedModel(incoming.model)) return current;
  const observed = routeTriple(incoming);
  return { ...current, ...observed, source: 'observed', observed, verdict: incoming.verdict ?? current.verdict ?? null };
}

// What a failed start's event says of its helper: how it exited and its log's last lines, already scrubbed by the helper.
const helperFacts = event => ({ ...(Number.isInteger(event?.exitCode) && { helperExitCode: event.exitCode }),
  ...(typeof event?.exitSignal === 'string' && { helperExitSignal: event.exitSignal }),
  ...(Array.isArray(event?.helperLogTail) && { helperLogTail: event.helperLogTail.filter(line => typeof line === 'string').slice(-20) }) });

// A start that returned at launch takes its routing and task, or its failure as its end.
async function settleLaunch(run, { events = [], timing, started, pending, error }, choice, registry) {
  const failure = !started && !pending
    && (events.find(isFailure) ?? { message: error ?? 'The role did not start.' });
  // A run stopped while it waited to start has its own end in its receipt, which the next read takes.
  if (run.end || !started && (!failure || endedUnstarted(events))) return;
  const status = started && timing.get(started.id);
  Object.assign(run, { activity: null, ...(failure ? { end: failure.type ? renderDispatchLine(failure) : failure.message, observedEndAt: Date.now(),
    detail: failure.message, reason: ['timeout', 'unconfirmed'].includes(failure.code) ? 'unconfirmed' : 'error',
    startFailed: true, ...helperFacts(failure) } : { routing: mergeRouting(buildStartRouting(started, choice), status?.routing),
    startedAt: timestamp(status?.startedAt), confirmedAt: timestamp(status?.confirmedAt), ...(started.taskId && { taskId: started.taskId }) }) });
  await registry?.save([run]);
}

const needsRoom = status => status?.waiting?.kind === 'resources';
const isFailure = event => /^dispatch\.(start-)?failed$/.test(event.type);
const endedUnstarted = events => !events.some(isFailure) && events.find(event => event.type === 'dispatch.ended');

function startError(events) {
  const failure = events.find(isFailure) ?? endedUnstarted(events);
  if (failure?.code?.startsWith('memory.')) return Object.assign(new Error(failure.message), { code: failure.code });
  return new Error(failure ? renderDispatchLine(failure) : 'The role did not start.');
}

function requireType(type, fields) {
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined && typeof value !== type) throw new Error(`${name} must be a ${type}.`);
  }
}

function validateStartArgs({ readOnly, worktree, from, small, autoAllowTests, allow, brief, title }) {
  if (worktree !== undefined && readOnly) throw new Error('A read-only role cannot create a worktree.');
  if (from !== undefined && (worktree === undefined || typeof from !== 'string' || !from.trim())) {
    throw new Error('from must be a non-empty branch or commit and requires worktree.');
  }
  requireType('boolean', { small, autoAllowTests });
  if (small) validateSmallScope(readOnly, allow);
  if (!readOnly && !allow.length) throw new Error('A role that changes files needs allow: the file globs it may change.');
  const bad = !readOnly && /[!?+@*]\([^)\n]*\)?|\?|\{[^}\n]*,[^}\n]*\}/.exec(allow.join('\n'));
  if (bad) throw new Error(`allow does not support ${bad[0]}: list the files or use * and **.`);
  if (typeof brief !== 'string' || !brief.trim()) throw new Error('A role needs a non-empty brief.');
  if (typeof title !== 'string' || !title.trim()) throw new Error('A role needs a non-empty title.');
}

const TASK_LIMIT = 262144;
const WRITE_BRIEF = ' Write the task in brief instead.';

// The owner's words are the task on their own, or go before a separate brief.
function ownerTask(turn, brief, sections) {
  if (!turn?.inputs.length || turn.state === 'unknown') {
    const reason = turn?.state === 'automatic' ? 'no owner message has been recorded in this conversation.' : 'the owner\'s message of this turn is not available here.';
    throw new Error('ownerMessage: ' + reason + WRITE_BRIEF);
  }
  // A code span, which briefLanguage skips: the role reports in its brief's or card's language, not this note's.
  const full = turn.inputs.map(input => input.text).filter(words => words.trim()).join('\n\n') || '`(Only images, attached.)`';
  const words = ownerSection(full, sections);
  const own = brief?.trim() ? brief : null;
  const length = own ? own.length + words.length : words.length;
  if (length > TASK_LIMIT) throw new Error(`ownerMessage: the task has ${length} characters, over the ${TASK_LIMIT} a role starts with.` + WRITE_BRIEF);
  return { brief: own ?? words, ownerWords: own ? words : null, fullMessage: words === full ? null : full, images: turn.inputs.flatMap(input => input.images) };
}

// Each part holds a heading and its introduction. Ancestors keep just that part, while a match keeps its whole subtree.
function ownerSection(words, sections) {
  const keys = sections?.map(key => key.trim().toLowerCase()).filter(Boolean);
  if (!keys?.length) return words;
  const parts = [{ lines: [], keep: true }], parents = [];
  let fence = null;
  for (const line of words.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})(.*)/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
    }
    const head = !fence && /^(#{1,3})\s+(.*)/.exec(line);
    if (head) {
      const level = head[1].length, title = head[2].toLowerCase();
      while (parents.at(-1)?.level >= level) parents.pop();
      const whole = parents.at(-1)?.whole || keys.some(key => title.includes(key));
      if (whole) for (const parent of parents) parent.keep = true;
      const part = { lines: [], level, whole, keep: whole };
      parents.push(part);
      parts.push(part);
    }
    parts.at(-1).lines.push(line);
  }
  return parts.some(part => part.whole) ? parts.flatMap(part => part.keep ? part.lines : []).join('\n') : words;
}

const readProjectFacts = cwd => require('./project-facts.cjs').projectFacts(cwd);

// A seat's CLI takes pictures from start_role when its own option check accepts --image.
function takesImages(worker, model) {
  try { worker.validate({ model, images: ['image'], allow: [], readOnly: false, fast: false }); return true; } catch { return false; }
}

// A role's brief, shared part and pictures, as dispatch options.
async function writeStartFiles(tempRoot, { brief, ownerWords, fullMessage, images }, preface) {
  const artifacts = await createRoleArtifacts(tempRoot), { folder } = artifacts;
  try {
    const briefFile = path.join(folder, 'brief.md'), shared = path.join(folder, 'shared.md'), out = path.join(folder, 'answer.md');
    if (fullMessage) {
      const file = path.join(folder, 'owner-message.md');
      fs.writeFileSync(file, fullMessage, { mode: 0o600 });
      const note = '`Only selected sections are shown. Look up rules, names and types mentioned but not defined here in the full message at ' + file + '`\n\n';
      if (ownerWords) ownerWords = note + ownerWords;
      else brief = note + brief;
    }
    const text = await preface.text(ownerWords);
    fs.writeFileSync(briefFile, brief, { mode: 0o600 });
    if (text) fs.writeFileSync(shared, text, { mode: 0o600 });
    const files = ['--brief', briefFile, ...(text ? ['--shared', shared] : []), '--out', out, ...writeOwnerImages(folder, images)];
    return { artifacts, out, files };
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

function writeOwnerImages(folder, images) {
  return images.flatMap((image, index) => {
    const [, type, data] = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(image) ?? [];
    if (!data) throw new Error('ownerMessage: an image of the owner\'s message is not a PNG, JPEG or WebP picture.');
    const file = path.join(folder, `owner-image-${index + 1}.${type}`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'), { mode: 0o600 });
    return ['--image', file];
  });
}

const named = (run, paths = '') => `${run.seat} "${run.title}" (run ${run.id || run.runId || 'starting'}${paths})`;

const liveRuns = work => { try { return projectTeam(work)?.live() ?? []; } catch { return []; } };

// Refuses a writer that overlaps one the lead started and returns a warning for any other. A run the owner called declares **.
async function checkWriterScope(work, allow, active, runs) {
  const board = await Promise.all(liveRuns(work).filter(run => !runs.has(run.id) && !run.readOnly).map(async run => {
    // The board lists automatic tests too. The receipt keeps the declared files.
    let argv;
    try { ({ argv } = await detachedRuns(work).readNow(run.id)); } catch {}
    return { ...run, allow: argv?.filter((_, i) => argv[i - 1] === '--allow') ?? run.allow };
  }));
  if (!active.length && !board.length) return;
  const lists = [active.filter(run => !ownerCalled(run)), [...active.filter(ownerCalled), ...board]];
  const [mine, theirs] = checkoutConflicts(work, allow, lists).map(list => list.map(run => named(run, ', paths: ' + run.paths.join(', '))).join(', '));
  if (mine) throw new Error(`allow overlaps a running role's files: ${mine}. Wait until it ends or split the files.`);
  return theirs && `A running role you did not start may change the same files: ${theirs}.`;
}

function teamSeat(liveSeats, seat, route) {
  if (liveSeats && Object.hasOwn(liveSeats, 'orchestrator') && !Object.keys(liveSeats).some(key => key !== 'orchestrator')) {
    throw new Error('Only the orchestrator is on this team right now (no other roles are enabled): '
      + 'complete the task directly yourself, do not call start_role, and suggest roles to the owner when needed; edit_team adds them.');
  }
  const seats = liveSeats ?? {}, id = launchSeat(seat, Object.keys(seats));
  if (!id || id === 'orchestrator') throw new Error(`Seat ${seat} is not an enabled role on this team.`);
  const choice = route ? routedSeat(seats[id], route) : seats[id];
  if (choice.unavailable) throw new Error(seatUnavailable(seat, choice));
  return choice;
}
// A lead that still sends the retired `effort` starts its role at the seat's depth.
const withoutEffort = ({ effort: _effort, ...role }) => role;

function runSuggestScope(args = {}, { cwd, env, ssh, openMemory }) {
  const defined = Object.fromEntries(Object.entries(args ?? {}).filter(([, value]) => value !== undefined));
  if (!validInput(defined, SUGGEST_SCOPE_TOOL.inputSchema) || !defined.title.trim() || defined.cwd !== undefined && !defined.cwd.trim()) {
    throw new Error('Invalid suggest_scope arguments');
  }
  const work = defined.cwd ?? cwd;
  let memory = null;
  if (!ssh && work) {
    try { memory = openMemory(work, { env, readOnly: true, waitForLock: false }); } catch {}
  }
  try {
    return suggestScope(work, { title: defined.title, brief: defined.brief, seat: defined.seat, files: defined.files }, {
      liveRuns: work ? liveRuns(work) : [], memoryReader: memory?.available ? memory.reader : undefined, directTestsFor,
    });
  } finally { memory?.close?.(); }
}

// A run with a route of its own names its model in every reply: the one it was seen on, until then the one asked for.
const ranOn = ({ route, routing }) => route && { model: routing?.observed?.model ?? route.model, effort: routing?.observed?.effort ?? route.effort };
const marks = run => ({ ...ranOn(run), ...(run.legacy && { legacy: true }), ...(ownerCalled(run) && { calledBy: 'owner' }), ...(run.needsDecision && { needsDecision: true }) });

function summarize(run) {
  const title = Array.from(run.title);
  return { id: run.id, seat: run.seat, title: title.length <= SUMMARY_TITLE_LIMIT ? run.title : title.slice(0, SUMMARY_TITLE_LIMIT - 1).join('') + '…',
    state: run.end ? 'ended' : 'running', seconds: elapsedSeconds(run),
    ...(run.end && { reason: run.reason, ...(run.stoppedBy && { stoppedBy: run.stoppedBy }) }),
    ...marks(run), refusedCount: run.refusedCount ?? run.refused?.length ?? 0 };
}

function createRoleTools({ env = process.env, cwd = process.cwd(), engine,
  now = Date.now, tempRoot = os.tmpdir(), cleanup = false, openMemory = openDispatchMemory, fingerprint = readCodeFingerprint, gitExec = exec,
  ssh = env.AGENTRIX_REMOTE_ROLE_TOOLS === '1', control = requestControl, projectFacts = readProjectFacts }) {
  const bootstrap = env.AGENTRIX_BOOTSTRAP;
  let runs = new Map();
  const localLead = !ssh && bootstrap && !env.AGENTRIX_RUN_ID && !(Number(env.AGENTRIX_DISPATCH_DEPTH) > 0)
    ? require(path.join(runtime, 'features/agents/lead-runs.cjs')) : null;
  let registry = localLead?.leadRunRegistry(bootstrap, tempRoot, runs, now);
  let channel = localLead?.roleConversation(bootstrap, cwd);
  function bindConversation() {
    const next = localLead?.roleConversation(bootstrap, cwd);
    if (channel && channel.sessionKey !== next?.sessionKey) throw new Error('This lead conversation has changed.');
    if (!next || next.id === channel?.id) return;
    if (channel) runs = new Map();
    channel = next;
    registry = localLead.leadRunRegistry(bootstrap, tempRoot, runs, now);
  }
  async function loadRuns() {
    bindConversation();
    await registry?.load();
  }
  function storedResult(id) {
    if (!channel) return null;
    const memory = openMemory(cwd, { env, readOnly: true, waitForLock: false });
    try {
      const result = memory.reader?.leadRoleResult({ id, leadId: channel.id });
      const trail = result?.state && memory.leadTrail?.(id);
      return result?.state === 'ended' ? { ...result, outcome: roleOutcome(result), ...trail } : result?.state === 'running' ? { ...result, ...trail } : null;
    } finally { memory.close?.(); }
  }
  // What a run of this conversation did while it has not handed back. A server's helper holds no records, and unreadable ones say nothing.
  function trailOf(run, result) {
    if (ssh || !cwd || result?.source === 'finish-role' || run.end && run.reason === 'exit') return {};
    let memory;
    try {
      memory = openMemory(cwd, { env, readOnly: true, waitForLock: false });
      return memory.leadTrail?.(run.id) ?? {};
    } catch { return {}; }
    finally { memory?.close?.(); }
  }
  const isEmptyAnswer = value => typeof value !== 'string' || !value.trim();
  function recordResultRead(id, { found, source, answer }) {
    if (ssh || !cwd || typeof id !== 'string' || !id.trim()) return;
    let memory;
    try {
      memory = openMemory(cwd, { env, readOnly: false, waitForLock: false, existing: true });
      if (memory?.reason === 'memory_db_missing') return;
      memory?.writer?.run_fact?.({
        type: 'role-result-read', id, callId: randomUUID(), found: Boolean(found), source, empty: isEmptyAnswer(answer), at: now(),
      });
    } catch { /* Recording a read observation must never break role_result. */ }
    finally { memory?.close?.(); }
  }
  let lastRoleCwd;
  let lastRoleStatus;
  let nextSweep = 0, sweeping = false;
  function sweep() {
    if (!cleanup || !ssh || sweeping || now() < nextSweep) return;
    nextSweep = now() + 60_000;
    sweeping = true;
    void sweepRoleArtifacts(tempRoot, { now: now(), onRemoved: (folder, days) => {
      for (const run of runs.values()) if (run.artifacts.folder === folder) run.cleanupDays = days;
    } }).finally(() => { sweeping = false; });
  }
  sweep();
  const call = async (args, options) => {
    const events = [];
    const timing = new Map();
    await engine(args, { ...options, env, onEvent: event => events.push(event), onTiming: status => {
      timing.set(status.id, status);
      options?.onTiming?.(status);
    } });
    return { events, timing };
  };
  const conductor = () => {
    if (!bootstrap || env.AGENTRIX_RUN_ID || Number(env.AGENTRIX_DISPATCH_DEPTH) > 0) return false;
    try { return readSessionMode(fs.readFileSync(bootstrap + '.mode.env', 'utf8')) === 'conductor'; }
    catch (error) {
      if (error.code !== 'ENOENT') return false;
      try { return fs.readFileSync(bootstrap + '.mode', 'utf8').trim() === 'conductor'; } catch { return false; }
    }
  };
  const allRuns = () => [...runs.values()], openRuns = () => allRuns().filter(run => !run.end);
  const own = id => {
    const run = runs.get(id);
    if (!run) throw new Error(`No role run ${id} in this conversation.`);
    return run;
  };
  const controlled = id => {
    const run = own(id);
    if (ownerCalled(run)) throw new Error(`Role run ${id} was called by the owner directly; only read it.`);
    return run;
  };
  // A lost run has its own wording in its end line; every other end says whether the role handed back.
  const ended = run => ({ reason: run.reason, ...(run.stoppedBy && { stoppedBy: run.stoppedBy }), ...(!run.lost && { outcome: roleOutcome(run) }),
    ...(run.reason === 'no-result' ? { failed: true, lastWords: run.detail ?? null } : run.detail && { detail: run.detail }) });
  // A run that ended without an answer because its start or its helper failed: how the helper exited and its log's last 20 lines,
  // from its failed start's event, else read from its folder's helper.log and scrubbed.
  const helperDiagnostics = run => {
    if (!run.end || !(run.reason === 'unconfirmed' || run.startFailed || run.reason === 'error')) return {};
    const tail = run.helperLogTail?.length ? run.helperLogTail
      : run.artifacts?.folder ? readHelperLogTail(path.join(run.artifacts.folder, 'helper.log'), { env }) : [];
    return { helperExitCode: run.helperExitCode ?? null, ...(run.helperExitSignal && { helperExitSignal: run.helperExitSignal }), helperLogTail: tail.slice(-20) };
  };
  const describe = run => {
    const end = run.endedAt ?? run.observedEndAt;
    return { id: run.id, seat: run.seat, title: run.title, state: run.end ? 'ended' : 'running', ...(run.taskId && { task_id: run.taskId }),
      seconds: elapsedSeconds(run),
      startSeconds: Math.max(0, ((run.confirmedAt ?? run.observedStartAt) - run.calledAt) / 1000),
      endedAt: end === undefined ? null : new Date(end).toISOString(),
      refused: run.refused ?? [],
      ...(run.routing && { routing: run.routing }),
      ...marks(run),
      ...(run.end ? { end: run.end, ...ended(run) } : { activity: run.activity ?? null }) };
  };

  // The lead's current turn: the owner's words a role starts with (ownerMessage), the turn a toOwner role answers, one per turn,
  // and the batch every other start of the turn joins unless it wakes alone (native-session/role-batches.cjs). Over SSH and in a
  // terminal lead no router writes the turn, so ownerMessage asks for a brief there and each role wakes the lead on its own.
  const ownerTurns = new Set();
  // Only the refresh and reservation are serial. The claim covers checkout and launch until the run is listed or fails.
  const claimingSeats = new Set();
  let reservation = Promise.resolve();
  function withSeatReservation(reserve) {
    const next = reservation.then(reserve);
    reservation = next.catch(() => {});
    return next;
  }
  const activeRuns = () => [...[...claimingSeats].filter(run => !runs.has(run.id)), ...openRuns()];
  async function claimSeat(claim, enabled) {
    if (localLead) await loadRuns();
    const baseSeat = canonicalSeat(claim.seat, enabled);
    const same = run => canonicalSeat(run.seat, enabled) === baseSeat;
    const open = openRuns();
    const writes = !claim.readOnly && claim.cwd, { taskId } = claim;
    await refresh(writes || taskId ? open : open.filter(same));
    const busy = taskId && activeRuns().find(run => run.taskId === taskId);
    if (busy) throw new Error(`This task has a role still running or stopping: ${named(busy)}. Wait until it ends.`);
    const others = writes && activeRuns().filter(run => !run.readOnly && run.cwd), slot = takePlace(claim, enabled);
    if (writes) claim.warning = await checkWriterScope(claim.cwd, claim.allow, others, runs);
    return slot;
  }
  // The lowest free place of the claim's seat, held until its run is listed or fails.
  function takePlace(claim, enabled) {
    const baseSeat = canonicalSeat(claim.seat, enabled);
    const occupied = new Map(activeRuns().filter(run => canonicalSeat(run.seat, enabled) === baseSeat).map(run => [replicaOfSeat(run.seat) ?? 1, run]));
    if (occupied.size >= MAX_SEAT_REPLICAS) {
      throw new Error(`Seat ${baseSeat} already has ${MAX_SEAT_REPLICAS} active runs (the concurrency limit): ${[...occupied.values()].map(run => named(run)).join(', ')}. `
        + 'Wait until one finishes or assign another idle seat.');
    }
    let replica = 1;
    while (occupied.has(replica)) replica++;
    claim.seat = formatSeatReplica(baseSeatId(claim.seat), replica);
    claimingSeats.add(claim);
    return { seat: claim.seat, ...(replica > 1 && { baseSeat, replica }) };
  }
  // Refuses a start whose dependencies have not handed back, before anything is written or launched. The admission in the helper checks
  // again, and alone when the records cannot be read here. An open run no record tells of yet (it just started, or SSH) counts as running.
  async function refuseUnmet(taskId, dependsOn = [], folder = cwd) {
    if (!taskId && !dependsOn.length) return;
    if (localLead) await loadRuns();
    const openRun = id => openRuns().find(run => run.id === id || run.taskId === id);
    await refresh([...new Set(dependsOn.map(openRun).filter(Boolean))]);
    let memory, blockers;
    try {
      memory = openMemory(folder, { env, readOnly: true, waitForLock: false });
      blockers = memory?.startBlockers?.(taskId, dependsOn);
    } catch { /* The admission decides. */ }
    finally { memory?.close?.(); }
    blockers ??= [...new Set(dependsOn)].filter(openRun).map(id => ({ id }));
    if (blockers.length) throw dependencyRefusal(blockers.map(row => row.title ? row : { ...row, title: openRun(row.id)?.title, running: true }));
  }
  function ownerStart({ toOwner, ownerMessage, wakeAlone, shared, brief, worker, model, ownerSections, letter }) {
    requireType('boolean', { ownerMessage, wakeAlone });
    requireType('string', { shared });
    if (ownerMessage) requireType('string', { brief });
    if (ownerSections !== undefined && !validInput(ownerSections, strings)) throw new Error('ownerSections must list headings.');
    const turn = localLead?.readLeadTurn(bootstrap) ?? null;
    // A role that answers the owner takes its task from the owner's turn; in a turn Agentrix started the lead says what to answer.
    if (toOwner === true && ownerMessage && turn?.state === 'automatic') throw new Error('toOwner: Agentrix, not the owner, started this turn.' + WRITE_BRIEF);
    const batch = turn && toOwner !== true && !wakeAlone ? { id: turn.id } : undefined;
    if (!ownerMessage) return { brief, ownerWords: null, images: [], turn, batch };
    const task = ownerTask(letter ?? turn, brief, ownerSections);
    if (task.images.length && !takesImages(worker, model)) {
      throw new Error('ownerMessage: the owner\'s message has images and this seat\'s CLI takes none from start_role.' + WRITE_BRIEF);
    }
    return { ...task, turn, batch };
  }
  // What a turn's roles read first: facts (once a turn), shared text, owner's words. A call's shared text becomes the turn's only
  // once its run is listed and launched (commit(true)); a later call without one waits for that, so a call refused before it lends no text.
  // start_roles takes one for all its roles.
  let round = null;
  function roundPreface(turn, shared) {
    const facts = () => { try { return String(projectFacts(cwd) ?? '').trim(); } catch { return ''; } };
    if (turn && round?.id !== turn.id) round = { id: turn.id, facts: facts(), shared: Promise.resolve('') };
    const current = turn ? round : null, own = shared?.trim(), prior = current?.shared ?? Promise.resolve(''), listed = Promise.withResolvers();
    if (current && own) current.shared = listed.promise.then(ok => ok ? own : prior);
    const facts0 = current ? current.facts : facts();
    const card = (text, words) => [[facts0, '# Project facts'], [text, '# Shared brief'], [words, '# The owner\'s message']]
      .flatMap(([part, heading]) => part ? [`${heading}\n\n${part}`] : []).join('\n\n');
    return { commit: listed.resolve, text: words => shared !== undefined ? Promise.resolve(card(own, words)) : prior.then(text => card(text, words)) };
  }
  function claimOwnerTurn(turn) {
    if (!turn) return () => {};
    if (ownerTurns.has(turn.id) || allRuns().some(run => run.ownerTurn === turn.id)) {
      throw new Error('toOwner: a role already answers the owner in this turn. Start this one without toOwner.');
    }
    ownerTurns.add(turn.id);
    return () => ownerTurns.delete(turn.id);
  }

  // The launcher gets the receipt timing even when a concurrent wait already claimed the one-time start line.
  async function launch(work, args, options) {
    const { events, timing } = await call(args, options);
    let started = events.find(event => event.type === 'dispatch.started');
    let pending = events.find(event => event.type === 'dispatch.detached');
    const [status] = timing.values();
    if (!started && !pending && status && !status.waiting) {
      const receipt = await detachedRuns(work, false, undefined, env).readNow(status.id);
      if (receipt?.roleArtifacts?.token === options.roleArtifacts.token) started = receipt.started;
      // Never discard a confirmed run if the receipt became unavailable before we could read its details.
      if (!receipt && timestamp(status.confirmedAt) !== undefined) pending = status;
    }
    return { events, timing, started, pending };
  }

  // A batch start returns once listed and spawned, so a turn's starts launch together.
  async function startedAtLaunch(launched, starting, launchRuns, launchRegistry, choice) {
    const id = launched && await Promise.race([launched.promise, starting.then(() => null, () => null)]);
    if (!id) return null;
    const run = launchRuns.get(id);
    run.routing ??= buildStartRouting(null, choice);
    void starting.catch(error => ({ error: String(error?.message || error) })).then(result => settleLaunch(run, result, choice, launchRegistry)).catch(() => {});
    return id;
  }

  async function refreshGroup(open, seconds, untilAny, signal) {
    const observedRegistry = registry;
    const [{ cwd: folder, receipts }] = open;
    const args = ['wait', ...open.map(run => run.id), '--cwd', folder, '--timeout', String(seconds)];
    const { events, timing } = await call(args, { untilAny, signal, ...(receipts && { store: detachedRuns(folder, false, receipts) }) });
    const changed = [];
    for (const run of open) {
      if (run.end) continue;
      const previous = registry && JSON.stringify(run);
      const status = timing.get(run.id);
      run.startedAt ??= timestamp(status?.startedAt);
      run.confirmedAt ??= timestamp(status?.confirmedAt);
      if (status?.waiting || run.waiting) run.waiting = needsRoom(status);
      if (status?.routing) run.routing = mergeRouting(run.routing, status.routing);
      if (validRefusals(status?.refused) && status.refused.length >= (run.refused?.length ?? 0)) run.refused = status.refused;
      const relevant = events.filter(event => event.id === run.id);
      const end = relevant.find(event => event.type === 'dispatch.ended');
      const failure = relevant.find(event => event.type === 'dispatch.start-failed');
      if (failure) Object.assign(run, { startFailed: true, ...helperFacts(failure) });
      if (end) {
        const legacy = end.result.source === 'legacy';
        Object.assign(run, { end: renderDispatchLine(end), endedAt: timestamp(status?.endedAt), observedEndAt: Date.now(),
          reason: end.reason, ...(end.stoppedBy && { stoppedBy: end.stoppedBy }), ...(end.detail && { detail: end.detail }), legacy, refusedCount: legacy ? null : end.refused.count,
          needsDecision: end.needsDecision === true || legacy && status?.needsDecision === true });
        sweep();
      }
      else if (relevant.some(event => event.type === 'dispatch.unknown-run')) {
        Object.assign(run, { end: `lost: unknown run ${run.id}`, observedEndAt: Date.now(), lost: true, reason: 'lost' });
      }
      else {
        const activity = relevant.find(event => event.type === 'dispatch.running');
        if (activity) run.activity = renderDispatchLine(activity);
      }
      if (registry && previous !== JSON.stringify(run)) changed.push(run);
    }
    if (changed.length) await observedRegistry?.save(changed);
    return open.some(run => run.end);
  }

  // Over SSH, read an unheld run from the server receipt after verifying its directory binding.
  async function serverRecord(id) {
    const work = lastRoleCwd ?? cwd, missing = () => new Error(`No role run ${id} on this server.`);
    const receipt = runId(id) && await detachedRuns(work).readNow(id);
    if (!receipt || typeof receipt.cwd !== 'string' || !path.isAbsolute(receipt.cwd)
      || !contains(fs.realpathSync(cwd), fs.realpathSync(receipt.cwd))) throw missing();
    const { events, timing } = await call(['wait', id, '--cwd', work, '--timeout', '0']);
    const own = events.filter(e => e.id === id), by = type => own.find(e => e.type === type);
    const failure = by('dispatch.start-failed'), end = by('dispatch.ended');
    if (!failure && !end && !by('dispatch.running')) throw missing();
    const refused = timing.get(id)?.refused;
    const status = { id, state: end ? 'ended' : 'running', answer: null, refused: validRefusals(refused) ? refused : [],
      ...(failure && { startFailed: renderDispatchLine(failure), helperExitCode: end?.exitCode ?? null, helperLogTail: [], ...helperFacts(failure) }),
      ...(end && { end: renderDispatchLine(end), ...ended(end), ...(end.needsDecision && { needsDecision: true }) }) };
    const { roleArtifacts: artifacts, out } = receipt, { folder, token } = artifacts ?? {};
    if (!end || !artifacts) return status;
    if (typeof folder !== 'string' || path.relative(await fsp.realpath(tempRoot), path.dirname(folder))
      || out !== path.join(folder, 'answer.md') || end.result?.out !== out) throw new Error('Invalid role result path');
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })) return status;
    return handedBack(status, await readHandback({ id, artifacts, out }, { token, project: cwd, cwd: receipt.cwd }));
  }

  async function refresh(selected, seconds = 0, untilAny = false, cancellation) {
    const groups = new Map();
    for (const run of selected) {
      if (run.end) continue;
      // A role's folder can be removed while it runs, so its receipt is read where the start filed it.
      const folder = run.receipts?.directory ?? run.cwd;
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder).push(run);
    }
    const controller = untilAny && groups.size > 1 ? new AbortController() : undefined;
    const signal = cancellation && controller ? AbortSignal.any([cancellation, controller.signal]) : cancellation ?? controller?.signal;
    try {
      await Promise.all([...groups.values()].map(async open => {
        if (await refreshGroup(open, seconds, untilAny, signal)) controller?.abort();
      }));
    } finally { controller?.abort(); }
  }

  // start_role, or a role of start_roles (`group`: the call's preface and launch wait). `signal` ends only the launch wait.
  async function startRole({ seat, title, brief, readOnly = false, allow = [], autoAllowTests = true, cwd: folder, worktree, from, small = false, toOwner = false,
    ownerMessage = toOwner === true && brief === undefined, wakeAlone = false, shared, task_id: taskId, parent_task_id: parentTaskId, depends_on: dependsOn,
    ownerSections, [Symbol.for('letter')]: letter, [ROUTE]: route } = {}, group = null, signal) {
    bindConversation();
    const launchRuns = runs, launchRegistry = registry, calledAt = Date.now();
    if (!conductor()) throw new Error('Conductor mode is off: the team roles are unavailable.');
    const liveSeats = liveSeatMap(bootstrap), enabled = Object.keys(liveSeats ?? {});
    const choice = teamSeat(liveSeats, seat, route), agent = agentOfModel(choice.model), worker = workerOf(agent);
    const permissionNotice = readOnlyNotice(choice.access);
    if (permissionNotice) [readOnly, allow] = [true, []];
    const owner = ownerStart({ toOwner, ownerMessage, wakeAlone, shared, brief, worker, model: choice.model, ownerSections, letter }), { batch } = owner;
    validateStartArgs({ readOnly, worktree, from, small, autoAllowTests, allow, brief: owner.brief, title });
    const taskFlags = taskArguments(taskId, parentTaskId, dependsOn), staggerMs = group?.stagger(agent);
    const preface = group?.preface ?? roundPreface(owner.turn, shared);
    const claim = group?.place?.claim ?? { seat, title, readOnly, allow, taskId, cwd: worktree === undefined ? folder || cwd : null };
    let release = () => {}, checkout, trackedId;
    try {
      const slot = group?.place?.slot ?? await withSeatReservation(async () => {
        await refuseUnmet(taskId, dependsOn, folder || cwd);
        return claimSeat(claim, enabled);
      });
      const { warning } = claim, extra = { ...(warning && { warning }), ...(permissionNotice && { readOnly, permissionNotice }),
        ...(choice.lowered?.fast && { lowered: loweredText(choice.lowered.fast) }) };
      if (toOwner === true) release = claimOwnerTurn(owner.turn);
      if (worktree !== undefined) checkout = await createWorktree(cwd, worktree, folder, from, lastRoleCwd);
      const work = checkout?.cwd ?? (folder || cwd);
      const binding = { agent, allow, readOnly, cwd: work, origin: 'lead', ...letter?.link, ...(route && { route }), ...(taskId && { taskId }),
        ...(toOwner === true && { toOwner, ownerTurn: owner.turn?.id }),
        ...(owner.turn && { ownerRound: owner.turn.ownerRound, leadTurn: owner.turn.id, fresh: choice.fresh }) };
      const { artifacts, out, files } = await writeStartFiles(tempRoot, owner, preface);
      const role = readOnly ? (choice.fresh ?? REVIEWING.test(seat)) ? 'review' : 'investigate' : 'exec';
      const bind = id => runId(id) && bindRoleArtifacts(artifacts, { runId: id, project: cwd, cwd: work });
      const register = (id, extra) => {
        trackedId = claim.id = id;
        const run = Object.assign(launchRuns.get(id) || { id, ...slot, title, out, artifacts, ...binding, ...(batch && { batch }),
          calledAt, observedStartAt: Date.now() }, extra);
        launchRuns.set(id, run);
        return run;
      };
      const launched = batch && !checkout ? Promise.withResolvers() : null;
      const starting = launch(work, [agent, '--detach', '--seat', slot.seat, '--role', role, '--title', title,
        ...(small ? ['--small'] : []), ...(toOwner === true ? ['--to-owner'] : []), ...(autoAllowTests === false ? ['--no-auto-tests'] : []), ...taskFlags,
        ...worker.roleArgs(readOnly), ...(staggerMs ? ['--stagger-ms', String(staggerMs)] : []),
        '--cwd', work, ...files, ...allow.flatMap(glob => ['--allow', glob])], {
        roleArtifacts: artifacts, signal, route,
        beforeLaunch: async (id, _, store) => {
          await bind(id);
          const run = register(id, store && { receipts: { directory: path.dirname(store.directory), board: store.board, cwd: fs.realpathSync.native(work) } });
          await launchRegistry?.save([run]);
          // Listed first, then the team once more: main takes a role off and then reads the list (routing/team-edit.cjs giveWay).
          if (!Object.hasOwn(liveSeatMap(bootstrap) ?? {}, launchSeat(seat, enabled))) throw new Error(`Seat ${seat} is no longer an enabled role on this team.`);
        },
        ...(launched && { onLaunched: launched.resolve }),
        onTiming: status => {
          const run = status.waiting && register(status.id, { activity: renderDispatchLine(status.waiting), waiting: needsRoom(status) });
          if (run) void launchRegistry?.save([run]);
        },
      });
      const launchedId = await startedAtLaunch(launched, starting, launchRuns, launchRegistry, choice);
      // The shared text is the turn's once the run is listed and launched: a call rolled back after that lends it to none.
      if (launchedId) {
        preface.commit(true);
        lastRoleCwd = work;
        return { id: launchedId, ...slot, title, state: 'starting', ...(taskId && { task_id: taskId }), ...extra };
      }
      const { events, timing, started, pending } = await starting;
      if (!started && !pending) throw startError(events);
      const id = (started ?? pending).id, status = timing.get(id);
      await bind(id);
      const routing = buildStartRouting(started, choice);
      const waiting = !started && status?.waiting ? renderDispatchLine(status.waiting) : null;
      const run = register(id, { routing: mergeRouting(routing, status?.routing), ...(started?.taskId && { taskId: started.taskId }),
        startedAt: timestamp(status?.startedAt), confirmedAt: timestamp(status?.confirmedAt), activity: waiting });
      await launchRegistry?.save([run]);
      preface.commit(true);
      lastRoleCwd = work;
      return { id, ...slot, title, ...(started ? { started: renderDispatchStart(started) } : { state: 'starting', ...(waiting && { waiting }) }), routing, ...extra,
        ...(started?.taskId && { task_id: started.taskId }),
        ...(started?.autoAllowedTests?.length && { autoAllowedTests: started.autoAllowedTests }),
        ...(started?.autoTestsSkipped && { autoTestsSkipped: started.autoTestsSkipped }),
        ...(checkout && { cwd: work, branch: checkout.branch, base: checkout.base, baseSource: checkout.baseSource }) };
    } catch (error) {
      release();
      if (!group) preface.commit(false);
      if (trackedId) {
        launchRuns.delete(trackedId);
        await launchRegistry?.save([], trackedId);
      }
      await checkout?.rollback().catch(() => {});
      throw error;
    } finally { claimingSeats.delete(claim); }
  }

  // A discussion starts whole or not at all: a route that cannot run, or a seat without a place for each of its runs, refuses all of them first.
  // Its places are taken in the same turn of the queue every start waits in, so no other start comes between.
  const takePlaces = roles => withSeatReservation(async () => {
    if (localLead) await loadRuns();
    await refresh(openRuns());
    const live = liveSeatMap(bootstrap), enabled = Object.keys(live ?? {}), seatOf = ({ seat }) => canonicalSeat(seat, enabled);
    for (const role of roles) teamSeat(live, role.seat, role[ROUTE]);
    for (const [seat, asked] of Map.groupBy(roles, seatOf)) {
      const free = MAX_SEAT_REPLICAS - activeRuns().filter(run => seatOf(run) === seat).length;
      if (asked.length > free) throw new Error(`Seat ${seat} has room for ${free} of these ${asked.length} runs. Nothing was started: ask fewer, or name more members.`);
    }
    return roles.map(({ seat, title }) => { const claim = { seat, title, readOnly: true }; return { claim, slot: takePlace(claim, enabled) }; });
  });

  // The reply to the first start of an owner's task asks once for parts held back, while a writer's place is free. In the owner's own
  // turn the task is that turn's round. Elsewhere (a wake, a terminal, SSH) only the conversation's first start is surely one.
  function withRestQuestion(reply, started) {
    const run = runs.get(started[0]?.id), ownTurn = run?.leadTurn && run.ownerRound === run.leadTurn;
    const first = allRuns().find(other => !ownerCalled(other) && (!ownTurn || other.ownerRound === run.ownerRound));
    const opens = ({ id, args }) => {
      const { readOnly, taskId } = runs.get(id) ?? { readOnly: true };
      return !readOnly && !args.small && args.toOwner !== true && !args.depends_on?.length
        && !(taskId && allRuns().some(other => other.id !== id && other.taskId === taskId));
    };
    if (!started.some(({ id }) => id === first?.id) || !started.some(opens) || openRuns().some(open => open.waiting)) return reply;
    const seats = liveSeatMap(bootstrap) ?? {}, enabled = Object.keys(seats), busy = activeRuns().map(open => canonicalSeat(open.seat, enabled));
    const free = enabled.some(id => id !== 'orchestrator' && !seats[id].unavailable && !readOnlyNotice(seats[id].access)
      && busy.filter(seat => seat === id).length < MAX_SEAT_REPLICAS);
    return free ? { ...reply, question: REST_QUESTION } : reply;
  }

  const tools = {
    async suggest_scope(args = {}) {
      return runSuggestScope(args, { cwd, env, ssh, openMemory });
    },
    async start_role(args = {}, signal) {
      const reply = await startRole(args, null, signal);
      return withRestQuestion(reply, [{ id: reply.id, args }]);
    },
    // Every role after the first of its CLI waits the same 1200 ms, about the time that one takes to write the prompt cache
    // they read; adding the wait per role made the second and third start before it and the later ones wait for nothing.
    async start_roles({ roles, shared, ownerMessage = false } = {}, signal) {
      const { items } = START_ROLES.properties.roles;
      if (!Array.isArray(roles) || !roles.length || roles.length > 20) throw new Error('roles must list 1 to 20 roles.');
      requireType('string', { shared });
      bindConversation();
      const places = roles.some(role => role?.[ROUTE]) ? await takePlaces(roles) : [];
      const preface = roundPreface(localLead?.readLeadTurn(bootstrap) ?? null, shared);
      const seen = new Set(), stagger = agent => seen.has(agent) ? 1200 : (seen.add(agent), 0);
      const results = await Promise.allSettled(roles.map((role, index) => validInput(withoutEffort(role ?? {}), items)
        ? startRole({ ...role, toOwner: false, shared, ownerMessage }, { preface, stagger, place: places[index] }, signal) : Promise.reject(new Error('Invalid role fields.'))));
      // A start refused before it began has not given its place back.
      for (const { claim } of places) claimingSeats.delete(claim);
      preface.commit(results.some(result => result.status === 'fulfilled'));
      const started = [], failed = [];
      results.forEach((result, index) => result.status === 'fulfilled' ? started.push(result.value)
        : failed.push({ index, seat: roles[index]?.seat, title: roles[index]?.title, error: String(result.reason?.message || result.reason) }));
      return withRestQuestion({ started, failed }, results.flatMap(({ value }, index) => value ? [{ id: value.id, args: roles[index] }] : []));
    },
    async roles_status() {
      if (localLead) await loadRuns();
      await refresh(allRuns());
      const cutoff = Date.now() - RECENT_END_MS;
      const running = openRuns();
      const recent = allRuns().reverse().filter(run => run.end && run.observedEndAt >= cutoff)
        .sort((a, b) => (b.endedAt ?? b.observedEndAt) - (a.endedAt ?? a.observedEndAt) || b.observedEndAt - a.observedEndAt);
      const status = { roles: [...running.map(describe), ...recent.slice(0, RECENT_END_LIMIT).map(summarize)],
        earlierEnded: runs.size - running.length - recent.length, omittedRecentEnded: Math.max(0, recent.length - RECENT_END_LIMIT) };
      if (!ssh) {
        const snapshot = JSON.stringify([status.roles.map(({ seconds, activity, ...role }) => role),
          status.earlierEnded, status.omittedRecentEnded]);
        if (snapshot === lastRoleStatus) status.advice = END_TURN_ADVICE;
        lastRoleStatus = snapshot;
      }
      return status;
    },
    async wait_roles({ ids, seconds = ssh ? 240 : 0 } = {}, signal) {
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 540) throw new Error('seconds must be an integer between 0 and 540.');
      if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) throw new Error('ids must be an array of run ids.');
      if (localLead) await loadRuns();
      const selected = ids === undefined ? openRuns() : [...new Set(ids)].map(own);
      const before = selected.map(run => run.end);
      const timeout = ssh ? seconds : Math.min(seconds, LOCAL_WAIT_LIMIT);
      await refresh(selected, selected.some(run => run.end) ? 0 : timeout, true, signal);
      const roles = selected.map((run, index) => run.end !== before[index] ? describe(run) : summarize(run));
      const unchanged = roles.length && roles.every(role => role.state === 'running' && !('startSeconds' in role));
      if (!ssh && (seconds > LOCAL_WAIT_LIMIT || unchanged)) roles.advice = END_TURN_ADVICE;
      return roles;
    },
    async role_result({ id }) {
      if (localLead) await loadRuns();
      const resultRegistry = registry;
      if (!runs.has(id)) {
        if (ssh) return await serverRecord(id);
        const stored = storedResult(id);
        if (stored) {
          const hasResult = stored.state === 'ended' || !isEmptyAnswer(stored.answer);
          recordResultRead(id, { found: hasResult, source: hasResult ? 'memory' : 'running', answer: stored.answer });
          return stored;
        }
        recordResultRead(id, { found: false, source: 'not-found' });
      }
      const run = own(id);
      await refresh([run], 1);
      const status = describe(run);
      const settled = run.end && !run.lost && (!resultRegistry || await resultRegistry.validate(run));
      const result = settled && await readHandback(run);
      if (result) {
        run.answerRead = true;
        await resultRegistry?.save([run]);
        const source = result.answerSource ?? result.source ?? 'answer-file';
        recordResultRead(id, { found: true, source, answer: result.answer });
        return { ...handedBack(status, result), ...trailOf(run, result) };
      }
      if (run.end) {
        const stored = storedResult(id);
        if (stored?.state === 'ended') {
          recordResultRead(id, { found: true, source: 'memory', answer: stored.answer });
          // The run's own end keeps why it failed to start when project memory has no reason.
          return { ...stored, ...ranOn(run), ...(!stored.detail && run.detail && { detail: run.detail }), ...helperDiagnostics(run) };
        }
        const elapsed = now() - (run.endedAt ?? run.observedEndAt);
        const missing = !fs.existsSync(run.artifacts.folder);
        const days = run.cleanupDays !== undefined ? run.cleanupDays : elapsed >= ORPHAN_RETENTION ? 30 : elapsed >= RETENTION ? 7 : null;
        if (run.cleanupDays !== undefined || missing && (days || run.answerRead)) {
          const notice = days ? `Answer removed by cleanup after ${days} days.` : 'Answer removed by cleanup to make room for newer role folders.';
          recordResultRead(id, { found: false, source: 'cleanup-removed' });
          return { ...status, answer: notice, answerRemoved: true };
        }
      }
      recordResultRead(id, { found: false, source: run.lost ? 'lost' : run.end ? 'missing' : 'running' });
      return { ...status, answer: null, ...trailOf(run), ...helperDiagnostics(run) };
    },
    async stop_role({ id }) {
      if (localLead) await loadRuns();
      const run = controlled(id);
      if (run.end) return describe(run);
      // A removed or emptied folder leads to no team; the lead's does when its team holds the run.
      const { team, git } = coordinationTeam(run.cwd, { env }), lead = !team && !git && coordinationTeam(cwd, { env }).team;
      const folder = lead && fs.existsSync(path.join(lead.directory, 'detached', id + '.json')) ? cwd : run.cwd;
      const { events } = await call(['stop', id, '--reason', 'lead', '--cwd', folder]);
      const stop = events.at(-1);
      await refresh([run], stop?.code === 'stop_closed' ? 1 : 0);
      if (stop?.type === 'dispatch.ended' && run.end) return describe(run);
      return { ...describe(run), stop: stop ? renderDispatchLine(stop, { compactFailure: true }) : null };
    },
  };
  const gitTools = { record_commit: (memory, folder, input) => recordCommit(memory, folder, input, gitExec),
    sync_ci: (memory, folder, input) => syncCi(memory, folder, input, gitExec) };
  Object.assign(tools, checkedMemoryTools([...LEAD_MEMORY, SETTLE], { cwd, env, ssh, openMemory, fingerprint, conductor, gitTools,
    conversation: () => { bindConversation(); return channel; } }),
    ciWatchTools({ cwd, env, ssh, conductor, gitExec, control }));
  if (!ssh) tools.waive_check = async args => {
    if (!validInput(args, WAIVE.inputSchema) || !args.reason.trim() || !args.runIds.every(runId)) throw new Error('Invalid waive_check arguments');
    if (!conductor()) throw new Error('Conductor mode is off: waive_check is unavailable.');
    await loadRuns();
    // A read run can age out of the manifest. The desktop verifies every id against this conversation's risk records.
    for (const id of args.runIds) if (runs.has(id) || !channel) controlled(id);
    return control(bootstrap, { cwd, leadControl: true }, 'risk.waive', args)
      .catch(error => ({ ...memoryStatus('risk_check_control_unavailable'), code: error.category }));
  };
  if (!ssh && EDIT) tools.edit_team = args => EDIT.run(args, conductor, control, bootstrap, cwd);
  const position = localLead?.readLeadPosition(bootstrap);
  // Only a local lead that talks with the owner discusses, so its module is loaded for no other.
  const discussTool = localLead && position !== 'manager' && fs.existsSync(discussFile) && require(discussFile).discussTool;
  let listed = TOOLS;
  if (discussTool) {
    const { start_roles: start } = tools;
    const discuss = discussTool({ definition, validInput, startRoles: start,
      ask: async (method, payload) => control(bootstrap, { cwd, leadControl: true }, method, payload) });
    listed = [...TOOLS, { ...discuss.tool, _meta: { 'anthropic/alwaysLoad': false } }];
    tools[discuss.tool.name] = async (args = {}, signal) => {
      if (!conductor()) throw new Error('Conductor mode is off: the team roles are unavailable.');
      return discuss.run(args, signal);
    };
  }
  // All leads list them; they refuse in native mode: a CLI reads it only at its start.
  const roles = { tools, list: () => ssh ? TOOLS.filter(tool => ![WAIVE.name, SETTLE.name].includes(tool.name)) : listed };
  return position ? require(path.join(runtime, 'features/team/letter-tools.cjs')).positionTools(roles,
    { position, bootstrap, cwd, conductor, control, definition, validInput }) : roles;
}

function dependencyRefusal(blockers) {
  const [{ title, cycle }] = blockers;
  const words = blockers.map(({ id, title, status, running, cycle }) => !title
    ? `${id} is no task or run of this project. Pass the id start_role returned or its task_id.`
    : `"${title}" (${id}) ` + (cycle ? 'itself depends on this task. Leave it out of depends_on.'
      : running ? 'is still running. Start this role when that one hands back.'
        : `has not handed back (${status}). Start that work first, and this role when it hands back.`));
  return Object.assign(new Error('Not started: ' + words.join(' ')),
    { code: 'memory.' + (!title ? 'unknown_record' : cycle ? 'task_dependency_cycle' : 'unmet_dependency') });
}

function taskArguments(taskId, parentTaskId, dependsOn) {
  if ([taskId, parentTaskId].some(id => id !== undefined && !runId(id))) throw new Error('Expected a task UUID');
  if (taskId && parentTaskId) throw new Error('parent_task_id is only used when creating a task');
  if (dependsOn !== undefined && (!Array.isArray(dependsOn) || dependsOn.length > 100 || !dependsOn.every(runId))) throw new Error('Expected dependency task or run UUIDs');
  return [...(taskId ? ['--task-id', taskId] : []), ...(parentTaskId ? ['--parent-task-id', parentTaskId] : []),
    ...(dependsOn?.length ? ['--depends-on', [...new Set(dependsOn)].join(',')] : [])];
}

// An end line that says no more than its row. Any other part (a refusal, warning, check, deletion or scope finding) keeps it.
const PLAIN_END = new RegExp('^\\[dispatch\\] ended \\S+ [^·]+ · [^·]+ · exit 0 reason exit(?: · scope ok)? · out (?:(?! · ).)+'
  + '(?: · routing ok)?(?: · needs decision)?(?: · changed \\d+, added \\d+(?: \\([^)]*\\))?, deleted 0)?$');
const RUN_REPLIES = new Set(['start_role', 'start_roles', 'discuss', 'roles_status', 'wait_roles', 'role_result']);

// A reply leaves out what tells the lead nothing; the stored result stays whole.
function briefRun(run) {
  if (!run.id) return run;
  const { calls, at, ...row } = run;
  for (const key of ['refused', 'needsDecision', 'needsApproval', 'risks', 'deadEnds']) if (row[key]?.length === 0) delete row[key];
  if (row.source === 'finish-role') delete row.source;
  if (PLAIN_END.test(row.end)) delete row.end;
  if (!row.routing) return row;
  // model, effort and fast are what was seen (or, by source, configured); requested is what was asked for.
  const { observed, effective, ...routing } = row.routing, { source, verdict, requested } = routing;
  if (source === 'observed' && verdict === 'ok') delete row.routing;
  else row.routing = { ...routing, ...(source === 'observed' && effective && JSON.stringify(effective) !== JSON.stringify(requested) && { effective }) };
  return row;
}

function toolResultText(name, result, args) {
  if (Object.hasOwn(readOps, name) || name === 'my_task' || name === 'check_result') return memoryResultText(name, result, args.offset);
  if (!RUN_REPLIES.has(name)) return JSON.stringify(result);
  if (Array.isArray(result)) return JSON.stringify(result.map(briefRun));
  const rows = ['roles', 'started'].filter(key => Array.isArray(result[key])).map(key => [key, result[key].map(briefRun)]);
  return JSON.stringify({ ...briefRun(result), ...Object.fromEntries(rows) });
}

function memoryResultText(name, result, offset = 0) {
  const limit = (name === 'memory_get' ? 64 * 1024 : 12 * 1024) - 256;
  const fits = value => Buffer.byteLength(JSON.stringify(value)) <= limit;
  const text = JSON.stringify(result);
  if (fits(text)) return text;
  const list = { memory_search: 'items', task_board: 'tasks', file_history: 'entries' }[name];
  if (list && Array.isArray(result?.[list])) {
    const history = name === 'file_history';
    const items = result[list].slice(0, -1);
    const shortened = { ...result, [list]: items, has_more: true };
    while (items.length || !history) {
      if (history) shortened.next_offset = offset + items.length;
      const candidate = JSON.stringify(shortened);
      if (fits(candidate)) return candidate;
      if (!items.pop()) break;
    }
  }
  if (name === 'my_task' && result?.task_id) {
    const { task_id, status, realized_state, parent_task_id, latest_commit, run } = result;
    return JSON.stringify({ task_id, status, realized_state, parent_task_id, latest_commit, run, has_more: true });
  }
  if (name === 'check_result' && result?.found) {
    const { id, status, run_id, reusable } = result.check;
    return JSON.stringify({ found: true, code_fingerprint: result.code_fingerprint, check: { id, status, run_id, reusable }, has_more: true });
  }
  return JSON.stringify({ available: false, reason: 'memory_result_too_large' });
}

function boundedEntry(entry, offset) {
  const fits = value => Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= 64 * 1024 - 256;
  if (fits(entry)) return entry;
  const data = entry.encoding === 'json' ? entry.data : JSON.stringify(entry.data);
  const buffer = Buffer.from(data);
  const rawLength = entry.next_byte_offset ?? offset + buffer.length;
  function page(end) {
    while ((buffer[end] & 0xc0) === 0x80) end--;
    return { ...entry, encoding: 'json', data: buffer.toString('utf8', 0, end), next_byte_offset: offset + end < rawLength ? offset + end : null };
  }
  let low = 0, high = buffer.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(page(middle))) low = middle;
    else high = middle - 1;
  }
  return low ? page(low) : memoryStatus('memory_result_too_large');
}

// MCP over stdio: one JSON-RPC message per line.
async function serve({ roles, name = 'agentrix', input = process.stdin, output = process.stdout }) {
  const reply = (id, result) => {
    try { output.write(JSON.stringify({ jsonrpc: '2.0', id, ...result }) + '\n'); } catch {}
  };
  const controller = new AbortController();
  const pending = new Set();
  const callTool = async (id, params) => {
    try {
      const args = params.arguments || {};
      const result = await roles.tools[params.name](args, controller.signal);
      const content = [{ type: 'text', text: toolResultText(params.name, result, args) }];
      if (params.name === 'wait_roles' && result.advice) content.push({ type: 'text', text: JSON.stringify({ advice: result.advice }) });
      reply(id, { result: { content } });
    }
    catch (error) { reply(id, { result: { content: [{ type: 'text', text: String(error?.message || error) }], isError: true } }); }
  };
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const { id, method, params } = message;
      if (id === undefined) continue;
      if (method === 'initialize') {
        reply(id, { result: { protocolVersion: params?.protocolVersion || PROTOCOL, capabilities: { tools: {} },
          serverInfo: { name, version: '1.0.0' } } });
      } else if (method === 'ping') reply(id, { result: {} });
      else if (method === 'tools/list') reply(id, { result: { tools: roles.list() } });
      else if (method === 'tools/call') {
        if (!Object.hasOwn(roles.tools, params?.name)) { reply(id, { error: { code: -32602, message: `Unknown tool ${params?.name}` } }); continue; }
        const request = callTool(id, params).finally(() => pending.delete(request));
        pending.add(request);
      } else reply(id, { error: { code: -32601, message: `Unknown method ${method}` } });
    }
  } finally {
    controller.abort();
    await Promise.all(pending);
  }
}

module.exports = { createRoleTools, createRoleMemoryTools, serve, TOOLS, createRoomRoleTools, createRoomRoleHandler, openRoomRoleServer, callRoomRole };
