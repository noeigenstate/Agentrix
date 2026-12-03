require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../scripts/wait.mjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const {
  consolidateStep, rebuildConsolidation, wipeConsolidation, clearRepoFilesCache,
} = require('../electron/features/memory/consolidate.cjs');
const {
  checkDailyBudget, extractOwnerBatch, recordConsolidationRun, retractExtraction,
} = require('../electron/features/memory/extract.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');

const memoryModule = require.resolve('../electron/features/memory/ipc.cjs');
const DAY = 24 * 60 * 60 * 1000;
const EVIDENCE_TABLES = [
  'meta', 'tasks', 'task_deps', 'task_events', 'runs', 'changes', 'change_files', 'change_links', 'change_tasks',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions',
  'timeline', 'timeline_aliases', 'rules', 'memory_writes', 'run_facts', 'search_keys',
];

function makeRepo(prefix = 'agentrix-ext-sched-') {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, prefix));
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

function snapshotEvidence(db) {
  return Object.fromEntries(EVIDENCE_TABLES.map(table => [
    table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  ]));
}

function createManualTimers() {
  let nextId = 1;
  const active = new Map();
  const history = [];
  return {
    timers: {
      setTimeout(fn, delay) {
        const id = nextId++;
        const entry = { id, fn, delay, cleared: false, fired: false };
        active.set(id, entry);
        history.push(entry);
        return { id, unref() {} };
      },
      clearTimeout(handle) {
        const entry = handle && active.get(handle.id);
        if (entry) { entry.cleared = true; active.delete(handle.id); }
      },
    },
    fireNext(delay) {
      const entry = [...active.values()].find(item => delay === undefined || item.delay === delay);
      assert.ok(entry, `expected an active timer${delay !== undefined ? ` (${delay}ms)` : ''}`);
      active.delete(entry.id);
      entry.fired = true;
      entry.fn();
      return entry;
    },
    history,
  };
}

function makeWorkerHarness({ userData, workerOpts = {}, runMemoryCall, findProject, projectDailyLimit, timers }) {
  const warnings = [];
  const workers = new Map();
  const memory = createMainMemory({
    userData,
    report: msg => warnings.push(msg),
    runMemoryCall,
    findProject,
    projectDailyLimit,
    timers,
    startWorker: requestSignal => {
      const thread = new Worker(memoryModule, {
        workerData: {
          memoryHost: true, userData, requestSignal,
          hasModelRunner: typeof runMemoryCall === 'function',
          consolidateIdleMs: 30, consolidateSliceGapMs: 10,
          extractIdleMs: 50,
          ...workerOpts,
        },
      });
      workers.set(thread, new Promise(resolve => thread.once('exit', () => { workers.delete(thread); resolve(); })));
      return thread;
    },
  });
  return {
    memory, warnings,
    async dispose() {
      await memory.flush(1500);
      for (const [thread, exited] of workers) { thread.ref(); await exited; }
    },
  };
}

function makeReceipt({
  agent = 'codex', model = 'gpt-6.2-sol', observedModel = 'gpt-6.2-sol', billingPath = 'subscription',
  fallbackIndex = 0, inputTokens = 150, cachedTokens = 20, outputTokens = 60, reportedCostUsd = 0.012,
  status = 'succeeded', attempts = [{ index: 0, agent: 'codex', model: 'gpt-6.2-sol', outcome: 'succeeded', reason: null, durationMs: 42 }],
} = {}) {
  const now = Date.now();
  return {
    seat: 'memory',
    configuredPrimary: { model: 'gpt-6.2-sol', effort: 'medium', fast: false },
    actual: { agent, model, observedModel, effort: 'medium', fast: false, billingPath },
    fallbackIndex,
    attempts,
    usage: { inputTokens, cachedTokens, outputTokens, reportedCostUsd, durationMs: 42 },
    startedAt: now - 42,
    endedAt: now,
    status,
  };
}

test('idle extraction triggers via worker-main message round-trip, scrubs secrets, prioritizes owner over role, and records receipt', async () => {
  const repo = makeRepo();
  const userData = path.join(repo.dir, 'app');
  const calls = [];
  const harness = makeWorkerHarness({
    userData,
    runMemoryCall: async req => {
      calls.push(req);
      const parsed = JSON.parse(req.prompt);
      if (req.jobKind === 'extract_owner') {
        return {
          ok: true,
          receipt: makeReceipt({ fallbackIndex: 1, agent: 'agy', model: 'gemini-4-neon', observedModel: 'gemini-4-neon', billingPath: 'subscription' }),
          text: JSON.stringify({
            extractions: parsed.turns.slice(0, 1).map(turn => ({
              category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
              topic_key: 'numeric-proof', title: 'Require numeric proof',
              summary: 'Always compare before/after numbers.',
              verbatim_quote: turn.body, source_type: 'timeline', source_id: turn.source_id,
            })),
          }),
        };
      }
      return {
        ok: true,
        receipt: makeReceipt({ agent: 'claude', model: 'claude-opus-5-5', observedModel: '', billingPath: 'api', fallbackIndex: 2 }),
        text: JSON.stringify({
          extractions: parsed.runs.slice(0, 1).map(run => ({
            category: 'project_fact', authority: 'model_inferred', scope_type: 'module',
            topic_key: 'role-fact', title: 'Role finding fact',
            summary: 'Captured role finding.',
            verbatim_quote: run.findings[0], source_type: 'run', source_id: run.source_id,
          })),
        }),
      };
    },
  });
  try {
    const project = { id: 'proj-idle-1', kind: 'local', path: repo.dir };
    const { dbPath } = resolveDbPath(repo.dir, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null });
    const now = Date.now();

    // Seed 3 high-value owner turns (one with a secret that must be scrubbed before model call) and 8 role runs.
    writer.appendTimeline({
      id: 'own-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '以后每次改动必须附前后数字对比，不要把 API_KEY=sk-proj-secret12345678 放进提示词', occurred_at: now - 3000,
    });
    writer.appendTimeline({
      id: 'own-2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '发版前禁止跳过记忆提取检查', occurred_at: now - 2000,
    });
    writer.appendTimeline({
      id: 'own-3', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '以后必须先跑模块边界检查再提交', occurred_at: now - 1000,
    });
    for (let i = 1; i <= 8; i++) {
      const { task_id } = writer.planTask({ title: 'Role task ' + i, description: 'Task ' + i, at: now - 5000 + i });
      writer.createRun({ run_id: 'role-run-' + i, task_id, seat: 'backend', agent: 'codex', at: now - 4000 + i });
      writer.finalizeRun({
        run_id: 'role-run-' + i, end_reason: 'exit', ended_at: now - 3000 + i,
        answer_text: 'Completed role task ' + i, findings: ['Important finding number ' + i],
      });
    }

    await harness.memory.openProjectMemory(project, 'handoff', {});
    await waitFor(() => calls.length >= 2, 'idle scheduler runs owner extraction then role extraction', 5000);

    // Owner dialogue must be prioritized ahead of role reports.
    assert.equal(calls[0].jobKind, 'extract_owner');
    assert.equal(calls[1].jobKind, 'extract_role');
    assert.equal(calls[0].projectId, 'proj-idle-1');
    assert.equal(calls[0].cwd, repo.dir);
    // Secret must be scrubbed via shared privacy-scrub before reaching runMemoryCall.
    assert.equal(calls[0].prompt.includes('sk-proj-secret12345678'), false);
    assert.equal(calls[0].prompt.includes('<secret>'), true);

    await waitFor(() => db.prepare('SELECT count(*) AS n FROM memory_extractions').get().n === 2, 'both extractions stored', 4000);

    // Verify consolidation_runs faithfully mirrors receipt fields and uses 'unreported' when model name is absent.
    const runs = db.prepare(`SELECT job_kind, actual_agent, actual_model, observed_model, billing_path, fallback_index,
      input_tokens, cached_tokens, output_tokens, reported_cost_usd, status FROM consolidation_runs ORDER BY started_at`).all();
    assert.equal(runs.length, 2);
    assert.deepEqual({ ...runs[0] }, {
      job_kind: 'extract_owner', actual_agent: 'agy', actual_model: 'gemini-4-neon', observed_model: 'gemini-4-neon',
      billing_path: 'subscription', fallback_index: 1, input_tokens: 150, cached_tokens: 20, output_tokens: 60,
      reported_cost_usd: 0.012, status: 'succeeded',
    });
    assert.equal(runs[1].job_kind, 'extract_role');
    assert.equal(runs[1].actual_model, 'claude-opus-5-5');
    assert.equal(runs[1].observed_model, 'unreported', 'Missing observedModel must be recorded as unreported, never configured model');
    assert.equal(runs[1].billing_path, 'api');
    assert.equal(runs[1].fallback_index, 2);

    const roleExt = db.prepare("SELECT model_id FROM memory_extractions WHERE category='project_fact'").get();
    assert.equal(roleExt.model_id, 'unreported');
    assert.deepEqual(harness.warnings, []);
  } finally {
    await harness.dispose();
    repo.cleanup();
  }
});

test('idle extraction triggers on 15-minute age rule for a single owner turn and skips gracefully when runMemoryCall is absent', async () => {
  const repo = makeRepo();
  const userData = path.join(repo.dir, 'app');
  const harness = makeWorkerHarness({ userData, runMemoryCall: undefined });
  try {
    const project = { id: 'proj-no-runner', kind: 'local', path: repo.dir };
    const { dbPath } = resolveDbPath(repo.dir, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null });

    // Only 1 owner turn, but older than 15 minutes -> triggers idle extraction, which skips cleanly with no_model_available.
    writer.appendTimeline({
      id: 'own-aged', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '以后必须保留所有离线测试结果', occurred_at: Date.now() - 20 * 60_000,
    });

    await harness.memory.openProjectMemory(project, 'handoff', {});
    await waitFor(() => db.prepare("SELECT count(*) AS n FROM consolidation_runs WHERE skip_reason='no_model_available'").get().n === 1,
      'missing runMemoryCall records skipped run', 4000);

    const row = db.prepare('SELECT job_kind, status, skip_reason, observed_model FROM consolidation_runs').get();
    assert.deepEqual({ ...row }, {
      job_kind: 'extract_owner', status: 'skipped', skip_reason: 'no_model_available', observed_model: 'unreported',
    });

    // Catch-up also skips quietly without throwing, and normal writes continue working.
    const catchUp = await harness.memory.extractCatchUp('proj-no-runner', { timeoutMs: 1000 });
    assert.deepEqual(catchUp, { ran: false, skipped: true, reason: 'no_model_available' });
    const writeRes = await harness.memory.openProjectMemory(project, 'write', {
      entries: [{ id: 'still-ok', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'native_event', body: 'ok' }],
    });
    assert.equal(writeRes.available, true);
    assert.deepEqual(harness.warnings, []);
  } finally {
    await harness.dispose();
    repo.cleanup();
  }
});

test('incoming memory request yields immediately and cancels an in-flight idle extraction LLM call', async () => {
  const repo = makeRepo();
  const userData = path.join(repo.dir, 'app');
  let startedCall, aborted = false, llmResolved = false;
  const callStarted = new Promise(resolve => { startedCall = resolve; });
  const releaseLlm = Promise.withResolvers();
  const harness = makeWorkerHarness({
    userData,
    workerOpts: { extractIdleMs: 40, extractMinOwnerTurns: 1 },
    runMemoryCall: ({ signal }) => {
      startedCall();
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      return releaseLlm.promise.then(res => { llmResolved = true; return res; });
    },
  });
  try {
    const project = { id: 'proj-cancel', kind: 'local', path: repo.dir };
    const { dbPath } = resolveDbPath(repo.dir, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null });
    writer.appendTimeline({
      id: 'own-c1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '以后必须先验证取消信号是否生效', occurred_at: Date.now() - 1000,
    });

    await harness.memory.openProjectMemory(project, 'handoff', {});
    await callStarted;

    // A new foreground request arrives while the idle LLM call is still unresolved.
    const res = await harness.memory.openProjectMemory(project, 'handoff', {});
    assert.ok(res && typeof res.markdown === 'string');
    assert.equal(llmResolved, false, 'foreground request completed without waiting for hung idle LLM');
    await waitFor(() => aborted, 'in-flight idle LLM signal is aborted on incoming request', 2000);

    // Cursor was not advanced and the cancelled call was audited as skipped/aborted.
    await waitFor(() => db.prepare("SELECT count(*) AS n FROM consolidation_runs WHERE status='skipped' AND skip_reason='aborted'").get().n >= 1,
      'cancelled idle extraction is audited as aborted', 2000);
    assert.equal(llmResolved, false, 'cancellation settled without waiting for hung idle LLM promise');
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_extractions').get().n, 0);
  } finally {
    releaseLlm.resolve({ ok: false, skipped: true, reason: 'aborted', receipt: makeReceipt({ status: 'skipped' }) });
    await harness.dispose();
    repo.cleanup();
  }
});

test('daily budget caps tier2 at 40%, prioritizes extraction, and always reserves 1 call for catch-up', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
  const addRun = (id, jobKind, status = 'succeeded') => recordConsolidationRun(db, {
    id, jobKind, status, inputItems: 1, outputItems: status === 'succeeded' ? 1 : 0, startedAt: now - 1000, endedAt: now,
  });

  // With dailyLimit=10: tier2Cap=4, catchUpReserve=1, backgroundLimit=9.
  // Pending extraction blocks tier2 first.
  assert.equal(checkDailyBudget(db, { jobKind: 'consolidate_tier2', dailyLimit: 10, hasPendingExtraction: true, now }).allowed, false);
  assert.equal(checkDailyBudget(db, { jobKind: 'consolidate_tier2', dailyLimit: 10, hasPendingExtraction: true, now }).reason, 'extraction_priority');

  // Skipped runs do not count against daily quota.
  addRun('skip-1', 'consolidate_tier2', 'skipped');
  addRun('skip-2', 'extract_owner', 'skipped');

  // 4 tier2 calls fill its 40% quota -> 5th tier2 denied, extraction still allowed.
  for (let i = 1; i <= 4; i++) addRun('t2-' + i, 'consolidate_tier2', 'succeeded');
  const tier2Fifth = checkDailyBudget(db, { jobKind: 'consolidate_tier2', dailyLimit: 10, now });
  assert.equal(tier2Fifth.allowed, false);
  assert.equal(tier2Fifth.reason, 'tier2_quota_reached');
  assert.equal(checkDailyBudget(db, { jobKind: 'extract_owner', dailyLimit: 10, now }).allowed, true);

  // 5 more extraction calls reach 9/10 -> 10th background call denied (catchup_reserved), catch-up IS allowed!
  for (let i = 1; i <= 5; i++) addRun('ex-' + i, 'extract_owner', 'succeeded');
  const bgTenth = checkDailyBudget(db, { jobKind: 'extract_owner', catchUp: false, dailyLimit: 10, now });
  assert.equal(bgTenth.allowed, false);
  assert.equal(bgTenth.reason, 'catchup_reserved');

  const catchUpTenth = checkDailyBudget(db, { jobKind: 'extract_owner', catchUp: true, dailyLimit: 10, now });
  assert.equal(catchUpTenth.allowed, true);

  // Once catch-up consumes the 10th slot, daily limit is reached for all jobs.
  addRun('ex-catchup', 'extract_owner', 'succeeded');
  assert.equal(checkDailyBudget(db, { jobKind: 'extract_owner', catchUp: true, dailyLimit: 10, now }).allowed, false);
  assert.equal(checkDailyBudget(db, { jobKind: 'extract_owner', catchUp: true, dailyLimit: 10, now }).reason, 'daily_limit_reached');
});

test('consolidateStep maintains extractions (topic dedupe, stale fact, fulfilled/expired commitment, owner rule_candidate) without touching rules', t => {
  clearRepoFilesCache();
  const repo = makeRepo();
  const { dbPath } = resolveDbPath(repo.dir, { create: true });
  const db = openMemoryDb(dbPath);
  t.after(() => { try { db.close(); } finally { repo.cleanup(); } });

  const writer = createMemoryWriter(db, { spoolDir: null });
  const c1 = gitCommit(repo.dir, { 'src/live.js': 'export const a = 1;\n', 'src/gone.js': 'export const b = 2;\n' }, 'init');
  const c2 = gitCommit(repo.dir, { 'src/gone.js': null }, 'delete gone.js');
  assert.notEqual(c1, c2);

  const now = Date.now();
  const tAcc = writer.planTask({ task_id: 'task-accepted', title: 'Ship feature', description: 'Deliver it', at: now - 5 * DAY }).task_id;
  db.prepare("UPDATE tasks SET status='accepted', realized_state='accepted', updated_at=? WHERE id=?").run(now - DAY, tAcc);
  const tActive = writer.planTask({ task_id: 'task-recent', title: 'Active work', description: 'In progress', at: now - 20 * DAY }).task_id;
  db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(now - 2 * DAY, tActive);

  writer.appendTimeline({ id: 'tl-req-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: '以后默认用严格校验方案一', occurred_at: now - 3000 });
  writer.appendTimeline({ id: 'tl-req-2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: '改成默认用严格校验方案二', occurred_at: now - 1000 });
  writer.appendTimeline({ id: 'tl-corr-1', kind: 'owner_stop', speaker_kind: 'owner', provenance: 'intervention_ipc', body: '不对，绝不能跳过权限检查', occurred_at: now - 500 });

  const insertExt = row => db.prepare(`INSERT INTO memory_extractions
    (id,category,authority,status,scope_type,scope_seat,scope_paths_json,topic_key,title,summary,verbatim_quote,
     source_type,source_id,source_at,meta_json,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.category, row.authority, 'active', row.scope_type ?? 'project', row.scope_seat ?? null,
    JSON.stringify(row.paths ?? []), row.topic_key ?? null, row.title, row.summary, row.quote,
    row.source_type, row.source_id, row.source_at, JSON.stringify(row.meta ?? {}),
    row.expires_at ?? null, row.created_at ?? row.source_at, row.source_at,
  );

  // 1) Duplicate same-topic owner_requirement (older vs newer)
  insertExt({
    id: 'ext-dup-old', category: 'owner_requirement', authority: 'owner_said', topic_key: 'validation-mode',
    title: 'Validation plan 1', summary: 'Use plan 1', quote: '以后默认用严格校验方案一',
    source_type: 'timeline', source_id: 'tl-req-1', source_at: now - 3000,
  });
  insertExt({
    id: 'ext-dup-new', category: 'owner_requirement', authority: 'owner_said', topic_key: 'validation-mode',
    title: 'Validation plan 2', summary: 'Use plan 2', quote: '改成默认用严格校验方案二',
    source_type: 'timeline', source_id: 'tl-req-2', source_at: now - 1000,
  });
  // 2) Owner correction -> should generate rule_candidate digest
  insertExt({
    id: 'ext-corr', category: 'owner_correction', authority: 'owner_said', topic_key: 'perm-check',
    title: 'Never skip permission check', summary: 'Always verify permissions.', quote: '不对，绝不能跳过权限检查',
    source_type: 'timeline', source_id: 'tl-corr-1', source_at: now - 500,
  });
  // 3) project_fact with deleted path vs live path
  insertExt({
    id: 'ext-fact-gone', category: 'project_fact', authority: 'model_inferred', topic_key: 'gone-file',
    paths: ['src/gone.js'], title: 'Old helper', summary: 'Helper lives in src/gone.js', quote: 'src/gone.js helper',
    source_type: 'timeline', source_id: 'tl-req-1', source_at: now - 2000,
  });
  insertExt({
    id: 'ext-fact-live', category: 'project_fact', authority: 'model_inferred', topic_key: 'live-file',
    paths: ['src/live.js'], title: 'Live helper', summary: 'Helper lives in src/live.js', quote: 'src/live.js helper',
    source_type: 'timeline', source_id: 'tl-req-1', source_at: now - 2000,
  });
  // 4) open_commitment: accepted task -> fulfilled; >14d stale -> stale; old but active task -> stays active
  insertExt({
    id: 'ext-comm-done', category: 'open_commitment', authority: 'model_inferred', topic_key: 'ship-it',
    title: 'Ship feature', summary: 'Will deliver task-accepted', quote: 'deliver task',
    source_type: 'task', source_id: tAcc, source_at: now - 5 * DAY, expires_at: now + 9 * DAY,
  });
  insertExt({
    id: 'ext-comm-old', category: 'open_commitment', authority: 'model_inferred', topic_key: 'old-todo',
    title: 'Forgotten todo', summary: 'Old unlinked promise', quote: 'forgotten todo',
    source_type: 'timeline', source_id: 'tl-req-1', source_at: now - 16 * DAY, expires_at: now - 2 * DAY,
  });
  insertExt({
    id: 'ext-comm-progress', category: 'open_commitment', authority: 'model_inferred', topic_key: 'recent-todo',
    title: 'Active promise', summary: 'Still moving forward', quote: 'still moving',
    source_type: 'task', source_id: tActive, source_at: now - 20 * DAY, expires_at: now - 6 * DAY,
  });

  // Run with skipGit: true first -> project_fact with deleted path stays active (SSH skips local repo check).
  const sshRes = consolidateStep(db, { now, skipGit: true });
  assert.equal(sshRes.ok, true);
  assert.equal(db.prepare("SELECT status FROM memory_extractions WHERE id='ext-fact-gone'").get().status, 'active');

  // Now run locally (with Git) -> stale project_fact is caught!
  const localRes = consolidateStep(db, { now: now + 100 });
  assert.equal(localRes.ok, true);

  const statusOf = id => db.prepare('SELECT status, superseded_by FROM memory_extractions WHERE id=?').get(id);
  assert.deepEqual({ ...statusOf('ext-dup-old') }, { status: 'superseded', superseded_by: 'ext-dup-new' });
  assert.equal(statusOf('ext-dup-new').status, 'active');
  assert.equal(db.prepare("SELECT extraction_id FROM extraction_search_index WHERE extraction_id='ext-dup-old'").get(), undefined);
  assert.equal(statusOf('ext-fact-gone').status, 'stale');
  assert.equal(statusOf('ext-fact-live').status, 'active');
  assert.equal(statusOf('ext-comm-done').status, 'fulfilled');
  assert.equal(statusOf('ext-comm-old').status, 'stale');
  assert.equal(statusOf('ext-comm-progress').status, 'active');

  // Owner-said active requirement (survivor) and correction generated rule_candidate digests; formal rules table untouched!
  const candidates = db.prepare("SELECT scope_key, meta_json FROM memory_digests WHERE kind='rule_candidate' ORDER BY scope_key").all();
  const extIds = candidates.map(c => JSON.parse(c.meta_json).extraction_id).sort();
  assert.deepEqual(extIds, ['ext-corr', 'ext-dup-new']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM rules').get().n, 0);
});

test('wipeConsolidation clears extraction tables too, and rebuildConsolidation never resurrects retracted items', async t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db, { spoolDir: null });
  const now = Date.now();
  writer.appendTimeline({ id: 'rb-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: '以后禁止修改版本号', occurred_at: now - 2000 });
  writer.appendTimeline({ id: 'rb-2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: '以后必须运行提取测试', occurred_at: now - 1000 });

  const mockModel = async () => ({
    ok: true,
    receipt: makeReceipt(),
    text: JSON.stringify({
      extractions: [
        {
          category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
          topic_key: 'no-bump', title: 'No version bump', summary: 'Do not bump version.',
          verbatim_quote: '以后禁止修改版本号', source_type: 'timeline', source_id: 'rb-1',
        },
        {
          category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
          topic_key: 'run-tests', title: 'Run extract tests', summary: 'Always run extract tests.',
          verbatim_quote: '以后必须运行提取测试', source_type: 'timeline', source_id: 'rb-2',
        },
      ],
    }),
  });

  const first = await extractOwnerBatch(db, { skipGit: true, now: () => now, runModel: mockModel });
  assert.equal(first.inserted, 2);
  consolidateStep(db, { now, skipGit: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_digests WHERE kind='rule_candidate'").get().n, 2);

  // Retract rb-1's extraction -> appends owner decision feedback in timeline.
  const retractedId = db.prepare("SELECT id FROM memory_extractions WHERE source_id='rb-1'").get().id;
  retractExtraction(db, { extractionId: retractedId, reason: '不需要记住这条', now: now + 100 });
  const evidenceBeforeWipe = snapshotEvidence(db);

  // wipeConsolidation must clear BOTH consolidation and extraction tables.
  assert.deepEqual(wipeConsolidation(db), { ok: true, error: null });
  for (const table of ['memory_digests', 'memory_annotations', 'consolidation_state', 'memory_extractions', 'memory_extraction_sources', 'extraction_search_index', 'consolidation_runs']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, `${table} must be empty after wipeConsolidation`);
  }
  assert.deepEqual(snapshotEvidence(db), evidenceBeforeWipe);

  // Full rebuild with model re-extracts rb-2 and skips retracted rb-1; rebuilds rule_candidate for rb-2 only.
  const rebuilt = await rebuildConsolidation(db, { skipGit: true, now: now + 200, runModel: mockModel });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.extractedOwner, 1);
  assert.equal(rebuilt.retractedSkipped, 1);
  assert.deepEqual(db.prepare('SELECT source_id FROM memory_extractions').all().map(r => r.source_id), ['rb-2']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_digests WHERE kind='rule_candidate'").get().n, 1);
  assert.deepEqual(snapshotEvidence(db), evidenceBeforeWipe);
});

test('extractCatchUp runs owner extraction by projectId and returns quietly on timeout without hanging or stalling flush', async () => {
  const repo = makeRepo();
  const userData = path.join(repo.dir, 'app');
  const clock = createManualTimers();
  let mode = 'succeed';
  let abortedOnTimeout = false;
  let hangResolved = false;
  const hangStarted = Promise.withResolvers();
  const releaseHang = Promise.withResolvers();
  const harness = makeWorkerHarness({
    userData,
    timers: clock.timers,
    workerOpts: { extractIdleMs: 60_000 },
    runMemoryCall: req => {
      if (mode === 'hang') {
        req.signal.addEventListener('abort', () => { abortedOnTimeout = true; }, { once: true });
        hangStarted.resolve();
        return releaseHang.promise.then(res => { hangResolved = true; return res; });
      }
      const parsed = JSON.parse(req.prompt);
      return Promise.resolve({
        ok: true,
        receipt: makeReceipt(),
        text: JSON.stringify({
          extractions: parsed.turns.map(t => ({
            category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
            topic_key: 'catchup-' + t.source_id, title: 'Catch-up decision',
            summary: 'Owner decision captured before lead switch.',
            verbatim_quote: t.body, source_type: 'timeline', source_id: t.source_id,
          })),
        }),
      });
    },
  });
  try {
    const project = { id: 'proj-catchup', kind: 'local', path: repo.dir };
    const { dbPath } = resolveDbPath(repo.dir, { create: true });
    using db = openMemoryDb(dbPath);
    const writer = createMemoryWriter(db, { spoolDir: null });
    writer.appendTimeline({
      id: 'cu-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '以后换总指挥前必须先做一次补做提取', occurred_at: Date.now() - 1000,
    });

    // Open project once so createMainMemory remembers projectId -> project mapping.
    await harness.memory.openProjectMemory(project, 'handoff', {});
    const okRes = await harness.memory.extractCatchUp('proj-catchup', { timeoutMs: 3000 });
    assert.equal(okRes.ran, true);
    assert.equal(okRes.skipped, false);
    assert.equal(okRes.inserted, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM memory_extractions WHERE source_id='cu-1'").get().n, 1);

    // Now test timeout with a hung model call: firing the exact timeoutMs deadline aborts signal and returns quietly.
    mode = 'hang';
    writer.appendTimeline({
      id: 'cu-2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
      body: '以后超时不能卡住切换总指挥', occurred_at: Date.now(),
    });
    const timedPromise = harness.memory.extractCatchUp('proj-catchup', { timeoutMs: 120 });
    await hangStarted.promise;
    const deadlineTimer = clock.fireNext(120);
    const timed = await timedPromise;
    assert.deepEqual(timed, { ran: false, skipped: true, reason: 'timeout' });
    assert.equal(abortedOnTimeout, true);
    assert.equal(deadlineTimer.delay, 120);
    assert.equal(hangResolved, false, 'extractCatchUp returned on timeout without waiting for hung LLM');

    // Shutdown/flush completes on its own (cap timer cleared without firing) without waiting for the hung LLM.
    const beforeFlush = clock.history.length;
    await harness.dispose();
    const flushTimers = clock.history.slice(beforeFlush);
    assert.equal(flushTimers.length, 1);
    assert.equal(flushTimers[0].delay, 1500);
    assert.equal(flushTimers[0].fired, false, 'flush finished without hitting the timeout cap');
    assert.equal(flushTimers[0].cleared, true, 'flush cleared its timeout cap after draining');
    assert.equal(hangResolved, false, 'flush did not stall waiting on hung LLM promise');
  } finally {
    releaseHang.resolve({ ok: false, skipped: true, reason: 'aborted', receipt: makeReceipt({ status: 'skipped' }) });
    await harness.dispose();
    repo.cleanup();
  }
});
