// A project with team memory for the tests: a Git repository, its memory, a lead, and roles as dispatch records them.
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoleMemoryTools, createRoleTools } = require('../../integration/role-tools.cjs');
const { openDispatchMemory } = require('../../integration/dispatch.cjs');

const EVIDENCE = ['tasks', 'task_deps', 'runs', 'task_events', 'changes', 'change_files', 'change_tasks', 'change_links', 'checks', 'check_files',
  'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions', 'timeline', 'timeline_aliases', 'rules'];
const TEAM = ['team_entries', 'team_entry_anchors', 'team_entry_events'];
const dump = (db, tables) => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }))]));
// The proof the main process makes for one owner action on an entry.
const owner = (nonce, action = 'confirm') => ({ kind: 'owner', evidence: `ipc:memory:entry-${action}:${nonce}` });
const entryRow = (db, id) => db.prepare('SELECT * FROM team_entries WHERE id=?').get(id);
const stateOf = (db, id) => { const { state, layer } = entryRow(db, id); return state + '/' + layer; };
const events = (db, id) => db.prepare('SELECT from_state,to_state,evidence_kind FROM team_entry_events WHERE entry_id=? ORDER BY seq').all(id)
  .map(row => `${row.from_state}>${row.to_state}:${row.evidence_kind}`);
const anchors = (db, id) => db.prepare('SELECT anchor_type,ref,proven,origin FROM team_entry_anchors WHERE entry_id=? ORDER BY seq').all(id).map(Object.values);
const pitfall = (title, extra = {}) => ({ kind: 'pitfall', title, symptom: 'Stale reads projectionword', cause: 'No invalidation', avoid: 'Bump the key',
  paths: ['src/api/cache.js'], ...extra });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-team-memory-')));
  const cwd = path.join(root, 'repo'), bootstrap = path.join(root, 'lead.json');
  fs.mkdirSync(path.join(cwd, 'src', 'api'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(bootstrap, '{}', { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ orchestrator: { model: 'opus', effort: 'high' }, developer: { model: 'sonnet', effort: 'high' } }),
    { mode: 0o600 });
  const git = (...args) => execFileSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '--template=');
  fs.writeFileSync(path.join(cwd, 'src', 'api', 'cache.js'), 'module.exports = new Map();\n', { mode: 0o600 });
  git('add', '--', 'src/api/cache.js');
  git('commit', '-qm', 'base');
  const env = { AGENTRIX_BOOTSTRAP: bootstrap }, memory = openDispatchMemory(cwd, { env });
  t.after(async () => {
    memory.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, cwd, env, memory, git, head: git('rev-parse', 'HEAD'), lead: createRoleTools({ cwd, env }) };
}

// A role as dispatch records it: a task, a run on it with its role type, access, files and brief, and the model the CLI reported.
// taskId starts a further run of a task that was handed back.
function startRole({ memory, cwd, env }, { title, brief = title, seat = 'developer', agent = 'claude', model = 'claude-sonnet-5-5', role = '执行',
  allow = [], readOnly = false, parent, dependsOn, taskId } = {}) {
  taskId ??= memory.writer.planTask({ title, description: brief, seat, allow, read_only: readOnly, parent_task_id: parent }).task_id;
  const runId = randomUUID();
  memory.writer.createRun({ run_id: runId, task_id: taskId, seat, agent, role_type: role, brief_text: brief, allow, read_only: readOnly, depends_on: dependsOn });
  memory.writer.confirmRun(runId, { observed_model: model, provider_session_id: randomUUID() });
  const binding = { runId, taskId, seat, dbPath: memory.dbPath, cwd };
  return { ...binding, binding, tools: createRoleMemoryTools({ binding, env }).tools };
}

// The handback as dispatch writes it. extra carries what the helper itself saw: observed_checks, code_state, a change, dead_ends.
// Answers the id of the check the role only reported.
function handBack(memory, role, reason = 'exit', extra = {}) {
  memory.writer.finalizeRun({ run_id: role.runId, reason, ended_at: Date.now() + 1, answer_text: 'Done', checks: [{ command: 'node --test', status: 'pass' }], ...extra });
  return memory.db.prepare("SELECT id FROM checks WHERE run_id=? AND source='finish_role'").get(role.runId)?.id;
}

const verify = (memory, taskId, kind, ref) => memory.writer.transitionTask({ kind: 'orchestrator' },
  { task_id: taskId, status: 'verified', evidence_kind: kind, evidence_ref: ref });

module.exports = { EVIDENCE, TEAM, anchors, dump, entryRow, events, fixture, handBack, owner, pitfall, startRole, stateOf, verify };
