const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const {
  filterOwnerTurn, filterRoleRun, isDecisionPrompt, isVerbatimSubstring,
  selectOwnerCandidates, selectRoleCandidates,
} = require('../electron/features/memory/extract-filter.cjs');
const {
  extractOwnerBatch, extractRoleBatch, getState, pendingExtractionStats, retractExtraction, setState, wipeExtractions,
} = require('../electron/features/memory/extract.cjs');

const EVIDENCE_TABLES = [
  'meta', 'tasks', 'task_deps', 'task_events', 'runs', 'changes', 'change_files', 'change_links', 'change_tasks',
  'checks', 'check_files', 'bugs', 'bug_files', 'bug_events', 'bug_protections', 'bug_regressions',
  'timeline', 'timeline_aliases', 'rules', 'memory_writes', 'run_facts', 'search_keys',
];

function makeRepo() {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentrix-extract-'));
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

function openFixture(t, { git = false } = {}) {
  if (!git) {
    const db = openMemoryDb(':memory:');
    t.after(() => db.close());
    return { db, write: createMemoryWriter(db, { spoolDir: null }), dir: null };
  }
  const repo = makeRepo();
  const { dbPath } = resolveDbPath(repo.dir, { create: true });
  const db = openMemoryDb(dbPath);
  t.after(() => {
    try { db.close(); } finally { repo.cleanup(); }
  });
  return { db, write: createMemoryWriter(db, { spoolDir: null }), dir: repo.dir };
}

const plain = rows => rows.map(row => ({ ...row }));

function snapshotEvidence(db) {
  return Object.fromEntries(EVIDENCE_TABLES.map(table => [
    table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  ]));
}

// Local test stub matching the injected scrubText(text, { homes, users, hosts }) signature.
function stubScrub(text, { homes = [], users = [], hosts = [] } = {}) {
  let out = String(text ?? '');
  const findings = {};
  const swap = (re, kind, rep) => {
    out = out.replace(re, (...args) => {
      findings[kind] = (findings[kind] || 0) + 1;
      return typeof rep === 'function' ? rep(...args) : rep;
    });
  };
  swap(/\b(?:sk-[\w-]{8,}|ghp_\w{8,})\b/g, 'secret', '<secret>');
  swap(/(password|api_key|token|密码|密钥)([ \t]*(?:=|[:：]|是)[ \t]*)([^\s,;]+)/gi, 'secret', (_m, k, sep) => k + sep + '<secret>');
  swap(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, 'email', '<email>');
  for (const h of homes) if (h) swap(new RegExp(h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'home', '<home>');
  for (const u of users) if (u) swap(new RegExp(u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'user', '<user>');
  for (const host of hosts) if (host) swap(new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'host', '<host>');
  return { text: out, findings };
}

test('pre-filter keeps short replies after orchestrator questions and drops standalone chitchat and noise', () => {
  assert.equal(isDecisionPrompt('@主人 请拍板：选方案 A 还是方案 B？'), true);
  assert.equal(isDecisionPrompt('建议采用增量建表，请确认'), true);
  assert.equal(isDecisionPrompt('已完成代码修改并跑通测试。'), false);

  // Short replies immediately after a question MUST be kept.
  for (const body of ['A', '同意', '好的', 'B']) {
    const res = filterOwnerTurn(
      { id: 't1', kind: 'owner_ask', speaker_kind: 'owner', body },
      { previousOrchestratorReply: '@主人 方案 A 还是 B？' },
    );
    assert.equal(res.keep, true, `expected keep for "${body}" after question`);
    assert.equal(res.reason, 'reply_to_question');
  }

  // Standalone chitchat, progress checks, slash commands, internal notices and empty bodies are dropped.
  for (const body of ['你好', '发布了吗', '如何了', '继续', '好的', 'ok', '/status', '/usage']) {
    const res = filterOwnerTurn(
      { id: 't2', kind: 'owner_ask', speaker_kind: 'owner', body },
      { previousOrchestratorReply: '已完成构建。' },
    );
    assert.equal(res.keep, false, `expected drop for standalone "${body}"`);
  }

  assert.equal(filterOwnerTurn({ id: 't3', kind: 'system_notice', speaker_kind: 'system', body: '必须执行' }).keep, false);
  assert.equal(filterOwnerTurn({ id: 't4', kind: 'owner_ask', speaker_kind: 'owner', body: '   ' }).keep, false);
  assert.equal(filterOwnerTurn({ id: 't5', kind: 'owner_ask', speaker_kind: 'owner', body: '[Agentrix] Role run done' }).keep, false);
  assert.equal(filterOwnerTurn({ id: 't6', kind: 'owner_ask', speaker_kind: 'owner', body: '以后必须测完再交', metadata_json: '{"internalKind":"role_wake"}' }).keep, false);
  assert.equal(filterOwnerTurn({ id: 't7', kind: 'owner_ask', speaker_kind: 'owner', body: '必须保留' }, { isSuperseded: true }).keep, false);
  assert.equal(filterOwnerTurn({ id: 't8', kind: 'owner_ask', speaker_kind: 'owner', body: '必须保留' }, { alreadyExtracted: true }).keep, false);

  // Directive keywords, stops, interventions, long substantive text, and short non-noise are kept.
  assert.equal(filterOwnerTurn({ id: 't9', kind: 'owner_ask', speaker_kind: 'owner', body: '取消@上限' }).keep, true);
  assert.equal(filterOwnerTurn({ id: 't10', kind: 'owner_ask', speaker_kind: 'owner', body: '这个可以删掉' }).keep, true);
  assert.equal(filterOwnerTurn({ id: 't11', kind: 'owner_stop', speaker_kind: 'owner', body: '停' }).keep, true);
  assert.equal(filterOwnerTurn({ id: 't12', kind: 'owner_intervention', speaker_kind: 'owner', body: '换写法' }).keep, true);
  assert.equal(filterOwnerTurn({ id: 't13', kind: 'owner_ask', speaker_kind: 'owner', body: '先修内存泄漏' }).keep, true);
  assert.equal(filterOwnerTurn({ id: 't14', kind: 'owner_ask', speaker_kind: 'owner', body: 'https://example.invalid/a/b/c' }).keep, false);
});

test('role pre-filter skips trivial small/aborted runs and prioritizes findings and unverified items', t => {
  const { db, write } = openFixture(t);
  const addRun = (id, opts) => {
    const { task_id } = write.planTask({ title: 'Task ' + id, description: 'Desc ' + id });
    write.createRun({ run_id: id, task_id, seat: 'backend', agent: 'codex', small: opts.small ? 1 : 0 });
    write.finalizeRun({
      run_id: id, end_reason: opts.end_reason ?? 'exit', ended_at: opts.ended_at,
      answer_text: opts.answer_text ?? null, findings: opts.findings ?? [], unverified: opts.unverified ?? [],
    });
  };
  addRun('run-small-empty', { small: true, ended_at: 100, answer_text: 'Quick edit done.' });
  addRun('run-killed-empty', { ended_at: 110, end_reason: 'killed', answer_text: null });
  addRun('run-answer-only', { ended_at: 120, answer_text: 'Implemented the endpoint cleanly.' });
  addRun('run-findings', { ended_at: 130, answer_text: 'Done.', findings: ['SQLite busy_timeout resets on reconnect'] });
  addRun('run-both', { ended_at: 140, answer_text: 'Done.', findings: ['WAL checkpoint needs TRUNCATE'], unverified: ['macOS path check'] });

  assert.equal(filterRoleRun({ ended_at: null }).keep, false);
  const sel = selectRoleCandidates(db, { limit: 12 });
  assert.deepEqual(sel.candidates.map(c => c.run.id), ['run-both', 'run-findings', 'run-answer-only']);
  assert.equal(sel.skipped.small_without_findings, 1);
  assert.equal(sel.skipped.empty, 1);
});

test('all five categories store with sources, audit run, unchanged evidence tables and zero rules writes', async t => {
  const { db, write } = openFixture(t, { git: true });
  const session = 'sess-1';
  write.appendTimeline({
    id: 'reply-q1', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude',
    provider_session_id: session, body: '@主人 请拍板：选项 A 增量建表，选项 B 升版本号？', provenance: 'native_event', occurred_at: 1000,
  });
  write.appendTimeline({
    id: 'ask-dec', kind: 'owner_ask', speaker_kind: 'owner', provider_session_id: session,
    body: '选A', provenance: 'ipc_send', occurred_at: 1010,
  });
  write.appendTimeline({
    id: 'ask-req', kind: 'owner_ask', speaker_kind: 'owner', provider_session_id: session,
    body: '以后改完必须用数字对比前后效果', provenance: 'ipc_send', occurred_at: 1020,
  });
  write.appendTimeline({
    id: 'stop-corr', kind: 'owner_stop', speaker_kind: 'owner', provider_session_id: session,
    body: '不对，角色内部对话不要在群聊里刷屏', provenance: 'intervention_ipc', occurred_at: 1030,
  });
  const { task_id } = write.planTask({ title: 'Extract schema', description: 'Add extraction tables' });
  write.createRun({ run_id: 'run-fact-1', task_id, seat: 'backend', agent: 'codex' });
  write.finalizeRun({
    run_id: 'run-fact-1', end_reason: 'exit', ended_at: 1040, answer_text: 'Added extraction tables.',
    findings: ['extraction_search_index uses trigram tokenizer and only indexes active rows'],
    unverified: ['Pending Step 2 scheduler integration before release'],
  });

  const evidenceBefore = snapshotEvidence(db);

  const ownerRes = await extractOwnerBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    now: () => 2000,
    runModel: async () => ({
      ok: true,
      receipt: { actualAgent: 'codex', actualModel: 'model-a', observedModel: 'model-a', inputTokens: 120, outputTokens: 80 },
      text: JSON.stringify({
        extractions: [
          {
            category: 'owner_decision', authority: 'owner_said', scope_type: 'module',
            scope_paths: ['electron/features/memory/db.cjs'], topic_key: 'schema-migration',
            title: 'Use in-place v5 table additions', summary: 'Owner chose option A: add extraction tables in place on v5.',
            verbatim_quote: '选A', source_type: 'timeline', source_id: 'ask-dec', context_source_ids: ['reply-q1'],
          },
          {
            category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
            topic_key: 'numeric-comparison', title: 'Numeric before/after comparison',
            summary: 'Always provide numeric before/after metrics after changes.',
            verbatim_quote: '以后改完必须用数字对比前后效果', source_type: 'timeline', source_id: 'ask-req',
          },
          {
            category: 'owner_correction', authority: 'owner_said', scope_type: 'workflow',
            topic_key: 'no-internal-chatter', title: 'Keep internal role chatter out of group chat',
            summary: 'Do not flood the main group chat with internal role-to-role messages.',
            verbatim_quote: '不对，角色内部对话不要在群聊里刷屏', source_type: 'timeline', source_id: 'stop-corr',
          },
        ],
      }),
    }),
  });
  assert.equal(ownerRes.ok, true);
  assert.equal(ownerRes.inserted, 3);

  const roleRes = await extractRoleBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    now: () => 2100,
    runModel: async () => ({
      ok: true,
      receipt: { actualAgent: 'codex', actualModel: 'model-a', observedModel: 'model-a' },
      text: JSON.stringify({
        extractions: [
          {
            category: 'project_fact', authority: 'model_inferred', scope_type: 'module',
            scope_paths: ['electron/features/memory/db.cjs'], topic_key: 'fts-trigram',
            title: 'Active-only trigram extraction FTS', summary: 'extraction_search_index only indexes active extraction rows.',
            verbatim_quote: 'extraction_search_index uses trigram tokenizer and only indexes active rows',
            source_type: 'run', source_id: 'run-fact-1',
          },
          {
            category: 'open_commitment', authority: 'model_inferred', scope_type: 'module',
            scope_paths: ['electron/features/memory/ipc.cjs'], topic_key: 'step2-scheduler',
            title: 'Wire idle scheduler in Step 2', summary: 'Scheduler integration remains pending before release.',
            verbatim_quote: 'Pending Step 2 scheduler integration before release',
            source_type: 'run', source_id: 'run-fact-1',
          },
        ],
      }),
    }),
  });
  assert.equal(roleRes.ok, true);
  assert.equal(roleRes.inserted, 2);

  const rows = db.prepare('SELECT id, category, authority, status, source_type, source_id FROM memory_extractions ORDER BY created_at, id').all();
  assert.equal(rows.length, 5);
  assert.deepEqual(new Set(rows.map(r => r.category)), new Set([
    'owner_decision', 'owner_requirement', 'owner_correction', 'project_fact', 'open_commitment',
  ]));

  // Every extraction has a primary source, and the short decision also has a context source pointing to reply-q1.
  for (const row of rows) {
    const primary = db.prepare("SELECT * FROM memory_extraction_sources WHERE extraction_id=? AND role='primary'").all(row.id);
    assert.equal(primary.length, 1);
  }
  const shortDec = rows.find(r => r.category === 'owner_decision');
  assert.equal(shortDec.authority, 'owner_said');
  const ctxSrc = db.prepare("SELECT source_id FROM memory_extraction_sources WHERE extraction_id=? AND role='context'").all(shortDec.id);
  assert.deepEqual(ctxSrc.map(s => s.source_id), ['reply-q1']);

  // Audit rows recorded in consolidation_runs, never in tasks/runs; rules stays 0; evidence tables row-for-row unchanged.
  assert.equal(db.prepare('SELECT count(*) AS n FROM consolidation_runs').get().n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM rules').get().n, 0);
  assert.deepEqual(snapshotEvidence(db), evidenceBefore);
});

test('validation enforces verbatim match, proven owner source, and short-decision context gate', async t => {
  const { db, write } = openFixture(t);
  write.appendTimeline({
    id: 'owner-real', kind: 'owner_ask', speaker_kind: 'owner',
    body: '发版前必须跑完\t内存   数据库测试', provenance: 'ipc_send', occurred_at: 1000,
  });
  write.appendTimeline({
    id: 'unknown-input', kind: 'session_input', speaker_kind: 'unknown',
    body: '以后禁止跳过类型检查', provenance: 'transcript_backfill', occurred_at: 1010,
  });
  write.appendTimeline({
    id: 'short-no-ctx', kind: 'owner_ask', speaker_kind: 'owner',
    body: '同意', provenance: 'ipc_send', occurred_at: 1020,
  });

  // Confirm whitespace normalization helper directly.
  assert.equal(isVerbatimSubstring('发版前必须跑完 内存 数据库测试', '发版前必须跑完\t内存   数据库测试'), true);

  const res = await extractOwnerBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    now: () => 3000,
    runModel: async () => ({
      ok: true,
      text: JSON.stringify({
        extractions: [
          // 1) Paraphrased quote -> must NOT become owner_said (dropped as non_verbatim).
          {
            category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
            title: 'Paraphrased', summary: 'Run tests before release',
            verbatim_quote: '发版前应该跑内存测试', source_type: 'timeline', source_id: 'owner-real',
          },
          // 2) Exact substring after whitespace normalization -> passes as owner_said.
          {
            category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
            title: 'Exact normalized quote', summary: 'Run memory db tests before release',
            verbatim_quote: '发版前必须跑完 内存 数据库测试', source_type: 'timeline', source_id: 'owner-real',
          },
          // 3) Unproven session_input -> NEVER owner_said (downgraded to model_inferred).
          {
            category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
            title: 'Unproven source', summary: 'Never skip typecheck',
            verbatim_quote: '以后禁止跳过类型检查', source_type: 'timeline', source_id: 'unknown-input',
          },
          // 4) Short decision without preceding orchestrator_reply -> downgraded to model_inferred.
          {
            category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
            title: 'Ambiguous yes', summary: 'Agreed without context',
            verbatim_quote: '同意', source_type: 'timeline', source_id: 'short-no-ctx',
          },
        ],
      }),
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.dropped.non_verbatim, 1);
  assert.equal(res.downgraded.unproven_source, 1);
  assert.equal(res.downgraded.short_decision_no_context, 1);

  const stored = plain(db.prepare('SELECT source_id, authority, verbatim_quote FROM memory_extractions ORDER BY source_id').all());
  assert.deepEqual(stored, [
    { source_id: 'owner-real', authority: 'owner_said', verbatim_quote: '发版前必须跑完 内存 数据库测试' },
    { source_id: 'short-no-ctx', authority: 'model_inferred', verbatim_quote: '同意' },
    { source_id: 'unknown-input', authority: 'model_inferred', verbatim_quote: '以后禁止跳过类型检查' },
  ]);
});

test('supersedes marks older extraction as superseded with invalidated_by source without deleting it', async t => {
  const { db, write } = openFixture(t);
  write.appendTimeline({
    id: 'ask-old', kind: 'owner_ask', speaker_kind: 'owner',
    body: '以后默认用方案A处理日志', provenance: 'ipc_send', occurred_at: 1000,
  });
  const first = await extractOwnerBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    now: () => 2000,
    runModel: async () => ({
      ok: true,
      text: JSON.stringify({
        extractions: [{
          category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
          topic_key: 'log-policy', title: 'Use plan A for logs', summary: 'Default to plan A for logging.',
          verbatim_quote: '以后默认用方案A处理日志', source_type: 'timeline', source_id: 'ask-old',
        }],
      }),
    }),
  });
  const oldId = first.insertedIds[0];

  // Try an earlier-timestamped source trying to supersede oldId -> must be ignored.
  write.appendTimeline({
    id: 'ask-earlier', kind: 'owner_ask', speaker_kind: 'owner',
    body: '以前说过禁止用方案A处理日志', provenance: 'ipc_send', occurred_at: 500,
  });
  await extractOwnerBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    now: () => 2500,
    runModel: async () => ({
      ok: true,
      text: JSON.stringify({
        extractions: [{
          category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
          topic_key: 'log-policy', title: 'Older note', summary: 'Earlier statement',
          verbatim_quote: '以前说过禁止用方案A处理日志', source_type: 'timeline', source_id: 'ask-earlier',
          supersedes: [oldId],
        }],
      }),
    }),
  });
  assert.equal(db.prepare('SELECT status FROM memory_extractions WHERE id=?').get(oldId).status, 'active');

  // Newer source supersedes oldId -> old row kept with status='superseded', superseded_by=newId, invalidated_by source, removed from FTS.
  write.appendTimeline({
    id: 'ask-new', kind: 'owner_ask', speaker_kind: 'owner',
    body: '改成方案B处理日志，不用方案A了', provenance: 'ipc_send', occurred_at: 3000,
  });
  const second = await extractOwnerBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    now: () => 3500,
    runModel: async () => ({
      ok: true,
      text: JSON.stringify({
        extractions: [{
          category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
          topic_key: 'log-policy', title: 'Switch to plan B for logs', summary: 'Use plan B instead of plan A.',
          verbatim_quote: '改成方案B处理日志，不用方案A了', source_type: 'timeline', source_id: 'ask-new',
          supersedes: [oldId],
        }],
      }),
    }),
  });
  assert.equal(second.superseded, 1);
  const newId = second.insertedIds[0];
  const oldRow = { ...db.prepare('SELECT id, status, superseded_by FROM memory_extractions WHERE id=?').get(oldId) };
  assert.deepEqual(oldRow, { id: oldId, status: 'superseded', superseded_by: newId });

  const invalidated = plain(db.prepare("SELECT source_type, source_id FROM memory_extraction_sources WHERE extraction_id=? AND role='invalidated_by'").all(oldId));
  assert.deepEqual(invalidated, [{ source_type: 'timeline', source_id: 'ask-new' }]);
  assert.equal(db.prepare("SELECT extraction_id FROM extraction_search_index WHERE extraction_id=?").get(oldId), undefined);
  assert.equal(db.prepare("SELECT extraction_id FROM extraction_search_index WHERE extraction_id=?").get(newId).extraction_id, newId);
});

test('sensitive content is scrubbed before model and storage, and placeholder-only items are dropped', async t => {
  const { db, write } = openFixture(t);
  const fakeHome = '/Users/example-dev';
  const fakeHost = 'deploy-box.internal';
  write.appendTimeline({
    id: 'ask-secret-only', kind: 'owner_ask', speaker_kind: 'owner',
    body: '记住 API_KEY=sk-proj-1234567890abcdef', provenance: 'ipc_send', occurred_at: 1000,
  });
  write.appendTimeline({
    id: 'ask-mixed', kind: 'owner_ask', speaker_kind: 'owner',
    body: `发版前必须先清理 ${fakeHome} 和 ${fakeHost} 上的临时缓存`, provenance: 'ipc_send', occurred_at: 1010,
  });

  let seenPrompt = '';
  const res = await extractOwnerBatch(db, {
    skipGit: true,
    scrubText: stubScrub,
    scrubContext: { homes: [fakeHome], hosts: [fakeHost], users: ['example-dev'] },
    now: () => 2000,
    runModel: async ({ prompt }) => {
      seenPrompt = prompt;
      return {
        ok: true,
        text: JSON.stringify({
          extractions: [
            {
              category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
              title: 'Remember API key', summary: 'API_KEY=sk-proj-1234567890abcdef',
              verbatim_quote: '记住 API_KEY=<secret>', source_type: 'timeline', source_id: 'ask-secret-only',
            },
            {
              category: 'owner_requirement', authority: 'owner_said', scope_type: 'workflow',
              title: 'Clean cache before release', summary: `发布前清理 ${fakeHost} 缓存`,
              verbatim_quote: '发版前必须先清理 <home> 和 <host> 上的临时缓存',
              source_type: 'timeline', source_id: 'ask-mixed',
            },
          ],
        }),
      };
    },
  });

  // Pass 1 scrubbed before sending to model.
  assert.equal(seenPrompt.includes('sk-proj-1234567890abcdef'), false);
  assert.equal(seenPrompt.includes(fakeHome), false);
  assert.equal(seenPrompt.includes(fakeHost), false);

  // Placeholder-only secret item dropped; mixed engineering requirement kept with Pass 2 scrubbing.
  assert.equal(res.ok, true);
  assert.equal(res.dropped.skipped_sensitive, 1);
  assert.equal(res.inserted, 1);

  const stored = plain(db.prepare('SELECT authority, summary, verbatim_quote FROM memory_extractions').all());
  assert.deepEqual(stored, [{
    authority: 'owner_said',
    summary: '发布前清理 <host> 缓存',
    verbatim_quote: '发版前必须先清理 <home> 和 <host> 上的临时缓存',
  }]);
});

test('retracted extraction is removed from search and never resurrects after wipe and rebuild', async t => {
  const { db, write } = openFixture(t);
  write.appendTimeline({
    id: 'ask-1', kind: 'owner_ask', speaker_kind: 'owner',
    body: '以后禁止直接改数据库版本号', provenance: 'ipc_send', occurred_at: 1000,
  });
  write.appendTimeline({
    id: 'ask-2', kind: 'owner_ask', speaker_kind: 'owner',
    body: '发版前必须跑通内存提取单测', provenance: 'ipc_send', occurred_at: 1010,
  });

  const modelOutput = JSON.stringify({
    extractions: [
      {
        category: 'owner_requirement', authority: 'owner_said', scope_type: 'module',
        title: 'Do not bump schema version', summary: 'Never bump schema version directly.',
        verbatim_quote: '以后禁止直接改数据库版本号', source_type: 'timeline', source_id: 'ask-1',
      },
      {
        category: 'owner_requirement', authority: 'owner_said', scope_type: 'workflow',
        title: 'Run extraction unit tests before release', summary: 'Run memory extraction tests before release.',
        verbatim_quote: '发版前必须跑通内存提取单测', source_type: 'timeline', source_id: 'ask-2',
      },
    ],
  });

  const first = await extractOwnerBatch(db, {
    skipGit: true, scrubText: stubScrub, now: () => 2000,
    runModel: async () => ({ ok: true, text: modelOutput }),
  });
  assert.equal(first.inserted, 2);

  const toRetract = db.prepare("SELECT id FROM memory_extractions WHERE source_id='ask-1'").get().id;
  const retracted = retractExtraction(db, { extractionId: toRetract, reason: '误提，并非长期要求', now: 2500 });
  assert.equal(retracted.ok, true);
  assert.equal(retracted.status, 'retracted');
  assert.equal(db.prepare('SELECT status FROM memory_extractions WHERE id=?').get(toRetract).status, 'retracted');
  assert.equal(db.prepare('SELECT extraction_id FROM extraction_search_index WHERE extraction_id=?').get(toRetract), undefined);

  // Retraction feedback recorded in append-only timeline as owner decision.
  const fbRow = db.prepare("SELECT kind, speaker_kind, metadata_json FROM timeline WHERE id=?").get(retracted.timelineId);
  assert.equal(fbRow.kind, 'decision');
  assert.equal(fbRow.speaker_kind, 'owner');
  const fb = JSON.parse(fbRow.metadata_json).memoryFeedback;
  assert.equal(fb.action, 'retract_extraction');
  assert.equal(fb.source_type, 'timeline');
  assert.equal(fb.source_id, 'ask-1');
  assert.equal(fb.category, 'owner_requirement');
  assert.equal(fb.reason, '误提，并非长期要求');

  // Snapshot evidence tables (including the newly appended retraction row), then wipe & rebuild.
  const evidenceAfterRetract = snapshotEvidence(db);
  wipeExtractions(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_extractions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM extraction_search_index').get().n, 0);

  const rebuilt = await extractOwnerBatch(db, {
    skipGit: true, scrubText: stubScrub, now: () => 3000,
    runModel: async () => ({ ok: true, text: modelOutput }),
  });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.dropped.retracted, 1);
  assert.equal(rebuilt.inserted, 1);
  assert.deepEqual(db.prepare('SELECT source_id FROM memory_extractions').all().map(r => r.source_id), ['ask-2']);
  assert.deepEqual(snapshotEvidence(db), evidenceAfterRetract);
});

test('invalid model JSON and model skip record audit runs without mutating extractions', async t => {
  const { db, write } = openFixture(t);
  write.appendTimeline({
    id: 'ask-err', kind: 'owner_ask', speaker_kind: 'owner',
    body: '以后必须先写单元测试再合代码', provenance: 'ipc_send', occurred_at: 1000,
  });

  const badJson = await extractOwnerBatch(db, {
    skipGit: true, scrubText: stubScrub, now: () => 2000,
    runModel: async () => ({ ok: true, text: 'not json at all' }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.reason, 'invalid_json');
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_extractions').get().n, 0);

  // The model answered, so the same batch is never sent again.
  let resent = 0;
  const again = await extractOwnerBatch(db, {
    skipGit: true, scrubText: stubScrub, now: () => 2050,
    runModel: async () => { resent++; return { ok: true, text: 'not json at all' }; },
  });
  assert.equal(again.reason, 'no_candidates');
  assert.equal(resent, 0);

  write.appendTimeline({
    id: 'ask-skip', kind: 'owner_ask', speaker_kind: 'owner',
    body: '以后发版前必须先跑完类型检查', provenance: 'ipc_send', occurred_at: 2060,
  });
  const skipped = await extractOwnerBatch(db, {
    skipGit: true, scrubText: stubScrub, now: () => 2100,
    runModel: async () => ({ ok: false, status: 'skipped', skipReason: 'all_unavailable' }),
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);

  const audits = plain(db.prepare('SELECT status, skip_reason FROM consolidation_runs ORDER BY started_at').all());
  assert.deepEqual(audits, [
    { status: 'failed', skip_reason: 'invalid_json' },
    { status: 'skipped', skip_reason: 'all_unavailable' },
  ]);

  // Batch size caps at 18 owner turns.
  for (let i = 0; i < 25; i++) {
    write.appendTimeline({
      id: 'ask-bulk-' + i, kind: 'owner_ask', speaker_kind: 'owner',
      body: '发版前必须核对第' + i + '项检查清单内容', provenance: 'ipc_send', occurred_at: 2000 + i,
    });
  }
  const bulk = selectOwnerCandidates(db, { limit: 18 });
  assert.equal(bulk.candidates.length, 18);
});

test('both extraction prompts state every field the validator reads, so a model following them is not dropped', async t => {
  const { db, write } = openFixture(t);
  write.appendTimeline({
    id: 'ask-shape', kind: 'owner_ask', speaker_kind: 'owner', body: '以后改完必须用数字对比前后效果', provenance: 'ipc_send', occurred_at: 1000,
  });
  const { task_id } = write.planTask({ title: 'Shape', description: 'shape' });
  write.createRun({ run_id: 'run-shape', task_id, seat: 'backend', agent: 'codex' });
  write.finalizeRun({ run_id: 'run-shape', end_reason: 'exit', ended_at: 1100, answer_text: 'Done.', findings: ['The search index only holds active rows'] });
  const prompts = [];
  const runModel = async request => { prompts.push(request.systemPrompt); return { ok: true, text: '{"extractions":[]}' }; };
  await extractOwnerBatch(db, { skipGit: true, scrubText: stubScrub, now: () => 2000, runModel });
  await extractRoleBatch(db, { skipGit: true, scrubText: stubScrub, now: () => 2000, runModel, minRuns: 1 });
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    for (const field of ['"category"', '"authority"', '"title"', '"summary"', '"verbatim_quote"', '"source_type"', '"source_id"']) {
      assert.ok(prompt.includes(field), `the prompt names ${field}`);
    }
  }
});

test('extraction on a project with history starts 7 days back, for owner messages and role reports alike', async t => {
  const { db, write } = openFixture(t);
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 1);
  const ask = (id, at) => write.appendTimeline({
    id, kind: 'owner_ask', speaker_kind: 'owner', body: `以后发版前必须核对第 ${id} 项清单`, provenance: 'ipc_send', occurred_at: at,
  });
  const report = (id, endedAt) => {
    const { task_id } = write.planTask({ title: 'Task ' + id, description: id });
    write.createRun({ run_id: id, task_id, seat: 'backend', agent: 'codex', started_at: endedAt - 1000 });
    write.finalizeRun({ run_id: id, end_reason: 'exit', ended_at: endedAt, answer_text: 'Done.', findings: [`Finding of ${id} worth keeping`] });
  };
  // A month of history fills a whole batch on its own; the recent week comes after it.
  for (let i = 0; i < 20; i++) { ask(`old-${i}`, now - 30 * DAY + i); report(`run-old-${i}`, now - 30 * DAY + i); }
  for (let i = 0; i < 3; i++) { ask(`new-${i}`, now - 2 * DAY + i); report(`run-new-${i}`, now - 2 * DAY + i); }

  assert.deepEqual(pendingExtractionStats(db, { now }), { ownerCount: 3, earliestOwnerAt: now - 2 * DAY, roleCount: 3 });
  const sent = [];
  const runModel = async request => { sent.push(JSON.parse(request.prompt)); return { ok: true, text: '{"extractions":[]}' }; };
  await extractOwnerBatch(db, { skipGit: true, scrubText: stubScrub, now: () => now, runModel });
  await extractRoleBatch(db, { skipGit: true, scrubText: stubScrub, now: () => now, runModel });
  assert.deepEqual(sent[0].turns.map(turn => turn.source_id), ['new-0', 'new-1', 'new-2']);
  assert.deepEqual(sent[1].runs.map(run => run.source_id), ['run-new-0', 'run-new-1', 'run-new-2']);

  // Afterwards it continues from the cursor; a cursor left more than 7 days back also moves up to the week.
  const cursor = getState(db, 'extract.owner.last_seq');
  ask('later', now + 1000);
  await extractOwnerBatch(db, { skipGit: true, scrubText: stubScrub, now: () => now + 2000, runModel });
  assert.deepEqual(sent[2].turns.map(turn => turn.source_id), ['later']);
  assert.ok(getState(db, 'extract.owner.last_seq') > cursor);
  setState(db, 'extract.owner.last_seq', 0, now);
  assert.equal(pendingExtractionStats(db, { now: now + 2000 }).ownerCount, 4, 'the month-old messages stay out');
});
