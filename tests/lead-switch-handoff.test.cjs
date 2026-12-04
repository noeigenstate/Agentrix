// The handoff written when the owner moves the lead seat to another CLI's model: previous rounds,
// switch header the program adds, and the merged file within its limit.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { buildHandoffText, startupNote, boundedContext, SWITCH_LIMIT }
  = require('../electron/features/agents/handoff.cjs');
const { repositoryState } = require('../electron/app/lead-switch-handoff.cjs');
const { readLeadHandoff, readLeadProjectContext } = require('../electron/features/memory/owner-inputs.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const bytes = text => Buffer.byteLength(text);
const digest = text => createHash('sha256').update(text).digest('hex');
const runs = [
  { run_id: 'run-a1', seat: 'backend', title: '切换引擎', status: 'running' },
  { run_id: 'run-b2', seat: 'frontend', title: '提示文字', status: 'waiting', question: '要不要保留旧按钮？\n选项 1 或 2' },
  { run_id: 'run-c3', seat: 'architect', title: '只读方案', status: 'ended' },
];
const repo = { branch: 'beta', head: 'c795fa21', uncommitted: 12, unpushed: 2 };
const details = (patch = {}) => ({ fromAgent: 'claude', fromModel: 'claude-opus-5-5', fromSessionId: 'old-session-1',
  toAgent: 'codex', toModel: 'gpt-6', at: Date.UTC(2026, 10, 29, 8, 30), activeRuns: runs, repo,
  terminalId: 'pane', rounds: [{ owners: ['交接要完整'], replies: ['测试写好了'] }], ...patch });
const header = patch => buildHandoffText(null, details(patch));
const section = (title, items) => ({ title, head: `## ${title}\n`, items });

// The memory's own handoff: header, rules, tasks, issues, recent conversation (oldest first) and footer.
function baseContext({ tasks = 2 } = {}) {
  return { header: '# Project memory for <home>/app\n', sections: [
    section('Owner rules', ['- 不要自动发版: 发版前先问主人\n']),
    section('Tasks', Array.from({ length: tasks }, (_, n) => `- task-${n} | running | 任务 ${n} ${'说明'.repeat(30)}\n`)),
    section('Open issues and failed checks', ['- 旧档导入后 WAL 文件不收回 | high\n']),
  ] };
}

test('the recent owner and reply pairs stay together, newest first, ahead of the rules and tasks', () => {
  const rounds = Array.from({ length: 4 }, (_, n) => ({
    owners: [`Owner ${4 - n}\n  keep the indent  `],
    replies: [`Reply ${4 - n}\n\n${'正文'.repeat(540)}\nend ${4 - n}`],
  }));
  const text = buildHandoffText(baseContext(), details({ rounds, roundTotal: 14 }));
  const starts = rounds.slice(0, 3).map(round => {
    const start = text.indexOf('> ' + round.owners[0].replace('\n', '\n> '));
    const reply = '> ' + round.replies[0].replaceAll('\n', '\n> ');
    assert.ok(start >= 0 && text.indexOf(reply, start) > start);
    return start;
  });
  assert.ok(starts[0] < starts[1] && starts[1] < starts[2] && starts[2] < text.indexOf('## Owner rules'));
  assert.match(text, /old-session-1.*(?:node:sqlite|memory_get)/s);
});

test('whole project records are paired by pane, provider session and turn, with aliases excluded', t => {
  const { DatabaseSync } = require('node:sqlite');
  const folder = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(folder, { recursive: true });
  const root = fs.mkdtempSync(path.join(folder, 'lead-rounds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initMemoryTestGit(root);
  using db = new DatabaseSync(path.join(root, '.git', 'rounds-fixture.sqlite'));
  db.exec(`CREATE TABLE timeline(id TEXT, turn_id TEXT, kind TEXT, body TEXT, speaker_kind TEXT, speaker_agent TEXT,
    provider_session_id TEXT, metadata_json TEXT, occurred_at INTEGER, seq INTEGER, supersedes_id TEXT)`);
  const insert = db.prepare('INSERT INTO timeline VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const row = (id, turn, kind, body, at, patch = {}) => insert.run(id, turn, kind, body, patch.speaker ?? (kind === 'owner_ask' ? 'owner' : 'orchestrator'),
    patch.agent ?? 'claude', patch.session ?? 'old-session-1', JSON.stringify({ terminalId: patch.pane ?? 'pane' }), at, at, patch.supersedes ?? null);
  row('a', 'one', 'owner_ask', 'First owner', 1);
  row('b', 'two', 'owner_ask', 'Second owner preview', 2);
  row('b2', 'two', 'owner_ask', 'Second owner full', 3, { supersedes: 'b' });
  row('r2', 'two', 'orchestrator_reply', 'Second reply', 4);
  row('r1', 'one', 'orchestrator_reply', 'First reply', 5);
  row('c', 'one', 'owner_ask', 'Another pane', 6, { pane: 'other' });
  row('r3', 'two', 'orchestrator_reply', 'Another session', 7, { session: 'other' });
  row('d', 'three', 'owner_ask', 'Unpaired owner', 8);
  assert.deepEqual(readLeadHandoff(db, { agent: 'claude', providerSessionId: 'old-session-1', terminalId: 'pane' }).rounds, [
    { turnId: 'two', at: 3, owners: ['Second owner full'], replies: ['Second reply'] },
    { turnId: 'one', at: 1, owners: ['First owner'], replies: ['First reply'] },
  ]);
});

test('repository branch and paths survive when the optional unpushed count runs out of time', async () => {
  const calls = [];
  let reads = 0;
  const repo = await repositoryState('.', async args => {
    calls.push(args[0]);
    if (args[0] === 'status') return '# branch.oid abc123\0# branch.head beta\0? note.txt\0';
    if (args[0] === 'rev-list') return '7\n';
    throw new Error('unneeded Git process');
  }, async read => {
    if (reads++ === 0) return read();
    void read();
    return { timedOut: true };
  });
  assert.deepEqual(calls, ['status', 'rev-list']);
  assert.deepEqual(repo, { branch: 'beta', head: 'abc123', uncommitted: 1, files: ['?? note.txt'], unpushed: undefined });
  assert.match(header({ repo }), /Omitted: Unpushed commits.*git rev-list/);
});

test('Git status lists an untracked directory without walking every untracked file', async () => {
  const repo = await repositoryState('.', async args => {
    if (args[0] !== 'status') return '0\n';
    return args.includes('--untracked-files=normal') ? '? generated/\0' : '? generated/one\0? generated/two\0';
  });
  assert.deepEqual(repo.files, ['?? generated/']);
  assert.equal(repo.uncommitted, 1);
});

test('the program handoff names the switch, repository and inherited roles with their questions', () => {
  const text = header();
  assert.match(text, /from Claude Code \(claude-opus-5-5\) to Codex \(gpt-6\) at 2026-11-29T08:30:00\.000Z/);
  assert.match(text, /session old-session-1.*kept in history and can be resumed/);
  assert.match(text, /provider_session_id = "old-session-1".*metadata terminalId "pane".*memory_get/);
  assert.ok(text.includes('- run-a1 | backend | 切换引擎 | running'));
  assert.ok(text.includes('- run-b2 | frontend | 提示文字 | waiting for an answer: 要不要保留旧按钮？ 选项 1 或 2'));
  assert.ok(text.includes('- run-c3 | architect | 只读方案 | ended, result not read yet'));
  assert.match(text, /take over these roles with roles_status, wait_roles, answer_role, role_result and stop_role/i);
  for (const part of ['Branch: beta', 'HEAD: c795fa21', 'Uncommitted files: 12', 'Unpushed commits: 2']) assert.ok(text.includes(part), part);
  assert.deepEqual(text.match(/^## .*/gm), ['## Roles you inherit', '## Repository', '## Recent conversation']);
});

test('a long recent owner message is clipped at a Unicode boundary with an exact count and keeps the other messages', () => {
  const long = 'Large owner instruction ' + '🧪'.repeat(20000);
  const rounds = [
    { owners: [long], replies: ['Newest reply still complete'] },
    { owners: ['Second owner still complete'], replies: ['Second reply still complete'] },
    { owners: ['Third owner still complete'], replies: ['Third reply still complete'] },
  ];
  const text = header({ rounds });
  const kept = text.match(/> Large owner instruction (🧪+)…/u);
  const omitted = text.match(/recent round 1, owner message: (\d+) characters omitted/);
  assert.ok(kept);
  assert.equal(Number(omitted?.[1]), 20000 - [...kept[1]].length);
  for (const message of [rounds[0].replies[0], ...rounds.slice(1).flatMap(round => [...round.owners, ...round.replies])]) {
    assert.ok(text.includes('> ' + message));
  }
  assert.ok(bytes(text) <= SWITCH_LIMIT);
  assert.ok(!text.includes('\uFFFD') && Buffer.from(text).toString('utf8') === text);
});

test('no inherited roles or stored pairs still produces a readable file with recovery directions', () => {
  const text = header({ activeRuns: [], repo: null, rounds: [], conversationIssue: 'the record read timed out' });
  assert.match(text, /No role is running or waiting to be read/);
  assert.match(text, /Omitted: Repository .*git status/);
  assert.match(text, /Omitted: Recent conversation .*node:sqlite/);
  assert.match(text, /Omitted: Earlier conversation .*node:sqlite/);
});
test('renames are one changed file and a capped Git file list accounts for every omitted path', async () => {
  const edited = Array.from({ length: 50 }, (_, index) => '1 .M N... 100644 100644 100644 abc def src/file-' + index + '.cjs\0').join('');
  const status = '# branch.oid abc123\0# branch.head beta\0' + '2 R. N... 100644 100644 100644 abc def R100 new.txt\0old.txt\0' + edited;
  const repo = await repositoryState('.', async args => args[0] === 'status' ? status : '2\n');
  const text = header({ repo });
  assert.equal(repo.uncommitted, 51);
  assert.match(text, /old\.txt -> new\.txt/);
  assert.match(text, /src\/file-0\.cjs/);
  const kept = text.match(/src\/file-\d+\.cjs/g).length + 1;
  assert.match(text, new RegExp(`Omitted: ${51 - kept} of 51 .*git status`));
});

test('the merged handoff scrubs credentials from the whole pair and quotes its internal headings', () => {
  const rounds = [{ owners: ['密钥是 sk-ant-api03-abcdefghijklmnop 别外传'],
    replies: ['password=hunter2hunter2\n## Heading in the reply\n-----BEGIN PRIVATE KEY-----\nfixture-key-body\n-----END PRIVATE KEY-----'] }];
  const text = buildHandoffText(baseContext(), details({ rounds }));
  assert.ok(text.startsWith('# Lead switch handoff\n'));
  assert.ok(!text.includes('sk-ant-api03') && !text.includes('hunter2') && !text.includes('fixture-key-body'));
  assert.match(text, /> ## Heading in the reply/);
  assert.match(text, /> <private-key>/);
  assert.match(text, /<secret>/);
  assert.equal(text.match(/Use memory_search/g).length, 1);
  assert.equal(SWITCH_LIMIT, 32 * 1024);
});

test('earlier conversation is omitted before tasks and issues, with a lookup tool for each loss', () => {
  const rounds = Array.from({ length: 30 }, (_, n) => ({ owners: [`Owner ${29 - n} ${'对话'.repeat(400)}`], replies: [`Reply ${29 - n}`] }));
  const text = buildHandoffText(baseContext({ tasks: 60 }), details({ rounds }), { limit: 16000 });
  assert.ok(bytes(text) <= 16000);
  assert.match(text, /## Owner rules/);
  assert.match(text, /## Recent conversation[\s\S]*Reply 27[\s\S]*## Owner rules/);
  assert.match(text, /Omitted: .*rounds of Earlier conversation.*node:sqlite/);
  assert.doesNotMatch(text, /Reply 0(?:\n|$)/);
  const tighter = buildHandoffText(baseContext({ tasks: 60 }), details({ rounds }), { limit: 8000 });
  assert.match(tighter, /Omitted: .*tasks of Tasks.*task_board/);
  assert.match(tighter, /Omitted: all 27 rounds of Earlier conversation/);
});

test('an oversized role list leaves an exact omission count and room for three short owner and reply pairs', () => {
  const activeRuns = Array.from({ length: 400 }, (_, n) => ({ run_id: `run-${n}`, seat: '后端', title: '很长的标题'.repeat(10), status: 'running' }));
  const rounds = Array.from({ length: 3 }, (_, n) => ({ owners: ['Owner instruction ' + n], replies: ['Orchestrator reply ' + n] }));
  const text = header({ activeRuns, rounds });
  assert.ok(bytes(text) <= SWITCH_LIMIT);
  const kept = text.match(/^- run-\d+/gm).length;
  assert.match(text, new RegExp(`Omitted: ${400 - kept} of 400 roles of Roles you inherit.*roles_status`));
  assert.match(text, /Orchestrator reply 2/);
});
test('the startup note includes the keyed memory instructions with a handoff and keeps the plain note unchanged', () => {
  assert.equal(digest(startupNote('Reading view note.', 'C:\\h\\t1.md', 'D:\\w\\skills', { note: 'Launch note.' }, 'C:\\a\\dispatch.cjs')),
    '9aefa8f3896c55a818ae177045219cc5564e59b21a89b67f81c2ffa9de4f2712');
  assert.equal(digest(startupNote('R.', null)), '8caaa68fd9767db208fdcc3358cdc8b767a36399abbe0e2fec104bffd3d6d04b');
  // The 16 KiB file budgets three bytes for its UTF-8 BOM on Windows.
  const characters = process.platform === 'win32' ? 5459 : 5460;
  assert.equal(boundedContext('汉'.repeat(7000)), '汉'.repeat(characters) + '…\n');
});

test('the takeover startup note tells the new lead to read the whole handoff, take over roles and not redo or redispatch', () => {
  const note = startupNote('Read.', 'C:\\h\\t1.md', null, null, null, { fromAgent: 'claude', fromModel: 'claude-opus-5-5' });
  assert.match(note, /taking over work in progress from Claude Code \(claude-opus-5-5\)/);
  assert.match(note, /read the whole file C:\/h\/t1\.md/);
  assert.match(note, /roles_status, wait_roles, answer_role, role_result and stop_role/);
  assert.match(note, /do not dispatch a running role again and do not redo finished work/);
  assert.match(note, /memory_search, memory_get, task_board or file_history/);
  assert.ok(!note.includes('for any recent development work') && !/["\\\n]/.test(note));
});

test('readLeadProjectContext filters orphaned waiting tasks, invalid bugs and superseded local or CI failures', t => {
  const { execFileSync } = require('node:child_process');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'lead-project-ctx-'));
  t.after(() => {
    const objects = path.join(root, '.git', 'objects');
    if (process.platform === 'win32' && fs.existsSync(objects)) {
      for (const entry of fs.readdirSync(objects, { withFileTypes: true, recursive: true })) {
        if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o600);
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  initMemoryTestGit(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n', { mode: 0o600 });
  git('add', 'a.txt');
  git('commit', '-qm', 'first');
  const firstSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n', { mode: 0o600 });
  git('add', 'a.txt');
  git('commit', '-qm', 'second');

  const { dbPath } = resolveDbPath(root, { create: true });
  using db = openMemoryDb(dbPath);
  const write = createMemoryWriter(db, { spoolDir: null }), now = Date.now();
  const orphaned = write.planTask({ title: 'Stale waiting', description: 'Ended' }).task_id;
  db.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(orphaned);
  const active = write.planTask({ title: 'Live waiting', description: 'Running' }).task_id;
  const runId = write.createRun({ task_id: active, seat: 'backend', agent: 'codex' }).run_id;
  write.confirmRun(runId, { observed_model: 'gpt' });
  write.updateMyTask({ taskId: active, runId, seat: 'backend' }, { status: 'waiting', note: 'Question' });

  db.prepare(`INSERT INTO bugs(id,title,description,severity,status,found_by_kind,created_at,updated_at)
    VALUES('b-bad','unknown','raw','low','open','legacy',?,?),('b-empty','Valid title','','low','open','orchestrator',?,?)`).run(now, now, now, now);
  const realBug = write.reportBug({ kind: 'orchestrator' }, { title: 'Real issue', description: 'Still open', severity: 'high' }).bug_id;
  write.reportBug({ kind: 'orchestrator' }, { title: 'Updated issue', description: 'Supersedes real', severity: 'high', supersedes_id: realBug });

  write.recordChecks([
    { id: 'c-fixed-fail', command: 'npm run lint', status: 'fail', summary: 'Earlier lint fail', recorded_at: now - 3000 },
    { id: 'c-fixed-pass', command: 'npm run lint', status: 'pass', recorded_at: now - 2000 },
    { id: 'c-open-fail', command: 'npm run build', status: 'fail', summary: 'Still broken', recorded_at: now - 1000 },
    { id: 'c-superseded-ci', source: 'ci_github', commit_sha: firstSha, ci_run_id: '55', command: 'CI Suite', status: 'fail', summary: 'Old HEAD', finished_at: now - 500, recorded_at: now - 500 },
  ]);

  const context = readLeadProjectContext(db, createMemoryReader(db), { folderLabel: 'Fixture' });
  const byTitle = Object.fromEntries(context.sections.map(item => [item.title, item]));
  assert.equal(byTitle.Tasks.total, 1);
  assert.match(byTitle.Tasks.items.join(''), /Live waiting/);
  assert.doesNotMatch(byTitle.Tasks.items.join(''), /Stale waiting/);
  assert.equal(byTitle['Open issues'].total, 1);
  assert.match(byTitle['Open issues'].items.join(''), /Updated issue/);
  assert.doesNotMatch(byTitle['Open issues'].items.join(''), /unknown|Valid title|Real issue/);
  assert.equal(byTitle['Failed checks'].total, 1);
  assert.match(byTitle['Failed checks'].items.join(''), /npm run build/);
  assert.doesNotMatch(byTitle['Failed checks'].items.join(''), /npm run lint|CI Suite/);
});

test('readLeadProjectContext includes key conclusions, candidate counts, clusters and period summaries and matches baseline when empty', t => {
  const { rebuildConsolidation, wipeConsolidation } = require('../electron/features/memory/consolidate.cjs');
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const write = createMemoryWriter(db, { spoolDir: null }), read = createMemoryReader(db);
  const DAY = 24 * 60 * 60 * 1000, now = Date.now(), oldAt = now - 9 * DAY;

  write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:lead-ctx' },
    { title: 'Lead rule', body: 'Keep switch handoffs accurate', scope: 'project' });
  const t1 = write.planTask({ task_id: 'lead-t1', title: 'Sync worker state', description: 'Edit src/sync.cjs', allow: ['src/sync.cjs'], at: now - 4000 }).task_id;
  write.planTask({ task_id: 'lead-t2', parent_task_id: t1, title: 'Verify worker state', description: 'Verify src/sync.cjs', allow: ['src/sync.cjs'], at: now - 3000 });
  const oldTask = write.planTask({ task_id: 'lead-old', title: 'Settled old task', description: 'Completed earlier', at: oldAt }).task_id;
  const oldRun = write.createRun({ run_id: 'lead-old-run', task_id: oldTask, seat: 'backend', agent: 'codex', at: oldAt }).run_id;
  write.finalizeRun({ run_id: oldRun, end_reason: 'exit', answer_text: 'Done', ended_at: oldAt + 1000 });
  db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(oldAt + 1000, oldTask);
  write.appendTimeline({ id: 'lead-old-tl', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Old request', occurred_at: oldAt });
  for (let i = 1; i <= 3; i++) {
    write.recordChecks([{ id: `lead-chk-${i}`, command: 'node --test tests/sync.test.cjs', status: 'fail', summary: 'Sync timeout', recorded_at: now - i * 500 }]);
  }

  const baseline = readLeadProjectContext(db, read, { folderLabel: 'Fixture' });
  assert.equal(Object.hasOwn(baseline, 'periodSummaries'), false);

  assert.equal(rebuildConsolidation(db, { now, skipGit: true }).ok, true);
  const consolidated = readLeadProjectContext(db, read, { folderLabel: 'Fixture' });
  const byTitle = Object.fromEntries(consolidated.sections.map(item => [item.title, item]));
  assert.match(byTitle['Owner rules'].items.join(''), /Lead rule/);
  assert.doesNotMatch(byTitle['Owner rules'].items.join(''), /待主人确认/);
  assert.match(byTitle['Candidate rules'].items.join(''), /1 条候选规则待主人确认/);
  assert.ok(byTitle['Key conclusions'] && byTitle['Key conclusions'].items.length === 1);
  assert.match(byTitle['Key conclusions'].items[0], /\(\d+ sources\)\n$/);
  assert.doesNotMatch(byTitle.Tasks.items.join(''), /Settled old task/);
  assert.equal(byTitle.Tasks.total, byTitle.Tasks.items.length + 1);
  assert.match(byTitle['Failed checks'].items.join(''), /node --test tests\/sync\.test\.cjs.*\(3x, fail\)/);
  assert.ok(Array.isArray(consolidated.periodSummaries) && consolidated.periodSummaries.length === 1);

  assert.equal(wipeConsolidation(db).ok, true);
  assert.deepEqual(readLeadProjectContext(db, read, { folderLabel: 'Fixture' }), baseline);
});

test('leadContext forwards periodSummaries into buildHandoffText and omits them when absent or unavailable', () => {
  const { leadContext } = require('../electron/app/project-handoff.cjs');
  const periodSummaries = [{ id: 'p-1', title: 'Period 2026-11-20', body: 'Completed initial backend wiring', day: '2026-11-20' }];
  const ctx = leadContext({ available: true, sections: [section('Owner rules', ['- Rule A\n'])], periodSummaries }, null);
  assert.deepEqual(ctx.periodSummaries, periodSummaries);
  const rendered = buildHandoffText(ctx, details());
  assert.match(rendered, /## Earlier conversation[\s\S]*### Period 2026-11-20 \[digest:p-1\][\s\S]*Completed initial backend wiring/);

  const withoutSummaries = leadContext({ available: true, sections: [section('Owner rules', ['- Rule A\n'])] }, null);
  assert.equal(Object.hasOwn(withoutSummaries, 'periodSummaries'), false);

  const unavailable = leadContext({ available: false, periodSummaries }, null);
  assert.equal(Object.hasOwn(unavailable, 'periodSummaries'), false);
});

test('prepareHandoff runs extractCatchUp in parallel and timeout, error, or missing method never slows or fails switching', async t => {
  const os = require('node:os');
  const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-handoff-catchup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const project = { id: 'proj-1', kind: 'local', path: root };
  const host = { terminalId: 't-1', sessionKey: 'k-1', nativeStructured: true, activityInputAt: 1 };
  const session = { spec: { terminalId: 't-1', cwd: root, agent: 'claude', model: 'claude-opus-5-5', providerSessionId: 's-1' }, record: { turnRevision: 1 } };
  const sessions = new Map([['t-1', host]]);
  const store = { projects: [project], findTerminal: () => ({ project, record: {} }) };
  const app = { getPath: () => root };
  const periodSummaries = [{ id: 'dig-1', title: '2026-11-28', body: 'Shipped memory extraction', day: '2026-11-28' }];
  const baseOpenMemory = (_proj, op) => op === 'lead-handoff'
    ? { available: true, replySaved: true, rounds: [{ turnId: 'u1', at: 100, owners: ['Switch now'], replies: ['Ready'] }], roundTotal: 1 }
    : { available: true, sections: [section('Owner rules', ['- Keep switches fast\n'])], periodSummaries };

  // 1. Hanging extractCatchUp (held open by test) must NOT block prepareHandoff or write().
  const catchUpCalls = [];
  const catchUpGate = Promise.withResolvers();
  let catchUpSettled = false;
  const handoffSlow = createProjectHandoff({
    app, getStore: () => store, sessions,
    execGit: async () => { throw new Error('no git'); },
    catchUpTimeoutMs: 5000,
    memory: {
      openProjectMemory: baseOpenMemory,
      extractCatchUp(projectId, opts) {
        catchUpCalls.push({ projectId, opts });
        return catchUpGate.promise.finally(() => { catchUpSettled = true; });
      },
    },
  });
  const file1 = path.join(root, 'handoff-1.md');
  const prepared1 = await handoffSlow.prepareHandoff(session, { agent: 'codex', model: 'gpt-6.2-sol' }, { current: () => true, handoffFile: file1 });
  assert.ok(prepared1, 'prepareHandoff returned a writer');
  assert.equal(catchUpSettled, false, 'prepareHandoff completed while extractCatchUp was still pending');
  assert.equal(prepared1.write(), true);
  assert.equal(catchUpSettled, false, 'write() completed while extractCatchUp was still pending');
  catchUpGate.resolve({ ran: false, skipped: true, reason: 'done' });
  await catchUpGate.promise;
  const text1 = fs.readFileSync(file1, 'utf8');
  assert.match(text1, /Shipped memory extraction/);
  assert.equal(catchUpCalls.length, 1);
  assert.equal(catchUpCalls[0].projectId, 'proj-1');
  assert.equal(catchUpCalls[0].opts.timeoutMs, 5000);
  assert.equal(catchUpCalls[0].opts.project, project);
  assert.equal(catchUpCalls[0].opts.cwd, root);

  // 2. Missing or throwing extractCatchUp never fails switch.
  for (const memory of [
    { openProjectMemory: baseOpenMemory },
    { openProjectMemory: baseOpenMemory, extractCatchUp: () => { throw new Error('boom'); } },
    { openProjectMemory: baseOpenMemory, extractCatchUp: async () => { throw new Error('async boom'); } },
  ]) {
    const handoff = createProjectHandoff({ app, getStore: () => store, sessions, execGit: async () => { throw new Error('no git'); }, memory });
    const file = path.join(root, `handoff-err-${Math.random().toString(16).slice(2)}.md`);
    const prepared = await handoff.prepareHandoff(session, { agent: 'codex', model: 'gpt-6.2-sol' }, { current: () => true, handoffFile: file });
    assert.equal(prepared.write(), true);
  }

  // 3. Fast extractCatchUp that completes before write() refreshes context so new periodSummaries enter the handoff.
  let reads = 0;
  const refreshed = Promise.withResolvers();
  const handoffFast = createProjectHandoff({
    app, getStore: () => store, sessions,
    execGit: async () => { throw new Error('no git'); },
    onCatchUpRefreshed: refreshed.resolve,
    memory: {
      openProjectMemory(_proj, op) {
        if (op === 'lead-handoff') return { available: true, replySaved: true, rounds: [], roundTotal: 0 };
        reads++;
        return {
          available: true,
          sections: [section('Owner rules', ['- Keep switches fast\n'])],
          periodSummaries: reads === 1 ? [] : [{ id: 'dig-fresh', title: 'Fresh summary', body: 'Extracted during warmup', day: '2026-12-02' }],
        };
      },
      extractCatchUp: async () => ({ ran: true, skipped: false, reason: null }),
    },
  });
  const file3 = path.join(root, 'handoff-fresh.md');
  const prepared3 = await handoffFast.prepareHandoff(session, { agent: 'codex', model: 'gpt-6.2-sol' }, { current: () => true, handoffFile: file3 });
  await refreshed.promise;
  assert.equal(prepared3.write(), true);
  assert.match(fs.readFileSync(file3, 'utf8'), /Extracted during warmup/);
});
