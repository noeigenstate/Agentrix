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
  // A start waits at most a second for the record, then starts with the empty handoff. Open the memory worker first: a
  // cold worker on a slow CI disk took longer, and this test is about what the handoff holds.
  assert.equal((await memory.openProjectMemory(project, 'handoff', { folderLabel: 'Fixture', maxBytes: 16384 })).empty, false);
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

test('buildHandoffContext carries rules, the board, open issues and the recorded conversation, and no derived summary', t => {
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

  const handoff = read.buildHandoffContext({ folderLabel: 'Repo' });
  assert.ok(handoff.bytes <= 16 * 1024);
  assert.deepEqual([...handoff.markdown.matchAll(/^## (.+)$/gm)].map(match => match[1]),
    ['Owner rules', 'Tasks', 'Open issues and failed checks', 'Recent conversation']);
  assert.match(handoff.markdown.match(/## Owner rules\n([\s\S]*?)(?=\n## |$)/)[1], /Formal owner rule/);
  // The board leaves out the task delivered long ago and the orphaned wait, and says how many it left out.
  const tasksSection = handoff.markdown.match(/## Tasks\n([\s\S]*?)(?=\n## |$)/)[1];
  assert.match(tasksSection, /Implement session retry/);
  assert.doesNotMatch(tasksSection, /Ancient completed task|Orphaned wait task/);
  assert.match(tasksSection, /\(2 omitted; use task_board for details\)/);
  // Every real open bug is listed as recorded, a repeated local failure once, and neither a placeholder nor a failure that passed later.
  const issuesSection = handoff.markdown.match(/## Open issues and failed checks\n([\s\S]*?)(?=\n## |$)/)[1];
  assert.equal(issuesSection.match(/Retry loop drops heartbeat packet/g).length, 2);
  assert.equal(issuesSection.match(/node --test tests\/retry\.test\.cjs/g).length, 1);
  assert.doesNotMatch(issuesSection, /unknown|Old lint fail|\dx, /);
  // The conversation is the recorded messages themselves, old and new.
  assert.match(handoff.markdown, /### Owner\nOld discussion about retry strategy/);
  assert.match(handoff.markdown, /### Owner\nRecent owner question/);
  assert.doesNotMatch(handoff.markdown, /summar|catalog|commitment|Candidate|conclusion|memory_remember|memory_recall/i);
  assert.equal(handoff.markdown.trimEnd().split('\n').at(-1), 'Use memory_search, task_board or file_history for details.');
});

test('the lead switch handoff is built from owner rules, the task board and evidence records, with the conversation read separately', t => {
  const { readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
  const { buildHandoffText } = require('../electron/features/agents/handoff.cjs');
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db), read = createMemoryReader(db);
  t.after(() => db.close());
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);

  write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:lead-handoff' },
    { title: 'Formal rule only', body: 'Keep formal owner rules separate', scope: 'project' });
  write.planTask({ task_id: 'task-auth', title: 'Update auth flow', description: 'Work on src/auth/login.cjs',
    allow: ['src/auth/login.cjs'], seat: 'backend', at: now - 1000 });
  write.reportBug({ kind: 'orchestrator' }, { bug_id: 'bug-login', title: 'Login loops on expiry', description: 'Token refresh repeats', severity: 'high' });
  write.recordChecks([{ id: 'chk-auth', command: 'node --test tests/auth.test.cjs', status: 'fail', summary: 'Expired token', recorded_at: Date.now() - 1000 }]);
  write.appendTimeline({ id: 'tl-owner', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Keep metrics clear', occurred_at: now - 500 });

  const lead = readLeadProjectContext(db, read, { folderLabel: 'Repo' });
  assert.deepEqual(Object.keys(lead).sort(), ['available', 'header', 'sections']);
  assert.deepEqual(lead.sections.map(section => [section.title, section.total, section.items]), [
    ['Owner rules', 1, ['- Formal rule only: Keep formal owner rules separate\n']],
    ['Tasks', 1, ['- task-auth | planned | Update auth flow\n']],
    ['Open issues', 1, ['- Login loops on expiry | high\n']],
    ['Failed checks', 1, ['- node --test tests/auth.test.cjs | Expired token\n']],
  ]);
  const rounds = [{ turnId: 'turn-1', at: now, owners: ['Ship the auth fix today'], replies: ['Started on it'] }];
  const rendered = buildHandoffText(lead, { fromAgent: 'claude', toAgent: 'codex', activeRuns: [], rounds,
    repo: { branch: 'main', head: 'abc', uncommitted: 0, unpushed: '0' } });
  assert.deepEqual([...rendered.matchAll(/^## (.+)$/gm)].map(match => match[1]),
    ['Roles you inherit', 'Repository', 'Recent conversation', 'Owner rules', 'Tasks', 'Open issues', 'Failed checks']);
  assert.match(rendered, /### Owner\n> Ship the auth fix today\n### Orchestrator\n> Started on it/);
  assert.doesNotMatch(rendered, /Keep metrics clear/, 'the project context carries no conversation of its own');
  assert.doesNotMatch(rendered, /catalog|commitment|Candidate|conclusion|summar|memory_remember|memory_recall/i);
  const note = startupNote('Read', '/test/handoff', null);
  assert.match(note, /Follow repository rules and Owner rules first\./);
  assert.doesNotMatch(note, /memory_remember|memory_recall|catalog/);
});
