const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const {
  DAY_MS, PERIOD_AGE_MS, RULE_WINDOW_MS,
  clearRepoFilesCache, consolidateStep, getConsolidationState, isPlaceholderBug,
  isStaleWaitingTask, isSupersededFailedCheck, rebuildConsolidation, wipeConsolidation,
} = (() => {
  const mod = require('../electron/features/memory/consolidate.cjs');
  return { ...mod, DAY_MS: 24 * 60 * 60 * 1000 };
})();

const exec = promisify(execFile);
const dbModule = require.resolve('../electron/features/memory/db.cjs');
const writerModule = require.resolve('../electron/features/memory/write.cjs');
const NOW = Date.now();
const plain = rows => rows.map(row => ({ ...row }));

const EVIDENCE_TABLES = [
  'meta', 'tasks', 'task_deps', 'task_events', 'runs', 'changes', 'change_files', 'change_links', 'change_tasks',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions',
  'timeline', 'timeline_aliases', 'rules', 'memory_writes', 'run_facts', 'search_keys',
];

function makeRepo() {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentrix-consolidate-'));
  initMemoryTestGit(dir);
  return {
    dir,
    cleanup() {
      assert.equal(path.dirname(path.resolve(dir)), base);
      const objects = path.join(dir, '.git', 'objects');
      if (process.platform === 'win32' && fs.existsSync(objects)) {
        for (const entry of fs.readdirSync(objects, { withFileTypes: true, recursive: true })) {
          if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o600);
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function gitCommit(dir, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    if (content === null) fs.rmSync(full, { force: true });
    else {
      fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
      fs.writeFileSync(full, content);
    }
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Bot', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Bot', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const opts = { cwd: dir, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['commit', '--no-gpg-sign', '-m', message], opts);
  return execFileSync('git', ['rev-parse', 'HEAD'], opts).trim().toLowerCase();
}

function openFixture(t, { git = false } = {}) {
  if (!git) {
    const db = openMemoryDb(':memory:');
    t.after(() => db.close());
    return { db, write: createMemoryWriter(db, { spoolDir: null }), read: createMemoryReader(db), dir: null };
  }
  const repo = makeRepo();
  const { dbPath } = resolveDbPath(repo.dir, { create: true });
  const db = openMemoryDb(dbPath);
  t.after(() => {
    try { db.close(); } finally { repo.cleanup(); }
  });
  return { db, write: createMemoryWriter(db, { spoolDir: null }), read: createMemoryReader(db), dir: repo.dir, dbPath };
}

function snapshotEvidence(db) {
  return Object.fromEntries(EVIDENCE_TABLES.map(table => [
    table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  ]));
}

function snapshotConsolidation(db) {
  return {
    digests: db.prepare(`SELECT id, kind, tier, scope_key, status, title, body, paths_json, meta_json, source_watermark
      FROM memory_digests ORDER BY id`).all(),
    sources: db.prepare(`SELECT digest_id, source_type, source_id, role, source_at
      FROM memory_digest_sources ORDER BY digest_id, source_type, source_id, role`).all(),
    annotations: db.prepare(`SELECT entity_type, entity_id, annotation_kind, status, detail_json, evidence_type, evidence_id, repo_head
      FROM memory_annotations ORDER BY entity_type, entity_id, annotation_kind`).all(),
    fts: db.prepare('SELECT digest_id, kind, title FROM digest_search_index ORDER BY digest_id').all(),
  };
}

function assertEveryDigestHasSources(db) {
  const orphans = db.prepare(`SELECT d.id FROM memory_digests d
    WHERE NOT EXISTS (SELECT 1 FROM memory_digest_sources s WHERE s.digest_id=d.id)`).all();
  assert.deepEqual(orphans, [], 'Every digest must link to at least one source record');
}

function runUntilDone(db, options = {}) {
  const steps = [];
  for (let i = 0; i < 100; i++) {
    const res = consolidateStep(db, options);
    assert.equal(res.ok, true, res.error || 'consolidateStep failed');
    steps.push(res);
    if (!res.hasMore) break;
  }
  assert.equal(steps.at(-1).hasMore, false);
  return steps;
}

test('topic_summary merges related tasks by path, dependency and commit with status, check and recent 3 findings', t => {
  const { db, write } = openFixture(t);
  const sha = 'a'.repeat(40);
  const t1 = write.planTask({
    task_id: 'task-auth-1', title: 'Investigate session resume', description: 'Check electron/features/auth/resume.cjs',
    allow: ['electron/features/auth/resume.cjs'],
  }).task_id;
  const t2 = write.planTask({
    task_id: 'task-auth-2', parent_task_id: t1, title: 'Fix session resume retry', description: 'Fix retry loop',
    allow: ['electron/features/auth/resume.cjs'],
  }).task_id;
  const r2 = write.createRun({ run_id: 'run-auth-2', task_id: t2, seat: 'backend', agent: 'codex' }).run_id;
  write.recordChange({
    id: 'chg-auth-2', task_id: t2, run_id: r2, change_kind: 'commit', commit_sha: sha, commit_subject: 'Fix resume retry',
    files: [{ file_path: 'electron/features/auth/resume.cjs', op: 'M' }],
  });
  write.recordChecks([{ id: 'chk-auth-2', task_id: t2, run_id: r2, command: 'node --test tests/auth.test.cjs', status: 'pass', summary: '4 passed', at: NOW - 1200 }]);
  for (let i = 1; i <= 4; i++) {
    write.appendTimeline({
      id: `find-auth-${i}`, task_id: t2, run_id: r2, kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'backend',
      body: `Auth finding #${i} on electron/features/auth/resume.cjs`, provenance: 'finish_role', occurred_at: NOW - 1000 + i * 10,
    });
  }
  write.finalizeRun({ run_id: r2, end_reason: 'exit', answer_text: 'Fixed resume retry', ended_at: NOW - 500 });

  runUntilDone(db, { now: NOW, skipGit: true });
  assertEveryDigestHasSources(db);
  const digests = db.prepare("SELECT * FROM memory_digests WHERE kind='topic_summary'").all();
  assert.equal(digests.length, 1);
  const meta = JSON.parse(digests[0].meta_json);
  assert.equal(meta.task_count, 2);
  assert.equal(meta.latest_task.id, t2);
  assert.equal(meta.latest_task.status, 'handed_back');
  assert.equal(meta.latest_commit.commit_sha, sha);
  assert.equal(meta.latest_check.id, 'chk-auth-2');
  assert.equal(meta.latest_check.status, 'pass');
  assert.deepEqual(meta.recent_findings.map(f => f.id), ['find-auth-4', 'find-auth-3', 'find-auth-2']);
  const sourceTypes = new Set(db.prepare('SELECT source_type FROM memory_digest_sources WHERE digest_id=?').all(digests[0].id).map(r => r.source_type));
  assert.deepEqual([...sourceTypes].sort(), ['change', 'check', 'task', 'timeline']);
});

test('issue_cluster deduplicates repeated failed checks and similar bugs with duplicate_of annotations', t => {
  const { db, write } = openFixture(t);
  write.recordChecks([
    { id: 'chk-f1', command: 'node --test ./tests/guard.test.cjs', status: 'fail', summary: 'Guard failed 1', files: ['electron/a.cjs'], at: NOW - 5000 },
    { id: 'chk-f2', command: 'node --test tests/guard.test.cjs', status: 'fail', summary: 'Guard failed 2', files: ['electron/a.cjs'], at: NOW - 4000 },
    { id: 'chk-f3', command: 'node --test tests/guard.test.cjs', status: 'fail', summary: 'Guard failed 3', files: ['electron/a.cjs'], at: NOW - 3000 },
  ]);
  const actor = { kind: 'orchestrator' };
  const b1 = write.reportBug(actor, {
    bug_id: 'bug-wal-1', title: 'WAL file grows after legacy import', description: 'WAL stays 27MB',
    files: ['electron/features/memory/db.cjs'],
  }).bug_id;
  const b2 = write.reportBug(actor, {
    bug_id: 'bug-wal-2', title: 'WAL file grows after legacy import checkpoint', description: 'Same WAL growth',
    files: ['electron/features/memory/db.cjs'],
  }).bug_id;

  runUntilDone(db, { now: NOW, skipGit: true });
  assertEveryDigestHasSources(db);
  const clusters = db.prepare("SELECT * FROM memory_digests WHERE kind='issue_cluster' ORDER BY scope_key").all();
  assert.equal(clusters.length, 2);
  const bugCluster = clusters.find(c => c.scope_key.startsWith('bug:'));
  const chkCluster = clusters.find(c => c.scope_key.startsWith('check:'));
  const chkMeta = JSON.parse(chkCluster.meta_json);
  const chkTimes = Object.fromEntries(db.prepare('SELECT id, recorded_at FROM checks').all().map(r => [r.id, r.recorded_at]));
  assert.equal(chkMeta.occurrence_count, 3);
  assert.equal(chkMeta.first_at, chkTimes['chk-f1']);
  assert.equal(chkMeta.last_at, chkTimes['chk-f3']);
  assert.equal(chkMeta.latest_status, 'fail');
  assert.equal(chkMeta.canonical_id, 'chk-f3');
  const bugMeta = JSON.parse(bugCluster.meta_json);
  assert.equal(bugMeta.occurrence_count, 2);
  assert.equal(bugMeta.canonical_id, b2);

  const dupChecks = plain(db.prepare(`SELECT entity_id, evidence_id FROM memory_annotations
    WHERE entity_type='check' AND annotation_kind='duplicate_of' AND status='active' ORDER BY entity_id`).all());
  assert.deepEqual(dupChecks, [{ entity_id: 'chk-f1', evidence_id: 'chk-f3' }, { entity_id: 'chk-f2', evidence_id: 'chk-f3' }]);
  const dupBugs = plain(db.prepare(`SELECT entity_id, evidence_id FROM memory_annotations
    WHERE entity_type='bug' AND annotation_kind='duplicate_of' AND status='active'`).all());
  assert.deepEqual(dupBugs, [{ entity_id: b1, evidence_id: b2 }]);
});

test('corrections annotate stale_path with rename history, superseded checks, stale_waiting, settled_task, placeholder_bug and resolved_decision', t => {
  clearRepoFilesCache();
  const { db, write, dir } = openFixture(t, { git: true });
  const c1 = gitCommit(dir, { 'src/old-file.js': 'export const a = 1;\n', 'src/keep.js': 'export const k = 1;\n' }, 'initial');
  const c2 = gitCommit(dir, { 'src/old-file.js': null, 'src/new-file.js': 'export const a = 1;\n' }, 'rename file');

  // Rename history in change_files + timeline finding mentioning old-file.js.
  write.recordChange({
    id: 'chg-rename', change_kind: 'commit', commit_sha: c2,
    files: [{ file_path: 'src/new-file.js', old_path: 'src/old-file.js', op: 'R' }],
  });
  write.appendTimeline({
    id: 'tl-stale', kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'reviewer',
    body: 'Check src/old-file.js for race', provenance: 'finish_role', occurred_at: NOW - 4500,
  });

  // Checks: one superseded by later pass, one superseded by commit c2 > c1, one active failure on c2.
  write.recordChecks([
    { id: 'chk-pass-old', command: 'npm run lint', status: 'fail', summary: 'Lint failed', at: NOW - 4000 },
    { id: 'chk-pass-new', command: 'npm run lint', status: 'pass', summary: 'Lint passed', at: NOW - 3000 },
    { id: 'chk-ci-old', source: 'ci_github', ci_run_id: 'ci-run-1', commit_sha: c1, command: 'ci build', status: 'fail', summary: 'Old commit fail', at: NOW - 3500 },
    { id: 'chk-live-fail', commit_sha: c2, command: 'npm run live-check', status: 'fail', summary: 'Still failing on HEAD', at: NOW - 1000 },
  ]);

  // Tasks: one stale_waiting, one live waiting, one settled_task (>7d handed_back with no open bugs).
  const staleTask = write.planTask({ task_id: 'task-stale-w', title: 'Stale waiting task', description: 'No active run', at: NOW - 3000 }).task_id;
  db.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(staleTask);
  const liveTask = write.planTask({ task_id: 'task-live-w', title: 'Live waiting task', description: 'Has active run', at: NOW - 3000 }).task_id;
  const liveRun = write.createRun({ run_id: 'run-live-w', task_id: liveTask, seat: 'backend', agent: 'codex', at: NOW - 2900 }).run_id;
  write.confirmRun(liveRun, { observed_model: 'gpt-observed', provider_session_id: 'sess-live', routing_verdict: 'ok' });
  write.updateMyTask({ taskId: liveTask, runId: liveRun, seat: 'backend' }, { status: 'waiting', note: 'Waiting' });
  const settled = write.planTask({ task_id: 'task-settled', title: 'Old delivered task', description: 'Shipped long ago' }).task_id;
  const settledRun = write.createRun({ run_id: 'run-settled', task_id: settled, seat: 'backend', agent: 'codex' }).run_id;
  write.finalizeRun({ run_id: settledRun, end_reason: 'exit', answer_text: 'Delivered', ended_at: NOW - 9 * DAY_MS });
  db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(NOW - 9 * DAY_MS, settled);

  // Placeholder bug inserted directly (simulating legacy row).
  db.prepare(`INSERT INTO bugs(id,title,description,severity,status,found_by_kind,created_at,updated_at)
    VALUES('bug-placeholder','unknown','Legacy empty','unknown','open','legacy',?,?)`).run(NOW - 3000, NOW - 3000);

  // Pending decision resolved by a later owner reply vs one still unresolved.
  const now = Date.now();
  const decTask = write.planTask({ task_id: 'task-dec', title: 'Decision task', description: 'Ask owner' }).task_id;
  const decRun = write.createRun({ run_id: 'run-dec-resolved', task_id: decTask, seat: 'architect', agent: 'agy' }).run_id;
  write.finalizeRun({ run_id: decRun, end_reason: 'exit', needs_decision_json: [{ question: 'Pick A or B?' }], answer_text: 'Need choice', ended_at: now - 3500 });
  write.appendTimeline({ id: 'tl-owner-reply', task_id: decTask, kind: 'owner_ask', speaker_kind: 'owner', body: 'Go with A', provenance: 'ipc_send', occurred_at: now - 2000 });
  const openDecTask = write.planTask({ task_id: 'task-dec-open', title: 'Open decision task', description: 'Still waiting owner' }).task_id;
  const openDecRun = write.createRun({ run_id: 'run-dec-open', task_id: openDecTask, seat: 'architect', agent: 'agy' }).run_id;
  write.finalizeRun({ run_id: openDecRun, end_reason: 'exit', needs_decision_json: [{ question: 'Pending?' }], answer_text: 'Waiting', ended_at: now + 500 });

  runUntilDone(db, { now: now + 1000 });

  const getAnn = (type, id, kind) => db.prepare('SELECT * FROM memory_annotations WHERE entity_type=? AND entity_id=? AND annotation_kind=?').get(type, id, kind);
  const stalePath = getAnn('timeline', 'tl-stale', 'stale_path');
  assert.equal(stalePath.status, 'active');
  assert.deepEqual(JSON.parse(stalePath.detail_json), { missing_paths: ['src/old-file.js'], renamed: { 'src/old-file.js': 'src/new-file.js' } });
  assert.equal(stalePath.repo_head, c2);

  assert.equal(getAnn('check', 'chk-pass-old', 'superseded').status, 'active');
  assert.equal(JSON.parse(getAnn('check', 'chk-pass-old', 'superseded').detail_json).reason, 'later_pass');
  assert.equal(getAnn('check', 'chk-ci-old', 'superseded').status, 'active');
  assert.equal(JSON.parse(getAnn('check', 'chk-ci-old', 'superseded').detail_json).reason, 'commit_superseded');
  assert.equal(getAnn('check', 'chk-live-fail', 'superseded'), undefined);

  assert.equal(getAnn('task', staleTask, 'stale_waiting').status, 'active');
  assert.equal(getAnn('task', liveTask, 'stale_waiting'), undefined);
  assert.equal(getAnn('task', settled, 'settled_task').status, 'active');
  assert.equal(getAnn('bug', 'bug-placeholder', 'placeholder_bug').status, 'active');
  assert.equal(getAnn('run', decRun, 'resolved_decision').status, 'active');
  assert.equal(getAnn('run', openDecRun, 'resolved_decision'), undefined);

  // Advancing HEAD to delete src/keep.js triggers head_recheck and marks new stale_path without wiping.
  write.appendTimeline({ id: 'tl-keep', kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'reviewer', body: 'Uses src/keep.js safely', provenance: 'finish_role', occurred_at: NOW - 200 });
  runUntilDone(db, { now: NOW + 100 });
  assert.equal(getAnn('timeline', 'tl-keep', 'stale_path'), undefined);
  const c3 = gitCommit(dir, { 'src/keep.js': null }, 'remove keep');
  runUntilDone(db, { now: NOW + 200 });
  const keepStale = getAnn('timeline', 'tl-keep', 'stale_path');
  assert.equal(keepStale.status, 'active');
  assert.equal(keepStale.repo_head, c3);
  assert.deepEqual(JSON.parse(keepStale.detail_json).missing_paths, ['src/keep.js']);
});

test('period_summary compresses conversations and runs older than 7 days into one-line bullets and leaves recent records alone', t => {
  const { db, write } = openFixture(t);
  const oldDay = NOW - 10 * DAY_MS;
  write.appendTimeline({ id: 'tl-old-ask', kind: 'owner_ask', speaker_kind: 'owner', body: 'Fix login timeout in src/auth.js', files: ['src/auth.js'], provenance: 'ipc_send', occurred_at: oldDay });
  write.appendTimeline({ id: 'tl-recent-ask', kind: 'owner_ask', speaker_kind: 'owner', body: 'Recent question', provenance: 'ipc_send', occurred_at: NOW - 2 * DAY_MS });
  const taskId = write.planTask({ task_id: 'task-old', title: 'Old login fix', description: 'Fix timeout', allow: ['src/auth.js'], at: oldDay }).task_id;
  const oldRun = write.createRun({ run_id: 'run-old', task_id: taskId, seat: 'backend', agent: 'codex', at: oldDay + 1000 }).run_id;
  write.finalizeRun({ run_id: oldRun, end_reason: 'exit', answer_text: 'Raised login timeout to 10s', ended_at: oldDay + 60_000 });

  runUntilDone(db, { now: NOW, skipGit: true });
  assertEveryDigestHasSources(db);
  const digests = db.prepare("SELECT * FROM memory_digests WHERE kind='period_summary'").all();
  assert.equal(digests.length, 1);
  const lines = digests[0].body.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /owner.*src\/auth\.js.*\[timeline:tl-old-ask\]/);
  assert.match(lines[1], /backend.*src\/auth\.js.*exit: Raised login timeout.*\[run:run-old\]/);
  const sources = plain(db.prepare('SELECT source_type, source_id FROM memory_digest_sources WHERE digest_id=? ORDER BY source_type, source_id').all(digests[0].id));
  assert.deepEqual(sources, [{ source_type: 'run', source_id: 'run-old' }, { source_type: 'timeline', source_id: 'tl-old-ask' }]);
});

test('rule_candidate and module_hotspot distill repeated 14-day causes and module reminders without ever writing to rules', t => {
  const { db, write } = openFixture(t);
  const actor = { kind: 'orchestrator' };
  // 1) Repeated failed guard check (3x in 14d).
  for (let i = 1; i <= 3; i++) {
    write.recordChecks([{
      id: `chk-guard-${i}`, command: 'node --test tests/boundaries.test.cjs', status: 'fail',
      summary: 'Boundary fail', files: ['electron/features/memory/db.cjs'],
    }]);
  }
  // 2) Repeated out-of-scope file edit (3x in 14d) + co-changed files for module_hotspot.
  for (let i = 1; i <= 3; i++) {
    write.recordChange({
      id: `chg-oos-${i}`, change_kind: 'worker_diff', at: NOW - i * DAY_MS,
      files: [
        { file_path: 'electron/features/memory/db.cjs', op: 'M', in_scope: 1 },
        { file_path: 'scripts/affected-tests-map.json', op: 'M', in_scope: 0 },
      ],
    });
  }
  // 3) Bug protection + 3 regressions in 14d.
  const bugId = write.reportBug(actor, {
    bug_id: 'bug-hot', title: 'WAL leak on import', description: 'WAL file remained huge',
    files: ['electron/features/memory/db.cjs'],
  }).bug_id;
  write.recordChecks([{ id: 'chk-prot-pass', command: 'node --test tests/memory-import.test.cjs', status: 'pass', at: NOW - 9 * DAY_MS }]);
  write.updateBug(actor, { bug_id: bugId, status: 'fixed', verified_by_check_id: 'chk-prot-pass', at: NOW - 9 * DAY_MS });
  for (let i = 1; i <= 3; i++) {
    const tid = write.planTask({ task_id: `task-reg-${i}`, title: `Edit ${i}`, description: 'Edit memory', at: NOW - i * DAY_MS }).task_id;
    const rid = write.createRun({ run_id: `run-reg-${i}`, task_id: tid, seat: 'backend', agent: 'codex', at: NOW - i * DAY_MS }).run_id;
    write.recordChecks([{ id: `chk-reg-${i}`, task_id: tid, run_id: rid, command: 'node --test tests/memory-import.test.cjs', status: 'fail', at: NOW - i * DAY_MS + 100 }]);
  }

  runUntilDone(db, { now: NOW, skipGit: true });
  assertEveryDigestHasSources(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM rules').get().n, 0, 'Formal rules table must never be written by consolidation');

  const candidates = db.prepare("SELECT * FROM memory_digests WHERE kind='rule_candidate' ORDER BY scope_key").all();
  const causeTypes = candidates.map(c => JSON.parse(c.meta_json).cause_type).sort();
  assert.deepEqual(causeTypes, ['bug_regression', 'failed_check', 'failed_check', 'scope_violation']);
  const scopeCandidate = candidates.find(c => JSON.parse(c.meta_json).cause_type === 'scope_violation');
  assert.equal(JSON.parse(scopeCandidate.meta_json).file_path, 'scripts/affected-tests-map.json');
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_digest_sources WHERE digest_id=? AND source_type='change'").get(scopeCandidate.id).n, 3);

  const hotspot = db.prepare("SELECT * FROM memory_digests WHERE kind='module_hotspot' AND scope_key='module:electron/features/memory'").get();
  assert.ok(hotspot);
  const hMeta = JSON.parse(hotspot.meta_json);
  assert.deepEqual(hMeta.protection_commands, ['node --test tests/memory-import.test.cjs']);
  assert.equal(hMeta.regression_count, 3);
  assert.equal(hMeta.co_changed_files[0].path, 'scripts/affected-tests-map.json');
  assert.equal(hMeta.co_changed_files[0].count, 3);

  // Owner dismissal of a rule_candidate is preserved across incremental re-consolidation.
  db.prepare("UPDATE memory_digests SET status='dismissed' WHERE id=?").run(scopeCandidate.id);
  write.recordChange({
    id: 'chg-oos-4', change_kind: 'worker_diff', at: NOW + 50,
    files: [{ file_path: 'scripts/affected-tests-map.json', op: 'M', in_scope: 0 }],
  });
  runUntilDone(db, { now: NOW + 100, skipGit: true });
  assert.equal(db.prepare('SELECT status FROM memory_digests WHERE id=?').get(scopeCandidate.id).status, 'dismissed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM rules').get().n, 0);
});

test('evidence tables stay row-for-row unchanged across consolidation, wipe and rebuild, and repeats produce no duplicates', t => {
  const { db, write, read } = openFixture(t);
  const oldAt = NOW - 9 * DAY_MS;
  const t1 = write.planTask({ task_id: 't1', title: 'Consolidation test A', description: 'Touch src/mod/a.js', allow: ['src/mod/a.js'], at: oldAt }).task_id;
  const r1 = write.createRun({ run_id: 'r1', task_id: t1, seat: 'backend', agent: 'codex', at: oldAt }).run_id;
  write.finalizeRun({ run_id: r1, end_reason: 'exit', answer_text: 'Finished A', ended_at: oldAt + 1000 });
  const t2 = write.planTask({ task_id: 't2', parent_task_id: t1, title: 'Consolidation test B', description: 'Follow up src/mod/a.js', allow: ['src/mod/a.js'], at: NOW - 1000 }).task_id;
  write.recordChecks([
    { id: 'c1', task_id: t2, command: 'npm test', status: 'fail', summary: 'err 1', at: NOW - 500 },
    { id: 'c2', task_id: t2, command: 'npm test', status: 'fail', summary: 'err 2', at: NOW - 400 },
  ]);
  write.appendTimeline({ id: 'tl1', task_id: t2, kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'backend', body: '中文测试摘要与检索', provenance: 'finish_role', occurred_at: NOW - 300 });

  const evidenceBefore = snapshotEvidence(db);
  const handoffBefore = read.buildHandoffContext({ folderLabel: 'Repo' });
  const searchBefore = read.search({ query: '中文测试' });

  runUntilDone(db, { now: NOW, skipGit: true });
  const firstRun = snapshotConsolidation(db);
  assert.ok(firstRun.digests.length >= 3);
  assertEveryDigestHasSources(db);

  // Repeat run is a clean no-op with zero duplicate rows.
  const repeat = consolidateStep(db, { now: NOW, skipGit: true });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.hasMore, false);
  assert.equal(repeat.processed, 0);
  assert.equal(repeat.digestsWritten, 0);
  assert.deepEqual(snapshotConsolidation(db), firstRun);

  // Active digests are indexed in digest_search_index (including Chinese trigrams); dismissed ones leave FTS.
  const ftsHits = db.prepare("SELECT digest_id FROM digest_search_index WHERE digest_search_index MATCH '\"中文测\"'").all();
  assert.equal(ftsHits.length, 1);
  db.prepare("UPDATE memory_digests SET status='dismissed' WHERE id=?").run(ftsHits[0].digest_id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM digest_search_index WHERE digest_id=?").get(ftsHits[0].digest_id).n, 0);

  // Wipe clears all consolidation tables and leaves reader behavior identical to pre-consolidation.
  assert.deepEqual(wipeConsolidation(db), { ok: true, error: null });
  assert.deepEqual(snapshotConsolidation(db), { digests: [], sources: [], annotations: [], fts: [] });
  assert.deepEqual(getConsolidationState(db), {});
  assert.deepEqual(read.buildHandoffContext({ folderLabel: 'Repo' }), handoffBefore);
  assert.deepEqual(read.search({ query: '中文测试' }).items, searchBefore.items);

  // Full rebuild reproduces the exact same digests, sources, annotations and FTS rows.
  const rebuilt = rebuildConsolidation(db, { now: NOW, skipGit: true });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.hasMore, false);
  assert.deepEqual(snapshotConsolidation(db), firstRun);
  assert.deepEqual(snapshotEvidence(db), evidenceBefore);
});

test('slicing stops at maxRows and maxMs/shouldYield limits and resumes to the exact same final result', t => {
  const { db, write } = openFixture(t);
  for (let i = 1; i <= 12; i++) {
    write.planTask({ task_id: `t-${i}`, title: `Module task ${i}`, description: 'Touch src/core/engine.js', allow: ['src/core/engine.js'], at: NOW - 10 * DAY_MS + i * 100 });
    write.recordChecks([{ id: `chk-${i}`, task_id: `t-${i}`, command: 'npm run check-core', status: 'fail', summary: `fail ${i}`, at: NOW - i * 1000 }]);
  }

  // Run with tiny row budget (maxRows: 3) across multiple slices.
  const slicedSteps = runUntilDone(db, { now: NOW, skipGit: true, maxRows: 3 });
  assert.ok(slicedSteps.length >= 6, `Expected >=6 slices, got ${slicedSteps.length}`);
  assert.ok(slicedSteps.slice(0, -1).every(step => step.hasMore && step.processed <= 3));
  const fromSmallSlices = snapshotConsolidation(db);

  // Yield callback immediately stops after first unit and still resumes cleanly.
  wipeConsolidation(db);
  let calls = 0;
  const paused = consolidateStep(db, { now: NOW, skipGit: true, maxRows: 200, shouldYield: () => ++calls >= 2 });
  assert.equal(paused.ok, true);
  assert.equal(paused.hasMore, true);
  runUntilDone(db, { now: NOW, skipGit: true, maxRows: 200 });
  assert.deepEqual(snapshotConsolidation(db), fromSmallSlices);

  // Compare with single-shot rebuild.
  rebuildConsolidation(db, { now: NOW, skipGit: true, maxRows: 500, maxMs: 5000 });
  assert.deepEqual(snapshotConsolidation(db), fromSmallSlices);
});

test('consolidation isolates errors into consolidation_state without throwing or marking db corrupt', t => {
  const { db, write } = openFixture(t);
  write.recordChecks([{ id: 'c-err', command: 'npm test', status: 'fail', at: NOW - 1000 }]);
  write.recordChecks([{ id: 'c-err-2', command: 'npm test', status: 'fail', at: NOW - 500 }]);
  db.exec("CREATE TRIGGER fail_digest_write BEFORE INSERT ON memory_digests BEGIN SELECT raise(ABORT, 'simulated digest error'); END");

  const res = consolidateStep(db, { now: NOW, skipGit: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /simulated digest error/);
  assert.equal(db.available, true, 'Engine failure must not mark db unavailable/corrupt');
  const state = getConsolidationState(db);
  assert.match(state['tier1.last_error'].value, /simulated digest error/);

  db.exec('DROP TRIGGER fail_digest_write');
  const recovered = runUntilDone(db, { now: NOW, skipGit: true });
  assert.equal(recovered.at(-1).ok, true);
});

test('concurrent writer and sliced consolidation preserve all evidence on WAL database', async t => {
  const { db, dir, dbPath } = openFixture(t, { git: true });
  assert.ok(dir);
  const program = [
    'const {openMemoryDb}=require(process.argv[1]);',
    'const {createMemoryWriter}=require(process.argv[2]);',
    'const db=openMemoryDb(process.argv[3]);if(!db.available)throw db.error;',
    'const writer=createMemoryWriter(db,{spoolDir:null});',
    'for(let i=0;i<30;i++){',
    '  const r=writer.appendTimeline({id:"conc-"+i,kind:"orchestrator_reply",speaker_kind:"orchestrator",body:"msg-"+i,provenance:"native_event",occurred_at:1700000000000+i});',
    '  if(!r.inserted)throw new Error("missing insert "+i);',
    '}',
    'db.close();',
  ].join('\n');

  const child = exec(process.execPath, ['-e', program, dbModule, writerModule, dbPath], { windowsHide: true });
  for (let i = 0; i < 15; i++) {
    const res = consolidateStep(db, { now: NOW, skipGit: true, maxRows: 10, maxMs: 50, busyTimeoutMs: 50 });
    assert.equal(typeof res.ok, 'boolean');
  }
  await child;
  assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE id LIKE 'conc-%'").get().n, 30);
  runUntilDone(db, { now: NOW, skipGit: true });
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});

test('shared predicates match query.cjs definitions for stale waiting, placeholder bugs and superseded checks', () => {
  assert.equal(isStaleWaitingTask({ status: 'waiting' }, false), true);
  assert.equal(isStaleWaitingTask({ status: 'waiting' }, true), false);
  assert.equal(isStaleWaitingTask({ status: 'handed_back' }, false), false);

  assert.equal(isPlaceholderBug({ title: 'unknown', description: 'desc' }), true);
  assert.equal(isPlaceholderBug({ title: ' incident ', description: 'desc' }), true);
  assert.equal(isPlaceholderBug({ title: 'x', description: 'desc' }), true);
  assert.equal(isPlaceholderBug({ title: 'Real bug', description: '   ' }), true);
  assert.equal(isPlaceholderBug({ title: '闪退', description: 'Crash on start' }), false);

  assert.equal(isSupersededFailedCheck({ status: 'pass', command: 'npm test' }, { laterPass: { id: 'p1' } }), null);
  assert.equal(isSupersededFailedCheck({ status: 'fail', command: 'npm test' }, { laterPass: { id: 'p1' } }).reason, 'later_pass');
  const oldSha = 'a'.repeat(40), newSha = 'b'.repeat(40);
  assert.equal(
    isSupersededFailedCheck({ status: 'fail', command: 'ci', commit_sha: oldSha }, { activeCommit: newSha, isAncestor: (a, b) => a === oldSha && b === newSha }).reason,
    'commit_superseded',
  );
  assert.equal(
    isSupersededFailedCheck({ status: 'fail', command: 'ci', commit_sha: newSha }, { activeCommit: newSha, isAncestor: () => true }), null,
  );
});

test('query.cjs honors fresh annotations first and falls back to shared predicates when absent or stale', t => {
  const { handoffFailedChecks, handoffOpenBugs } = require('../electron/features/memory/query.cjs');
  const { ensureConsolidationSchema } = require('../electron/features/memory/db.cjs');
  const { db, write, read } = openFixture(t);
  const now = Date.now();
  ensureConsolidationSchema(db);

  // 1) Task with fresh stale_waiting annotation is excluded even if status was checked via annotation;
  //    updating the task after the annotation invalidates it and falls back to isStaleWaitingTask.
  const tWait = write.planTask({ task_id: 't-ann-wait', title: 'Annotated waiting', description: 'Desc', at: now - 2000 }).task_id;
  const rWait = write.createRun({ run_id: 'r-ann-wait', task_id: tWait, seat: 'backend', agent: 'codex', at: now - 1900 }).run_id;
  write.confirmRun(rWait, { observed_model: 'gpt' });
  write.updateMyTask({ taskId: tWait, runId: rWait, seat: 'backend' }, { status: 'waiting', note: 'Need input' });
  db.prepare(`INSERT INTO memory_annotations(entity_type,entity_id,annotation_kind,status,detail_json,updated_at)
    VALUES('task',?,'stale_waiting','active','{}',?)`).run(tWait, now + 5000);
  assert.equal(read.taskBoard({ exclude_stale_waiting: true, exclude_settled: true }).tasks.some(x => x.id === tWait), false);
  // Make the annotation stale (older than task.updated_at): fallback isStaleWaitingTask sees active run -> kept!
  db.prepare("UPDATE memory_annotations SET updated_at=? WHERE entity_type='task' AND entity_id=?").run(now - 9000, tWait);
  assert.equal(read.taskBoard({ exclude_stale_waiting: true, exclude_settled: true }).tasks.some(x => x.id === tWait), true);

  // 2) Bug with fresh placeholder_bug annotation is hidden; making annotation stale falls back to isPlaceholderBug.
  const realBug = write.reportBug({ kind: 'orchestrator' }, { bug_id: 'bug-real-ann', title: 'Valid issue title', description: 'Detailed body' }).bug_id;
  db.prepare(`INSERT INTO memory_annotations(entity_type,entity_id,annotation_kind,status,detail_json,updated_at)
    VALUES('bug',?,'placeholder_bug','active','{}',?)`).run(realBug, now + 5000);
  assert.equal(handoffOpenBugs(db).bugs.some(b => b.id === realBug), false);
  db.prepare("UPDATE memory_annotations SET updated_at=? WHERE entity_type='bug' AND entity_id=?").run(1, realBug);
  assert.equal(handoffOpenBugs(db).bugs.some(b => b.id === realBug), true);

  // 3) Check with active superseded annotation is hidden; removing annotation falls back to supersededCheckVerdict.
  write.recordChecks([{ id: 'chk-ann-fail', command: 'npm run unique-fail', status: 'fail', summary: 'Broken', recorded_at: now - 1000 }]);
  db.prepare(`INSERT INTO memory_annotations(entity_type,entity_id,annotation_kind,status,detail_json,updated_at)
    VALUES('check','chk-ann-fail','superseded','active','{"reason":"manual"}',?)`).run(now + 5000);
  assert.equal(handoffFailedChecks(db).checks.some(c => c.id === 'chk-ann-fail'), false);
  db.prepare("DELETE FROM memory_annotations WHERE entity_type='check' AND entity_id='chk-ann-fail'").run();
  assert.equal(handoffFailedChecks(db).checks.some(c => c.id === 'chk-ann-fail'), true);
});
