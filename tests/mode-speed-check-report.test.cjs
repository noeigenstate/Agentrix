// The one-page report and the stage table of scripts/mode-speed-check-report.mjs, from made-up results.json files: what the first
// line says, the GPT column, what is always printed and what is never said.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { makeRule } = require('../bench/lib/verdict.cjs');

let report;
before(async () => { report = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'mode-speed-check-report.mjs')).href); });

const SENT = 1_798_863_676_000;
const TASKS = ['10', '14', '99'];
const usage = (input, role) => ({ orchestrator: { agent: 'claude', turns: 1, inputTokens: input, cachedTokens: 5, outputTokens: 5 },
  runs: role ? [{ seat: 'developer', model: 'gpt-x', startedAt: SENT + 60000, endedAt: SENT + 300000, inputTokens: input, cachedTokens: 1, outputTokens: 1 }] : [],
  families: { Claude: { inputTokens: input, cachedTokens: 5, outputTokens: 5, unreportedRuns: 0 }, ...role && { GPT: { inputTokens: input, cachedTokens: 1, outputTokens: 1, unreportedRuns: 0 } } } });
const result = (task, mode, minutes, missed, more) => ({ task, mode, status: 'done', startedAt: SENT, sentAt: SENT,
  finishedAt: SENT + minutes * 60000, elapsedMs: minutes * 60000, limitMs: 3600000,
  usage: usage(1_000_000, mode === 'team'), contextWindows: [{ model: 'claude-x', window: 200000 }], leak: { sessions: 1, actions: 1, unread: [], touched: [] },
  points: { total: 10, passed: 10 - missed.length, missed, guards: 1, lostGuards: [], notReported: 0, score: 100 - missed.length * 10 }, ...more });

function save(t, rows, rule = makeRule({ kind: 'modes', by: 'mode', base: 'solo', candidate: 'team', beside: ['solo-codex'], tasks: TASKS, runs: 3 }), more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-one-page-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const runs = rows.map((row, index) => {
    fs.mkdirSync(path.join(dir, 'r' + index));
    fs.writeFileSync(path.join(dir, 'r' + index, 'results.json'), JSON.stringify(row));
    return { task: row.task, mode: row.mode, side: row.side, round: row.round, dir: 'r' + index };
  });
  fs.writeFileSync(path.join(dir, 'batch.json'), JSON.stringify({ label: '试', ...(rule && { rule }), ...more, runs }));
  return report.readGroup(dir);
}
const batch = (solo, team, more = []) => [...TASKS.flatMap(task => [0, 1, 2].flatMap(n => [result(task, 'solo', solo[0] + n, solo[1]), result(task, 'team', team[0] + n, team[1])])), ...more];
const has = (text, words) => { for (const word of words) assert.ok(text.includes(word), word + '\n' + text); };

test('a clear win: the verdict in words first, then the table with the GPT session, the price, and no claim beyond these runs', t => {
  const gpt = TASKS.map(task => result(task, 'solo-codex', 10, ['B2']));
  const page = report.reportPage(save(t, batch([40, ['A1', 'B2']], [20, []], gpt)));
  assert.match(page, /^团队：答得更对（多 20 分）；快 48\.\d%。 新输入用量是单兵的 2 倍。\n/);
  has(page, ['| 题 | 考什么 | 单兵 得分 | 团队 得分 | 单个 GPT 会话 得分 | 单兵 分钟 | 团队 分钟 | 单个 GPT 会话 分钟 | 新输入用量比 | 这几次里谁领先 |',
    '| 80 | 100 | 90 | 41（40–42） | 21（20–22） | 10 | 2 倍 | 团队 分高也更快 |', '单个 GPT 会话：平均 90 分（同样的题团队 100 分）', '可能来自模型，而不是协作',
    '| 平均每次用量（百万 token） | Claude 新输入 | Claude 缓存输入 | Claude 输出 | GPT 新输入 |', '## 单兵更好的地方\n\n这几次里没有。', '## 团队做错了什么\n\n这几次里没有丢分。',
    '## 单兵每次都丢、团队一次没丢\n\n- 题 10 A1', '## 和上一个正式版比', '| 计划 | 1 |', '上下文窗口 claude-x 200000', '作废 0 次', '误报最多约 5%']);
  assert.doesNotMatch(page, /有改进|无法|不能解决/);
});

test('faster but less correct, a run at its limit, a void one and a missing one each read as what they are', t => {
  assert.match(report.reportPage(save(t, batch([40, []], [20, ['A1']]))), /^团队：更快但答对更少（少 10 分），不算赢。/);
  const stuck = batch([57, []], [20, []]).map(row => row.mode === 'solo' && row.elapsedMs === 59 * 60000 ? { ...row, status: 'timeout', elapsedMs: null, finishedAt: null } : row);
  const page = report.reportPage(save(t, stuck));
  assert.match(page, /答对多少看不出差别；至少快 6\d/);
  has(page, ['≥58.3（57–60）']);
  const rows = batch([40, []], [20, []]);
  rows[1] = { ...rows[1], voided: '做题方碰了不该看的：题库' };
  const group = save(t, rows);
  has(report.reportPage(group), ['团队：还没有结论。还缺：题 10 团队 2/3。', '作废 1 次（题 10 做题方碰了不该看的：题库）']);
  has(report.summaryMarkdown(group), ['| done（作废） |', '## 作废的运行\n\n- 题 10 团队：做题方碰了不该看的：题库', '## 各阶段',
    '| 10 | 团队 | 2 | 0–60；0 人；未取到 | 60–300；1 人；1000000 | — | — | 300–1260；0 人；未取到 | 1260 |']);
});

test('a batch made without a rule is only a trial reading, and two builds are improved only when proven', t => {
  assert.match(report.reportPage(save(t, batch([40, ['A1']], [20, []]), null)), /^（事后试算，不算正式结论/);
  const sides = { A: { version: '2.0.0', path: 'a', packaged: true }, B: { version: '1.0.0', path: 'b', packaged: true } };
  const builds = (a, b) => save(t, TASKS.flatMap(task => [0, 1, 2].flatMap(n => [
    result(task, 'team', b + n, [], { side: 'B', round: n + 1 }), result(task, 'team', a + n, [], { side: 'A', round: n + 1 })])),
    makeRule({ kind: 'builds', by: 'side', base: 'B', candidate: 'A', mode: 'team', tasks: TASKS, runs: 3 }), { sides });
  assert.match(report.reportPage(builds(20, 40)), /^Agentrix 2\.0\.0（A）：有改进。/);
  assert.match(report.reportPage(builds(39, 40)), /^Agentrix 2\.0\.0（A）：没有证实的变化。/);
  has(report.reportPage(save(t, batch([40, []], [40, []])), builds(40, 20)), ['## 和上一个正式版比\n\nAgentrix 2.0.0（A）：变差，要退回。']);
  assert.equal(report.reportPage(save(t, [result('10', 'team', 1, [])], null)), null);
  const last = more => report.reportPage(save(t, batch([40, []], [40, []]), undefined, more)).trim().split('\n').at(-1), hashes = Object.fromEntries(TASKS.map(id => [id, 'a']));
  assert.match(last({ taskHashes: hashes }), /各题的文件在第一次运行之前已经定下/);
  for (const more of [{}, { taskHashes: { 10: 'a' } }]) assert.match(last(more), /没有记下各题的文件在第一次运行之前的样子/);
});
