// The handoff written when the owner moves the lead seat to another CLI's model: the request to the old lead, the
// switch header the program adds, and the merged file within its limit.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { leadHandoffPrompt, buildHandoffText, startupNote, boundedContext, SWITCH_LIMIT }
  = require('../electron/features/agents/handoff.cjs');
const { repositoryState } = require('../electron/app/lead-switch-handoff.cjs');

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
  note: '## 当前目标\n做完交接。\n## 已经完成的\n- 测试写好了', ownerMessages: ['先做交接', '交接要完整'], ...patch });
const header = patch => buildHandoffText(null, details(patch));
const section = (title, items) => ({ title, head: `## ${title}\n`, items });

// The memory's own handoff: header, rules, tasks, issues, recent conversation (oldest first) and footer.
function baseContext({ conversation = 2, tasks = 2 } = {}) {
  return { header: '# Project memory for <home>/app\n', sections: [
    section('Owner rules', ['- 不要自动发版: 发版前先问主人\n']),
    section('Tasks', Array.from({ length: tasks }, (_, n) => `- task-${n} | running | 任务 ${n} ${'说明'.repeat(30)}\n`)),
    section('Open issues and failed checks', ['- 旧档导入后 WAL 文件不收回 | high\n']),
    section('Recent conversation', Array.from({ length: conversation }, (_, n) => `### Owner\n第 ${n} 条 ${'对话'.repeat(200)}\n## 回复里的标题\n`)),
  ] };
}

test('the request to the old lead names every heading, forbids secrets, tools and new work, and is not an owner task', () => {
  for (const [language, headings, secret] of [
    ['zh-CN', ['当前目标', '已经完成的', '正在进行的', '下一步打算', '和主人的约定与决定', '未解决的问题与等主人回答的事', '注意事项', '工作区现状'], '主人给过，需要时再问'],
    ['en', ['Current goal', 'Done', 'In progress', 'Next steps', 'Agreements and decisions with the owner', 'Open problems and questions for the owner',
      'Cautions', 'Workspace state'], 'the owner gave one; ask again when needed'],
  ]) {
    const prompt = leadHandoffPrompt({ toAgent: 'codex', toModel: 'gpt-6', language });
    for (const heading of headings) assert.ok(prompt.includes(heading), heading);
    assert.ok(prompt.includes(secret));
    assert.match(prompt, /handoff request from Agentrix, not a new task from the owner/);
    assert.match(prompt, /Codex \(gpt-6\)/);
    assert.match(prompt, /passwords, tokens or keys/);
    assert.match(prompt, /Do not call any tool and do not start new work/);
    assert.match(prompt, /6 KiB/);
    assert.match(prompt, /run id, seat, what it does, the files it may change and what it is to hand back/);
    assert.match(prompt, /branch, uncommitted changes, unpushed commits and any release in progress/);
    assert.ok(!/["\n\r]/.test(prompt), 'one line without double quotes, for any transport');
  }
});

test('with the old lead’s note the header names the switch, quotes the note and lists every inherited role and the repository', () => {
  const text = header();
  assert.match(text, /from Claude Code \(claude-opus-5-5\) to Codex \(gpt-6\) at 2026-11-29T08:30:00\.000Z/);
  assert.match(text, /old-session-1/);
  assert.match(text, /kept in history and can be resumed/);
  assert.ok(text.includes('> ## 当前目标\n> 做完交接。\n> ## 已经完成的\n> - 测试写好了'), 'the note is quoted whole');
  assert.ok(text.includes('- run-a1 | backend | 切换引擎 | running'));
  assert.ok(text.includes('- run-b2 | frontend | 提示文字 | waiting for an answer: 要不要保留旧按钮？ 选项 1 或 2'));
  assert.ok(text.includes('- run-c3 | architect | 只读方案 | ended, result not read yet'));
  assert.match(text, /belong to this conversation: take them over with roles_status, wait_roles, answer_role, role_result and stop_role\. Do not dispatch them again\./);
  for (const part of ['Branch: beta', 'HEAD: c795fa21', 'Uncommitted files: 12', 'Unpushed commits: 2']) assert.ok(text.includes(part), part);
  assert.ok(text.indexOf('> 先做交接') < text.indexOf('> 交接要完整'), 'owner messages oldest first, each whole');
  // Headings inside the quoted note cannot pose as sections of the file.
  assert.deepEqual(text.match(/^## .*/gm), ['## Roles you inherit', '## Repository', '## Note from the previous lead', "## Owner's latest messages"]);
});

test('without a note the header says why, and with no roles it says none were inherited', () => {
  const text = header({ note: '', noteMissingReason: 'quota exhausted', activeRuns: [], repo: null, ownerMessages: [] });
  assert.match(text, /The previous lead wrote no handoff note: quota exhausted\./);
  assert.match(text, /No role is running or waiting to be read\./);
  assert.match(text, /not read at switch time; check with git status/i);
  assert.ok(!text.includes("## Owner's latest messages"));
  assert.match(header({ note: undefined }), /wrote no handoff note: no reason was given\./);
});

test('owner messages are kept whole, newest first by count and size, and the dropped ones are named', () => {
  const messages = Array.from({ length: 9 }, (_, n) => `消息 ${n} ` + '字'.repeat(n === 8 ? 10 : 300));
  const text = header({ ownerMessages: messages });
  for (const n of [3, 4, 5, 6, 7, 8]) assert.ok(text.includes('> ' + messages[n]), `message ${n} whole`);
  assert.ok(!text.includes('消息 2 '));
  assert.match(text, /Omitted: 3 of 9 owner messages; find them with memory_search\./);
  // By size: a long message is left out whole, never cut.
  const sized = header({ ownerMessages: ['甲'.repeat(1500), '乙'.repeat(1500)] });
  assert.ok(sized.includes('> ' + '乙'.repeat(1500)) && !sized.includes('甲'));
  assert.match(sized, /Omitted: 1 of 2 owner messages/);
});

test('the latest long owner message is clipped at a Unicode character and a large earlier message does not hide short ones', () => {
  const text = header({ ownerMessages: ['keep this earlier message', 'skip this oversized entry ' + '🧪'.repeat(3000),
    'latest instruction ' + '🧪'.repeat(3000)], ownerMessageTotal: 15 });
  assert.match(text, /> latest instruction 🧪+/u);
  assert.match(text, /> keep this earlier message/);
  assert.doesNotMatch(text, /skip this oversized entry|\uFFFD/);
  const omitted = text.match(/(\d+) characters omitted/);
  const kept = text.match(/> latest instruction (🧪+)/u);
  assert.equal(Number(omitted?.[1]), 3000 - [...(kept?.[1] || '')].length);
  assert.match(text, /Omitted: 13 of 15 owner messages/);
});

test('renames are one changed file and a capped Git file list accounts for every omitted path', async () => {
  const edited = Array.from({ length: 50 }, (_, index) => ' M src/file-' + index + '.cjs\0').join('');
  const repo = await repositoryState('.', async args => args[0] === 'status' ? 'R  new.txt\0old.txt\0' + edited : '2\n');
  const text = header({ repo });
  assert.equal(repo.uncommitted, 51);
  assert.match(text, /old\.txt -> new\.txt/);
  assert.match(text, /src\/file-0\.cjs/);
  const kept = text.match(/src\/file-\d+\.cjs/g).length + 1;
  assert.match(text, new RegExp(`Omitted: ${51 - kept} of 51 .*git status`));
});

test('the merged handoff keeps every part when it fits, scrubs secrets and ends with one footer', () => {
  const note = '-----BEGIN PRIVATE KEY-----\nfixture-key-body\n-----END PRIVATE KEY-----';
  const text = buildHandoffText(baseContext(), details({ note, ownerMessages: ['密钥是 sk-ant-api03-abcdefghijklmnop 别外传', 'password=hunter2hunter2'] }));
  assert.ok(text.startsWith('# Lead switch handoff\n'));
  for (const part of ['## Roles you inherit', '## Note from the previous lead', '## Owner rules', '## Tasks', '## Open issues and failed checks', '## Recent conversation'])
    assert.ok(text.includes(part), part);
  assert.ok(!text.includes('sk-ant-api03') && !text.includes('hunter2'));
  assert.ok(text.includes('<secret>'));
  assert.ok(text.includes('> <private-key>') && !text.includes('fixture-key-body'));
  assert.ok(!text.includes('Omitted:'));
  assert.equal(text.match(/Use memory_search/g).length, 1);
  assert.ok(bytes(text) <= SWITCH_LIMIT);
  assert.equal(SWITCH_LIMIT, 32 * 1024);
});

test('over the limit the lowest parts go first, each loss is named with its tool, and no character is cut', () => {
  const base = baseContext({ conversation: 30, tasks: 60 });
  const order = ['Recent conversation', 'Open issues and failed checks', 'Tasks', 'Owner rules', "Owner's latest messages", 'Note from the previous lead'];
  const tools = { 'Recent conversation': 'memory_search', 'Open issues and failed checks': 'memory_search', Tasks: 'task_board',
    'Owner rules': 'memory_search', "Owner's latest messages": 'memory_search', 'Note from the previous lead': 'the previous conversation' };
  const full = buildHandoffText(base, details(), { limit: 1024 * 1024 });
  let previous = null;
  for (let limit = bytes(full) + 64; limit > 2500; limit -= 701) {
    const text = buildHandoffText(base, details(), { limit });
    assert.ok(bytes(text) <= limit, `within ${limit}`);
    assert.ok(!text.includes('\uFFFD') && Buffer.from(text).toString('utf8') === text);
    for (const part of ['# Lead switch handoff', '## Roles you inherit', 'run-b2', '## Repository']) assert.ok(text.includes(part), `${part} at ${limit}`);
    // A part loses lines only after every lower part is gone; each loss leaves a line naming where to look.
    const lost = order.map(name => new RegExp(`^- Omitted: .*${name.replace(/[’]/g, '.')}.*${tools[name]}`, 'm').test(text));
    const whole = order.map(name => !text.includes('## ' + name));
    for (let i = 1; i < order.length; i++) if (lost[i]) assert.ok(whole.slice(0, i).every(Boolean), `${order[i]} trimmed before lower parts at ${limit}`);
    for (let i = 0; i < order.length; i++) if (whole[i] && full.includes('## ' + order[i])) assert.ok(lost[i], `${order[i]} gone without a line at ${limit}`);
    if (previous) assert.ok(lost.filter(Boolean).length >= previous.filter(Boolean).length);
    previous = lost;
  }
  // The newest conversation survives a partial trim; the oldest goes first.
  const trimmed = buildHandoffText(base, details(), { limit: bytes(full) - 3000 });
  assert.ok(trimmed.includes('第 29 条') && !trimmed.includes('第 0 条'));
  assert.match(trimmed, /^- Omitted: \d+ of 30 messages of Recent conversation; find them with memory_search\.$/m);
});

test('a header larger than the limit is cut on a character boundary and says so', () => {
  const many = Array.from({ length: 400 }, (_, n) => ({ run_id: `run-${n}`, seat: '后端', title: '很长的标题'.repeat(10), status: 'running' }));
  const text = buildHandoffText(null, details({ activeRuns: many }), { limit: 4096 });
  assert.ok(bytes(text) <= 4096 && !text.includes('\uFFFD'));
  assert.ok(text.includes('…\n'));
  assert.match(text, /^- Omitted: the rest of the switch details and role list; list the roles with roles_status\.$/m);
});

test('a handoff from rounds without memory sections counts as earlier conversation and keeps the newest rounds', () => {
  const title = 'Earlier work in this folder';
  const items = Array.from({ length: 20 }, (_, n) => `### round ${19 - n}\n\n**User:** ${'问'.repeat(300)}\n`);
  const rounds = { sections: [{ title, head: `# ${title}\n\nFolder: app\n\n`, items }] };
  const text = buildHandoffText(rounds, details(), { limit: bytes(header()) + 4000 });
  assert.ok(text.includes('### round 19') && !text.includes('### round 0\n'));
  assert.match(text, /^- Omitted: \d+ of 20 rounds of Earlier work in this folder; find them with memory_search\.$/m);
  assert.ok(bytes(text) <= bytes(header()) + 4000);
});

test('the plain startup note and the ordinary handoff stay byte for byte as they were', () => {
  assert.equal(digest(startupNote('Reading view note.', 'C:\\h\\t1.md', 'D:\\w\\skills', { note: 'Launch note.' }, 'C:\\a\\dispatch.cjs')),
    'c2dea5d35bbe2457ba203412e615362fe126383c39a0080bf8d5a2bccf480b53');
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
