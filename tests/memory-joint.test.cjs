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
const { extractOwnerBatch, retractExtraction } = require('../electron/features/memory/extract.cjs');
const { rebuildConsolidation } = require('../electron/features/memory/consolidate.cjs');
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

function seedOwnerConversation(write, baseAt) {
  const rows = [
    {
      id: 'tl-owner-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', turn_id: 'turn-1',
      occurred_at: baseAt, body: '所有账单模块改动都必须保持幂等，不能因为重试产生重复扣款',
    },
    {
      id: 'tl-orch-1', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'ipc_send', turn_id: 'turn-1',
      occurred_at: baseAt + 1000, body: '@主人 账单失败后的通知方式请拍板：选方案 A 站内横幅，还是方案 B 邮件提醒？',
    },
    {
      id: 'tl-owner-2', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', turn_id: 'turn-2',
      occurred_at: baseAt + 2000, body: '选方案 A',
    },
    {
      id: 'tl-orch-2', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'ipc_send', turn_id: 'turn-2',
      occurred_at: baseAt + 3000, body: '已确认采用方案 A 站内横幅。',
    },
    {
      id: 'tl-owner-3', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', turn_id: 'turn-3',
      occurred_at: baseAt + 4000, body: '下周发版前记得把旧账单导出接口的兼容开关清理掉',
    },
    {
      id: 'tl-orch-3', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'ipc_send', turn_id: 'turn-3',
      occurred_at: baseAt + 5000, body: '收到，已记录清理计划。',
    },
    {
      id: 'tl-owner-noise', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', turn_id: 'turn-4',
      occurred_at: baseAt + 6000, body: '你好',
    },
  ];
  for (const row of rows) write.appendTimeline(row);
}

function createStandInModel(prompts) {
  return async ({ jobKind, prompt }) => {
    prompts.push({ jobKind, prompt });
    if (jobKind !== 'extract_owner') {
      return { ok: true, text: JSON.stringify({ extractions: [] }), receipt: { model: 'stub-memory-1' } };
    }
    return {
      ok: true,
      receipt: { model: 'stub-memory-1', agent: 'claude' },
      text: JSON.stringify({
        extractions: [
          {
            category: 'owner_requirement', authority: 'owner_said', scope_type: 'module',
            scope_paths: [TARGET_FILE], topic_key: 'billing-idempotency',
            title: '账单模块幂等要求', summary: '账单模块改动必须保持幂等防重复扣款',
            verbatim_quote: '必须保持幂等，不能因为重试产生重复扣款',
            source_type: 'timeline', source_id: 'tl-owner-1', confidence: 0.95,
          },
          {
            category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
            topic_key: 'billing-failure-banner', title: '账单失败通知选方案 A',
            summary: '账单失败通知采用方案 A 站内横幅', verbatim_quote: '选方案 A',
            source_type: 'timeline', source_id: 'tl-owner-2', confidence: 0.92,
          },
          {
            category: 'open_commitment', authority: 'model_inferred', scope_type: 'module',
            scope_paths: [TARGET_FILE], topic_key: 'cleanup-legacy-billing-export',
            title: '清理旧账单导出兼容开关', summary: '下周发版前清理旧账单导出接口的兼容开关',
            verbatim_quote: '把旧账单导出接口的兼容开关清理掉',
            source_type: 'timeline', source_id: 'tl-owner-3', meta: { due: '下周发版前' }, confidence: 0.9,
          },
        ],
      }),
    };
  };
}

function renderHandoff(db, reader) {
  const ctx = readLeadProjectContext(db, reader, { folderLabel: 'billing-joint' });
  const text = buildHandoffText(ctx, {
    fromAgent: 'claude', fromModel: 'claude-opus-5-5', toAgent: 'codex', toModel: 'gpt-6.2-sol',
    at: '2026-12-02 20:00', repo: { branch: 'main', files: [TARGET_FILE] },
    activeRuns: [], rounds: [], roundTotal: 0, unpaired: 0, replySaved: true,
  });
  return { ctx, text };
}

function renderDispatchBrief(db, reader, taskId, runId) {
  const memory = { db, reader };
  const brief = Buffer.from(`修复 ${TARGET_FILE} 中的账单幂等重试和失败通知逻辑`);
  return dispatchMemoryContext(
    memory, runId, taskId, { allow: [TARGET_FILE], seat: 'backend', small: false }, brief, () => {}, null,
  );
}

async function assertRetractedAbsent(db, reader, roleTools, taskId, runId, retractedId) {
  const brief = renderDispatchBrief(db, reader, taskId, runId);
  assert.doesNotMatch(brief, /必须保持幂等/);
  assert.match(brief, /选方案 A/);

  const handoff = renderHandoff(db, reader);
  assert.doesNotMatch(handoff.text, /必须保持幂等/);
  assert.match(handoff.text, /账单失败通知采用方案 A 站内横幅/);
  assert.match(handoff.text, /## Open commitments/);

  const searched = await roleTools.tools.memory_search({ query: '幂等', kinds: ['extraction'] });
  assert.equal(searched.extractions?.length ?? 0, 0);
  const history = await roleTools.tools.file_history({ path: TARGET_FILE });
  assert.ok(!(history.extractions ?? []).some(item => item.id === retractedId));
}

test('memory extraction flows end-to-end across reader, dispatch brief, lead handoff, query tools, retraction and rebuild', async t => {
  const { dir, dbPath, db, write, reader } = createIsolatedRepo(t);
  const baseAt = Date.now() - 60_000;
  seedOwnerConversation(write, baseAt);

  const { task_id: taskId } = write.planTask({
    title: 'Fix billing retry idempotency', description: `Update ${TARGET_FILE}`, seat: 'backend', allow: [TARGET_FILE],
  });
  const runId = randomUUID();
  write.createRun({ run_id: runId, task_id: taskId, seat: 'backend', agent: 'codex' });
  write.confirmRun(runId, { observed_model: 'gpt-6.2-sol', provider_session_id: randomUUID() });

  const prompts = [];
  const runModel = createStandInModel(prompts);
  let clock = baseAt + 20_000;
  const nowFn = () => (clock += 100);

  // 1. Extract owner conversation including short answer after orchestrator decision prompt.
  const extracted = await extractOwnerBatch(db, { runModel, now: nowFn });
  assert.equal(extracted.ok, true);
  assert.equal(extracted.inserted, 3);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].prompt, /选方案 A/);
  assert.match(prompts[0].prompt, /选方案 A 站内横幅/);
  assert.doesNotMatch(prompts[0].prompt, /tl-owner-noise/);

  // 2. Reader selects relevant extractions and preserves owner_said on short reply with context.
  const relevant = reader.listRelevantExtractions({
    seat: 'backend', files: [TARGET_FILE], brief: '账单幂等重试和失败通知', limit: 10,
  });
  const reqItem = relevant.find(row => row.source_id === 'tl-owner-1');
  const decItem = relevant.find(row => row.source_id === 'tl-owner-2');
  const commitItem = relevant.find(row => row.source_id === 'tl-owner-3');
  assert.ok(reqItem && reqItem.authority === 'owner_said');
  assert.ok(decItem && decItem.authority === 'owner_said');
  assert.ok(commitItem && commitItem.category === 'open_commitment');

  // 3. Dispatch brief includes "Relevant owner notes & project facts" with owner quotes.
  const briefBefore = renderDispatchBrief(db, reader, taskId, runId);
  assert.match(briefBefore, /## Relevant owner notes & project facts/);
  assert.match(briefBefore, /\[Owner\].*必须保持幂等/);
  assert.match(briefBefore, /\[Owner\].*选方案 A/);

  // 4. Lead switch handoff includes both new sections: extracted owner decisions/requirements & open commitments.
  const handoffBefore = renderHandoff(db, reader);
  assert.match(handoffBefore.text, /## Owner decisions & requirements \(extracted\)/);
  assert.match(handoffBefore.text, /必须保持幂等，不能因为重试产生重复扣款/);
  assert.match(handoffBefore.text, /账单失败通知采用方案 A 站内横幅/);
  assert.match(handoffBefore.text, /## Open commitments/);
  assert.match(handoffBefore.text, /清理旧账单导出接口的兼容开关/);

  // 5. Role memory query tools search and get extractions by ID, and file_history attaches relevant extractions.
  const roleTools = createRoleMemoryTools({
    binding: { runId, taskId, seat: 'backend', cwd: dir, dbPath },
    openMemory: (_cwd, opts) => openDispatchMemory(dir, { ...opts, dbPath }),
  });
  const searched = await roleTools.tools.memory_search({ query: '幂等', kinds: ['extraction'] });
  assert.ok(searched.extractions?.some(item => item.id === reqItem.id));
  const fetched = await roleTools.tools.memory_get({ entity_type: 'extraction', entity_id: decItem.id });
  assert.equal(fetched?.data?.id, decItem.id);
  assert.equal(fetched?.data?.authority, 'owner_said');
  assert.ok(fetched?.data?.sources?.some(src => src.source_id === 'tl-orch-1' && src.role === 'context'));
  const history = await roleTools.tools.file_history({ path: TARGET_FILE });
  assert.ok(history.extractions?.some(item => item.id === reqItem.id));

  // 6. Retract one extraction -> disappears from brief, handoff and query tools.
  const retracted = retractExtraction(db, {
    extractionId: reqItem.id, reason: 'Owner withdrew idempotency note', now: nowFn(),
  });
  assert.equal(retracted.ok, true);
  await assertRetractedAbsent(db, reader, roleTools, taskId, runId, reqItem.id);

  // 7. Full consolidation + extraction rebuild never resurrects the retracted extraction.
  const rebuilt = await rebuildConsolidation(db, { runModel, now: nowFn, skipGit: true });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.retractedSkipped, 1);
  assert.equal(rebuilt.extractedOwner, 2);
  await assertRetractedAbsent(db, reader, roleTools, taskId, runId, reqItem.id);

  const rebuiltDec = await roleTools.tools.memory_get({ entity_type: 'extraction', entity_id: decItem.id });
  assert.equal(rebuiltDec?.data?.status, 'active');
});
