// scripts/mode-speed-check.mjs without the app or a model: its command line, run order, the batch loop over a stand-in for
// bench/run.cjs, and the summary and comparison read from results.json written with bench/run.cjs's fields, as older runs left them.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let cli, report;
before(async () => {
  [cli, report] = await Promise.all(['mode-speed-check.mjs', 'mode-speed-check-report.mjs']
    .map(name => import(pathToFileURL(path.join(__dirname, '..', 'scripts', name)).href)));
});

const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mode-speed-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

test('the task ids come from the task folder, bench/tasks by default, and the command line refuses what it does not know', t => {
  const benchTasks = path.join(__dirname, '..', 'bench', 'tasks');
  assert.deepEqual(cli.options([]), { tasks: cli.taskIds(benchTasks), modes: ['solo', 'team'], repeat: 1, label: null,
    tasksDir: path.resolve(benchTasks), sourceProfile: null, out: null, dryRun: false });
  assert.ok(cli.taskIds(benchTasks).includes('01'));
  const dir = folder(t);
  for (const id of ['10', '2', '1']) write(path.join(dir, id, 'prompt.md'), '题目');
  fs.mkdirSync(path.join(dir, 'notes'));
  assert.deepEqual(cli.taskIds(dir), ['1', '2', '10']);
  assert.deepEqual(cli.options(['10', '1', '10', '--tasks', dir, '--mode', 'team', '--repeat', '3', '--label', '改进后', '--source-profile', 'real',
    '--out', 'out', '--dry-run']), { tasks: ['10', '1'], modes: ['team'], repeat: 3, label: '改进后', tasksDir: dir,
    sourceProfile: path.resolve('real'), out: path.resolve('out'), dryRun: true });
  assert.deepEqual(cli.options(['--summarize', 'a', 'b', '--label', '旧版']), { summarize: [path.resolve('a'), path.resolve('b')], label: '旧版', out: null });
  assert.deepEqual(cli.options(['--compare', 'a', 'b']), { compare: [path.resolve('a'), path.resolve('b')] });
  assert.deepEqual(cli.options(['--help']), { help: true });
  for (const args of [['3', '--tasks', dir], ['--mode', 'pair'], ['--repeat', '0'], ['--repeat', '1.5'], ['--compare', 'a'], ['--summarize'],
    ['--summarize', 'a', '--compare', 'b'], ['--fast']]) assert.throws(() => cli.options(args), Error, args.join(' '));
});

test('each task runs its rounds back to back, solo first in odd rounds and team first in even ones', () => {
  const order = cli.schedule({ tasks: ['01', '04'], modes: ['solo', 'team'], repeat: 2 }).map(item => `${item.task} ${item.mode} ${item.round}`);
  assert.deepEqual(order, ['01 solo 1', '01 team 1', '01 team 2', '01 solo 2', '04 solo 1', '04 team 1', '04 team 2', '04 solo 2']);
  assert.deepEqual(cli.schedule({ tasks: ['02'], modes: ['team'], repeat: 2 }).map(item => item.mode + item.round), ['team1', 'team2']);
});

test('the results folder is read from the first line bench/run.cjs prints', () => {
  const line = '[team] 做题目录 C:\\tmp\\agentrix-bench\\x，结果目录 C:\\repo\\.test-output\\bench\\x\r\n[team] 已发出题目消息';
  assert.equal(cli.announcedResults(line), 'C:\\repo\\.test-output\\bench\\x');
  assert.equal(cli.announcedResults('没有这一行'), null);
});

// A results.json with the fields bench/run.cjs writes, unknown usage as 未知 the way its usage report keeps it.
const TEAM = { conductor: true, lead: { seat: 'orchestrator', model: 'claude-opus-5-5', effort: 'medium', fast: false },
  roles: [{ seat: 'qa', name: '测试', model: 'sonnet', effort: 'high' }, { seat: 'developer', name: '开发', model: 'gpt-6.2-sol', effort: 'medium', fast: true }] };
const usageRun = (seat, model, inputTokens, outputTokens) => ({ id: seat + inputTokens, seat, agent: 'codex', model, family: 'GPT', messages: 2,
  inputTokens, cachedTokens: 100, outputTokens });
const oldResult = (task, mode, startedAt, extra = {}) => ({ task, mode, conductor: mode === 'team', dryRun: false, runId: 'id', status: 'done',
  startedAt, elapsedMs: 100000, team: { ...TEAM, conductor: mode === 'team' },
  usage: { orchestrator: { seat: 'orchestrator', model: 'claude-opus-5-5', turns: 3, messages: 3, inputTokens: 1000, cachedTokens: 9000, outputTokens: 200 },
    seats: [], families: {}, runs: mode === 'team' ? [usageRun('developer', 'gpt-6.2-sol', 500, 50), usageRun('developer', 'gpt-6.2-sol', 300, 30)] : [] },
  npmTest: { command: 'npm test', exitCode: 0, passed: 4, failed: 0 }, grade: { command: 'node --test hidden', exitCode: 0, passed: 12, failed: 0 },
  elapsed: '1:40', ...extra });

function oldRuns(dir) {
  write(path.join(dir, 'r1', 'results.json'), oldResult('01', 'team', 3, { elapsedMs: 199595 }));
  write(path.join(dir, 'r2', 'results.json'), oldResult('01', 'team', 5, { elapsedMs: 139234,
    usage: { ...oldResult('01', 'team', 5).usage, runs: [usageRun('developer', 'gpt-6.2-sol', 500, 50), usageRun('orchestrator-subagent', 'haiku', 7, 1)] } }));
  write(path.join(dir, 'r3', 'results.json'), oldResult('01', 'solo', 4, { elapsedMs: 102749,
    usage: { ...oldResult('01', 'solo', 4).usage, orchestrator: { turns: '未知', inputTokens: '未知', outputTokens: '未知' } } }));
  write(path.join(dir, 'r4', 'results.json'), oldResult('02', 'solo', 6, { status: 'timeout', elapsedMs: null, grade: { passed: 3, failed: 7 },
    team: { ...TEAM, conductor: false, roles: [...TEAM.roles].reverse() } }));
  write(path.join(dir, 'r5', 'results.json'), { task: '02', mode: 'team', status: 'error', error: '应用没有启动', startedAt: 7 });
  write(path.join(dir, 'dry', 'results.json'), oldResult('01', 'team', 1, { dryRun: true, status: 'dry-run-ok' }));
  fs.mkdirSync(path.join(dir, 'running'));
}

const has = (text, words) => { for (const word of words) assert.ok(text.includes(word), word + '\n' + text); };

test('the summary of a folder of earlier bench runs lists each run, the medians of repeated ones and the teams they used', t => {
  const dir = folder(t);
  oldRuns(dir);
  const group = report.readGroup(dir, { label: '旧版' });
  assert.deepEqual(group.runs.map(run => run.task + run.mode).sort(), ['01solo', '01team', '01team', '02solo', '02team']);
  const summary = report.summaryMarkdown(group);
  has(summary, ['标签：旧版 · 共 5 次运行',
    '- 单兵模式（题 01、02）：总指挥 orchestrator claude-opus-5-5（medium）；席位 developer gpt-6.2-sol（medium，快速）、qa sonnet（high）',
    '- 团队模式（题 01）：总指挥 orchestrator claude-opus-5-5（medium）；',
    '| 题号 | 模式 | 第几次 | 状态 | 用时（秒） | 可见测试 过/失败 | 隐藏测试 过/失败 | 总指挥轮数 |',
    '| 01 | 单兵 | 1 | done | 103 | 4 / 0 | 12 / 0 | 未知 | 0 | 未取到 | 未取到 |',
    '| 01 | 团队 | 1 | done | 200 | 4 / 0 | 12 / 0 | 3 | 2：developer gpt-6.2-sol ×2 | 1800 | 280 |',
    '| 01 | 团队 | 2 | done | 139 | 4 / 0 | 12 / 0 | 3 | 1：developer gpt-6.2-sol ×1；总指挥子代理 haiku ×1 | 1507 | 251 |',
    '| 01 | 团队 | 中位数 | 2/2 完成 | 169 | 4 / 0 | 12 / 0 | 3 | 1.5 | 1654 | 266 |',
    '| 02 | 单兵 | 1 | timeout | — | 4 / 0 | 3 / 7 | 3 | 0 | 1000 | 200 |',
    '| 02 | 团队 | 1 | error | — | 未知 / 未知 | 未知 / 未知 | 未知 | 未知 | 未取到 | 未取到 |', '- 题 02 团队：应用没有启动']);
  assert.equal(summary.split('- 单兵模式').length, 2, 'the same team with its seats in another order is one team');
  assert.ok(!summary.includes('dry-run-ok'));
  assert.ok(summary.indexOf('| 01 | 单兵') < summary.indexOf('| 01 | 团队') && summary.indexOf('| 01 | 团队') < summary.indexOf('| 02 | 单兵'));
});

test('--summarize turns earlier runs into a batch folder that --compare puts beside a new batch', t => {
  const dir = folder(t), old = path.join(dir, 'bench'), out = path.join(dir, 'old');
  oldRuns(old);
  const done = cli.summarize({ summarize: [path.join(old, 'r1'), path.join(old, 'r3')], label: '旧版', out });
  const batch = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.deepEqual(batch.runs.map(run => [run.task, run.mode, path.basename(run.dir)]), [['01', 'team', 'r1'], ['01', 'solo', 'r3']]);
  assert.equal(fs.readFileSync(path.join(out, 'summary.md'), 'utf8'), done.summary);
  const table = report.compareTable(report.readGroup(out, { root: cli.ROOT }), report.readGroup(old, { label: '新版' }));
  has(table, ['对比：旧版 → 新版', '旧版 的团队：', '新版 的团队：', '| 题号 | 模式 | 旧版 用时中位数（秒） | 新版 用时中位数（秒） | 变化 |',
    '| 01 | 单兵 | 103 | 103 | +0% | 1/1 | 1/1 | 0 | 0 | 未取到 | 未取到 |', '| 01 | 团队 | 200 | 169 | -15% | 1/1 | 2/2 | 2 | 1.5 | 280 | 266 |',
    '| 02 | 单兵 | — | — | — | — | 0/1 | — | 0 | — | 200 |']);
});

test('a batch runs bench/run.cjs once per run in schedule order and lists the results folder each announced', async t => {
  const dir = folder(t), runner = path.join(dir, 'runner.cjs'), out = path.join(dir, 'batch'), results = path.join(dir, 'results');
  write(runner, `const fs = require('node:fs'), path = require('node:path');
const [task, mode] = process.argv.slice(2), dir = path.join(${JSON.stringify(results)}, task + '-' + mode + '-' + Date.now() + Math.random());
if (task === '02') process.exit(2);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ task, mode, status: 'done', startedAt: Date.now(), elapsedMs: 1000, argv: process.argv.slice(4) }));
console.log('[' + mode + '] 做题目录 w，结果目录 ' + dir);`);
  const done = await cli.runBatch({ tasks: ['01', '02'], modes: ['solo', 'team'], repeat: 2, label: '试', tasksDir: dir, sourceProfile: null, out, dryRun: false },
    { runner });
  const batch = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.deepEqual(batch.runs.map(run => run.task + ' ' + run.mode + ' ' + run.round),
    ['01 solo 1', '01 team 1', '01 team 2', '01 solo 2', '02 solo 1', '02 team 1', '02 team 2', '02 solo 2']);
  assert.ok(batch.runs.slice(0, 4).every(run => run.dir && run.exitCode === 0));
  assert.deepEqual(batch.runs.slice(4).map(run => [run.dir, run.error]), Array(4).fill([null, 'bench/run.cjs 没有给出结果目录，退出码 2']));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(batch.runs[0].dir, 'results.json'), 'utf8')).argv, ['--tasks', dir]);
  assert.equal(done.ok, false);
  has(fs.readFileSync(path.join(out, 'summary.md'), 'utf8'), ['标签：试 · 共 8 次运行', '| 01 | 单兵 | 中位数 | 2/2 完成 | 1 |',
    '| 02 | 团队 | 中位数 | 0/2 完成 | — |', '- 题 02 单兵：bench/run.cjs 没有给出结果目录，退出码 2']);
});

test('team-same runs (builder seats on the lead\'s model) are a third mode: summarized and compared apart from team', t => {
  const dir = folder(t), sameTeam = { ...TEAM, roles: [TEAM.roles[0], { ...TEAM.lead, seat: 'developer', name: '开发' }] };
  oldRuns(dir);
  write(path.join(dir, 's1', 'results.json'), oldResult('01', 'team-same', 8, { elapsedMs: 60000, seatModels: 'same-as-lead', team: sameTeam }));
  write(path.join(dir, 's2', 'results.json'), oldResult('01', 'team-same', 9, { elapsedMs: 80000, seatModels: 'same-as-lead', team: sameTeam }));
  const group = report.readGroup(dir, { label: '同模型' });
  const summary = report.summaryMarkdown(group);
  has(summary, ['共 7 次运行', '| 01 | 团队 | 中位数 | 2/2 完成 | 169 |', '| 01 | 团队（开发席位同总指挥模型） | 1 | done | 60 |',
    '| 01 | 团队（开发席位同总指挥模型） | 中位数 | 2/2 完成 | 70 |',
    '- 团队（开发席位同总指挥模型）模式（题 01）：总指挥 orchestrator claude-opus-5-5（medium）；席位 developer claude-opus-5-5（medium）、qa sonnet（high）']);
  assert.ok(summary.indexOf('| 01 | 团队 | 中位数') < summary.indexOf('| 01 | 团队（开发席位同总指挥模型） | 1'));
  assert.ok(summary.indexOf('| 01 | 团队（开发席位同总指挥模型） | 中位数') < summary.indexOf('| 02 | 单兵'));
  has(report.compareTable(group, group), ['| 01 | 团队 | 169 | 169 |', '| 01 | 团队（开发席位同总指挥模型） | 70 | 70 |']);
});

test('--mode team-same runs bench/run.cjs as team --same-model; both stays solo and team', async t => {
  assert.deepEqual(cli.options(['--mode', 'team-same']).modes, ['team-same']);
  assert.deepEqual(cli.options(['--mode', 'both']).modes, ['solo', 'team']);
  assert.deepEqual(cli.options(['--mode', 'team-wide']).modes, ['team-wide']);
  assert.deepEqual(cli.schedule({ tasks: ['05'], modes: ['solo', 'team-same'], repeat: 2 }).map(item => item.mode + item.round),
    ['solo1', 'team-same1', 'team-same2', 'solo2']);
  const dir = folder(t), runner = path.join(dir, 'runner.cjs'), out = path.join(dir, 'batch');
  write(runner, `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), mode = args.includes('--same-model') ? 'team-same' : args[1], run = path.join(${JSON.stringify(dir)}, 'run-' + mode);
fs.mkdirSync(run, { recursive: true });
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ task: args[0], mode, status: 'done', startedAt: 1, elapsedMs: 1000, args }));
console.log('[' + mode + '] 做题目录 w，结果目录 ' + run);`);
  const done = await cli.runBatch({ tasks: ['05'], modes: ['team-same'], repeat: 1, label: '同', tasksDir: dir, sourceProfile: null, out, dryRun: false },
    { runner });
  const batch = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.deepEqual(batch.runs.map(run => run.mode), ['team-same']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(batch.runs[0].dir, 'results.json'), 'utf8')).args, ['05', 'team', '--same-model', '--tasks', dir]);
  assert.equal(done.ok, true);
  has(done.summary, ['| 05 | 团队（开发席位同总指挥模型） | 1 | done | 1 |']);
});

test('--mode multi-<CLI> and vendors run bench/run.cjs solo --own-agents per CLI, and each is its own mode in the tables', async t => {
  assert.deepEqual(cli.options(['--mode', 'vendors']).modes, ['multi-claude', 'multi-codex', 'multi-agy']);
  assert.deepEqual(cli.options(['--mode', 'multi-codex']).modes, ['multi-codex']);
  assert.throws(() => cli.options(['--mode', 'multi-gemini']), /--mode 只能是/);
  const dir = folder(t), runner = path.join(dir, 'runner.cjs'), out = path.join(dir, 'batch');
  write(runner, `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), at = args.indexOf('--solo-agent'), mode = 'multi-' + (at < 0 ? 'claude' : args[at + 1]);
const run = path.join(${JSON.stringify(dir)}, 'run-' + mode + '-' + Math.random());
fs.mkdirSync(run, { recursive: true });
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ task: args[0], mode, status: 'done', startedAt: 1, elapsedMs: mode.length * 1000, args }));
console.log('[' + mode + '] 做题目录 w，结果目录 ' + run);`);
  const opts = { tasks: ['05'], modes: cli.options(['--mode', 'vendors']).modes, repeat: 2, label: '三家', tasksDir: dir, sourceProfile: null, out, dryRun: false };
  const done = await cli.runBatch(opts, { runner });
  const batch = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.deepEqual(batch.runs.map(run => run.mode + run.round), ['multi-claude1', 'multi-codex1', 'multi-agy1', 'multi-agy2', 'multi-codex2', 'multi-claude2']);
  const args = mode => JSON.parse(fs.readFileSync(path.join(batch.runs.find(run => run.mode === mode).dir, 'results.json'), 'utf8')).args;
  assert.deepEqual(args('multi-claude'), ['05', 'solo', '--own-agents', '--tasks', dir]);
  assert.deepEqual(args('multi-agy'), ['05', 'solo', '--own-agents', '--solo-agent', 'agy', '--tasks', dir]);
  assert.equal(done.ok, true);
  const name = mode => report.MODE_NAMES[mode] ?? mode;
  has(done.summary, ['| 05 | ' + name('multi-claude') + ' | 中位数 | 2/2 完成 | 12 |', '| 05 | ' + name('multi-codex') + ' | 中位数 | 2/2 完成 | 11 |',
    '| 05 | ' + name('multi-agy') + ' | 中位数 | 2/2 完成 | 9 |']);
  const group = report.readGroup(out, { root: cli.ROOT });
  has(report.compareTable(group, group), ['| 05 | ' + name('multi-codex') + ' | 11 | 11 |']);
});

test('a batch cut off part way goes on where it stopped: measured runs stay, the cut-off one is dropped, an errored one runs again', async t => {
  const dir = folder(t), runner = path.join(dir, 'runner.cjs'), out = path.join(dir, 'batch');
  write(runner, `const fs = require('node:fs'), path = require('node:path');
const [task, mode] = process.argv.slice(2), run = path.join(${JSON.stringify(dir)}, 'new-' + task + mode + Math.random());
fs.mkdirSync(run);
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ task, mode, status: 'done', startedAt: 2, elapsedMs: 1000 }));
console.log('[' + mode + '] 做题目录 w，结果目录 ' + run);`);
  const before = [['01', 'solo', 1, 'done'], ['01', 'team', 1, 'timeout'], ['01', 'team', 2, 'error'], ['01', 'solo', 2, 'running']];
  for (const [task, mode, round, status] of before) write(path.join(dir, mode + round, 'results.json'), { task, mode, status, startedAt: 1 });
  write(path.join(out, 'batch.json'), { format: 'mode-speed-batch', runs: before.map(([task, mode, round]) => ({ task, mode, round, dir: path.join(dir, mode + round) })) });
  const args = ['01', '--repeat', '2', '--tasks', dir, '--out', out, '--resume'];
  write(path.join(dir, '01', 'prompt.md'), '题目');
  await cli.runBatch(cli.options(args), { runner });
  const { runs } = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.deepEqual(runs.map(run => run.mode + run.round), ['solo1', 'team1', 'team2', 'team2', 'solo2']);
  assert.throws(() => cli.options(['01', '--tasks', dir, '--resume']), /--resume 要和 --out/);
  await assert.rejects(cli.runBatch(cli.options([...args.slice(0, 6), path.join(dir, 'none'), '--resume']), { runner }), /没有可以续跑的批次/);
});

test('--app reaches every run and the batch record, and a batch gone on with, summed up or compared over other software says so', async t => {
  const dir = folder(t), runner = path.join(dir, 'runner.cjs'), out = path.join(dir, 'batch'), exe = path.join(dir, 'Agentrix.exe'), packed = path.join(dir, 'packed');
  write(path.join(packed, 'package.json'), { version: '0.1.2' });
  write(exe, '');
  await require('@electron/asar').createPackage(packed, path.join(dir, 'resources', 'app.asar'));
  write(path.join(dir, '01', 'prompt.md'), '题目');
  write(runner, `const fs = require('node:fs'), path = require('node:path');
const { programOf } = require(${JSON.stringify(path.join(__dirname, '..', 'bench', 'lib', 'program.cjs'))});
const args = process.argv.slice(2), at = args.indexOf('--app'), run = path.join(${JSON.stringify(dir)}, 'run-' + Math.random());
fs.mkdirSync(run);
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ task: args[0], mode: args[1], status: 'done', app: programOf(at < 0 ? null : args[at + 1]) }));
console.log('[' + args[1] + '] 做题目录 w，结果目录 ' + run);`);
  const said = t.mock.method(console, 'error', () => {}), warnings = () => said.mock.calls.map(call => call.arguments[0]).filter(text => /不是同一个软件/.test(text));
  const batch = (...args) => cli.runBatch(cli.options(['01', '--tasks', dir, '--out', out, ...args]), { runner });
  const packaged = { version: '0.1.2', path: exe, packaged: true }, first = await batch('--mode', 'solo', '--app', exe);
  has(first.summary, ['## 测的软件', '- Agentrix 0.1.2，安装包 ' + exe + '（1 次运行）']);
  assert.ok(!first.summary.includes('不是同一个软件'));
  await batch('--mode', 'solo', '--app', exe, '--resume');
  assert.deepEqual(warnings(), []);
  const mixed = await batch('--resume'), record = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.equal(warnings().length, 1);
  has(warnings()[0], ['已有的 1 次测的是 Agentrix 0.1.2，安装包 ' + exe]);
  assert.deepEqual([record.runs.map(run => run.mode + run.app.packaged), record.runs[0].app, record.app.packaged], [['solotrue', 'teamfalse'], packaged, false]);
  has(mixed.summary, ['- 注意：这些运行测的不是同一个软件', '安装包 ' + exe + '（1 次运行）', '源代码 ' + cli.ROOT + '（1 次运行）']);
  const group = report.readGroup(out, { root: cli.ROOT });
  has(report.compareTable({ label: 'A', runs: [group.runs[0]] }, { label: 'B', runs: [group.runs[1]] }), ['- 注意：这些运行测的不是同一个软件']);
  await assert.rejects(batch('--app', path.join(dir, 'none.exe')), /--app 要是打包好的/);
});

test('the summary has the resource columns, 未取到 for a run without resources.json, and says whether the orchestrators match', t => {
  const dir = folder(t), group = (cpu, memMB, n) => ({ n, cpu, memMB }), system = { cpu: 5, memUsedMB: 9000 };
  write(path.join(dir, 'a', 'results.json'), oldResult('01', 'solo', 1));
  write(path.join(dir, 'b', 'results.json'), oldResult('01', 'team', 2));
  const sample = (t0, cpu, memMB, n) => ({ t: t0, rolesRunning: 0, system, groups: { main: group(cpu, memMB, n), cli: group(10, 100, 1), driver: group(900, 9000, 9) } });
  write(path.join(dir, 'b', 'resources.json'), { version: 1, samples: [sample(-10, 500, 100, 1), sample(10, 40, 300.4, 2), sample(20, 140, 200, 3)],
    phases: [{ name: 'open', from: -20, to: 0 }, { name: 'work', from: 0, to: 30 }], seen: { total: 12, byGroup: {} }, afterQuit: { exitMs: 1240, checks: [{ afterMs: 30000, left: [{}] }] } });
  const summary = report.summaryMarkdown(report.readGroup(dir));
  has(summary, ['| 输出 token | CPU 平均（核） | 内存最高（MB） | 同时最多进程 | 共出现过进程 | 退出用时（秒） | 退出 30 秒后残留 |',
    '| 1800 | 280 | 1 | 400 | 4 | 12 | 1.2 | 1 |', '| 1000 | 200 | 未取到 | 未取到 | 未取到 | 未取到 | 未取到 | 未取到 |',
    '- 总指挥两边相同：orchestrator claude-opus-5-5（medium）']);
  write(path.join(dir, 'a', 'results.json'), oldResult('01', 'solo', 1, { team: { ...TEAM, lead: { ...TEAM.lead, effort: 'high' } } }));
  has(report.summaryMarkdown(report.readGroup(dir)), ['- 注意：总指挥两边不完全相同。']);
});
