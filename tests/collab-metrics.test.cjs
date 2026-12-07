'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const memoryDb = require('../electron/features/memory/db.cjs');
const metrics = require('../scripts/collab-metrics.cjs');

const SCHEMA_SQL = `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  seat TEXT,
  role_type TEXT,
  allow_globs_json TEXT NOT NULL DEFAULT '[]',
  read_only INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'handed_back',
  realized_state TEXT NOT NULL DEFAULT 'unverified',
  created_by TEXT NOT NULL DEFAULT 'orchestrator',
  origin_source TEXT NOT NULL DEFAULT 'live',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE task_deps (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'blocks',
  created_at INTEGER NOT NULL
);
CREATE TABLE task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  run_id TEXT,
  from_status TEXT,
  to_status TEXT NOT NULL,
  realized_state TEXT NOT NULL DEFAULT 'unverified',
  actor_kind TEXT NOT NULL DEFAULT 'system',
  evidence_kind TEXT NOT NULL,
  occurred_at INTEGER
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  seat TEXT,
  role_type TEXT NOT NULL DEFAULT '执行',
  agent TEXT NOT NULL DEFAULT 'claude',
  requested_model TEXT,
  observed_model TEXT NOT NULL DEFAULT 'unreported',
  origin_source TEXT NOT NULL DEFAULT 'live',
  read_only INTEGER NOT NULL DEFAULT 0,
  allow_globs_json TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER,
  confirmed_at INTEGER,
  ended_at INTEGER,
  active_ms INTEGER,
  end_reason TEXT,
  needs_decision_json TEXT,
  needs_approval_json TEXT NOT NULL DEFAULT '[]',
  refused_json TEXT NOT NULL DEFAULT '[]',
  unverified_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE changes (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  run_id TEXT,
  change_kind TEXT NOT NULL DEFAULT 'worker_diff',
  commit_sha TEXT,
  commit_subject TEXT,
  recorded_at INTEGER NOT NULL
);
CREATE TABLE change_files (
  change_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  op TEXT NOT NULL DEFAULT 'M',
  in_scope INTEGER
);
CREATE TABLE checks (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  run_id TEXT,
  commit_sha TEXT,
  source TEXT NOT NULL DEFAULT 'finish_role',
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  ci_run_id TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  recorded_at INTEGER NOT NULL
);
CREATE TABLE bugs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE timeline (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  occurred_at INTEGER,
  recorded_at INTEGER NOT NULL
);
CREATE TABLE run_steps (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  at INTEGER NOT NULL,
  act TEXT NOT NULL DEFAULT 'read',
  status TEXT NOT NULL DEFAULT 'done',
  PRIMARY KEY (run_id, id)
);
`;

function createFixtureDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-collab-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'memory.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  const insertTask = db.prepare(`
    INSERT INTO tasks(id, parent_task_id, title, seat, allow_globs_json, read_only, status, archived, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRun = db.prepare(`
    INSERT INTO runs(id, task_id, seat, agent, requested_model, observed_model, origin_source, read_only, allow_globs_json,
      started_at, confirmed_at, ended_at, end_reason, needs_decision_json, needs_approval_json, refused_json, unverified_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  function addTaskRun(spec) {
    const taskId = spec.taskId || `t-${spec.id}`;
    const allow = JSON.stringify(spec.allow || []);
    const at = spec.startedAt ?? spec.confirmedAt ?? spec.endedAt ?? 1000;
    if (!spec.skipTask) {
      insertTask.run(
        taskId, spec.parentTaskId ?? null, spec.title || `Task ${spec.id}`, spec.seat || 'backend',
        allow, spec.readOnly ? 1 : 0, spec.status || 'handed_back', spec.archived ? 1 : 0,
        spec.createdAt ?? at, spec.updatedAt ?? spec.endedAt ?? at,
      );
    }
    insertRun.run(
      spec.id, taskId, spec.seat || 'backend', spec.agent || 'claude', spec.requestedModel ?? null,
      spec.model ?? 'claude-opus-5-5', spec.originSource || 'live', spec.readOnly ? 1 : 0, allow,
      spec.startedAt ?? null, spec.confirmedAt ?? null, spec.endedAt ?? null, spec.endReason ?? 'exit',
      spec.needsDecision ?? null, JSON.stringify(spec.needsApproval || []),
      typeof spec.refused === 'string' ? spec.refused : JSON.stringify(spec.refused || []),
      JSON.stringify(spec.unverified || []),
    );
  }
  return { db, dbPath, addTaskRun };
}

function withReadOnly(dbPath, fn) {
  const ro = metrics.openReadOnlyDb(dbPath);
  try {
    return fn(ro);
  } finally {
    ro.close();
  }
}

test('openReadOnlyDb opens existing database strictly read-only and rejects writes', t => {
  const { db, dbPath } = createFixtureDb(t);
  db.close();
  withReadOnly(dbPath, ro => {
    assert.throws(() => ro.exec("INSERT INTO bugs(id,title,description,status,created_at,updated_at) VALUES('b1','x','y','open',1,1)"));
  });
  assert.throws(() => metrics.openReadOnlyDb(path.join(path.dirname(dbPath), 'missing.db')));
});

test('durations, startup latencies, grouping and low-sample flags match exact calculations', t => {
  const { db, dbPath, addTaskRun } = createFixtureDb(t);
  const base = 1_700_000_000_000;
  // 10 frontend runs (not low_sample) + 2 backend runs (low_sample) + 1 detached run missing started_at
  const durations = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  durations.forEach((sec, idx) => {
    const start = base + idx * 120_000;
    addTaskRun({
      id: `f${idx}`, seat: 'frontend', model: 'model-a', title: `Unique feature ${idx}`,
      startedAt: start, confirmedAt: start + (idx + 1) * 1000, endedAt: start + sec * 1000,
    });
  });
  addTaskRun({
    id: 'b1', seat: 'backend', model: 'model-b', title: 'Backend work one',
    startedAt: base + 2_000_000, confirmedAt: base + 2_002_000, endedAt: base + 2_200_000,
  });
  addTaskRun({
    id: 'b2', seat: 'backend', model: 'model-b', title: 'Detached backend work',
    originSource: 'legacy_detached', startedAt: null, confirmedAt: base + 2_300_000, endedAt: base + 2_350_000,
  });
  db.prepare("INSERT INTO run_steps(run_id,id,at) VALUES ('b1','s1',?), ('b1','s2',?)").run(base + 2_005_000, base + 2_010_000);
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: base, toMs: base + 3_000_000 }));

  assert.equal(report.overall.runs_total, 12);
  assert.equal(report.overall.low_sample_runs, false);
  assert.equal(report.overall.task_duration_ms.n, 11);
  assert.equal(report.overall.task_duration_ms.missing, 1);
  assert.equal(report.overall.task_duration_ms.median, 60_000);
  assert.equal(report.overall.task_duration_ms.p90, 100_000);
  assert.equal(report.overall.startup_confirm_ms.n, 11);
  assert.equal(report.overall.startup_confirm_ms.median, 5000);
  assert.equal(report.overall.startup_first_step_ms.n, 1);
  assert.equal(report.overall.startup_first_step_ms.median, 5000);
  assert.equal(report.overall.startup_first_step_ms.low_sample, true);

  assert.equal(report.by_seat.frontend.runs_total, 10);
  assert.equal(report.by_seat.frontend.low_sample_runs, false);
  assert.equal(report.by_seat.frontend.task_duration_ms.median, 55_000);
  assert.equal(report.by_seat.frontend.task_duration_ms.p90, 91_000);
  assert.equal(report.by_seat.backend.runs_total, 2);
  assert.equal(report.by_seat.backend.low_sample_runs, true);
  assert.equal(report.by_model['model-a'].runs_total, 10);
  assert.equal(report.by_model['model-b'].runs_total, 2);
});

test('rework detection matches explicit links, abnormal retries, scope/check follow-ups and ignores planned handoffs', t => {
  const { db, dbPath, addTaskRun } = createFixtureDb(t);
  const t0 = 1_700_000_000_000;
  const min = 60_000;

  // 1) Read-only architect investigation with needs_decision -> implementation (NOT rework)
  addTaskRun({
    id: 'arch1', seat: 'architect', readOnly: true, title: '只读排查状态灯配色问题',
    startedAt: t0, confirmedAt: t0 + 1000, endedAt: t0 + 5 * min,
    needsDecision: JSON.stringify([{ question: '选择配色方案' }]), status: 'waiting',
  });
  addTaskRun({
    id: 'impl1', seat: 'frontend', title: '修复状态灯配色问题：处理中显示黄灯',
    allow: ['src/features/agents/TeamDirectory.tsx'],
    startedAt: t0 + 6 * min, confirmedAt: t0 + 7 * min, endedAt: t0 + 12 * min,
    needsDecision: JSON.stringify([{ question: 'tests/member-window.test.cjs 不在范围内' }]), status: 'waiting',
  });
  // 2) Follow-up for referenced out-of-scope test path (IS rework: scope_or_check_followup)
  addTaskRun({
    id: 'fix1', seat: 'frontend', title: '把成员窗口测试里处理中状态灯断言更新为黄灯',
    allow: ['tests/member-window.test.cjs'],
    startedAt: t0 + 13 * min, confirmedAt: t0 + 13 * min + 500, endedAt: t0 + 14 * min,
  });
  // 3) Abnormal end followed by retry (IS rework: retry_after_abnormal_end)
  addTaskRun({
    id: 'err1', seat: 'backend', title: '修复原生会话重连逻辑', endReason: 'error', status: 'failed',
    startedAt: t0 + 20 * min, confirmedAt: t0 + 20 * min + 500, endedAt: t0 + 25 * min,
  });
  addTaskRun({
    id: 'retry1', seat: 'backend', title: '（重新开始）修复原生会话重连逻辑',
    startedAt: t0 + 28 * min, confirmedAt: t0 + 28 * min + 500, endedAt: t0 + 35 * min,
  });
  // 4) Explicit task_deps(follows) link (IS rework: explicit_link)
  addTaskRun({
    id: 'dep1', taskId: 'task-dep-1', seat: 'backend', title: '初始后端改动',
    endReason: 'scope', status: 'changes_requested',
    startedAt: t0 + 40 * min, confirmedAt: t0 + 41 * min, endedAt: t0 + 45 * min,
  });
  addTaskRun({
    id: 'dep2', taskId: 'task-dep-2', seat: 'backend', title: '补齐依赖改动',
    startedAt: t0 + 46 * min, confirmedAt: t0 + 47 * min, endedAt: t0 + 50 * min,
  });
  db.prepare("INSERT INTO task_deps(task_id,depends_on_task_id,kind,created_at) VALUES ('task-dep-2','task-dep-1','follows',?)")
    .run(t0 + 46 * min);
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 60 * min }));

  assert.equal(report.overall.rework.count, 3);
  assert.equal(report.overall.rework.by_rule.scope_or_check_followup, 1);
  assert.equal(report.overall.rework.by_rule.retry_after_abnormal_end, 1);
  assert.equal(report.overall.rework.by_rule.explicit_link, 1);
  assert.deepEqual(report.rework_examples.map(e => e.run_id), ['fix1', 'retry1', 'dep2']);
  assert.equal(report.overall.scope_violations.count, 1);
});

test('quality metrics handle latest-check deduplication, legacy refused objects and scope events', t => {
  const { db, dbPath, addTaskRun } = createFixtureDb(t);
  const t0 = 1_700_000_000_000;

  // r1: failed check then passed same command later -> clean first pass; legacy refused={"count":0}
  addTaskRun({
    id: 'r1', title: 'Clean run with rerun check', startedAt: t0, confirmedAt: t0 + 100, endedAt: t0 + 10_000,
    needsDecision: 'false', refused: '{"count":0}', unverified: ['GUI forbidden'],
  });
  db.prepare("INSERT INTO checks(id,run_id,command,status,recorded_at) VALUES ('c1','r1','npm test','fail',?), ('c2','r1','npm test','pass',?)")
    .run(t0 + 3000, t0 + 8000);

  // r2: still has failed check at handback
  addTaskRun({
    id: 'r2', title: 'Run with failed check', startedAt: t0 + 20_000, confirmedAt: t0 + 20_100, endedAt: t0 + 30_000,
  });
  db.prepare("INSERT INTO checks(id,run_id,command,status,recorded_at) VALUES ('c3','r2','npx tsc','fail',?)")
    .run(t0 + 28_000);

  // r3: legacy refused={"count":1} -> not first pass
  addTaskRun({
    id: 'r3', title: 'Run with refusal', startedAt: t0 + 40_000, confirmedAt: t0 + 40_100, endedAt: t0 + 50_000,
    refused: '{"count":1}',
  });

  // r4: scope_violation via task_events only
  addTaskRun({
    id: 'r4', taskId: 't-r4', title: 'Run with scope event', endReason: 'exit',
    startedAt: t0 + 60_000, confirmedAt: t0 + 60_100, endedAt: t0 + 70_000,
  });
  db.prepare("INSERT INTO task_events(id,task_id,run_id,to_status,evidence_kind,occurred_at) VALUES ('e1','t-r4','r4','changes_requested','scope_violation',?)")
    .run(t0 + 70_000);
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 100_000 }));

  assert.equal(report.overall.runs_ended, 4);
  assert.equal(report.overall.handback_failed_checks.count, 1);
  assert.equal(report.overall.handback_failed_checks.with_checks_n, 2);
  assert.equal(report.overall.handback_failed_checks.rate, 0.25);
  assert.equal(report.overall.handback_failed_checks.rate_among_checked, 0.5);
  assert.equal(report.overall.first_pass.count, 2);
  assert.equal(report.overall.first_pass.strict_empty_unverified_count, 1);
  assert.equal(report.overall.scope_violations.count, 1);
});

test('CI pre-release failures and recovery times group by release version and episode', t => {
  const { db, dbPath } = createFixtureDb(t);
  const t0 = 1_700_000_000_000;
  const min = 60_000;
  const insChg = db.prepare("INSERT INTO changes(id,change_kind,commit_sha,commit_subject,recorded_at) VALUES (?,'commit',?,?,?)");
  const insChk = db.prepare("INSERT INTO checks(id,commit_sha,source,command,status,ci_run_id,started_at,finished_at,recorded_at) VALUES (?,?,'ci_github','Build','fail',?,?,?,?)");
  const insPass = db.prepare("INSERT INTO checks(id,commit_sha,source,command,status,ci_run_id,started_at,finished_at,recorded_at) VALUES (?,?,'ci_github','Build',?,?,?,?,?)");

  insChg.run('h1', 'a'.repeat(40), 'Release 1.6.10: initial', t0);
  insChg.run('h2', 'b'.repeat(40), 'Fix 1.6.10 CI', t0 + 20 * min);
  insChg.run('h3', 'c'.repeat(40), 'Release 1.6.11: main', t0 + 100 * min);
  insChk.run('ci1', 'a'.repeat(40), '101', t0, t0 + 10 * min, t0 + 10 * min);
  insPass.run('ci2', 'b'.repeat(40), 'skipped', '102', t0 + 15 * min, t0 + 16 * min, t0 + 16 * min);
  insPass.run('ci3', 'b'.repeat(40), 'pass', '103', t0 + 20 * min, t0 + 40 * min, t0 + 40 * min);
  insChk.run('ci4', 'c'.repeat(40), '104', t0 + 100 * min, t0 + 110 * min, t0 + 110 * min);
  insPass.run('ci5', 'c'.repeat(40), 'pass', '105', t0 + 115 * min, t0 + 125 * min, t0 + 125 * min);
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 200 * min }));

  assert.equal(report.ci_releases.total_ci_runs, 4);
  assert.equal(report.ci_releases.total_ci_fails, 2);
  assert.equal(report.ci_releases.release_count, 2);
  assert.equal(report.ci_releases.low_sample, true);
  assert.equal(report.ci_releases.releases[0].version, '1.6.10');
  assert.equal(report.ci_releases.releases[0].first_fail_to_pass_ms, 30 * min);
  assert.equal(report.ci_releases.releases[1].version, '1.6.11');
  assert.equal(report.ci_releases.releases[1].first_fail_to_pass_ms, 15 * min);
  assert.equal(report.ci_releases.episodes.n, 2);
  assert.equal(report.ci_releases.episodes.median_recovery_ms, 22.5 * min);
});

test('noise metrics are deterministic at toMs even with later events and distinguish empty vs placeholder issues', t => {
  const { db, dbPath, addTaskRun } = createFixtureDb(t);
  const t0 = 1_700_000_000_000;
  const toMs = t0 + 100_000;

  // Task 1: enters waiting before toMs, closed AFTER toMs -> still waiting as-of toMs!
  addTaskRun({
    id: 'w1', taskId: 'tw1', seat: 'frontend', status: 'handed_back',
    startedAt: t0 + 1000, confirmedAt: t0 + 2000, endedAt: t0 + 10_000,
  });
  db.prepare("INSERT INTO task_events(id,task_id,run_id,to_status,evidence_kind,occurred_at) VALUES ('ev1','tw1','w1','waiting','finish_role',?), ('ev2','tw1','w1','handed_back','owner_grade',?)")
    .run(t0 + 10_000, toMs + 50_000);

  // Task 2: waiting WITH active run at toMs -> NOT counted
  addTaskRun({
    id: 'w2', taskId: 'tw2', seat: 'frontend', status: 'waiting',
    startedAt: t0 + 20_000, confirmedAt: t0 + 21_000, endedAt: null,
  });
  db.prepare("INSERT INTO task_events(id,task_id,run_id,to_status,evidence_kind,occurred_at) VALUES ('ev3','tw2','w2','waiting','owner_wait',?)")
    .run(t0 + 25_000);

  // Bugs: 1 empty description in window, 1 placeholder 'incident' before window (still open), 1 normal
  const insBug = db.prepare('INSERT INTO bugs(id,title,description,status,created_at,updated_at) VALUES (?,?,?,?,?,?)');
  insBug.run('bug1', 'Valid title', '   ', 'open', t0 + 5000, t0 + 5000);
  insBug.run('bug2', 'incident', '{"type":"incident"}', 'open', t0 - 500_000, t0 - 500_000);
  insBug.run('bug3', 'Real bug', 'Detailed cause', 'open', t0 + 6000, t0 + 6000);

  // Timeline: 2 empty bodies in window
  const insTl = db.prepare('INSERT INTO timeline(id,kind,body,occurred_at,recorded_at) VALUES (?,?,?,?,?)');
  insTl.run('tl1', 'role_finding', '  ', t0 + 10_000, t0 + 10_000);
  insTl.run('tl2', 'owner_ask', '', t0 + 12_000, t0 + 12_000);
  insTl.run('tl3', 'owner_ask', 'hello', t0 + 13_000, t0 + 13_000);
  db.close();

  const [first, second] = withReadOnly(dbPath, ro => [
    metrics.computeMetrics(ro, { fromMs: t0, toMs }),
    metrics.computeMetrics(ro, { fromMs: t0, toMs }),
  ]);

  assert.deepEqual(first, second, 'identical window produces identical JSON');
  assert.equal(metrics.formatTable(first), metrics.formatTable(second), 'identical window produces identical table');
  assert.equal(first.noise.waiting_without_active_run.in_window, 1);
  assert.equal(first.noise.waiting_without_active_run.as_of_to_open_total, 1);
  assert.equal(first.noise.empty_issue_entries.bugs_empty_in_window, 1);
  assert.equal(first.noise.empty_issue_entries.bugs_empty_as_of_to_open, 1);
  assert.equal(first.noise.empty_issue_entries.bugs_placeholder_in_window, 1);
  assert.equal(first.noise.empty_issue_entries.bugs_placeholder_as_of_to_open, 2);
  assert.equal(first.noise.empty_issue_entries.timeline_empty_body_in_window, 2);
});

test('parseArgs validates flags and resolves --days deterministically with injected clock', () => {
  const fixedNow = 1_700_604_800_000;
  const parsed = metrics.parseArgs(['--days', '7', '--format', 'json', '--low-sample', '5'], fixedNow);
  assert.equal(parsed.toMs, fixedNow);
  assert.equal(parsed.fromMs, fixedNow - 7 * 86_400_000);
  assert.equal(parsed.format, 'json');
  assert.equal(parsed.lowSampleThreshold, 5);
  const sampleOnly = metrics.parseArgs(['--sample-extractions', '30'], fixedNow);
  assert.equal(sampleOnly.sampleExtractions, 30);
  assert.equal(sampleOnly.fromMs, undefined);
  assert.throws(() => metrics.parseArgs(['--sample-extractions', '0']));
  assert.throws(() => metrics.parseArgs([]));
  assert.throws(() => metrics.parseArgs(['--format', 'xml', '--days', '1']));
  assert.throws(() => metrics.parseArgs(['--unknown']));
});

function createFullMemoryFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-collab-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoRoot = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'live.cjs'), 'module.exports = 1;\n', 'utf8');
  const dbPath = path.join(dir, 'memory.db');
  const db = memoryDb.openMemoryDb(dbPath, { drain: false });
  assert.equal(db.available, true);
  return { db, dbPath, repoRoot };
}

function seedFullTaskRun(db, spec) {
  const taskId = spec.taskId || `t-${spec.id}`;
  const allow = JSON.stringify(spec.allow || []);
  const at = spec.startedAt ?? spec.endedAt ?? 1_700_000_000_000;
  db.prepare(`
    INSERT INTO tasks(id, title, description, seat, role_type, allow_globs_json, read_only, status, created_by, origin_source, archived, created_at, updated_at)
    VALUES (?, ?, ?, ?, '执行', ?, ?, ?, 'orchestrator', 'live', ?, ?, ?)
  `).run(taskId, spec.title, spec.description ?? spec.title, spec.seat || 'backend', allow, spec.readOnly ? 1 : 0,
    spec.status || 'handed_back', spec.archived ? 1 : 0, spec.createdAt ?? at, spec.updatedAt ?? spec.endedAt ?? at);
  db.prepare(`
    INSERT INTO runs(id, task_id, seat, role_type, agent, observed_model, allow_globs_json, read_only, small, brief_text, started_at, confirmed_at, ended_at, end_reason)
    VALUES (?, ?, ?, '执行', 'claude', 'model-x', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(spec.id, taskId, spec.seat || 'backend', allow, spec.readOnly ? 1 : 0, spec.small ? 1 : 0,
    spec.brief ?? spec.title, spec.startedAt ?? at, spec.confirmedAt ?? at + 100, spec.endedAt ?? null, spec.endReason ?? (spec.endedAt != null ? 'exit' : null));
}

test('handoff_quality compares unfiltered raw vs workspace filtered across all four invalid categories', t => {
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  const t0 = 1_700_000_000_000;
  const toMs = t0 + 60_000;

  // 1 stale waiting task, 1 real active waiting task, 1 normal task referencing a deleted file
  seedFullTaskRun(db, { id: 'r-stale', taskId: 't-stale', title: 'Stale waiting item', status: 'waiting', startedAt: t0, endedAt: t0 + 1000 });
  seedFullTaskRun(db, { id: 'r-live', taskId: 't-live', title: 'Active waiting item', status: 'waiting', startedAt: t0 + 2000, endedAt: null });
  seedFullTaskRun(db, { id: 'r-miss', taskId: 't-miss', title: 'Touch src/deleted.cjs now', status: 'handed_back', startedAt: t0 + 3000, endedAt: t0 + 4000 });

  // 1 placeholder bug + 1 valid open bug
  const insBug = db.prepare(`
    INSERT INTO bugs(id, title, description, severity, status, found_by_kind, created_at, updated_at)
    VALUES (?, ?, ?, 'medium', 'open', 'reviewer', ?, ?)
  `);
  insBug.run('b-ph', 'incident', 'placeholder desc', t0 + 1000, t0 + 1000);
  insBug.run('b-ok', 'Real crash in src/live.cjs', 'Detailed stack trace', t0 + 2000, t0 + 2000);

  // 1 failed check later passed (superseded) + 1 still-failing check
  const insChk = db.prepare(`
    INSERT INTO checks(id, task_id, run_id, source, command, status, summary, recorded_at)
    VALUES (?, 't-miss', 'r-miss', 'finish_role', ?, ?, ?, ?)
  `);
  insChk.run('c-old-fail', 'npm run lint', 'fail', 'lint failed', t0 + 1000);
  insChk.run('c-later-pass', 'npm run lint', 'pass', 'lint ok', t0 + 5000);
  insChk.run('c-still-fail', 'npm run build', 'fail', 'build broken', t0 + 6000);

  // 1 conversation entry
  db.prepare(`
    INSERT INTO timeline(id, kind, speaker_kind, body, provenance, occurred_at, recorded_at)
    VALUES ('tl-1', 'owner_ask', 'owner', 'Check src/live.cjs', 'ipc_send', ?, ?)
  `).run(t0 + 7000, t0 + 7000);
  db.close();

  const [first, second] = withReadOnly(dbPath, ro => [
    metrics.computeMetrics(ro, { fromMs: t0, toMs, repoRoot }),
    metrics.computeMetrics(ro, { fromMs: t0, toMs, repoRoot }),
  ]);

  assert.deepEqual(first, second, 'full report with memory quality metrics is deterministic');
  const hq = first.handoff_quality;
  assert.equal(hq.available, true);
  assert.equal(hq.unfiltered_raw.invalid_breakdown.stale_waiting_tasks, 1);
  assert.equal(hq.unfiltered_raw.invalid_breakdown.placeholder_bugs, 1);
  assert.equal(hq.unfiltered_raw.invalid_breakdown.superseded_failed_checks, 1);
  assert.equal(hq.unfiltered_raw.invalid_breakdown.missing_file_items, 1);
  assert.equal(hq.unfiltered_raw.invalid_items, 4);

  assert.equal(hq.workspace_filtered.invalid_breakdown.stale_waiting_tasks, 0);
  assert.equal(hq.workspace_filtered.invalid_breakdown.placeholder_bugs, 0);
  assert.equal(hq.workspace_filtered.invalid_breakdown.superseded_failed_checks, 0);
  assert.equal(hq.workspace_filtered.invalid_breakdown.missing_file_items, 1);
  assert.equal(hq.workspace_filtered.invalid_items, 1);
  assert.equal(hq.delta_filter_effect.invalid_items_removed, 3);
  assert.ok(hq.workspace_filtered.valid_item_rate > hq.unfiltered_raw.valid_item_rate);
  assert.equal(hq.lead_project_context.invalid_breakdown.stale_waiting_tasks, 0);
});

test('brief_quality replays dispatchMemoryContext and detects stale waiting tasks and missing files', t => {
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  const t0 = 1_700_000_000_000;
  const toMs = t0 + 100_000;

  seedFullTaskRun(db, {
    id: 'rb1', taskId: 'tb1', title: 'Stale waiting peer', status: 'waiting',
    allow: ['src/live.cjs'], startedAt: t0 + 1000, endedAt: t0 + 2000,
  });
  seedFullTaskRun(db, {
    id: 'rb2', taskId: 'tb2', title: 'Feature work A', status: 'handed_back',
    allow: ['src/live.cjs'], startedAt: t0 + 5000, endedAt: t0 + 6000,
  });
  seedFullTaskRun(db, {
    id: 'rb3', taskId: 'tb3', title: 'Feature work B', status: 'handed_back',
    allow: ['src/live.cjs'], startedAt: t0 + 10_000, endedAt: t0 + 11_000,
  });
  db.prepare(`
    INSERT INTO timeline(id, kind, speaker_kind, body, provenance, occurred_at, recorded_at)
    VALUES ('rf-1', 'role_finding', 'role', 'See src/ghost.cjs for details', 'finish_role', ?, ?)
  `).run(t0 + 12_000, t0 + 12_000);
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs, repoRoot }));
  const bq = report.brief_quality;
  assert.equal(bq.available, true);
  assert.equal(bq.n, 3);
  assert.equal(bq.low_sample, true);
  assert.ok(bq.bytes.median > 0);
  assert.ok(bq.bytes.p90 >= bq.bytes.median);
  assert.equal(bq.invalid_or_dup_breakdown.stale_waiting, 2); // tb2 and tb3 both see stale tb1 in Project tasks
  assert.equal(bq.invalid_or_dup_breakdown.missing_file, 3); // all 3 briefs include rf-1 referencing src/ghost.cjs
  assert.ok(bq.invalid_or_dup_lines_avg >= 1.5);
});

test('search_quality samples frequent topics and scores scatter and top-3 validity', t => {
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  const t0 = 1_700_000_000_000;
  const toMs = t0 + 100_000;

  // 4 tasks with topic 'telemetry' -> triggers FTS5 search; 1 stale waiting + 1 referencing missing file
  seedFullTaskRun(db, {
    id: 'rs1', taskId: 'ts1', title: 'Fix telemetry pipeline', status: 'waiting',
    allow: ['src/live.cjs'], startedAt: t0 + 1000, endedAt: t0 + 2000,
  });
  seedFullTaskRun(db, {
    id: 'rs2', taskId: 'ts2', title: 'Audit telemetry export in src/gone.cjs', status: 'handed_back',
    allow: ['src/gone.cjs'], startedAt: t0 + 3000, endedAt: t0 + 4000,
  });
  seedFullTaskRun(db, {
    id: 'rs3', taskId: 'ts3', title: 'Verify telemetry schema', status: 'handed_back',
    allow: ['src/live.cjs'], startedAt: t0 + 5000, endedAt: t0 + 6000,
  });
  seedFullTaskRun(db, {
    id: 'rs4', taskId: 'ts4', title: 'Document telemetry counters', status: 'handed_back',
    allow: ['src/live.cjs'], startedAt: t0 + 7000, endedAt: t0 + 8000,
  });
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs, repoRoot }));
  const sq = report.search_quality;
  assert.equal(sq.available, true);
  assert.equal(sq.topics_n, 1);
  assert.equal(sq.low_sample, true);
  assert.equal(sq.topics[0].term, 'telemetry');
  assert.equal(sq.topics[0].task_count, 4);
  assert.equal(sq.raw_scatter.median, 8); // 4 tasks + 4 runs indexed
  assert.equal(sq.top3.evaluated_items, 3);
  assert.ok(sq.top3.invalid_items >= 1, 'flags missing file, stale task, or duplicate task_id in top 3');
  assert.ok(sq.top3.valid_rate < 1);

  // Verify extractTaskTopicTerms handles overlapping substring terms cleanly without throwing
  const extracted = metrics.extractTaskTopicTerms([
    { id: 'a1', title: '原生对话恢复逻辑' },
    { id: 'a2', title: '原生对话列表显示' },
    { id: 'a3', title: '原生对话重连超时' },
    { id: 'a4', title: '原生窗口配色' },
    { id: 'a5', title: '原生窗口布局' },
    { id: 'a6', title: '原生窗口缩放' },
  ]);
  assert.ok(extracted.some(item => item.term === '原生' && item.task_count === 6));
  assert.ok(!extracted.some(item => item.term === '原生对话'));
});

test('repeat_rework groups reworks by failed check, out-of-scope path and bug regression', t => {
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  const t0 = 1_700_000_000_000;
  const min = 60_000;

  // Pair 1 & 2: same failed check command causes 2 reworks (via explicit task_deps)
  const fcTitles = ['Auth login flow', 'Billing invoice sync'];
  for (let i = 1; i <= 2; i++) {
    const start = t0 + i * 10 * min;
    seedFullTaskRun(db, { id: `fc-prev-${i}`, taskId: `t-fcp-${i}`, title: fcTitles[i - 1], startedAt: start, endedAt: start + 2 * min });
    db.prepare("INSERT INTO checks(id,run_id,source,command,status,recorded_at) VALUES (?,?, 'finish_role','npm run guard','fail',?)")
      .run(`chk-fc-${i}`, `fc-prev-${i}`, start + min);
    seedFullTaskRun(db, { id: `fc-fix-${i}`, taskId: `t-fcf-${i}`, title: `Repair ${fcTitles[i - 1]}`, startedAt: start + 3 * min, endedAt: start + 5 * min });
    db.prepare("INSERT INTO task_deps(task_id,depends_on_task_id,kind,created_at) VALUES (?,?,'follows',?)")
      .run(`t-fcf-${i}`, `t-fcp-${i}`, start + 3 * min);
  }

  // Pair 3 & 4: same out-of-scope path causes 2 reworks
  const scTitles = ['Export CSV stream', 'Cache eviction worker'];
  for (let i = 1; i <= 2; i++) {
    const start = t0 + (30 + i * 10) * min;
    seedFullTaskRun(db, {
      id: `sc-prev-${i}`, taskId: `t-scp-${i}`, title: scTitles[i - 1], endReason: 'scope', status: 'changes_requested',
      startedAt: start, endedAt: start + 2 * min,
    });
    db.prepare("INSERT INTO changes(id,task_id,run_id,change_kind,attribution_confidence,recorded_at) VALUES (?,?,?,'worker_diff','proven',?)")
      .run(`chg-${i}`, `t-scp-${i}`, `sc-prev-${i}`, start + 2 * min);
    db.prepare("INSERT INTO change_files(change_id,file_path,op,in_scope) VALUES (?,'src/protected.cjs','M',0)")
      .run(`chg-${i}`);
    seedFullTaskRun(db, { id: `sc-fix-${i}`, taskId: `t-scf-${i}`, title: `Retry ${scTitles[i - 1]}`, startedAt: start + 3 * min, endedAt: start + 5 * min });
    db.prepare("INSERT INTO task_deps(task_id,depends_on_task_id,kind,created_at) VALUES (?,?,'follows',?)")
      .run(`t-scf-${i}`, `t-scp-${i}`, start + 3 * min);
  }

  // Pair 5 & 6: same bug regression causes 2 reworks
  const brTitles = ['Webhook retry queue', 'Search index compaction'];
  db.prepare(`
    INSERT INTO bugs(id, title, description, severity, status, found_by_kind, created_at, updated_at)
    VALUES ('bug-reg', 'Auth token leak', 'Details', 'high', 'fixed', 'qa', ?, ?)
  `).run(t0, t0);
  for (let i = 1; i <= 2; i++) {
    const start = t0 + (60 + i * 10) * min;
    seedFullTaskRun(db, {
      id: `br-prev-${i}`, taskId: `t-brp-${i}`, title: brTitles[i - 1], status: 'changes_requested',
      startedAt: start, endedAt: start + 2 * min,
    });
    db.prepare("INSERT INTO checks(id,run_id,source,command,status,recorded_at) VALUES (?,?, 'finish_role', ?, 'fail', ?)")
      .run(`chk-br-${i}`, `br-prev-${i}`, `node --test tests/auth-${i}.test.cjs`, start + min);
    db.prepare("INSERT INTO bug_regressions(id,bug_id,run_id,check_id,seat,model,recorded_at) VALUES (?,'bug-reg',?,?,'backend','model-x',?)")
      .run(`reg-${i}`, `br-prev-${i}`, `chk-br-${i}`, start + min);
    seedFullTaskRun(db, { id: `br-fix-${i}`, taskId: `t-brf-${i}`, title: `Patch ${brTitles[i - 1]}`, startedAt: start + 3 * min, endedAt: start + 5 * min });
    db.prepare("INSERT INTO task_deps(task_id,depends_on_task_id,kind,created_at) VALUES (?,?,'follows',?)")
      .run(`t-brf-${i}`, `t-brp-${i}`, start + 3 * min);
  }
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 120 * min, repoRoot }));
  const rr = report.repeat_rework;
  assert.equal(rr.total_rework_runs, 6);
  assert.equal(rr.attributed_rework_runs, 6);
  assert.equal(rr.repeat_causes_distinct, 3);
  assert.equal(rr.repeat_cause_rework_runs, 6);
  assert.equal(rr.by_kind_repeat_occurrences.failed_check, 2);
  assert.equal(rr.by_kind_repeat_occurrences.scope_violation, 2);
  assert.equal(rr.by_kind_repeat_occurrences.bug_regression, 2);
  assert.equal(rr.top_repeat_causes.length, 3);
});

test('consolidation_health reports empty safely when tables are absent and counts rows when present', t => {
  const { db: bareDb, dbPath: barePath } = createFixtureDb(t);
  const t0 = 1_700_000_000_000;
  bareDb.close();

  const before = withReadOnly(barePath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 10_000 }));
  assert.equal(before.consolidation_health.available, false);
  assert.equal(before.consolidation_health.digests_total, null);
  assert.equal(before.consolidation_health.lag_rows, null);
  assert.ok(before.consolidation_health.note.includes('memory_digests'));

  // Now verify against a full DB with consolidation tables populated
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  seedFullTaskRun(db, { id: 'rc1', taskId: 'tc1', title: 'Before watermark', startedAt: t0, endedAt: t0 + 1000 });
  seedFullTaskRun(db, { id: 'rc2', taskId: 'tc2', title: 'After watermark', startedAt: t0 + 5000, endedAt: t0 + 6000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_digests (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, tier INTEGER NOT NULL DEFAULT 1, scope_key TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS memory_annotations (
      entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, annotation_kind TEXT NOT NULL,
      status TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(entity_type, entity_id, annotation_kind)
    );
    CREATE TABLE IF NOT EXISTS consolidation_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO memory_digests(id, kind, tier, scope_key, status, title, body, created_at, updated_at) VALUES
      ('d1','topic_summary',1,'s1','active','T1','B1',${t0},${t0}),
      ('d2','rule_candidate',1,'s2','active','T2','B2',${t0},${t0}),
      ('d3','issue_cluster',1,'s3','superseded','T3','B3',${t0},${t0});
    INSERT INTO memory_annotations(entity_type, entity_id, annotation_kind, status, updated_at) VALUES
      ('task','tc1','stale_waiting','active',${t0}),
      ('bug','b1','placeholder_bug','cleared',${t0});
    INSERT INTO consolidation_state(key, value, updated_at) VALUES
      ('tier1.cursor.tasks', '${JSON.stringify({ at: t0 + 2000, id: 'tc1' })}', ${t0 + 2000}),
      ('tier1.cursor.runs', '${JSON.stringify({ at: t0 + 2000, id: 'rc1' })}', ${t0 + 2000}),
      ('tier1.cursor.bugs', '${JSON.stringify({ at: t0 + 2000, id: '' })}', ${t0 + 2000}),
      ('tier1.cursor.checks', '0', ${t0 + 2000}),
      ('tier1.cursor.timeline', '0', ${t0 + 2000});
  `);
  db.close();

  const after = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 10_000, repoRoot }));
  const ch = after.consolidation_health;
  assert.equal(ch.available, true);
  assert.equal(ch.digests_total, 3);
  assert.equal(ch.digests_active, 2);
  assert.equal(ch.digests_by_kind.topic_summary, 1);
  assert.equal(ch.digests_by_kind.rule_candidate, 1);
  assert.equal(ch.annotations_active_total, 1);
  assert.equal(ch.active_annotations_by_kind.stale_waiting, 1);
  assert.equal(ch.rule_candidates.active, 1);
  assert.equal(ch.lag_rows, 2); // tc2 task + rc2 run both after cursor
});

test('extraction_quality measures post-switch repeated owner asks and owner stop/correction rate', t => {
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  const t0 = 1_700_000_000_000;
  const min = 60_000;
  const insTl = db.prepare(`
    INSERT INTO timeline(id, kind, speaker_kind, speaker_agent, provider_session_id, body, metadata_json, provenance, occurred_at, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'ipc_send', ?, ?)
  `);
  const term1 = JSON.stringify({ terminalId: 'term-1' });
  const term2 = JSON.stringify({ terminalId: 'term-2' });

  // 10 runs in window so violation rate is not low_sample
  for (let i = 0; i < 10; i++) {
    seedFullTaskRun(db, { id: `er-${i}`, taskId: `et-${i}`, title: `Task ${i}`, startedAt: t0 + i * min, endedAt: t0 + (i + 1) * min });
  }

  // Session 1 (claude / s1) BEFORE window or early in window
  insTl.run('a1', 'owner_ask', 'owner', 'claude', 's1', '角色之间的内部合作对话不要在群聊窗口刷屏显示', term1, t0 - 20 * min, t0 - 20 * min);
  insTl.run('a2', 'owner_ask', 'owner', 'claude', 's1', '每次改完功能必须用前后数字对比验证效果', term1, t0 - 10 * min, t0 - 10 * min);
  insTl.run('r1', 'orchestrator_reply', 'orchestrator', 'claude', 's1', '好的，记住了。', term1, t0 - 9 * min, t0 - 9 * min);

  // Unrelated terminal should NOT create a false switch in term-1
  insTl.run('other1', 'owner_ask', 'owner', 'codex', 's-other', '独立终端任务', term2, t0 + 1 * min, t0 + 1 * min);

  // Switch 1 in term-1: agent change claude(s1) -> agy(s2)
  insTl.run('a3', 'owner_ask', 'owner', 'agy', 's2', '每次改完功能必须用前后数字对比验证效果', term1, t0 + 5 * min, t0 + 5 * min);
  insTl.run('a4', 'owner_ask', 'owner', 'agy', 's2', '继续', term1, t0 + 6 * min, t0 + 6 * min);
  insTl.run('a5', 'owner_ask', 'owner', 'agy', 's2', '这个顺序不对，先输出总指挥回复再派角色', term1, t0 + 7 * min, t0 + 7 * min);

  // Switch 2 in term-1: session change agy(s2) -> agy(s3) (paraphrased core requirement)
  insTl.run('a6', 'owner_ask', 'owner', 'agy', 's3', '禁止再把子成员的内部讨论发到群聊窗口刷屏了，请改私聊', term1, t0 + 20 * min, t0 + 20 * min);
  insTl.run('a7', 'owner_ask', 'owner', 'agy', 's3', '这里不要显示头像，密码是 secret-demo-99', term1, t0 + 21 * min, t0 + 21 * min);

  // Owner stop + empty intervention
  insTl.run('st1', 'owner_stop', 'owner', null, null, '{"type":"stop"}', '{}', t0 + 25 * min, t0 + 25 * min);
  insTl.run('iv1', 'owner_intervention', 'owner', null, null, '', '{}', t0 + 26 * min, t0 + 26 * min);
  db.close();

  const [first, second] = withReadOnly(dbPath, ro => [
    metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 60 * min, repoRoot }),
    metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 60 * min, repoRoot }),
  ]);
  assert.deepEqual(first, second, 'extraction_quality is deterministic');

  const ps = first.extraction_quality.post_switch_repeat_owner_ask;
  assert.equal(ps.available, true);
  assert.equal(ps.switches_count, 2);
  assert.equal(ps.low_sample, true);
  assert.equal(ps.post_switch_asks_evaluated, 5);
  assert.equal(ps.repeat_count, 2);
  assert.equal(ps.avg_repeats_per_switch, 1);
  assert.deepEqual(ps.examples.map(e => e.match_rule), ['high_similarity', 'shared_core_requirement']);

  const vr = first.extraction_quality.owner_requirement_violation_rate;
  assert.equal(vr.runs_n, 10);
  assert.equal(vr.low_sample, false);
  assert.equal(vr.owner_stop_count, 1);
  assert.equal(vr.corrective_speech_count, 2); // a5(不对), a7(不要)
  assert.equal(vr.total_events, 3);
  assert.equal(vr.per_100_runs, 30);
  assert.equal(vr.by_keyword['不对'], 1);
  assert.equal(vr.by_keyword['不要'], 1);
  assert.ok(vr.examples.every(e => !e.excerpt.includes('secret-demo-99')), 'excerpts must be scrubbed');
});

test('extraction_integrity and sampleExtractions handle absent tables and evaluate populated tables deterministically', t => {
  const t0 = 1_700_000_000_000;
  const day = 86_400_000;

  // 1) Bare DB without extraction tables: both computeMetrics and sampleExtractions degrade gracefully
  const { db: bareDb, dbPath: barePath } = createFixtureDb(t);
  bareDb.close();
  const bareReport = withReadOnly(barePath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + day }));
  assert.equal(bareReport.extraction_quality.extraction_integrity.available, false);
  assert.ok(bareReport.extraction_quality.extraction_integrity.note.includes('memory_extractions'));
  const missingSample = withReadOnly(barePath, ro => metrics.sampleExtractions(ro, { count: 6 }));
  assert.equal(missingSample.available, false);
  assert.ok(metrics.formatSampleExtractionsMarkdown(missingSample).includes('memory_extractions'));

  // 2) Full DB with extraction tables populated (matching real schema)
  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_extractions (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      authority TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      scope_type TEXT NOT NULL DEFAULT 'project',
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      verbatim_quote TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS consolidation_runs (
      id TEXT PRIMARY KEY,
      job_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      started_at INTEGER NOT NULL
    );
  `);
  const insTl = db.prepare(`
    INSERT INTO timeline(id, kind, speaker_kind, body, provenance, occurred_at, recorded_at)
    VALUES (?, ?, ?, ?, 'ipc_send', ?, ?)
  `);
  insTl.run('tl-q', 'orchestrator_reply', 'orchestrator', '请主人拍板：选方案 A 还是 B？', t0 + 1000, t0 + 1000);
  insTl.run('tl-o1', 'owner_ask', 'owner', '选方案 A，改完必须用数字对比前后效果', t0 + 2000, t0 + 2000);
  insTl.run('tl-o2', 'owner_ask', 'owner', '以后不要把改动文件清单写进汇报正文', t0 + 3000, t0 + 3000);
  insTl.run('tl-drop1', 'owner_ask', 'owner', '继续', t0 + 4000, t0 + 4000);
  insTl.run('tl-drop2', 'owner_ask', 'owner', '/status', t0 + 5000, t0 + 5000);

  seedFullTaskRun(db, { id: 'run-r1', taskId: 'task-r1', title: 'Investigate lock', startedAt: t0 + 6000, endedAt: t0 + 7000 });
  db.prepare("UPDATE runs SET answer_text = 'SQLite WAL mode requires busy_timeout=5000' WHERE id = 'run-r1'").run();

  const insExt = db.prepare(`
    INSERT INTO memory_extractions(id, category, authority, status, scope_type, title, summary, verbatim_quote, source_type, source_id, source_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'project', ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insExt.run('ex1', 'owner_decision', 'owner_said', 'active', '选方案 A', '要求前后数字对比', '改完必须用数字对比前后效果', 'timeline', 'tl-o1', t0 + 2000, t0 + 2500, t0 + 2500);
  insExt.run('ex2', 'owner_requirement', 'owner_said', 'promoted', '不列文件', '汇报正文不写文件清单', '不要把改动文件清单写进汇报正文', 'timeline', 'tl-o2', t0 + 3000, t0 + 3500, t0 + 3500);
  insExt.run('ex3', 'project_fact', 'model_inferred', 'retracted', 'WAL lock', '需要 busy_timeout', 'SQLite WAL mode requires busy_timeout=5000', 'run', 'run-r1', t0 + 7000, t0 + 7500, t0 + 7500);
  insExt.run('ex4', 'project_fact', 'model_inferred', 'active', 'Leaked', 'Bad quote sk-proj-Abc123def456Ghi789', 'not present in source text', 'run', 'run-r1', t0 + 7000, t0 + 8000, t0 + 8000);

  const insRun = db.prepare('INSERT INTO consolidation_runs(id, job_kind, status, input_tokens, output_tokens, started_at) VALUES (?,?,?,?,?,?)');
  insRun.run('cr1', 'extract_owner', 'succeeded', 1000, 200, t0 + 10_000);
  insRun.run('cr2', 'extract_role', 'succeeded', 1500, 300, t0 + 20_000);
  insRun.run('cr3', 'extract_owner', 'succeeded', 1200, 200, t0 + day + 10_000);
  insRun.run('cr4', 'extract_role', 'succeeded', 1400, 200, t0 + day + 20_000);
  insRun.run('cr5', 'extract_owner', 'skipped', null, null, t0 + day + 30_000);
  insRun.run('cr6', 'consolidate_tier2', 'succeeded', 800, 100, t0 + day + 40_000);
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 2 * day, repoRoot }));
  const ei = report.extraction_quality.extraction_integrity;
  assert.equal(ei.available, true);
  assert.equal(ei.extractions_total, 4);
  assert.equal(ei.verbatim_checked_n, 4);
  assert.equal(ei.verbatim_passed_n, 3);
  assert.equal(ei.verbatim_anchor_rate, 0.75);
  assert.equal(ei.secret_leak_count, 1);
  assert.equal(ei.secret_leak_rows, 1);
  assert.equal(ei.retraction_rate, 0.25);
  assert.equal(ei.promotion_rate, 0.25);
  assert.equal(ei.prefilter_dropped, 2);
  assert.equal(ei.prefilter_total, 4);
  assert.equal(ei.prefilter_drop_rate, 0.5);
  assert.equal(ei.calls_total, 4);
  assert.equal(ei.skipped_calls, 1);
  assert.equal(ei.calls_per_day, 2);

  // Sample extractions determinism and stratification
  const [s1, s2] = withReadOnly(dbPath, ro => [
    metrics.sampleExtractions(ro, { count: 4, fromMs: t0, toMs: t0 + 2 * day }),
    metrics.sampleExtractions(ro, { count: 4, fromMs: t0, toMs: t0 + 2 * day }),
  ]);
  assert.deepEqual(s1, s2, 'sampleExtractions must be deterministic');
  assert.equal(s1.available, true);
  assert.equal(s1.owner_extractions.length, 2);
  assert.equal(s1.role_extractions.length, 2);
  assert.equal(s1.prefilter_dropped.length, 2);
  assert.ok(s1.owner_extractions[0].context_before.includes('选方案 A'));
  assert.ok(!s1.role_extractions[1].summary.includes('sk-proj-Abc123def456Ghi789'), 'sample output must be scrubbed');
  const md = metrics.formatSampleExtractionsMarkdown(s1);
  assert.ok(md.includes('## Owner Extractions (2)'));
  assert.ok(md.includes('## Role / Project Extractions (2)'));
  assert.ok(md.includes('## Pre-filter Dropped Entries (2)'));
});

test('openReadOnlyDb sets temp_store=MEMORY and errors report the failing step', t => {
  const { db, dbPath } = createFixtureDb(t);
  db.close();
  withReadOnly(dbPath, ro => {
    // PRAGMA temp_store = MEMORY reports 2, preventing SQLITE_CANTOPEN temp file failures in read-only sandboxes.
    assert.equal(ro.prepare('PRAGMA temp_store').get().temp_store, 2);
  });

  assert.throws(
    () => metrics.openReadOnlyDb(path.join(path.dirname(dbPath), 'missing.db')),
    err => err.collabMetricsStep === 'open_db' && /step open_db failed/.test(err.message),
  );

  // Trigger a query failure inside a specific compute step and verify the step name is reported.
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-collab-step-'));
  t.after(() => fs.rmSync(brokenDir, { recursive: true, force: true }));
  const brokenPath = path.join(brokenDir, 'memory.db');
  const broken = new DatabaseSync(brokenPath);
  broken.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY);');
  broken.close();
  withReadOnly(brokenPath, ro => {
    assert.throws(
      () => metrics.computeMetrics(ro, { fromMs: 1000, toMs: 2000 }),
      err => err.collabMetricsStep === 'load_runs' && /step load_runs failed/.test(err.message),
    );
  });
});

test('role_result_reads aggregates structured run_facts and handles absent table safely', t => {
  const t0 = 1_700_000_000_000;
  const { db: bareDb, dbPath: barePath } = createFixtureDb(t);
  bareDb.close();
  const bareReport = withReadOnly(barePath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 10_000 }));
  assert.equal(bareReport.role_result_reads.available, false);
  assert.equal(bareReport.role_result_reads.total_reads, 0);
  assert.ok(bareReport.data_gaps.some(g => g.startsWith('role_result_reads_table_absent:')));

  const { db, dbPath, repoRoot } = createFullMemoryFixture(t);
  const insertFact = db.prepare(`
    INSERT INTO run_facts(id, run_id, provider_session_id, type, message_id, occurred_at, fact_json)
    VALUES (?, ?, NULL, 'role-result-read', ?, ?, ?)
  `);
  const samples = [
    { callId: 'c1', id: 'r1', found: true, source: 'finish-role', empty: false, at: t0 + 1000 },
    { callId: 'c2', id: 'r1', found: true, source: 'answer-file', empty: true, at: t0 + 2000 },
    { callId: 'c3', id: 'r2', found: false, source: 'not-found', empty: true, at: t0 + 3000 },
    { callId: 'c4', id: 'r3', found: true, source: 'memory', empty: false, at: t0 + 4000 },
    { callId: 'c5', id: 'r4', found: false, source: 'missing', empty: true, at: t0 + 5000 },
    // Outside window: must be excluded
    { callId: 'c6', id: 'r5', found: false, source: 'not-found', empty: true, at: t0 - 5000 },
  ];
  for (const f of samples) {
    insertFact.run(`rr:${f.id}:${f.callId}`, f.id, f.callId, f.at, JSON.stringify({ type: 'role-result-read', ...f }));
  }
  db.close();

  const report = withReadOnly(dbPath, ro => metrics.computeMetrics(ro, { fromMs: t0, toMs: t0 + 10_000, repoRoot }));
  const rrr = report.role_result_reads;
  assert.equal(rrr.available, true);
  assert.equal(rrr.total_reads, 5);
  assert.equal(rrr.found_count, 3);
  assert.equal(rrr.not_found_count, 2);
  assert.equal(rrr.not_found_rate, 0.4);
  assert.equal(rrr.empty_count, 3);
  assert.equal(rrr.found_empty_count, 1);
  assert.equal(rrr.empty_or_not_found_count, 3);
  assert.equal(rrr.empty_or_not_found_rate, 0.6);
  assert.equal(rrr.non_empty_count, 2);
  assert.equal(rrr.distinct_runs, 4);
  assert.deepEqual(rrr.by_source, { 'finish-role': 1, 'answer-file': 1, 'not-found': 1, memory: 1, missing: 1 });
  assert.equal(rrr.low_sample, true);
  const table = metrics.formatTable(report);
  assert.ok(table.includes('### Role Result Reads'));
  assert.ok(table.includes('non_empty=2, found_empty=1, not_found=2, empty_or_not_found=3'));
});
