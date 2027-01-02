// scripts/mode-speed-check.mjs without the app or a model: its command line, run order, the batch loop over a stand-in for
// bench/run.cjs, and the summary and comparison read from results.json written with bench/run.cjs's fields, as older runs left them.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { gradingSeed } = require('../bench/lib/seed.cjs');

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
    '| 02 | 单兵 | 1 | timeout | ≥3600 | 4 / 0 | 3 / 7 | 3 | 0 | 1000 | 200 |',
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
    '| 02 | 单兵 | — | ≥3600 | — | — | 0/1 | — | 0 | — | 200 |']);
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
  const batch = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8')), seed = String(gradingSeed(batch.seed, '01', 1));
  assert.deepEqual(batch.runs.map(run => run.task + ' ' + run.mode + ' ' + run.round),
    ['01 solo 1', '01 team 1', '01 team 2', '01 solo 2', '02 solo 1', '02 team 1', '02 team 2', '02 solo 2']);
  assert.ok(batch.runs.slice(0, 4).every(run => run.dir && run.exitCode === 0));
  assert.deepEqual(batch.runs.slice(4).map(run => [run.dir, run.error]), Array(4).fill([null, 'bench/run.cjs 没有给出结果目录，退出码 2']));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(batch.runs[0].dir, 'results.json'), 'utf8')).argv, ['--tasks', dir, '--seed', seed]);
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
  assert.deepEqual([cli.options(['--mode', 'full']).modes, cli.options(['--mode', 'full']).repeat], [['solo', 'team', 'solo-codex'], 3]);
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
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(batch.runs[0].dir, 'results.json'), 'utf8')).args,
    ['05', 'team', '--same-model', '--tasks', dir, '--seed', String(gradingSeed(batch.seed, '05', 1))]);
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
  const seed = ['--seed', String(gradingSeed(batch.seed, '05', 1))];
  assert.deepEqual(args('multi-claude'), ['05', 'solo', '--own-agents', '--tasks', dir, ...seed]);
  assert.deepEqual(args('multi-agy'), ['05', 'solo', '--own-agents', '--solo-agent', 'agy', '--tasks', dir, ...seed]);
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
  const resumed = JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  assert.deepEqual(['seed' in resumed, 'taskHashes' in resumed], [false, false], 'an older batch goes on as it began');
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

const APPS = { A: { version: '1.0.0', path: 'a.exe', packaged: true }, B: { version: '2.0.0', path: 'b.exe', packaged: true } };
const strictOf = missed => ({ tests: ['一', '二', '三', '四'], missed: ['一', '二', '三', '四'].slice(0, missed) });
const spent = (elapsedMs, inputTokens, outputTokens, extra = {}) => ({ elapsedMs, strict: strictOf(0),
  usage: { orchestrator: { turns: 1, inputTokens, outputTokens }, runs: [] }, ...extra });

// A finished batch of two builds: `runs` holds [side, results.json extras] in the order they ran.
function twoBuilds(dir, runs) {
  write(path.join(dir, 'batch.json'), { format: 'mode-speed-batch', label: '两版', app: APPS.A, sides: APPS, runs: runs.map(([side, extra], index) => {
    write(path.join(dir, 'r' + index, 'results.json'), oldResult('10', 'team', index + 1, extra));
    return { task: '10', mode: 'team', side, app: APPS[side], round: 1, dir: path.join(dir, 'r' + index) };
  }) });
  return dir;
}

test('--compare-app alternates the two builds next to each other, A B then B A, twice unless --repeat says otherwise', () => {
  const opts = cli.options(['01', '--mode', 'team', '--app', 'a.exe', '--compare-app', 'b.exe']);
  assert.deepEqual([opts.app, opts.compareApp, opts.repeat], [path.resolve('a.exe'), path.resolve('b.exe'), 2]);
  assert.equal(cli.options(['01', '--compare-app', 'b.exe', '--repeat', '3']).repeat, 3);
  assert.deepEqual(cli.schedule({ tasks: ['01'], modes: ['solo', 'team'], repeat: 2, sides: ['A', 'B'] }).map(item => item.mode + item.side + item.round),
    ['soloA1', 'soloB1', 'teamA1', 'teamB1', 'teamB2', 'teamA2', 'soloB2', 'soloA2']);
});

test('a two-build batch gives each run its own build, goes on after a stop with what it measured, and refuses another build', async t => {
  const dir = folder(t), runner = path.join(dir, 'runner.cjs'), out = path.join(dir, 'batch'), exe = {};
  for (const [side, version] of [['A', '1.0.0'], ['B', '2.0.0'], ['C', '3.0.0']]) {
    write(path.join(dir, side, 'packed', 'package.json'), { version });
    write(exe[side] = path.join(dir, side, 'Agentrix.exe'), '');
    await require('@electron/asar').createPackage(path.join(dir, side, 'packed'), path.join(dir, side, 'resources', 'app.asar'));
  }
  write(path.join(dir, '01', 'prompt.md'), '题目');
  write(runner, `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), run = path.join(${JSON.stringify(dir)}, 'run-' + Math.random());
fs.mkdirSync(run);
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ task: args[0], mode: args[1], status: 'done', exe: args[args.indexOf('--app') + 1] }));
console.log('[' + args[1] + '] 做题目录 w，结果目录 ' + run);`);
  const batch = (...args) => cli.runBatch(cli.options(['01', '--mode', 'team', '--tasks', dir, '--out', out, ...args]), { runner });
  const record = () => JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'));
  const { summary } = await batch('--app', exe.A, '--compare-app', exe.B);
  const { runs } = record(), result = run => JSON.parse(fs.readFileSync(path.join(run.dir, 'results.json'), 'utf8'));
  assert.deepEqual(runs.map(run => [run.side, run.app.version, result(run).exe]),
    [['A', '1.0.0', exe.A], ['B', '2.0.0', exe.B], ['B', '2.0.0', exe.B], ['A', '1.0.0', exe.A]]);
  has(summary, ['- A：Agentrix 1.0.0，安装包 ' + exe.A + '（2 次运行）', '- B：Agentrix 2.0.0', '## 两个软件的对比']);
  assert.ok(!summary.includes('不是同一个软件'));
  // Ended midway: the third run was cut off, the fourth never started.
  write(path.join(out, 'batch.json'), { ...record(), runs: runs.slice(0, 3) });
  write(path.join(runs[2].dir, 'results.json'), { ...result(runs[2]), status: 'running' });
  assert.equal(report.readGroup(out, { root: cli.ROOT }).runs.length, 3);
  await batch('--app', exe.A, '--compare-app', exe.B, '--resume');
  assert.deepEqual(record().runs.map(run => run.side + run.round), ['A1', 'B1', 'B2', 'A2']);
  assert.deepEqual(record().runs.slice(0, 2).map(run => run.dir), runs.slice(0, 2).map(run => run.dir));
  await assert.rejects(batch('--app', exe.A, '--compare-app', exe.C, '--resume'), /续跑要用上次的软件/);
  await assert.rejects(batch('--app', exe.A, '--resume'), /续跑要用上次的软件/);
});

test('two builds: every number, median, lowest and highest, and a difference only when the ranges do not overlap', t => {
  const dir = twoBuilds(folder(t), [
    ['A', spent(100000, 1000, 300, { strict: strictOf(2) })], ['B', spent(110000, 500, 200)],
    ['B', spent(130000, 600, 300, { grade: { passed: 0, failed: 1 } })], ['A', spent(120000, 1200, 340, { strict: strictOf(3) })],
    ['A', spent(null, 9, 9, { status: 'timeout', strict: { error: '参考答案没有全过' } })]]);
  const { summary } = cli.summarize({ summarize: [dir], out: path.join(dir, 'again') });
  assert.equal(summary, report.summaryMarkdown(report.readGroup(dir)), 'summing up a comparison again keeps its sides');
  has(summary, ['| 题号 | 模式 | 比什么 | A 每次 | A 中位数（最低–最高） | B 每次 | B 中位数（最低–最高） | 结论 |',
    '| 10 | 团队 | 用时（秒） | 100、120、≥5400 | 120（100–5400） | 110、130 | 120（110–130） | 没有可测出的差别 |',
    '| 10 | 团队 | 新输入 token | 1000、1200、9（timeout，不算） | 1100（1000–1200） | 500、600 | 550（500–600） | B 更低（1100 → 550，-50%） |',
    '| 300、340、9（timeout，不算） | 320（300–340） | 200、300 | 250（200–300） | 没有可测出的差别 |',
    '| 隐藏测试漏几条 | 0、0、0 | 0（0–0） | 0、12 | 6（0–12） | 没有可测出的差别 |',
    '| 更严验收漏几条 | 2、3、未取到 | 2.5（2–3） | 0、0 | 0（0–0） | B 更低（2.5 → 0，-100%） |',
    '| 10 | 团队（软件 A） | 中位数 | 2/3 完成 | 120 |', '| 10 | 团队（软件 B） | 中位数 | 2/2 完成 | 120 |']);
  assert.throws(() => report.compareTable(report.readGroup(dir), report.readGroup(dir)), /里已经有 A、B 两个软件/);
});

test('one run a side says nothing about a difference, and two folders of earlier runs are compared by range too', t => {
  const dir = folder(t), old = path.join(dir, 'old'), now = path.join(dir, 'now');
  const add = (group, name, elapsedMs, extra) => write(path.join(group, name, 'results.json'), oldResult('01', 'solo', elapsedMs, { elapsedMs, ...extra }));
  add(old, 'a', 100000);
  add(now, 'a', 50000);
  const compare = () => report.compareTable(report.readGroup(old), report.readGroup(now));
  has(compare(), ['| 用时（秒） | 100 | 100（100–100） | 50 | 50（50–50） | 次数不够，看不出 |', '| 更严验收漏几条 | 未取到 | — | 未取到 | — | 次数不够，看不出 |']);
  add(old, 'b', 90000);
  add(now, 'b', 60000);
  has(compare(), ['| 用时（秒） | 90、100 | 95（90–100） | 50、60 | 55（50–60） | now 更低（95 → 55，-42%） |']);
  for (const [group, names] of [[old, ['a', 'b']], [now, ['a', 'b']]]) for (const name of names) add(group, name, 1000, { strict: null });
  assert.ok(!compare().includes('更严验收漏几条'), 'a task without strict tests has no such line');
});

test('a run during which other programs took much of the processor is marked busy; a sample without a reading does not count', t => {
  const dir = folder(t), at = (time, all, own) => ({ t: time, system: { cpu: all }, groups: { main: { n: 1, cpu: own, memMB: 1 }, driver: { n: 1, cpu: 10, memMB: 1 } } });
  const samples = { busy: [at(5, 60, 70), at(6, null, 70)], quiet: [at(5, 60, 490), at(6, 90, null), at(50, 99, 0)] };
  for (const [index, name] of Object.keys(samples).entries()) {
    write(path.join(dir, name, 'results.json'), oldResult('01', 'solo', index + 1, { strict: index ? null : strictOf(1) }));
    write(path.join(dir, name, 'resources.json'), { cores: 10, samples: samples[name], phases: [{ name: 'work', from: 0, to: 10 }], seen: { total: 1 },
      afterQuit: { exitMs: 1, checks: [] } });
  }
  const group = report.readGroup(dir);
  has(report.summaryMarkdown(group), ['| 更严验收 漏/总 | 电脑忙不忙 |', '| 1 / 4 | 忙（其他程序占 52%） |', '| 这题没有 | 不忙（其他程序占 ']);
  has(report.compareTable(group, group), ['| 用时（秒） | 100（电脑忙）、100 |']);
});

// A stand-in for bench/run.cjs that notes what batch.json and summary.md said when it started; `body` sets `extra`, the run's own results.
const recordingRunner = (dir, out, body) => {
  const file = path.join(dir, 'runner.cjs');
  write(file, `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), at = args.indexOf('--app'), app = at < 0 ? null : args[at + 1], nth = fs.readdirSync(${JSON.stringify(dir)}).filter(name => name.startsWith('run-')).length;
const mode = args.includes('codex') ? 'solo-codex' : args[1], run = path.join(${JSON.stringify(dir)}, 'run-' + String(nth).padStart(3, '0'));
fs.mkdirSync(run);
const read = name => fs.readFileSync(path.join(${JSON.stringify(out)}, name), 'utf8');
let extra = {};
${body}
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ task: args[0], mode, status: 'done', startedAt: nth + 1, endedAt: nth + 60001, elapsedMs: 60000,
  args, batch: JSON.parse(read('batch.json')), rule: JSON.parse(read('batch.json')).rule, top: read('summary.md').split('\\n')[0], points: { score: 90, total: 10, passed: 9, missed: ['x'], guards: 0, lostGuards: [] }, ...extra }));
console.log('[' + mode + '] 做题目录 w，结果目录 ' + run);`);
  return file;
};
const resultsIn = dir => fs.readdirSync(dir).filter(name => name.startsWith('run-')).sort().map(name => JSON.parse(fs.readFileSync(path.join(dir, name, 'results.json'), 'utf8')));

test('the rule is in batch.json before the first run, summary.md says how far the batch is, and a resumed batch keeps its rule', async t => {
  const dir = folder(t), out = path.join(dir, 'batch'), voidFirst = 'if (nth === 1) extra = { voided: "做题方碰了不该看的" };';
  for (const id of ['01', '02']) write(path.join(dir, 'tasks', id, 'prompt.md'), '题目');
  write(path.join(dir, 'tasks', '02', 'grade.json'), { command: 'x', timeoutSec: 1, time: false });
  const runner = recordingRunner(dir, out, voidFirst), batch = (...args) => cli.runBatch(cli.options(['01', '02', '--tasks', path.join(dir, 'tasks'), '--out', out, ...args]), { runner });
  const first = await batch('--mode', 'full', '--repeat', '1'), [run] = resultsIn(dir), { rule } = run;
  assert.deepEqual([rule.base, rule.candidate, rule.beside, rule.tasks, rule.timeTasks, rule.runs, rule.shuffles, rule.points, rule.time, rule.chance],
    ['solo', 'team', ['solo-codex'], ['01', '02'], ['01'], 1, 100000, 3, 0.9, 0.025]);
  assert.match(run.top, /^第 1 \/ 6 次 · 题 01 单兵 · 正在准备/);
  assert.match(resultsIn(dir)[2].top, /^第 3 \/ 6 次 · 题 01 单个 GPT 会话 · .*约还要 4 分钟/);
  assert.equal(first.ok, false, 'a void run leaves the batch unfinished');
  assert.match(fs.readFileSync(path.join(out, 'report.md'), 'utf8'), /^团队：还没有结论。还缺：题 01 团队 0\/1/);
  await assert.rejects(batch('--mode', 'full', '--repeat', '2', '--resume'), /续跑不能改规则/);
  await batch('--mode', 'full', '--repeat', '1', '--resume');
  assert.deepEqual([resultsIn(dir).length, resultsIn(dir)[6].mode, resultsIn(dir)[6].rule.writtenAt], [7, 'team', rule.writtenAt]);
  assert.doesNotMatch(fs.readFileSync(path.join(out, 'report.md'), 'utf8'), /还没有结论/);
});

test('--iteration runs the small set team only, a second batch only after a worse first one, and says keep or roll back', async t => {
  for (const args of [['--iteration'], ['--iteration', '--compare-app', 'b.exe', '--mode', 'solo'], ['--iteration', '--compare-app', 'b.exe', '--repeat', '3'], ['--against', 'x'], ['--report']]) {
    assert.throws(() => cli.options(args), Error, args.join(' '));
  }
  const small = cli.options(['--iteration', '--compare-app', 'b.exe']);
  assert.deepEqual([small.tasks.filter(id => id !== '21'), small.modes, small.repeat], [['10', '14'], ['team'], 2]);
  const check = async slow => {
    const dir = folder(t), out = path.join(dir, 'batch'), exe = path.join(dir, 'Agentrix.exe');
    write(path.join(dir, 'packed', 'package.json'), { version: '1.0.0' });
    write(exe, '');
    await require('@electron/asar').createPackage(path.join(dir, 'packed'), path.join(dir, 'resources', 'app.asar'));
    write(path.join(dir, 'tasks', '10', 'prompt.md'), '题目');
    const runner = recordingRunner(dir, out, 'if (!app) extra = { elapsedMs: (' + slow + ')(nth) };');
    const done = await cli.runBatch(cli.options(['--iteration', '--compare-app', exe, '--tasks', path.join(dir, 'tasks'), '--out', out]), { runner });
    return [done.decision, resultsIn(dir).length, fs.readFileSync(path.join(out, 'report.md'), 'utf8').split('\n')[0]];
  };
  const [[kept, few], [back, all, line], [spared, both]] = await Promise.all(['() => 66000', '() => 80000', 'nth => nth < 4 ? 80000 : 60000'].map(check));
  assert.deepEqual([kept, few, back, all, spared, both], ['keep', 4, 'roll-back', 8, 'keep', 8]);
  assert.match(line, /^退回这次改动：用时是 Agentrix 1\.0\.0（B） 的 133\.3%.*git revert/);
});

test('one seed and the tasks\' hashes stand in batch.json before the first run; a resume keeps them and refuses changed files', async t => {
  const dir = folder(t), out = path.join(dir, 'batch'), tasks = path.join(dir, 'tasks'), file = (id, name) => path.join(tasks, id, name);
  for (const id of ['01', '02']) for (const name of ['prompt.md', 'hidden/a.js', 'strict/a.js']) write(file(id, name), name);
  const batch = (runner, ...args) => cli.runBatch(cli.options(['--tasks', tasks, '--out', out, '--repeat', '2', ...args]), { runner });
  const voidLast = recordingRunner(dir, out, 'if (nth === 7) extra = { voided: "x" };');
  await batch(voidLast, '01', '02');
  const runs = resultsIn(dir), { seed, taskHashes } = runs[0].batch, seedOf = run => run.args[run.args.indexOf('--seed') + 1];
  assert.deepEqual([runs[0].batch.runs, Object.keys(taskHashes), Number.isInteger(seed)], [[], ['01', '02'], true]);
  assert.match(taskHashes['01'], /^[0-9a-f]{64}$/);
  const wanted = ['01', '02'].flatMap(task => [1, 1, 2, 2].map(round => String(gradingSeed(seed, task, round))));
  assert.deepEqual(runs.map(seedOf), wanted);
  assert.match(fs.readFileSync(path.join(out, 'report.md'), 'utf8').trim().split('\n').at(-1), /各题的文件在第一次运行之前已经定下/);
  const stored = fs.readFileSync(path.join(out, 'batch.json'), 'utf8');
  for (const name of ['prompt.md', 'grade.json', 'starter/a.js', 'hidden/a.js', 'solution/a.js', 'strict/a.js']) {
    const old = fs.existsSync(file('02', name)) ? fs.readFileSync(file('02', name), 'utf8') : null;
    write(file('02', name), name === 'grade.json' ? '{"command":"x","timeoutSec":1}' : 'changed');
    await assert.rejects(batch(voidLast, '01', '02', '--resume'), /题 02 的文件/, name);
    if (old === null) fs.rmSync(path.join(tasks, '02', name.split('/')[0]), { recursive: true });
    else write(file('02', name), old);
  }
  assert.equal(fs.readFileSync(path.join(out, 'batch.json'), 'utf8'), stored, 'a refused resume leaves the batch as it was');
  write(file('02', 'mapping.md'), 'not part of what is run');
  await batch(voidLast, '01', '02', '--resume');
  const again = resultsIn(dir).at(-1);
  assert.deepEqual([resultsIn(dir).length, seedOf(again), again.batch.seed, again.batch.taskHashes], [9, wanted[7], seed, taskHashes]);
});

test('a task changed while its batch runs stops the batch before the next run of it', async t => {
  const dir = folder(t), out = path.join(dir, 'batch'), prompt = path.join(dir, 'tasks', '01', 'prompt.md');
  write(prompt, '题目');
  const runner = recordingRunner(dir, out, 'fs.writeFileSync(' + JSON.stringify(prompt) + ', "改了");');
  await assert.rejects(cli.runBatch(cli.options(['01', '--tasks', path.join(dir, 'tasks'), '--out', out]), { runner }), /题 01 的文件/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'batch.json'), 'utf8')).runs.length, 1);
});
