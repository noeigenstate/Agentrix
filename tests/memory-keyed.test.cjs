const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');
const { runDream } = require('../electron/features/memory/dream.cjs');
const { buildHandoffText, startupNote } = require('../electron/features/agents/handoff.cjs');
const { readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
const { createRoleMemoryTools, createRoleTools } = require('../integration/role-tools.cjs');
const { briefOf, openDispatchMemory } = require('../integration/dispatch.cjs');

const lead = { kind: 'orchestrator', sessionId: 'test-conversation' };
const note = { key: '  ＣＩ 发布  ', summary: '发布前先跑冒烟测试。', text: 'Run the package check before releasing.\nKeep the log.', aliases: ['打包核验', 'release gate'] };

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-memory-keys-')));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const { dbPath } = resolveDbPath(cwd, { create: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, cwd, dbPath };
}

test('lead and bound role tools share one normalized key with a separately recorded author and full version history', async t => {
  const { root, cwd, dbPath } = fixture(t);
  const bootstrap = path.join(root, 'lead.json'), sessionId = randomUUID();
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane',
    projectPath: cwd, leadScope: sessionId, sessionKey: 'test-signing-capability' }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  const tools = createRoleTools({ cwd, env: { AGENTRIX_BOOTSTRAP: bootstrap } }).tools;
  const quote = 'Please keep the original\n  wording. token=example-test-value';
  assert.deepEqual(await tools.memory_remember({ ...note, quote }), { key: 'ci-发布', summary: note.summary, updated: false });
  const original = await tools.memory_recall({ key: note.key });
  assert.equal(original.text, note.text);
  assert.equal(original.quote, 'Please keep the original\n  wording. token=<secret>');
  assert.equal(original.source.session_id, sessionId);
  assert.equal(original.source.actor, 'orchestrator');

  const memory = openDispatchMemory(cwd), runId = randomUUID(), roleSession = randomUUID();
  const { task_id: taskId } = memory.writer.planTask({ title: 'Test memory', description: 'Keep one entry' });
  memory.writer.createRun({ run_id: runId, task_id: taskId, seat: 'backend', agent: 'codex' });
  memory.writer.confirmRun(runId, { provider_session_id: roleSession });
  memory.close();
  const worker = createRoleMemoryTools({ binding: { cwd, dbPath, runId, taskId, seat: 'backend' } }).tools;
  const updated = { key: 'CI-发布', summary: '发布前核对打包结果。', text: 'Review the package check.', aliases: ['打包核验', 'release gate'] };
  assert.deepEqual(await worker.memory_remember(updated), { key: 'ci-发布', summary: updated.summary, updated: true });
  const recalled = await tools.memory_recall({ key: 'ci-发布' });
  assert.equal(recalled.text, updated.text);
  assert.deepEqual(recalled.source, { actor: 'role', seat: 'backend', session_id: roleSession, run_id: runId,
    source_id: null, at: recalled.source.at, authority: 'recorded' });
  const db = openMemoryDb(dbPath, { readOnly: true });
  try {
    const versions = db.prepare("SELECT quote,session_id FROM memory_key_revisions WHERE key='ci-发布' ORDER BY rowid").all();
    assert.equal(versions.length, 2);
    assert.equal(versions[0].quote, original.quote);
  } finally { db.close(); }
  for (const query of ['打包核验', '核对打包结果', 'RELEASE gate']) {
    assert.equal((await worker.memory_search({ query })).items[0].key, 'ci-发布');
  }
  assert.equal((await worker.memory_recall({ key: 'ci-发部' })).suggestions[0].key, 'ci-发布');
  await assert.rejects(worker.memory_remember({ ...note, actor: 'owner' }), /Invalid memory_remember arguments/);
  await assert.rejects(worker.memory_remember({ ...note, key: 'token=unsafe-for-key' }), /non-sensitive/);
  fs.writeFileSync(bootstrap + '.mode', 'native\n');
  await assert.rejects(tools.memory_remember(note), /Conductor mode is off/);
});

test('lead and role startup use complete catalog lines within 4000 characters and let search find entries beyond it', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db), reader = createMemoryReader(db);
  writer.remember(lead, { key: 'oldest', summary: 'Old entry', text: 'Still searchable', aliases: ['outside directory'] });
  db.exec("UPDATE memory_key_revisions SET saved_at=1 WHERE key='oldest'");
  for (let i = 0; i < 30; i++) writer.remember(lead, { key: `new-${i}`, summary: '测试'.repeat(115) + '。', text: 'Other project note' });
  const directory = reader.catalog();
  assert.ok([...directory.markdown].length <= 4000);
  assert.ok(directory.items.length > 10);
  assert.doesNotMatch(directory.markdown, /oldest/);
  assert.equal(reader.search({ query: 'outside directory' }).items[0].key, 'oldest');
  assert.match(directory.markdown, /memory_recall.*memory_search/);
  assert.ok(directory.lines.every(line => /^new-\d+ — 测试.+。\n$/u.test(line)));
  assert.ok(reader.buildHandoffContext().markdown.includes(directory.markdown));
  const switched = buildHandoffText(readLeadProjectContext(db, reader), { activeRuns: [], fromAgent: 'claude', toAgent: 'codex' });
  assert.ok(switched.includes(directory.markdown));
  assert.match(startupNote('Read', '/test/handoff', null), /memory_recall.*memory_search.*memory_remember/);
  const roleBrief = briefOf({ cwd: process.cwd(), allow: [], small: true }, Buffer.from('Build feature'), null, { memoryCatalog: directory.markdown });
  assert.ok(roleBrief.includes(directory.markdown.trimEnd()));
});

test('the first writable v5 open adds keys to existing owner decisions without changing their evidence', t => {
  const { dbPath } = fixture(t);
  openMemoryDb(dbPath).close();
  const old = new DatabaseSync(dbPath);
  old.exec(`DROP VIEW memory_key_current; DROP TABLE memory_key_edits; DROP TABLE memory_key_revisions;
    DROP INDEX idx_memory_extraction_key; ALTER TABLE memory_extractions DROP COLUMN memory_key;`);
  old.prepare(`INSERT INTO memory_extractions(id,category,authority,status,scope_type,scope_paths_json,topic_key,title,summary,verbatim_quote,
    source_type,source_id,meta_json,ttl_policy,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'ext:old-v5', 'owner_requirement', 'owner_said', 'active', 'project', '[]', 'old-topic', '冒烟 测试',
    '发布前必须做冒烟测试。', '先做冒烟，后发包。', 'timeline', 'proof-one', '{}', 'permanent', 10, 10,
  );
  old.close();
  const beforeWrite = openMemoryDb(dbPath, { readOnly: true });
  assert.equal(createMemoryReader(beforeWrite).catalog().items.length, 0);
  beforeWrite.close();
  for (const readOnly of [false, true]) {
    const db = openMemoryDb(dbPath, { readOnly });
    try {
      const reader = createMemoryReader(db), [{ key, summary }] = reader.catalog().items;
      assert.equal(key, 'owner-extracted-冒烟-测试-old-v5');
      const entry = reader.recall({ key });
      assert.equal(entry.text, summary);
      assert.equal(entry.quote, '先做冒烟，后发包。');
      assert.equal(entry.source.source_id, 'proof-one');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});

test('explicit and model replacements and model summaries survive backup without rewriting text or quotes', async t => {
  const { dbPath } = fixture(t);
  const db = openMemoryDb(dbPath), writer = createMemoryWriter(db);
  const quote = 'Keep  these words exactly.\nUse the same line break.';
  writer.remember(lead, { key: 'old', summary: 'Outdated rule', text: 'Old content' });
  writer.remember(lead, { key: 'main', summary: 'A long catalog label', text: 'Original full text', quote, supersedes: 'old' });
  writer.remember(lead, { key: 'duplicate', summary: 'Duplicate rule', text: 'Original full text', aliases: ['older name'] });
  writer.remember(lead, { key: 'other', summary: 'A longer label for the other memory', text: 'Other full text', quote });
  const now = t.mock.method(Date, 'now', () => 100);
  writer.remember(lead, { key: 'old-schedule', summary: 'Outdated schedule', text: 'Check at noon' });
  now.mock.mockImplementation(() => 200);
  writer.remember(lead, { key: 'new-schedule', summary: 'Current schedule', text: 'Check in the afternoon' });
  now.mock.restore();
  const result = await runDream(db, { runModel: ({ prompt }) => {
    assert.deepEqual(JSON.parse(prompt).layer.memories.map(item => item.id).sort(), ['duplicate', 'main', 'new-schedule', 'old-schedule', 'other']);
    return { ok: true, text: JSON.stringify({ operations: [
      { op: 'merge', target: 'memory', keep: 'main', merge: ['duplicate'], summary: 'Short label' },
      { op: 'summarize', target: 'memory', id: 'other', summary: 'Shorter label' },
      { op: 'supersede', target: 'memory', id: 'old-schedule', by: 'new-schedule' },
      { op: 'summarize', target: 'memory', id: 'other', summary: 'Bad', quote: 'Changed quote' },
    ] }) };
  } });
  assert.equal(result.applied, 3);
  assert.equal(result.rejected.touches_evidence, 1);
  const reader = createMemoryReader(db);
  assert.deepEqual(reader.catalog().items.map(item => item.key).sort(), ['main', 'new-schedule', 'other']);
  assert.deepEqual(reader.recall({ key: 'main' }).supersedes, ['duplicate', 'old']);
  assert.equal(reader.recall({ key: 'old' }).superseded_by, 'main');
  assert.equal(reader.recall({ key: 'old-schedule' }).superseded_by, 'new-schedule');
  assert.equal(reader.recall({ key: 'other' }).quote, quote);
  assert.equal(reader.search({ query: 'older name' }).items[0].superseded_by, 'main');
  const backupDir = db.backupDir;
  await exportBackupJsonl(db, backupDir, { refreshPrevious: true });
  db.close();
  const replacement = path.join(path.dirname(dbPath), 'restored.db');
  const rebuilt = await rebuildFromBackup(replacement, backupDir);
  assert.equal(rebuilt.invalidBackups, 0);
  const restored = openMemoryDb(replacement, { readOnly: true });
  try {
    const entry = createMemoryReader(restored).recall({ key: 'main' });
    assert.deepEqual([entry.summary, entry.text, entry.quote, entry.supersedes], ['Short label', 'Original full text', quote, ['duplicate', 'old']]);
  } finally { restored.close(); }
});

test('a queued write is scrubbed before storage and replay keeps the newer version current', t => {
  const { dbPath } = fixture(t);
  const holder = openMemoryDb(dbPath), writerDb = openMemoryDb(dbPath, { waitForLock: false });
  const writer = createMemoryWriter(writerDb), now = t.mock.method(Date, 'now', () => 100);
  try {
    holder.exec('BEGIN IMMEDIATE');
    const queued = writer.remember(lead, { key: 'contended', summary: 'First', text: 'token=fixture-private-value' });
    assert.equal(queued.spooled, true);
    const queuedRecord = fs.readFileSync(queued.file, 'utf8');
    assert.match(queuedRecord, /token=<secret>/);
    assert.doesNotMatch(queuedRecord, /fixture-private-value/);
    holder.exec('ROLLBACK');
    now.mock.mockImplementation(() => 200);
    writer.remember(lead, { key: 'contended', summary: 'Second', text: 'Current content' });
  } finally {
    writerDb.close();
    holder.close();
    now.mock.restore();
  }
  const replayed = openMemoryDb(dbPath);
  try {
    assert.equal(replayed.spoolResult.applied, 1);
    assert.equal(createMemoryReader(replayed).recall({ key: 'contended' }).summary, 'Second');
    assert.equal(replayed.prepare("SELECT count(*) AS n FROM memory_key_revisions WHERE key='contended'").get().n, 2);
  } finally { replayed.close(); }
});
