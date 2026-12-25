require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeHandoff, startupNote, buildHandoffText, SWITCH_LIMIT } = require('../electron/features/agents/handoff.cjs');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { encodeClaudeCwd } = require('../electron/claude-sessions.cjs');

const line = value => JSON.stringify(value) + '\n';

test('a stalled database read leaves a usable handoff and releases native startup', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-handoff-timeout-')), entered = Promise.withResolvers();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = await fs.mkdtemp(path.join(root, 'project-'));
  const host = createProjectHandoff({ app: { getPath: () => root }, memory: { openProjectMemory() {
    entered.resolve();
    return new Promise(() => {});
  } } });
  const pending = host.refreshHandoff({ id: 'project', kind: 'local', path: cwd }, 'terminal', cwd);
  await entered.promise;
  t.mock.timers.tick(1000);
  assert.equal(await pending, false);
  assert.equal((await fs.readFile(host.handoffFile('terminal'), 'utf8')).trim(), 'No earlier work is included in this handoff.');
});

test('a CLI starting in a folder gets the latest rounds of both CLIs there, newest first, kept for good', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-handoff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), claudeHome = path.join(root, 'claude'), codexHome = path.join(root, 'codex'), file = path.join(root, 'out', 'handoff.md'), memoryDir = path.join(root, 'memory');
  await fs.mkdir(cwd);
  // Claude Code worked here yesterday: one round that changed a file and ran the tests.
  const claudeId = randomUUID(), claudeFolder = path.join(claudeHome, 'projects', encodeClaudeCwd(cwd));
  await fs.mkdir(claudeFolder, { recursive: true });
  const claudeFile = path.join(claudeFolder, `${claudeId}.jsonl`), at = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  await fs.writeFile(claudeFile, [
    { type: 'user', uuid: 'u1', timestamp: at, cwd, sessionId: claudeId, message: { role: 'user', content: '给登录页加上验证码' } },
    { type: 'assistant', uuid: 'a1', timestamp: at, sessionId: claudeId, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: path.join(cwd, 'login.ts'), old_string: 'a', new_string: 'b' } }] } },
    { type: 'assistant', uuid: 'a2', timestamp: at, sessionId: claudeId, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } }] } },
    { type: 'user', uuid: 'n1', timestamp: at, sessionId: claudeId, message: { role: 'user', content: '<task-notification><status>completed</status></task-notification>' } },
    { type: 'assistant', uuid: 'a3', timestamp: at, sessionId: claudeId, message: { role: 'assistant', content: [{ type: 'text', text: '验证码加好了，测试通过。' }] } },
  ].map(line).join(''));
  const yesterday = new Date(Date.now() - 24 * 3600 * 1000); await fs.utimes(claudeFile, yesterday, yesterday);
  // Codex worked here an hour ago.
  const codexId = randomUUID(), day = path.join(codexHome, 'sessions', '2026', '10', '12');
  await fs.mkdir(day, { recursive: true });
  const message = (type, text) => ({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'item_completed', item: { type, id: randomUUID(), content: [{ type: 'text', text }] } } });
  await fs.writeFile(path.join(day, `rollout-2026-10-12T10-00-00-${codexId}.jsonl`), [
    { type: 'session_meta', payload: { id: codexId, cwd, source: 'cli' } }, message('UserMessage', '把验证码的过期时间改成 5 分钟'), message('AgentMessage', '改成 5 分钟了。'),
  ].map(line).join(''));

  await fs.writeFile(memoryDir, 'temporarily unavailable');
  await assert.rejects(writeHandoff(file, cwd, { memoryDir, codexHome, claudeHome }));
  await fs.unlink(memoryDir);
  assert.equal(await writeHandoff(file, cwd, { memoryDir, codexHome, claudeHome }), true);
  const text = await fs.readFile(file, 'utf8');
  // On Windows the agents read it through PowerShell 5.1, which takes a file without a byte-order mark for the system
  // code page and garbles every Chinese word (Codex did, and knew nothing of the work).
  assert.equal(text.startsWith('﻿'), process.platform === 'win32', 'a byte-order mark on Windows, none elsewhere');
  assert.ok(text.indexOf('· Codex') < text.indexOf('· Claude Code'), 'newest first');
  assert.match(text, /The whole history is kept in .+\.md/);
  for (const part of ['**User:** 把验证码的过期时间改成 5 分钟', '**Codex:** 改成 5 分钟了。', '**User:** 给登录页加上验证码', '**Claude Code:** 验证码加好了，测试通过。', `Changed: ${path.join(cwd, 'login.ts')}`, 'Checks: 运行测试'])
    assert.ok(text.includes(part), part);
  assert.ok(!text.includes('task-notification'), 'notices the CLI put in the user\'s place are not asks');

  // The memory outlives the CLIs' own records: with both gone (Claude Code clears transcripts after a month), the next
  // start still hands on every round, and the full memory book holds them.
  await fs.rm(claudeHome, { recursive: true, force: true }); await fs.rm(codexHome, { recursive: true, force: true });
  assert.equal(await writeHandoff(file, cwd, { memoryDir, codexHome, claudeHome }), true);
  const again = await fs.readFile(file, 'utf8');
  for (const part of ['把验证码的过期时间改成 5 分钟', '给登录页加上验证码', 'Checks: 运行测试']) assert.ok(again.includes(part), part);
  const book = (await fs.readdir(memoryDir)).find(name => name.endsWith('.md'));
  const whole = await fs.readFile(path.join(memoryDir, book), 'utf8');
  assert.ok(whole.includes('验证码加好了'));
  assert.equal(whole.startsWith('﻿'), process.platform === 'win32', 'the whole memory is read the same way');
  // A folder where nothing was ever done has no history to report.
  const empty = path.join(root, 'empty'); await fs.mkdir(empty);
  assert.equal(await writeHandoff(path.join(root, 'out', 'empty.md'), empty, { memoryDir, codexHome, claudeHome }), false);
});

test('the startup note names the handoff and skills with forward slashes and no quotes, for the TOML string Codex gets', () => {
  const note = startupNote('Reading view note.', 'C:\\Users\\me\\AppData\\Roaming\\Agentrix\\handoff\\t1.md', 'D:\\work\\app\\skills', null, '{AGENTRIX_DISPATCH}');
  assert.ok(note.startsWith('Reading view note. '));
  assert.ok(note.includes('D:/work/app/skills') && note.includes('never write personal or private data'));
  assert.ok(startupNote('Reading view note.', null, '/srv/app/skills').length < 2000, 'an SSH worker takes a note of up to 2000 characters');
  assert.ok(note.includes('C:/Users/me/AppData/Roaming/Agentrix/handoff/t1.md'));
  assert.ok(!/["\\\n]/.test(note));
  // Every note asks for the delivery summary the homework card reads (src/features/home/delivery.ts), with its labels.
  const plain = startupNote('Reading view note.', null);
  assert.ok(plain.startsWith('Reading view note. When you finish a task'));
  for (const label of ['【交付】', '问题：', '原因：', '结果：', '优化：', '解决：', '对比：']) assert.ok(plain.includes(label), label);
  for (const label of ['Delivery', 'Problem:', 'Cause:', 'Result:', 'Optimization:', 'Solves:', 'Before and after:']) assert.ok(plain.includes(label), label);
  assert.ok(!plain.includes('skills') && !plain.includes('read the file'));
});

test('no prompt tells an agent which language to talk in', async () => {
  const files = ['electron/features/agents/handoff.cjs', 'electron/features/agents/role-definition.cjs', 'electron/features/routing/mode-notes.cjs',
    'electron/features/cli-adapters/workers.cjs', 'integration/dispatch.cjs', 'resources/routing/model-routing.md', 'resources/skills/plain-reply/SKILL.md'];
  const limit = /(?:user|owner|task|brief|conversation|interface)(?:\\?'s)? language|(?:reply|answer|respond|write|report) in (?:english|chinese)|用(?:户|主人)的语言|用(?:中文|英文)/i;
  for (const file of files) {
    const text = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    const said = text.split(/\r?\n/).filter(line => !/^\s*\/\//.test(line) && limit.test(line));
    assert.deepEqual(said, [], file);
  }
  // The two sets of labels stand side by side.
  assert.match(startupNote('R.', null), /a line 【交付】 or Delivery, .*问题：\/Problem: .*优化：\/Optimization: .*either set\.$/);
});

test('the dispatch helper note uses an unquoted path for the quote-free startup envelope', () => {
  const note = startupNote('Read.', null, null, null, 'C:\\Program Files\\Agentrix\\integration\\dispatch.cjs');
  assert.ok(note.includes('Dispatch helper: node C:/Program Files/Agentrix/integration/dispatch.cjs — start every command-line Codex or Claude worker through it; a call made from a terminal is rerouted through it automatically, and a Claude worker follows your run mode (see the agent-dispatch rules).'));
  assert.ok(!/["\\\n]/.test(note));
  const remote = startupNote('Read.', null, null, null, '{AGENTRIX_DISPATCH}');
  assert.ok(remote.includes('{AGENTRIX_DISPATCH_NOTE}'));
  assert.ok(!remote.includes('C:/Program Files'));
});

test('a round joins the memory once and later only grows; notices are not asks', async t => {
  const { roundsOf, remember, readArchive } = require('../electron/features/agents/project-memory.cjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-memory-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const entries = [
    { role: 'user', at: 1000, text: '加上限流' },
    { role: 'tool', at: 1001, tool: { phrase: '修改文件', written: ['/srv/app/limit.py'] } },
    { role: 'user', at: 1002, text: '<task-notification>done</task-notification>' },
  ];
  const first = roundsOf(entries, 'codex', 's1');
  assert.equal(first.length, 1); assert.deepEqual(first[0].files, ['/srv/app/limit.py']);
  assert.equal(await remember(dir, 'ssh://lab/srv/app', first), 1);
  assert.equal(await remember(dir, 'ssh://lab/srv/app', first), 0, 'the same round is not added twice');
  const later = roundsOf([...entries, { role: 'assistant', at: 1003, text: '限流加好了。' }], 'codex', 's1');
  assert.equal(await remember(dir, 'ssh://lab/srv/app', later), 1);
  const kept = await readArchive(dir, 'ssh://lab/srv/app');
  assert.equal(kept.length, 1); assert.equal(kept[0].reply, '限流加好了。');
});

test('buildHandoffText keeps the rounds after the three recent ones verbatim as the earlier conversation', () => {
  const dayOld = Date.UTC(2026, 10, 10, 12, 0), dayRecent = Date.UTC(2026, 10, 29, 8, 0);
  const rounds = [
    { at: dayRecent, owners: ['Latest owner'], replies: ['Latest reply'] },
    { at: dayRecent - 1000, owners: ['Second owner'], replies: ['Second reply'] },
    { at: dayRecent - 2000, owners: ['Third owner'], replies: ['Third reply'] },
    { at: dayRecent - 3000, owners: ['Fourth recent owner'], replies: ['Fourth recent reply'] },
    { at: dayOld + 2000, owners: ['Old owner A'], replies: ['Old reply A'] },
  ];
  const base = {
    header: '# Project memory for <home>/app\n',
    sections: [
      { title: 'Owner rules', head: '## Owner rules\n', items: ['- Rule 1: keep tests green\n'] },
      { title: 'Tasks', head: '## Tasks\n', items: ['- task-1 | running | Implement feature\n'] },
    ],
  };
  const details = {
    fromAgent: 'claude', fromModel: 'claude-opus-5-5', fromSessionId: 'sess-1',
    toAgent: 'codex', toModel: 'gpt-6', at: dayRecent, activeRuns: [],
    repo: { branch: 'main', head: 'abc1234', uncommitted: 0, unpushed: 0 },
    terminalId: 'pane', rounds,
  };
  const rendered = buildHandoffText(base, details);
  assert.ok(Buffer.byteLength(rendered) <= SWITCH_LIMIT);
  assert.match(rendered, /## Recent conversation\n### Owner\n> Latest owner[\s\S]*> Third reply\n\n\n## Owner rules/);
  assert.match(rendered, /## Earlier conversation\n### Owner\n> Fourth recent owner\n### Orchestrator\n> Fourth recent reply\n\n### Owner\n> Old owner A/);
  // A summary an older caller still passes is not a source of the handoff.
  const summary = { id: 'digest:period_summary:2026-11-10', title: 'Period summary 2026-11-10', body: '- Consolidated earlier discussion' };
  assert.equal(buildHandoffText({ ...base, periodSummaries: [summary] }, { ...details, periodSummaries: [summary] }), rendered);
});

test('buildHandoffText keeps the project sections in the order given, skips empty ones and trims in rank order', () => {
  const day = Date.UTC(2026, 10, 29, 8, 0);
  const base = {
    header: '# Project memory for <home>/app\n',
    sections: [
      { title: 'Owner rules', head: '## Owner rules\n', items: ['- Rule 1: keep tests green\n'] },
      { title: 'Tasks', head: '## Tasks\n', items: Array.from({ length: 12 }, (_, i) => `- task-${i} | running | Task item ${i} ${'detail '.repeat(12)}\n`) },
      { title: 'Open issues', head: '## Open issues\n', items: ['- Login loops on expiry | high\n'] },
    ],
  };
  const details = {
    fromAgent: 'claude', fromModel: 'claude-opus-5-5', fromSessionId: 'sess-ext',
    toAgent: 'codex', toModel: 'gpt-6', at: day, activeRuns: [],
    repo: { branch: 'main', head: 'abc1234', uncommitted: 0, unpushed: 0 },
    terminalId: 'pane', rounds: [{ at: day, owners: ['Latest owner'], replies: ['Latest reply'] }],
  };
  const rendered = buildHandoffText(base, details);
  assert.deepEqual([...rendered.matchAll(/^## (.+)$/gm)].map(match => match[1]),
    ['Roles you inherit', 'Repository', 'Recent conversation', 'Owner rules', 'Tasks', 'Open issues']);
  const withEmpty = buildHandoffText({ ...base, sections: [...base.sections, { title: 'Failed checks', items: [] }] }, details);
  assert.equal(withEmpty, rendered, 'a section with nothing in it leaves the handoff byte for byte the same');

  // Issues and tasks yield before the owner's rules.
  const tight = buildHandoffText(base, details, { limit: 1500 });
  assert.ok(Buffer.byteLength(tight) <= 1500);
  assert.match(tight, /## Owner rules\n- Rule 1: keep tests green/);
  assert.match(tight, /Omitted: all 1 issues of Open issues; find them with memory_search\./);
  assert.match(tight, /Omitted: (?:all 12|\d+ of 12) tasks of Tasks; find them with task_board\./);
});

test('startupNote puts repository rules and Owner rules first whenever a handoff file or takeover is present and stays quote-free', () => {
  const plain = startupNote('Reading view note.', null);
  assert.doesNotMatch(plain, /Owner rules/);
  for (const note of [
    startupNote('Reading view note.', 'C:\\h\\t1.md', 'D:\\w\\skills'),
    startupNote('Reading view note.', 'C:\\h\\t1.md', null, null, null, { fromAgent: 'claude', fromModel: 'claude-opus-5-5' }),
  ]) {
    assert.match(note, /Follow repository rules and Owner rules first\./);
    assert.doesNotMatch(note, /catalog|memory_recall|memory_remember/);
    assert.ok(!/["\\\n]/.test(note));
    assert.ok(note.length < 2000);
  }
});

test('the skills sentence asks to follow fitting skills and to write one only when asked, when one went stale, or for a tested repeated procedure', () => {
  const note = startupNote('Reading view note.', null, '/srv/app/skills', null, '{AGENTRIX_DISPATCH}');
  assert.match(note, /look there and follow the skills whose description fits\./);
  assert.match(note, /Create or change a skill only when the owner asks, when this work makes one outdated or wrong, or when it yields a tested multi-step procedure later tasks will repeat/);
  assert.match(note, /Never write one for an ordinary task, a bug fix, a test summary or common knowledge\./);
  assert.doesNotMatch(note, /will come up again|create or update a skill/);
  assert.match(note, /never write personal or private data into them/);
  assert.ok(!/["\\\n]/.test(note) && note.length < 2000);
});

test('a local conductor lead\'s note ends with the project overview, replaced on each refresh and absent outside conductor mode or over SSH', async t => {
  const { createNativeHost } = require('../electron/features/native-session/host.cjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-lead-overview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id: 'p', kind: 'local', path: root }, seats = { conductor: true }, asked = [];
  let facts = 'Project files (source and tests, relative to the project folder):\n- src/a.js\nTest command: npm test (node --test)';
  const host = createNativeHost({ findProject: () => project, refreshHandoff: async () => {}, routing: { seatsInfo: () => seats },
    projectFacts: (cwd, options) => { asked.push([cwd, options]); return facts; } });
  const { refreshHandoff } = host.nativeRouterOptions(null, null, null);
  const note = startupNote('Fixture.', null, null);
  const spec = { kind: 'local', terminalId: 'pane', cwd: root, context: note };
  await refreshHandoff(spec);
  const heading = '\n\n# Project overview (written by Agentrix at this session\'s start)\n\n';
  assert.equal(spec.context, note + heading + facts);
  assert.deepEqual(asked, [[root, { maxTotalInlineBytes: 4096 }]]);
  // The same files give the same text, so the note stays one cached prefix; a change replaces the overview, never adds a second.
  await refreshHandoff(spec);
  assert.equal(spec.context, note + heading + facts);
  facts = Array.from({ length: 700 }, (_, index) => `- src/file-${index}.js`).join('\n');
  await refreshHandoff(spec);
  const overview = spec.context.slice(note.length + heading.length);
  assert.equal(spec.context.split(heading).length, 2);
  assert.ok(Buffer.byteLength(overview) <= 8 * 1024 + 4, 'bounded');
  assert.match(overview, /^- src\/file-0\.js\n[\s\S]*\.js\n…$/, 'cut after a whole line');
  // Native mode, no facts or an SSH lead: no overview.
  seats.conductor = false;
  await refreshHandoff(spec);
  assert.equal(spec.context, note);
  const ssh = { kind: 'ssh', terminalId: 'pane', cwd: '/srv/app', context: note };
  seats.conductor = true;
  await refreshHandoff(ssh);
  assert.equal(ssh.context, note);
  facts = '';
  await refreshHandoff(spec);
  assert.equal(spec.context, note);
});
