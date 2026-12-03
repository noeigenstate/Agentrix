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

test('a fresh terminal can read the handoff named in its startup note before and after an empty memory lookup', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-empty-handoff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  await fs.mkdir(cwd);
  const host = createProjectHandoff({ app: { getPath: () => root }, memory: {
    async openProjectMemory() { return { available: true, empty: true }; },
  } });
  const file = host.handoffFile('terminal');
  const note = startupNote('Reading view note.', file);
  const placeholder = 'No earlier work is included in this handoff.';
  const pending = host.writeHandoff(file, cwd);
  try {
    assert.ok(note.includes(file.replace(/\\/g, '/')));
    assert.equal(readFileSync(file, 'utf8').trim(), placeholder);
  } finally { await pending; }
  assert.equal((await fs.readFile(file, 'utf8')).trim(), placeholder);

  await fs.writeFile(file, '# Work from another folder\n');
  assert.equal(await host.writeHandoff(file, cwd), false);
  assert.equal((await fs.readFile(file, 'utf8')).trim(), placeholder);
});

test('a slow old folder cannot delay or overwrite the handoff for the terminal’s new folder', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-switch-handoff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = path.join(root, 'old'), next = path.join(root, 'next'), oldRead = Promise.withResolvers(), newRead = Promise.withResolvers();
  const host = createProjectHandoff({ app: { getPath: () => root }, memory: {
    openProjectMemory: (project, _op, _data, cwd) => cwd === old ? oldRead.promise : newRead.promise,
  } });
  const file = host.handoffFile('terminal');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '# Old folder notes');
  const stale = host.writeHandoff(file, old), current = host.writeHandoff(file, next);
  try {
    assert.equal(readFileSync(file, 'utf8').trim(), 'No earlier work is included in this handoff.');
    newRead.resolve({ empty: false, markdown: '# New folder notes' });
    assert.equal(await current, true);
    oldRead.resolve({ empty: false, markdown: '# Late old notes' });
    await stale;
    assert.equal((await fs.readFile(file, 'utf8')).trim(), '# New folder notes');
  } finally {
    oldRead.resolve({ empty: true, available: true });
    newRead.resolve({ empty: true, available: true });
    await Promise.allSettled([stale, current]);
  }
});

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
  const note = startupNote('Reading view note.', 'C:\\Users\\me\\AppData\\Roaming\\Agentrix\\handoff\\t1.md', 'D:\\work\\app\\skills');
  assert.ok(note.startsWith('Reading view note. '));
  assert.ok(note.includes('D:/work/app/skills') && note.includes('never write personal or private data'));
  assert.ok(startupNote('Reading view note.', null, '/srv/app/skills').length < 2000, 'an SSH worker takes a note of up to 2000 characters');
  assert.ok(note.includes('C:/Users/me/AppData/Roaming/Agentrix/handoff/t1.md'));
  assert.ok(!/["\\\n]/.test(note));
  // Every note asks for the delivery summary the homework card reads (src/features/home/delivery.ts), with its labels.
  const plain = startupNote('Reading view note.', null);
  assert.ok(plain.startsWith('Reading view note. When you finish a task'));
  for (const label of ['【交付】', '问题：', '原因：', '结果：', '优化：', '解决：', '对比：']) assert.ok(plain.includes(label), label);
  assert.ok(!plain.includes('skills') && !plain.includes('read the file'));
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

test('buildHandoffText renders Key conclusions and prefers period summaries while staying byte-identical when absent', () => {
  const dayOld = Date.UTC(2026, 10, 10, 12, 0), dayRecent = Date.UTC(2026, 10, 29, 8, 0);
  const rounds = [
    { at: dayRecent, owners: ['Latest owner'], replies: ['Latest reply'] },
    { at: dayRecent - 1000, owners: ['Second owner'], replies: ['Second reply'] },
    { at: dayRecent - 2000, owners: ['Third owner'], replies: ['Third reply'] },
    { at: dayRecent - 3000, owners: ['Fourth recent owner'], replies: ['Fourth recent reply'] },
    { at: dayOld + 2000, owners: ['Old compressed owner A'], replies: ['Old compressed reply A'] },
    { at: dayOld + 1000, owners: ['Old compressed owner B'], replies: ['Old compressed reply B'] },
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
  const baseline = buildHandoffText(base, details);
  const emptySummaries = buildHandoffText(base, { ...details, periodSummaries: [] });
  assert.equal(emptySummaries, baseline, 'empty periodSummaries matches baseline byte for byte');
  assert.ok(baseline.includes('> Old compressed owner A'));
  assert.ok(!baseline.includes('## Key conclusions'));

  const withDigests = buildHandoffText({
    ...base,
    sections: [
      ...base.sections,
      {
        title: 'Key conclusions',
        items: ['- Session reconnect fixed via explicit history reload (based on 5 records)\n'],
      },
    ],
  }, {
    ...details,
    periodSummaries: [{
      id: 'digest:period_summary:2026-11-10',
      title: 'Period summary 2026-11-10 (2 items)',
      body: '- 2026-11-10 12:00 | owner | src/app.ts | Consolidated earlier discussion',
      meta: { day: '2026-11-10', first_at: dayOld, last_at: dayOld + 5000 },
    }],
  });
  assert.ok(Buffer.byteLength(withDigests) <= SWITCH_LIMIT);
  assert.match(withDigests, /## Key conclusions\n- Session reconnect fixed/);
  assert.match(withDigests, /## Earlier conversation\n[\s\S]*> Fourth recent owner[\s\S]*### Period summary 2026-11-10 \(2 items\) \[digest:digest:period_summary:2026-11-10\]/);
  assert.ok(!withDigests.includes('Old compressed owner A'), 'covered old round replaced by period summary');
  assert.ok(!withDigests.includes('Old compressed owner B'), 'covered old round replaced by period summary');
});

test('buildHandoffText orders extracted owner decisions and open commitments after Owner rules, trims in rank order, and stays identical when empty', () => {
  const day = Date.UTC(2026, 10, 29, 8, 0);
  const base = {
    header: '# Project memory for <home>/app\n',
    sections: [
      { title: 'Owner rules', head: '## Owner rules\n', items: ['- Rule 1: keep tests green\n'] },
      { title: 'Tasks', head: '## Tasks\n', items: Array.from({ length: 12 }, (_, i) => `- task-${i} | running | Task item ${i} ${'detail '.repeat(12)}\n`) },
    ],
  };
  const details = {
    fromAgent: 'claude', fromModel: 'claude-opus-5-5', fromSessionId: 'sess-ext',
    toAgent: 'codex', toModel: 'gpt-6', at: day, activeRuns: [],
    repo: { branch: 'main', head: 'abc1234', uncommitted: 0, unpushed: 0 },
    terminalId: 'pane', rounds: [{ at: day, owners: ['Latest owner'], replies: ['Latest reply'] }],
  };
  const baseline = buildHandoffText(base, details);
  const withEmpty = buildHandoffText({
    ...base,
    sections: [
      ...base.sections,
      { title: 'Owner decisions & requirements (extracted)', items: [] },
      { title: 'Open commitments', items: [] },
    ],
  }, details);
  assert.equal(withEmpty, baseline, 'empty extracted sections stay byte-for-byte identical');

  const extractedBase = {
    ...base,
    sections: [
      ...base.sections,
      { title: 'Open commitments', items: Array.from({ length: 5 }, (_, i) => `- Ship benchmark ${i} (before release, run:r-${i})\n`) },
      {
        title: 'Owner decisions & requirements (extracted)',
        items: Array.from({ length: 6 }, (_, i) => `- [要求] Keep metric ${i} — 原话：「必须对比数字 ${i}」 (2026-11-29, timeline:tl-${i})\n`),
      },
    ],
  };
  const rendered = buildHandoffText(extractedBase, details);
  assert.ok(Buffer.byteLength(rendered) <= SWITCH_LIMIT);
  const rulesIdx = rendered.indexOf('## Owner rules\n');
  const decisionsIdx = rendered.indexOf('## Owner decisions & requirements (extracted)\n');
  const commitmentsIdx = rendered.indexOf('## Open commitments\n');
  const tasksIdx = rendered.indexOf('## Tasks\n');
  assert.ok(rulesIdx >= 0 && rulesIdx < decisionsIdx && decisionsIdx < commitmentsIdx && commitmentsIdx < tasksIdx);

  // Under tighter limits, Tasks trims before Open commitments, which trims before Owner decisions & requirements, while Owner rules stays last.
  const tight = buildHandoffText(extractedBase, details, { limit: 1850 });
  assert.ok(Buffer.byteLength(tight) <= 1850);
  assert.match(tight, /## Owner rules\n- Rule 1: keep tests green/);
  assert.match(tight, /## Owner decisions & requirements \(extracted\)\n/);
  assert.match(tight, /Omitted: all 12 tasks of Tasks; find them with task_board\./);
  assert.match(tight, /Omitted: .*commitments of Open commitments; find them with memory_search\./);

  const tighter = buildHandoffText(extractedBase, details, { limit: 1400 });
  assert.ok(Buffer.byteLength(tighter) <= 1400);
  assert.match(tighter, /## Owner rules\n- Rule 1: keep tests green/);
  assert.match(tighter, /Omitted: all 5 commitments of Open commitments; find them with memory_search\./);
  assert.match(tighter, /Omitted: .*decisions of Owner decisions & requirements \(extracted\); find them with memory_search\./);
});

test('startupNote states memory priority whenever a handoff file or takeover is present and stays quote-free', () => {
  const plain = startupNote('Reading view note.', null);
  assert.equal(plain.includes('Memory priority:'), false);
  for (const note of [
    startupNote('Reading view note.', 'C:\\h\\t1.md', 'D:\\w\\skills'),
    startupNote('Reading view note.', 'C:\\h\\t1.md', null, null, null, { fromAgent: 'claude', fromModel: 'claude-opus-5-5' }),
  ]) {
    assert.match(note, /Memory priority: repository rules and Owner rules come first/);
    assert.match(note, /then Owner decisions & requirements \(extracted\) with the owner's verbatim quotes from project memory, and each CLI's own memory last\./);
    assert.ok(!/["\\\n]/.test(note));
    assert.ok(note.length < 2000);
  }
});
