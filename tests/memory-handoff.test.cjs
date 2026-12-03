const assert = require('node:assert/strict');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { resolveDbPath, openMemoryDb } = require('../electron/features/memory/db.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');

test('handoff labels a captured session input without attributing it to the owner or system', t => {
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db);
  t.after(() => db.close());
  write.appendTimeline({ kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Confirmed owner prompt', occurred_at: 1 });
  write.appendTimeline({ kind: 'session_input', provenance: 'transcript_backfill', body: 'Observed transcript prompt', occurred_at: 2 });
  write.appendTimeline({ kind: 'system_notice', speaker_kind: 'system', provenance: 'transcript_backfill', body: 'Internal system notification', occurred_at: 3 });
  const handoff = createMemoryReader(db).buildHandoffContext({ maxBytes: 512 });
  assert.match(handoff.markdown, /### Owner\nConfirmed owner prompt\n### 输入（发送者未证实）\nObserved transcript prompt/);
  assert.doesNotMatch(handoff.markdown, /Internal system notification/);
  assert.ok(handoff.bytes <= 512);
});

test('each native provider gets a fresh database handoff before start and /new', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'memory-handoff-'));
  const project = { id: 'project', kind: 'local', path: path.join(root, 'work') };
  fs.mkdirSync(project.path);
  initMemoryTestGit(project.path);
  const sessions = new Map(), memory = createMainMemory({ userData: root });
  t.after(async () => { await memory.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  const { handoffFile, refreshHandoff } = createProjectHandoff({ app: { getPath: () => root }, memory, sessions });
  const location = resolveDbPath(project.path, { create: true }), db = openMemoryDb(location.dbPath);
  const writer = createMemoryWriter(db), text = '数据库交接，验证多字节字符不被切坏🙂'.repeat(200);
  writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:fixture' }, { title: 'Earlier rule', body: text, scope: 'project' });
  const now = Date.now();
  for (let i = 0; i < 10; i++) {
    writer.appendTimeline({ id: 'input-' + i, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: `要求 ${i} ${text}`,
      turn_id: 'turn-' + i, occurred_at: now + i });
    writer.appendTimeline({ id: 'reply-' + i, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'native_event',
      body: `回复 ${i} ${text}`, turn_id: 'turn-' + i, occurred_at: now + i });
  }
  db.close();
  const starts = [];
  const runtime = { facts: () => [], create(spec) {
    return { async start() {
      const content = fs.readFileSync(handoffFile(spec.terminalId));
      assert.ok(content.length <= 16384);
      assert.equal(content.toString().startsWith('\uFEFF'), process.platform === 'win32');
      assert.doesNotMatch(content.toString(), /\uFFFD/);
      assert.match(content.toString(), /Earlier rule/);
      assert.deepEqual([...content.toString().matchAll(/(?:要求|回复) \d+/g)].map(match => match[0]),
        ['要求 7', '回复 7', '要求 8', '回复 8', '要求 9', '回复 9']);
      assert.doesNotMatch(content.toString(), /stale fixture/);
      assert.ok(spec.context.includes(handoffFile(spec.terminalId).replace(/\\/g, '/')));
      starts.push([spec.agent, content.length]);
      return { providerSessionId: 'session-' + spec.agent };
    }, snapshot: () => ({ state: 'idle' }), async close() {} };
  } };
  const note = id => startupNote('Fixture', handoffFile(id), null);
  const deps = { findProject: () => project, refreshHandoff, nativeSpec: (id, agent) => ({ agent, owner: 'gui', cwd: project.path, projectId: project.id, terminalId: id, context: note(id) }) };
  const { refreshHandoff: beforeStart } = createNativeHost(deps).nativeRouterOptions(root, runtime, runtime);
  const router = createRouter({ claude: runtime, codex: runtime, agy: runtime, settings: { get: () => ({ claudePath: 'api-only' }) },
    emit() {}, resolveSpec: deps.nativeSpec, refreshHandoff: beforeStart });
  t.after(() => router.close());
  for (const agent of ['claude', 'codex', 'agy']) {
    fs.mkdirSync(path.dirname(handoffFile(agent)), { recursive: true });
    fs.writeFileSync(handoffFile(agent), 'stale fixture');
    const opened = await router.start(agent, { agent });
    fs.writeFileSync(handoffFile(agent), 'stale fixture');
    await router.newConversation(agent, opened.runtimeSessionId);
  }
  assert.deepEqual(starts.map(([agent]) => agent), ['claude', 'claude', 'codex', 'codex', 'agy', 'agy']);
  const shorter = await memory.openProjectMemory(project, 'handoff', { folderLabel: 'Fixture', maxBytes: 4096 });
  assert.ok(shorter.bytes <= 4096);
  assert.deepEqual([...shorter.markdown.matchAll(/(?:要求|回复) \d+/g)].map(match => match[0]), ['要求 8', '回复 8', '要求 9', '回复 9']);
  t.diagnostic('Actual SQLite handoff including Windows BOM: ' + starts[0][1] + ' bytes');
});

test('handoff imports archive replies written after the first handoff', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), root = fs.mkdtempSync(path.join(base, 'memory-handoff-late-'));
  const project = { id: 'example', kind: 'local', path: path.join(root, 'work') };
  fs.mkdirSync(project.path);
  initMemoryTestGit(project.path);
  const memory = createMainMemory({ userData: root });
  t.after(async () => {
    await memory.flush();
    assert.equal(path.dirname(path.resolve(root)), base);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const archiveDir = path.join(root, 'memory');
  fs.mkdirSync(archiveDir);
  const folder = process.platform === 'win32' ? project.path.toLowerCase() : project.path;
  const file = path.join(archiveDir, createHash('sha1').update(folder).digest('hex').slice(0, 20) + '.jsonl');
  await memory.openProjectMemory(project, 'handoff', {});
  fs.writeFileSync(file, JSON.stringify({ key: 'late-round', at: 10, reply: 'A reply written after the first handoff' }) + '\n');
  await memory.openProjectMemory(project, 'handoff', {});
  await memory.openProjectMemory(project, 'handoff', {});
  const db = openMemoryDb(resolveDbPath(project.path).dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM timeline WHERE kind='legacy_round' AND body=?")
      .get('A reply written after the first handoff').n, 1);
  } finally { db.close(); }
});

test('reopening a previously imported archive fills in absolute project paths once', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), profile = fs.mkdtempSync(path.join(base, 'agentrix-memory-upgrade-'));
  const root = path.join(profile, 'work'), cwd = path.join(root, 'src');
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(profile)), base);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  initMemoryTestGit(root);
  const project = { id: 'example', kind: 'local', path: fs.realpathSync.native(root) };
  const folder = process.platform === 'win32' ? project.path.toLowerCase() : project.path;
  const archive = createHash('sha1').update(folder).digest('hex').slice(0, 20) + '.jsonl';
  const archiveFile = path.join(profile, 'memory', archive);
  fs.mkdirSync(path.dirname(archiveFile));
  const rounds = [
    { key: 'mixed-paths', at: 10, ask: 'Prior changes', files: ['src/existing.cjs', path.join(project.path, 'README.md')] },
    { key: 'absolute-paths', at: 11, reply: 'More changes', files: [path.join(project.path, 'src/new.cjs'), path.join(profile, 'other/private.cjs')] },
  ];
  fs.writeFileSync(archiveFile, rounds.map(row => JSON.stringify(row)).join('\n') + '\n');
  const info = fs.statSync(archiveFile, { bigint: true });
  const previousStamp = JSON.stringify([info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String));
  const { dbPath } = resolveDbPath(project.path, { create: true }), db = openMemoryDb(dbPath);
  try {
    const first = await importLegacyProject(db, { archiveFile });
    assert.deepEqual([first.changes, first.change_files], [1, 1]);
    db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?)').run('desktop.legacy:' + archive, previousStamp, 12);
  } finally { db.close(); }
  for (let opening = 0; opening < 2; opening++) {
    const memory = createMainMemory({ userData: profile });
    try {
      const operation = opening === 0 ? 'git' : 'handoff';
      await memory.openProjectMemory(project, operation, {}, fs.realpathSync.native(cwd), project.path);
      const reopened = openMemoryDb(dbPath, { readOnly: true });
      try {
        assert.deepEqual(reopened.prepare('SELECT file_path FROM change_files ORDER BY file_path').all().map(row => row.file_path),
          ['README.md', 'src/existing.cjs', 'src/new.cjs']);
        assert.equal(reopened.prepare('SELECT count(*) AS n FROM changes').get().n, 2);
        assert.equal(reopened.prepare('SELECT count(*) AS n FROM timeline').get().n, 2);
        assert.equal(createMemoryReader(reopened).search({ query: 'new.cjs', kinds: ['change'] }).items.length, 1);
      } finally { reopened.close(); }
    } finally { await memory.flush(); }
  }
});

test('the exact same byte cap applies before a handoff file is written on another machine', async t => {
  const project = { id: 'ssh', kind: 'ssh', ssh: { host: '<host>' }, path: '/fixture' };
  let saved;
  const host = createProjectHandoff({ app: { getPath: () => '<profile>' }, sessions: new Map(), memory: {
    async openProjectMemory(received, operation, data, cwd, label) {
      assert.equal(received, project);
      assert.equal(operation, 'handoff');
      assert.equal(cwd, '/fixture');
      assert.equal(label, 'ssh://<host>/fixture');
      assert.ok(data.maxBytes <= 16384);
      return { empty: false, markdown: '🙂'.repeat(8000) };
    },
  } });
  await host.refreshHandoff(project, 'terminal', project.path, { async request(name, data) { assert.equal(name, 'write-handoff'); saved = data.text; } });
  assert.doesNotMatch(saved, /\uFFFD/);
  const bytes = Buffer.byteLength(saved);
  assert.ok(bytes > 16370 && bytes <= 16384);
  t.diagnostic(`Oversized UTF-8 input clamped to ${bytes} bytes before SSH delivery`);
});

test('buildHandoffContext omits orphaned waiting tasks, placeholder or superseded bugs and resolved or stale CI checks', t => {
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db), read = createMemoryReader(db), now = Date.now();
  t.after(() => db.close());
  const orphaned = write.planTask({ title: 'Orphaned waiting task', description: 'No active run' }).task_id;
  db.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(orphaned);
  const live = write.planTask({ title: 'Active waiting task', description: 'Running now' }).task_id;
  const liveRun = write.createRun({ task_id: live, seat: 'backend', agent: 'codex' }).run_id;
  write.confirmRun(liveRun, { observed_model: 'gpt' });
  write.updateMyTask({ taskId: live, runId: liveRun, seat: 'backend' }, { status: 'waiting', note: 'Need answer' });

  const insertBug = db.prepare(`INSERT INTO bugs(id,title,description,severity,status,found_by_kind,supersedes_id,created_at,updated_at)
    VALUES(?,?,?,'high','open','orchestrator',?,?,?)`);
  insertBug.run('bug-placeholder', 'incident', 'raw payload', null, now, now);
  insertBug.run('bug-blank-desc', 'No description bug', '   ', null, now, now);
  insertBug.run('bug-old', 'Replaced bug title', 'Old details', null, now - 10, now - 10);
  insertBug.run('bug-new', 'Current open bug', 'Fresh details', 'bug-old', now, now);

  const oldSha = 'a'.repeat(40), newSha = 'b'.repeat(40);
  write.recordChecks([
    { id: 'local-old-fail', command: 'node --test fixed.test.cjs', status: 'fail', summary: 'Fixed later', recorded_at: now - 3000 },
    { id: 'local-later-pass', command: 'node --test fixed.test.cjs', status: 'pass', recorded_at: now - 2000 },
    { id: 'local-still-fail', command: 'node --test active.test.cjs', status: 'fail', summary: 'Still failing', recorded_at: now - 1000 },
    { id: 'ci-old-commit', source: 'ci_github', commit_sha: oldSha, ci_run_id: '10', command: 'CI Old', status: 'fail', summary: 'Old commit', finished_at: now - 4000, recorded_at: now - 4000 },
    { id: 'ci-new-rerun-fail', source: 'ci_github', commit_sha: newSha, ci_run_id: '20', command: 'CI Rerun', status: 'fail', summary: 'Flaky', finished_at: now - 2000, recorded_at: now - 2000 },
    { id: 'ci-new-rerun-pass', source: 'ci_github', commit_sha: newSha, ci_run_id: '21', command: 'CI Rerun', status: 'pass', finished_at: now - 1000, recorded_at: now - 1000 },
    { id: 'ci-new-fail', source: 'ci_github', commit_sha: newSha, ci_run_id: '22', command: 'CI Current', status: 'fail',
      summary: 'Current CI failure', finished_at: now - 500, recorded_at: now - 500 },
  ]);

  const { markdown } = read.buildHandoffContext({ folderLabel: 'Example' });
  assert.match(markdown, /Active waiting task/);
  assert.doesNotMatch(markdown, /Orphaned waiting task/);
  assert.match(markdown, /Current open bug/);
  assert.doesNotMatch(markdown, /incident \| high|No description bug|Replaced bug title/);
  assert.match(markdown, /node --test active\.test\.cjs/);
  assert.match(markdown, /CI Current/);
  assert.doesNotMatch(markdown, /node --test fixed\.test\.cjs|CI Old|CI Rerun/);
});

test('buildHandoffContext uses consolidation digests and annotations and matches pre-consolidation byte-for-byte when empty', t => {
  const { rebuildConsolidation, wipeConsolidation } = require('../electron/features/memory/consolidate.cjs');
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db), read = createMemoryReader(db);
  t.after(() => db.close());
  const DAY = 24 * 60 * 60 * 1000, now = Date.now(), oldAt = now - 10 * DAY;

  write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:handoff-cons' },
    { title: 'Formal owner rule', body: 'Always verify tests before handback', scope: 'project' });
  const activeTask = write.planTask({
    task_id: 'task-active', title: 'Implement session retry', description: 'Work on src/session/retry.cjs',
    allow: ['src/session/retry.cjs'], at: now - 5000,
  }).task_id;
  const followTask = write.planTask({
    task_id: 'task-follow', parent_task_id: activeTask, title: 'Verify session retry metrics', description: 'Verify src/session/retry.cjs',
    allow: ['src/session/retry.cjs'], at: now - 4000,
  }).task_id;
  const followRun = write.createRun({ run_id: 'run-follow', task_id: followTask, seat: 'backend', agent: 'codex', at: now - 3900 }).run_id;
  write.appendTimeline({
    id: 'find-retry', task_id: followTask, run_id: followRun, kind: 'role_finding', speaker_kind: 'role', speaker_seat: 'backend',
    body: 'Retry backoff now caps at 5s in src/session/retry.cjs', provenance: 'finish_role', occurred_at: now - 3500,
  });
  write.finalizeRun({ run_id: followRun, end_reason: 'exit', answer_text: 'Metrics verified', ended_at: now - 3000 });
  const settledTask = write.planTask({ task_id: 'task-settled', title: 'Ancient completed task', description: 'Done long ago', at: oldAt }).task_id;
  const settledRun = write.createRun({ run_id: 'run-settled', task_id: settledTask, seat: 'backend', agent: 'codex', at: oldAt }).run_id;
  write.finalizeRun({ run_id: settledRun, end_reason: 'exit', answer_text: 'Shipped', ended_at: oldAt + 1000 });
  db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(oldAt + 1000, settledTask);
  const staleWaiting = write.planTask({ task_id: 'task-stale-wait', title: 'Orphaned wait task', description: 'No active run', at: now - 6000 }).task_id;
  db.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(staleWaiting);

  const actor = { kind: 'orchestrator' };
  write.reportBug(actor, { bug_id: 'bug-dup-1', title: 'Retry loop drops heartbeat packet', description: 'First report', severity: 'high', files: ['src/session/retry.cjs'] });
  write.reportBug(actor, { bug_id: 'bug-dup-2', title: 'Retry loop drops heartbeat packet on reconnect', description: 'Second report', severity: 'high', files: ['src/session/retry.cjs'] });
  db.prepare(`INSERT INTO bugs(id,title,description,severity,status,found_by_kind,created_at,updated_at)
    VALUES('bug-ph','unknown','raw placeholder','low','open','legacy',?,?)`).run(now - 2000, now - 2000);

  write.recordChecks([
    { id: 'chk-rep-1', command: 'node --test tests/retry.test.cjs', status: 'fail', summary: 'Timeout on reconnect', recorded_at: now - 4000 },
    { id: 'chk-rep-2', command: 'node --test tests/retry.test.cjs', status: 'fail', summary: 'Timeout on reconnect', recorded_at: now - 3000 },
    { id: 'chk-rep-3', command: 'node --test tests/retry.test.cjs', status: 'fail', summary: 'Timeout on reconnect', recorded_at: now - 2000 },
    { id: 'chk-sup-fail', command: 'node --test tests/lint.test.cjs', status: 'fail', summary: 'Old lint fail', recorded_at: now - 5000 },
    { id: 'chk-sup-pass', command: 'node --test tests/lint.test.cjs', status: 'pass', recorded_at: now - 1000 },
  ]);
  write.appendTimeline({ id: 'tl-old-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Old discussion about retry strategy', occurred_at: oldAt });
  write.appendTimeline({ id: 'tl-new-1', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Recent owner question', occurred_at: now - 500 });

  const before = read.buildHandoffContext({ folderLabel: 'Repo' });
  const rebuilt = rebuildConsolidation(db, { now: Date.now() + 100, skipGit: true });
  assert.equal(rebuilt.ok, true);

  const after = read.buildHandoffContext({ folderLabel: 'Repo' });
  assert.ok(after.bytes <= 16 * 1024);
  // Owner rules section contains ONLY formal owner rules, never candidate rules.
  const ownerSection = after.markdown.match(/## Owner rules\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? '';
  assert.match(ownerSection, /Formal owner rule/);
  assert.doesNotMatch(ownerSection, /Candidate rule|待主人确认/);
  assert.match(after.markdown, /## Candidate rules\n- 1 条候选规则待主人确认/);
  // Key conclusions section <= 2 KB, each line <= 280 bytes with source count.
  const conclusions = after.markdown.match(/## Key conclusions\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? '';
  assert.ok(conclusions.length > 0 && Buffer.byteLength(conclusions) <= 2048);
  for (const line of conclusions.trim().split('\n')) {
    assert.ok(Buffer.byteLength(line) <= 280, `Conclusion line exceeded 280 bytes: ${line}`);
    assert.match(line, /\(\d+ sources\)$/);
  }
  // Tasks section excludes settled_task and stale_waiting and counts omissions at the tail.
  const tasksSection = after.markdown.match(/## Tasks\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? '';
  assert.match(tasksSection, /Implement session retry/);
  assert.doesNotMatch(tasksSection, /Ancient completed task|Orphaned wait task/);
  assert.match(tasksSection, /\(2 omitted; use task_board for details\)/);
  // Issues and checks prioritize deduplicated clusters with occurrence counts and hide placeholder/superseded.
  const issuesSection = after.markdown.match(/## Open issues and failed checks\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? '';
  assert.match(issuesSection, /Retry loop drops heartbeat packet.*\(2x, open\)/);
  assert.match(issuesSection, /node --test tests\/retry\.test\.cjs.*\(3x, fail\)/);
  assert.doesNotMatch(issuesSection, /unknown|Old lint fail/);
  // Earlier conversation uses period summary instead of old raw message, while keeping recent verbatim.
  assert.match(after.markdown, /### Earlier conversation summaries/);
  assert.match(after.markdown, /Period summary/);
  assert.match(after.markdown, /### Owner\nRecent owner question/);

  // Wiping consolidation restores byte-for-byte identical pre-consolidation output.
  assert.equal(wipeConsolidation(db).ok, true);
  assert.deepEqual(read.buildHandoffContext({ folderLabel: 'Repo' }), before);
});

function addExtraction(db, overrides = {}) {
  const now = overrides.now ?? Date.now();
  const row = {
    id: overrides.id ?? 'ext:' + Math.random().toString(16).slice(2, 12),
    category: overrides.category ?? 'owner_requirement',
    authority: overrides.authority ?? 'owner_said',
    status: overrides.status ?? 'active',
    scope_type: overrides.scope_type ?? 'project',
    scope_seat: overrides.scope_seat ?? null,
    scope_paths_json: JSON.stringify(overrides.paths ?? []),
    topic_key: overrides.topic_key ?? 'general',
    title: overrides.title ?? 'Extraction title',
    summary: overrides.summary ?? 'Extraction summary',
    verbatim_quote: overrides.verbatim_quote ?? 'Owner verbatim quote',
    source_type: overrides.source_type ?? 'timeline',
    source_id: overrides.source_id ?? 'tl-1',
    source_at: overrides.source_at ?? now,
    meta_json: JSON.stringify(overrides.meta ?? {}),
    ttl_policy: overrides.ttl_policy ?? 'permanent',
    expires_at: overrides.expires_at ?? null,
    created_at: overrides.created_at ?? now,
    updated_at: overrides.updated_at ?? now,
  };
  db.prepare(`INSERT INTO memory_extractions(
      id,category,authority,status,scope_type,scope_seat,scope_paths_json,topic_key,title,summary,
      verbatim_quote,source_type,source_id,source_at,meta_json,ttl_policy,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.category, row.authority, row.status, row.scope_type, row.scope_seat, row.scope_paths_json,
    row.topic_key, row.title, row.summary, row.verbatim_quote, row.source_type, row.source_id, row.source_at,
    row.meta_json, row.ttl_policy, row.expires_at, row.created_at, row.updated_at,
  );
  return row.id;
}

test('startup and lead handoff include extracted owner decisions and open commitments with strict caps and empty-table parity', t => {
  const { retractExtraction, wipeExtractions } = require('../electron/features/memory/extract.cjs');
  const { readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
  const { buildHandoffText } = require('../electron/features/agents/handoff.cjs');
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db), read = createMemoryReader(db);
  t.after(() => db.close());
  const now = Date.UTC(2026, 11, 2, 12, 0, 0), DAY = 24 * 60 * 60 * 1000;

  write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:ext-handoff' },
    { title: 'Formal rule only', body: 'Keep formal owner rules separate', scope: 'project' });
  write.planTask({
    task_id: 'task-auth', title: 'Update auth flow', description: 'Work on src/auth/login.cjs',
    allow: ['src/auth/login.cjs'], seat: 'backend', at: now - 1000,
  });
  write.appendTimeline({
    id: 'tl-base', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
    body: 'Keep metrics clear', occurred_at: now - 500,
  });

  const beforeStartup = read.buildHandoffContext({ folderLabel: 'Repo' });
  const beforeLead = readLeadProjectContext(db, read, { folderLabel: 'Repo' });

  // Priority ordering: project/workflow requirements first, then active-module decision, then unrelated module.
  addExtraction(db, {
    id: 'ext:unrelated-mod', category: 'owner_decision', authority: 'owner_said', scope_type: 'module', paths: ['src/billing'],
    summary: 'Unrelated module choice', verbatim_quote: 'Keep billing async', source_id: 'tl-unrel', source_at: now, now,
  });
  addExtraction(db, {
    id: 'ext:active-mod', category: 'owner_decision', authority: 'owner_said', scope_type: 'module', paths: ['src/auth'],
    summary: 'Auth token decision', verbatim_quote: 'Auth tokens stay short-lived', source_id: 'tl-auth', source_at: now - 2000, now,
  });
  addExtraction(db, {
    id: 'ext:proj-req', category: 'owner_requirement', authority: 'owner_said', scope_type: 'project',
    summary: '改完必须用数字对比前后', verbatim_quote: '以后每次优化改完都必须用数字对比前后', source_id: 'tl-proj', source_at: now - 3000, now,
  });
  addExtraction(db, {
    id: 'ext:wf-corr', category: 'owner_correction', authority: 'owner_said', scope_type: 'workflow',
    summary: '不要在群聊刷屏内部对话', verbatim_quote: '角色之间的内部对话不要在群聊里刷屏', source_id: 'tl-wf', source_at: now - 4000, now,
  });
  // Model-inferred, retracted, superseded, and expired entries must never appear in Owner decisions.
  addExtraction(db, {
    id: 'ext:inferred-only', category: 'owner_requirement', authority: 'model_inferred', scope_type: 'project',
    summary: 'Inferred should stay out', verbatim_quote: 'Model guessed this', source_id: 'run-inf', source_at: now, now,
  });
  const retId = addExtraction(db, {
    id: 'ext:ret-owner', category: 'owner_correction', authority: 'owner_said', scope_type: 'project',
    summary: 'Retracted owner item', verbatim_quote: 'Should never appear after retract', source_id: 'tl-ret', source_at: now, now,
  });
  assert.equal(retractExtraction(db, { extractionId: retId, now }).ok, true);
  addExtraction(db, {
    id: 'ext:sup-owner', status: 'superseded', category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
    summary: 'Superseded owner item', verbatim_quote: 'Replaced decision', source_id: 'tl-sup', source_at: now, now,
  });
  addExtraction(db, {
    id: 'ext:exp-owner', category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
    summary: 'Expired owner item', verbatim_quote: 'Expired decision', source_id: 'tl-exp', source_at: now - 5 * DAY, expires_at: now - 1000, now,
  });
  // Long entries to stress both 260-byte line limit and 2 KiB / 2.5 KiB section caps.
  const longZh = '必须保持多字节中文字符截断边界完整不出现乱码并保留出处和日期'.repeat(6);
  for (let i = 0; i < 14; i++) {
    addExtraction(db, {
      id: `ext:bulk-${i}`, category: 'owner_decision', authority: 'owner_said', scope_type: 'project',
      summary: `长决定${i} ${longZh}`, verbatim_quote: `长原话${i} ${longZh}`, source_id: `tl-bulk-${i}`, source_at: now - (i + 10) * 1000, now,
    });
  }

  // Open commitments: 7 active (max 5 shown) + 1 expired + 1 fulfilled.
  for (let i = 1; i <= 7; i++) {
    addExtraction(db, {
      id: `ext:commit-${i}`, category: 'open_commitment', authority: 'model_inferred', scope_type: 'project',
      summary: `Follow up item ${i} ` + '承诺说明内容'.repeat(6), verbatim_quote: `Will complete item ${i}`,
      source_type: 'run', source_id: `run-c-${i}`, source_at: now - i * 1000,
      meta: i === 1 ? { when: 'before v1.7 release' } : {}, expires_at: now + 10 * DAY, now,
    });
  }
  addExtraction(db, {
    id: 'ext:commit-expired', category: 'open_commitment', authority: 'owner_said', scope_type: 'project',
    summary: 'Expired promise', verbatim_quote: 'Old promise', source_id: 'tl-cexp', source_at: now - 20 * DAY, expires_at: now - 1000, now,
  });
  addExtraction(db, {
    id: 'ext:commit-done', status: 'fulfilled', category: 'open_commitment', authority: 'owner_said', scope_type: 'project',
    summary: 'Fulfilled promise', verbatim_quote: 'Already done', source_id: 'tl-cdone', source_at: now, now,
  });

  const startup = read.buildHandoffContext({ folderLabel: 'Repo' });
  assert.ok(startup.bytes <= 16 * 1024);
  assert.doesNotMatch(startup.markdown, /\uFFFD/);
  const rulesBody = startup.markdown.match(/## Owner rules\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? '';
  assert.match(rulesBody, /Formal rule only/);
  assert.doesNotMatch(rulesBody, /改完必须用数字对比前后|原话/);

  const extMatch = startup.markdown.match(/(## Owner decisions & requirements \(extracted\)\n[\s\S]*?)(?=\n## |$)/);
  assert.ok(extMatch, 'missing Owner decisions & requirements (extracted) section');
  assert.ok(Buffer.byteLength(extMatch[1]) <= 2 * 1024, `startup section exceeded 2 KiB: ${Buffer.byteLength(extMatch[1])}`);
  const extLines = extMatch[1].trim().split('\n').slice(1);
  assert.ok(extLines.length >= 4);
  for (const line of extLines) {
    assert.ok(Buffer.byteLength(line + '\n') <= 260, `line exceeded 260 bytes: ${Buffer.byteLength(line + '\n')}`);
    assert.match(line, /^- \[(?:要求|决定|纠正)\] .+ — 原话：「.+」\(\d{4}-\d{2}-\d{2}, [^)]+\)$/);
  }
  assert.ok(extLines[0].includes('不要在群聊刷屏内部对话'));
  assert.ok(extLines[1].includes('改完必须用数字对比前后'));
  assert.doesNotMatch(extMatch[1], /Inferred should stay out|Retracted owner item|Superseded owner item|Expired owner item/);

  const commitMatch = startup.markdown.match(/(## Open commitments\n[\s\S]*?)(?=\n## |$)/);
  assert.ok(commitMatch, 'missing Open commitments section');
  assert.ok(Buffer.byteLength(commitMatch[1]) <= 1024, `commitments section exceeded 1 KiB: ${Buffer.byteLength(commitMatch[1])}`);
  const commitLines = commitMatch[1].trim().split('\n').slice(1);
  assert.ok(commitLines.length >= 1 && commitLines.length <= 5);
  assert.match(commitLines[0], /before v1\.7 release, run-c-1\)$/);
  assert.doesNotMatch(commitMatch[1], /Expired promise|Fulfilled promise/);

  // Lead-switch context uses 2.5 KiB cap for owner decisions and 1 KiB (<= 5 items) for commitments.
  const lead = readLeadProjectContext(db, read, { folderLabel: 'Repo' });
  const leadOwnerSection = lead.sections.find(sec => sec.title === 'Owner decisions & requirements (extracted)');
  const leadCommitSection = lead.sections.find(sec => sec.title === 'Open commitments');
  assert.equal(leadOwnerSection?.cap, 2560);
  assert.equal(leadOwnerSection?.maxItemBytes, 260);
  assert.equal(leadCommitSection?.cap, 1024);
  assert.ok(leadCommitSection.items.length <= 5 && leadCommitSection.total === 7);
  const authIdx = leadOwnerSection.items.findIndex(line => line.includes('Auth token decision'));
  const unrelIdx = leadOwnerSection.items.findIndex(line => line.includes('Unrelated module choice'));
  assert.ok(authIdx >= 0 && unrelIdx > authIdx, 'active-module decision must rank ahead of unrelated module');
  const renderedLead = buildHandoffText(lead, { fromAgent: 'claude', toAgent: 'codex', activeRuns: [], repo: { branch: 'main', head: 'abc' } });
  const leadExtRendered = renderedLead.match(/(## Owner decisions & requirements \(extracted\)\n[\s\S]*?)(?=\n## |$)/);
  assert.ok(leadExtRendered && Buffer.byteLength(leadExtRendered[1]) <= 2560);
  const leadCommitRendered = renderedLead.match(/(## Open commitments\n[\s\S]*?)(?=\n## |$)/);
  assert.ok(leadCommitRendered && Buffer.byteLength(leadCommitRendered[1]) <= 1024);

  // Wiping or dropping extraction tables restores byte-for-byte identical output.
  assert.equal(wipeExtractions(db).ok, true);
  assert.deepEqual(read.buildHandoffContext({ folderLabel: 'Repo' }), beforeStartup);
  assert.deepEqual(readLeadProjectContext(db, read, { folderLabel: 'Repo' }), beforeLead);
  db.exec('DROP TABLE IF EXISTS memory_extraction_sources; DROP TABLE IF EXISTS memory_extractions; DROP TABLE IF EXISTS extraction_search_index;');
  assert.deepEqual(read.buildHandoffContext({ folderLabel: 'Repo' }), beforeStartup);
  assert.deepEqual(readLeadProjectContext(db, read, { folderLabel: 'Repo' }), beforeLead);
});
