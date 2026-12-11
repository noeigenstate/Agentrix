const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
const { buildHandoffText } = require('../electron/features/agents/handoff.cjs');
const { dispatchMemoryContext, openDispatchMemory } = require('../electron/features/agents/dispatch-memory.cjs');
const { createRoleMemoryTools } = require('../integration/role-tools.cjs');

const TARGET_FILE = 'src/billing/ledger.cjs';

function createIsolatedRepo(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentrix-memory-joint-'));
  initMemoryTestGit(dir);
  const git = (...args) => execFileSync(
    'git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  const targetAbs = path.join(dir, TARGET_FILE);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true, mode: 0o700 });
  fs.writeFileSync(targetAbs, 'module.exports = { charge() { return true; } };\n', { mode: 0o600 });
  git('add', TARGET_FILE);
  git('commit', '-qm', 'Add billing ledger');

  const { dbPath } = resolveDbPath(dir, { create: true });
  const db = openMemoryDb(dbPath);
  t.after(() => {
    try { db.close(); } finally {
      const objects = path.join(dir, '.git', 'objects');
      if (process.platform === 'win32' && fs.existsSync(objects)) {
        for (const entry of fs.readdirSync(objects, { withFileTypes: true, recursive: true })) {
          if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o600);
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, dbPath, db, write: createMemoryWriter(db, { spoolDir: null }), reader: createMemoryReader(db) };
}

const headings = text => [...text.matchAll(/^## (.+)$/gm)].map(match => match[1]);
const KNOWLEDGE = /catalog|commitment|Relevant project facts|Key conclusions|Candidate rules|digest|extraction|memory_remember|memory_recall/i;

function seedEvidence(write, baseAt) {
  write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:joint' },
    { title: 'Billing stays idempotent', body: 'A retry never charges twice', scope: 'project' });
  write.appendTimeline({ id: 'tl-owner-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', turn_id: 'turn-1',
    occurred_at: baseAt, body: 'Clean the legacy export switch before the release' });
  const other = write.planTask({ task_id: 'task-banner', title: 'Add the failure banner', description: 'Edit src/billing/banner.cjs',
    seat: 'frontend', allow: ['src/billing/banner.cjs'] }).task_id;
  const otherRun = write.createRun({ run_id: randomUUID(), task_id: other, seat: 'frontend', agent: 'claude' }).run_id;
  write.appendTimeline({ id: 'tl-finding', task_id: other, run_id: otherRun, kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'frontend',
    body: 'The banner reads its text from src/billing/messages.cjs', provenance: 'finish_role', occurred_at: baseAt + 1000 });
  write.recordChecks([{ id: 'chk-ledger', command: 'node --test tests/ledger.test.cjs', status: 'fail', summary: 'Retry charged twice',
    files: [TARGET_FILE], recorded_at: baseAt + 2000 }]);
}

function renderHandoff(db, reader) {
  const ctx = readLeadProjectContext(db, reader, { folderLabel: 'billing-joint' });
  return buildHandoffText(ctx, {
    fromAgent: 'claude', fromModel: 'claude-opus-5-5', toAgent: 'codex', toModel: 'gpt-6.2-sol',
    at: '2026-12-02 20:00', repo: { branch: 'main', head: 'abc1234', uncommitted: 0, unpushed: 0 },
    activeRuns: [], rounds: [{ turnId: 'turn-1', owners: ['Clean the legacy export switch before the release'], replies: ['Noted'] }],
    roundTotal: 1, unpaired: 0, replySaved: true,
  });
}

test('a role brief, the lead switch handoff and the role tools read the evidence records and no stored knowledge', async t => {
  const { dir, dbPath, db, write, reader } = createIsolatedRepo(t);
  seedEvidence(write, Date.now() - 60_000);
  const { task_id: taskId } = write.planTask({
    title: 'Fix billing retry idempotency', description: `Update ${TARGET_FILE}`, seat: 'backend', allow: [TARGET_FILE],
  });
  const runId = randomUUID();
  write.createRun({ run_id: runId, task_id: taskId, seat: 'backend', agent: 'codex' });
  write.confirmRun(runId, { observed_model: 'gpt-6.2-sol', provider_session_id: randomUUID() });

  // The role brief: its task, the owner's rules, the board, related evidence and what other roles found.
  const notices = [];
  const brief = dispatchMemoryContext({ db, reader }, runId, taskId, { allow: [TARGET_FILE], seat: 'backend', small: false },
    Buffer.from(`Fix the retry in ${TARGET_FILE}`), (...args) => notices.push(args), null);
  assert.deepEqual(notices, []);
  assert.deepEqual(headings(brief), ['Your task', 'Owner rules', 'Project tasks', 'Related checks and fixes', 'Recent role findings']);
  assert.match(brief, /Fix billing retry idempotency/);
  assert.match(brief, /- Billing stays idempotent: A retry never charges twice/);
  assert.match(brief, /- task-banner \| frontend \| \w+ \| src\/billing\/banner\.cjs \| Add the failure banner/);
  assert.match(brief, /node --test tests\/ledger\.test\.cjs/);
  assert.match(brief, /The banner reads its text from src\/billing\/messages\.cjs/);
  assert.doesNotMatch(brief, KNOWLEDGE);
  // The board holds another live task, so my_task and task_board stay; no check was saved at this code state.
  assert.equal(brief.split('\n').at(-1), 'That is every record related to this task; use memory_search, memory_get, file_history, my_task or task_board '
    + 'only for more detail. Use propose_memory only for a non-obvious fact others would otherwise hit again.');

  // The lead switch handoff: the owner's messages, rules, tasks and open evidence.
  const handoff = renderHandoff(db, reader);
  assert.deepEqual(headings(handoff), ['Roles you inherit', 'Repository', 'Recent conversation', 'Owner rules', 'Tasks', 'Failed checks']);
  assert.match(handoff, /### Owner\n> Clean the legacy export switch before the release/);
  assert.doesNotMatch(handoff, KNOWLEDGE);

  // The role tools read the same records; none of them writes shared memory.
  const roleTools = createRoleMemoryTools({
    binding: { runId, taskId, seat: 'backend', cwd: dir, dbPath },
    openMemory: (_cwd, opts) => openDispatchMemory(dir, { ...opts, dbPath }),
  });
  const names = roleTools.list().map(tool => tool.name);
  assert.deepEqual(names, ['memory_search', 'memory_get', 'task_board', 'file_history', 'check_result', 'propose_memory', 'my_task', 'update_my_task']);
  assert.deepEqual(Object.keys(roleTools.tools).sort(), [...names].sort());
  const searched = await roleTools.tools.memory_search({ query: 'banner' });
  assert.deepEqual(Object.keys(searched).sort(), ['has_more', 'items', 'mode', 'took_ms']);
  assert.ok(searched.items.some(item => item.entity_type === 'timeline' && item.entity_id === 'tl-finding'));
  assert.equal((await roleTools.tools.memory_get({ entity_type: 'check', entity_id: 'chk-ledger' })).data.summary, 'Retry charged twice');
  assert.deepEqual(Object.keys(await roleTools.tools.file_history({ path: TARGET_FILE })).sort(), ['entries', 'has_more', 'next_offset']);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory_key%' OR name LIKE 'memory_extraction%'"
    + " OR name LIKE '%digest%' OR name LIKE 'memory_annotations' OR name LIKE 'consolidation_%'").all(), []);
});
