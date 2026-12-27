// The summary and comparison of mode-speed-check.mjs, read only from the results.json that bench/run.cjs writes for each run,
// so runs measured before this script existed (.test-output/bench/<run>/) sit in the same tables as new ones.
// A group of runs is a batch folder (batch.json listing its runs), one run's results folder, or a folder of run folders.
import fs from 'node:fs';
import path from 'node:path';
import { programText } from '../bench/lib/program.cjs';

export const UNREAD = '未取到';
const UNKNOWN = '未知';
// team-same: a team whose builder seats ran on the orchestrator's model (bench/run.cjs --same-model), kept apart from team.
export const MODE_NAMES = { solo: '单兵', team: '团队', 'team-same': '团队（开发席位同总指挥模型）', 'team-wide': '团队（4 个开发席位）',
  'multi-claude': 'Claude 自带多代理', 'multi-codex': 'Codex 自带多代理', 'multi-agy': 'Antigravity 自带多代理' };
const SUBAGENT = 'orchestrator-subagent';

export const known = value => typeof value === 'number' && Number.isFinite(value);

export function median(values) {
  const sorted = values.filter(known).sort((a, b) => a - b), middle = sorted.length >> 1;
  if (!sorted.length) return null;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// A total over parts that is unknown as soon as one part is: usage the app did not record is never estimated.
const total = values => values.length && values.every(known) ? values.reduce((sum, value) => sum + value, 0) : null;

// What the tables show of a run's resources.json (bench/lib/resources.cjs): the app and everything under it, without the
// driver. The processor share is the mean while the task was worked on, in cores; memory is the largest private use.
export function resourceRow(resources) {
  if (!resources) return null;
  const work = resources.phases.find(phase => phase.name === 'work');
  const sum = (sample, field) => total(Object.entries(sample.groups).filter(([name]) => name !== 'driver').map(([, group]) => group[field]));
  const inWork = resources.samples.filter(sample => work && sample.t > work.from && sample.t <= work.to).map(sample => sum(sample, 'cpu')).filter(known);
  const largest = field => resources.samples.reduce((most, sample) => Math.max(most, sum(sample, field) ?? 0), 0);
  return { cores: inWork.length ? inWork.reduce((all, value) => all + value, 0) / inWork.length / 100 : null, memMB: largest('memMB'), processes: largest('n'),
    seen: resources.seen.total, exitMs: resources.afterQuit.exitMs, left: resources.afterQuit.checks.at(-1)?.left.length ?? null };
}

// One run as the tables use it, from bench/run.cjs's results.json; a field the run never reached stays null.
export function runRow(results, dir = null) {
  const usage = results.usage, runs = usage?.runs ?? [];
  const parts = usage ? [usage.orchestrator ?? {}, ...runs] : [];
  const tests = value => ({ passed: known(value?.passed) ? value.passed : null, failed: known(value?.failed) ? value.failed : null });
  return { task: String(results.task), mode: results.mode, status: results.status ?? 'error', error: results.error ?? null, dir, app: results.app ?? null,
    startedAt: known(results.startedAt) ? results.startedAt : null, elapsedMs: known(results.elapsedMs) ? results.elapsedMs : null,
    visible: tests(results.npmTest), hidden: tests(results.grade), turns: known(usage?.orchestrator?.turns) ? usage.orchestrator.turns : null,
    roleRuns: usage ? runs.filter(run => run.seat !== SUBAGENT).map(run => ({ seat: run.seat, model: run.model ?? null })) : null,
    subagents: runs.filter(run => run.seat === SUBAGENT).map(run => ({ seat: run.seat, model: run.model ?? null })),
    input: total(parts.map(part => part.inputTokens)), output: total(parts.map(part => part.outputTokens)), team: results.team ?? null,
    resources: resourceRow(readResources(dir)) };
}

const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// null for a run measured before resources were recorded, or one whose recording failed.
const readResources = dir => { const file = dir && path.join(dir, 'resources.json'); return file && isFile(file) ? readJson(file) : null; };

// A run listed in a batch: its results.json, or an error row when bench/run.cjs gave no results.
function entryRow(entry, base) {
  const dir = entry.dir ? path.resolve(base, entry.dir) : null, file = dir && path.join(dir, 'results.json');
  if (file && isFile(file)) return runRow({ app: entry.app, ...readJson(file) }, dir);
  return runRow({ app: entry.app, task: entry.task, mode: entry.mode, status: 'error', error: entry.error ?? '结果目录里没有 results.json' }, dir);
}

// The runs of a target folder. A folder of run folders gives every finished run in it except dry runs, which send no prompt.
export function readGroup(target, { root, label = null } = {}) {
  const batchFile = path.join(target, 'batch.json');
  if (isFile(batchFile)) {
    const batch = readJson(batchFile);
    return { label: label ?? batch.label ?? path.basename(target), runs: batch.runs.map(entry => entryRow(entry, root ?? target)) };
  }
  if (isFile(path.join(target, 'results.json'))) return { label: label ?? path.basename(target), runs: [runRow(readJson(path.join(target, 'results.json')), target)] };
  const runs = fs.readdirSync(target, { withFileTypes: true }).filter(item => item.isDirectory())
    .map(item => path.join(target, item.name)).filter(dir => isFile(path.join(dir, 'results.json')))
    .map(dir => ({ dir, results: readJson(path.join(dir, 'results.json')) })).filter(item => !item.results.dryRun)
    .map(item => runRow(item.results, item.dir));
  return { label: label ?? path.basename(target), runs };
}

// Several targets as one group, for a summary of old and new runs together.
export function readGroups(targets, options = {}) {
  const groups = targets.map(target => readGroup(target, options));
  return { label: options.label ?? groups.map(group => group.label).join(' + '), runs: groups.flatMap(group => group.runs) };
}

const MODE_ORDER = ['solo', 'team', 'team-same', 'team-wide', 'multi-claude', 'multi-codex', 'multi-agy'];

// The runs of each task and mode, tasks in id order, solo, team then team-same, each mode's runs numbered in the order they started.
export function byTaskAndMode(runs) {
  const keyed = new Map();
  for (const run of runs) {
    const key = run.task + ' ' + run.mode;
    if (!keyed.has(key)) keyed.set(key, { task: run.task, mode: run.mode, runs: [] });
    keyed.get(key).runs.push(run);
  }
  const started = run => run.startedAt ?? Infinity;
  return [...keyed.values()].map(group => ({ ...group, runs: [...group.runs].sort((a, b) => started(a) - started(b)) }))
    .sort((a, b) => a.task.localeCompare(b.task, 'en', { numeric: true }) || MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode));
}

const seconds = ms => known(ms) ? String(Math.round(ms / 1000)) : '—';
const number = value => known(value) ? String(Math.round(value * 10) / 10) : UNKNOWN;
const tokens = value => known(value) ? String(Math.round(value)) : UNREAD;
const tests = result => number(result?.passed) + ' / ' + number(result?.failed);
const row = cells => '| ' + cells.join(' | ') + ' |';
const table = (head, lines) => [row(head), row(head.map(() => '---')), ...lines];

// "2：developer gpt-6.2-sol ×2" — how many role runs, and how many each seat with its model made; sub-agents after them.
function tally(names) {
  const times = new Map();
  for (const name of names) times.set(name, (times.get(name) ?? 0) + 1);
  return [...times].map(([name, count]) => name + ' ×' + count).join('、');
}

function roleCell(run) {
  if (!run.roleRuns) return UNKNOWN;
  const model = item => item.model ?? UNKNOWN;
  const roles = run.roleRuns.length ? run.roleRuns.length + '：' + tally(run.roleRuns.map(item => item.seat + ' ' + model(item))) : '0';
  return run.subagents.length ? roles + '；总指挥子代理 ' + tally(run.subagents.map(model)) : roles;
}

const RESOURCES = [['CPU 平均（核）', 'cores', 100], ['内存最高（MB）', 'memMB', 1], ['同时最多进程', 'processes', 1], ['共出现过进程', 'seen', 1],
  ['退出用时（秒）', 'exitMs', 0.01], ['退出 30 秒后残留', 'left', 1]];
const inUnit = (value, name, scale) => known(value) ? String(name === 'exitMs' ? Math.round(value * scale) / 10 : Math.round(value * scale) / scale) : UNREAD;
const resourceCells = read => RESOURCES.map(([, name, scale]) => inUnit(read(name), name, scale));

const runCells = (run, index) => [run.task, MODE_NAMES[run.mode] ?? run.mode, String(index + 1), run.status, seconds(run.elapsedMs),
  tests(run.visible), tests(run.hidden), number(run.turns), roleCell(run), tokens(run.input), tokens(run.output),
  ...resourceCells(name => run.resources?.[name])];

// Medians over the runs that have the value; the time only over finished runs, since a timeout or error has none.
function medianCells({ task, mode, runs }) {
  const of = read => median(runs.map(read));
  const done = runs.filter(run => run.status === 'done');
  return [task, MODE_NAMES[mode] ?? mode, '中位数', done.length + '/' + runs.length + ' 完成', seconds(median(done.map(run => run.elapsedMs))),
    number(of(run => run.visible.passed)) + ' / ' + number(of(run => run.visible.failed)),
    number(of(run => run.hidden.passed)) + ' / ' + number(of(run => run.hidden.failed)), number(of(run => run.turns)),
    number(of(run => run.roleRuns?.length ?? null)), tokens(of(run => run.input)), tokens(of(run => run.output)),
    ...resourceCells(name => of(run => run.resources?.[name]))];
}

const SUMMARY_HEAD = ['题号', '模式', '第几次', '状态', '用时（秒）', '可见测试 过/失败', '隐藏测试 过/失败', '总指挥轮数',
  '角色运行（次数：席位 模型 ×次）', '输入 token', '输出 token', ...RESOURCES.map(([head]) => head)];

const seatText = item => item.seat + ' ' + (item.model ?? '默认模型') + '（' + [item.effort ?? '默认强度', item.fast ? '快速' : null].filter(Boolean).join('，') + '）';

// Each distinct team the runs used, by mode, with the tasks that used it: the orchestrator and every seat with model and effort.
export function teamLines(runs) {
  const teams = new Map();
  for (const run of runs.filter(item => item.team?.lead)) {
    const roles = [...run.team.roles ?? []].sort((a, b) => String(a.seat).localeCompare(String(b.seat)));
    const text = '总指挥 ' + seatText(run.team.lead) + '；席位 ' + (roles.map(seatText).join('、') || '无');
    const key = run.mode + '\n' + text;
    if (!teams.has(key)) teams.set(key, { mode: run.mode, text, tasks: new Set() });
    teams.get(key).tasks.add(run.task);
  }
  return [...teams.values()].sort((a, b) => MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode))
    .map(team => '- ' + (MODE_NAMES[team.mode] ?? team.mode) + '模式（题 ' + [...team.tasks].sort().join('、') + '）：' + team.text);
}

// Whether solo and team were compared on the same orchestrator; nothing when only one of the two ran.
function leadLine(runs) {
  const leads = mode => [...new Set(runs.filter(run => run.mode === mode && run.team?.lead).map(run => seatText(run.team.lead)))].sort();
  const solo = leads('solo'), team = leads('team');
  if (!solo.length || !team.length) return [];
  if (solo.length === 1 && team.length === 1 && solo[0] === team[0]) return ['- 总指挥两边相同：' + solo[0]];
  return ['- 注意：总指挥两边不完全相同。单兵：' + solo.join('、') + '；团队：' + team.join('、')];
}

// The software the runs were measured on, and that it is not the same one when it is not.
function programLines(runs) {
  const times = new Map();
  for (const run of runs) times.set(programText(run.app), (times.get(programText(run.app)) ?? 0) + 1);
  const lines = [...times].map(([text, count]) => '- ' + text + '（' + count + ' 次运行）');
  return times.size > 1 ? ['- 注意：这些运行测的不是同一个软件，数字不能直接放在一起比', ...lines] : lines;
}

export function summaryMarkdown({ label, runs }) {
  const lines = byTaskAndMode(runs).flatMap(group => [...group.runs.map((run, index) => row(runCells(run, index))),
    ...group.runs.length > 1 ? [row(medianCells(group))] : []]);
  const errors = runs.filter(run => run.error).map(run => '- 题 ' + run.task + ' ' + (MODE_NAMES[run.mode] ?? run.mode) + '：' + run.error);
  return [
    '# 团队模式与单兵模式用时对比', '',
    '标签：' + (label ?? '无') + ' · 共 ' + runs.length + ' 次运行 · 每次运行的记录是 bench/run.cjs 写的 results.json', '',
    '## 测的软件', '', ...programLines(runs), '',
    '## 团队（来自结果里的 team）', '', ...leadLine(runs), ...teamLines(runs).length ? teamLines(runs) : ['- 结果里没有团队信息'], '',
    ...table(SUMMARY_HEAD, lines), '',
    ...errors.length ? ['## 出错原因', '', ...errors, ''] : [],
    '## 说明', '',
    '- 用时：从发出题目到总指挥空闲、没有角色在运行且之后 60 秒内没有新的一轮；超时和出错没有用时。中位数的用时只算完成的运行。',
    '- 可见测试是做题方项目里的 `npm test`；隐藏测试在结束后才复制进项目运行。',
    '- 输入 token 不含缓存读取；总指挥、它的子代理和每次角色运行合计，任一部分没有记录就写“' + UNREAD + '”，不估算。',
    '- 资源来自结果目录里的 resources.json，算 Agentrix 和它启动的所有进程，不含测试脚本；CPU 是做题期间的平均，1 表示占满一个核心。',
    '- 没有这份资源记录的运行（例如以前的）写“' + UNREAD + '”。', '',
  ].join('\n');
}

const change = (before, after) => known(before) && known(after) && before > 0 ? (after >= before ? '+' : '') + Math.round((after - before) / before * 100) + '%' : '—';
const allHidden = run => known(run.hidden.passed) && run.hidden.passed > 0 && run.hidden.failed === 0;

// Two groups side by side, task × mode: median times and their change, how many runs passed every hidden test, median role runs and output.
export function compareTable(a, b) {
  const index = group => new Map(byTaskAndMode(group.runs).map(item => [item.task + ' ' + item.mode, item]));
  const before = index(a), after = index(b);
  const keys = byTaskAndMode([...a.runs, ...b.runs]).map(item => item.task + ' ' + item.mode);
  const time = group => group ? median(group.runs.filter(run => run.status === 'done').map(run => run.elapsedMs)) : null;
  const passed = group => group ? group.runs.filter(allHidden).length + '/' + group.runs.length : '—';
  const roles = group => group ? number(median(group.runs.map(run => run.roleRuns?.length ?? null))) : '—';
  const output = group => group ? tokens(median(group.runs.map(run => run.output))) : '—';
  const head = ['题号', '模式', a.label + ' 用时中位数（秒）', b.label + ' 用时中位数（秒）', '变化', a.label + ' 隐藏测试全过', b.label + ' 隐藏测试全过',
    a.label + ' 角色运行中位数', b.label + ' 角色运行中位数', a.label + ' 输出 token 中位数', b.label + ' 输出 token 中位数'];
  const lines = keys.map(key => {
    const [x, y] = [before.get(key), after.get(key)], [task, mode] = key.split(' ');
    return row([task, MODE_NAMES[mode] ?? mode, seconds(time(x)), seconds(time(y)), change(time(x), time(y)), passed(x), passed(y),
      roles(x), roles(y), output(x), output(y)]);
  });
  const teams = group => [group.label + ' 的团队：', ...teamLines(group.runs).length ? teamLines(group.runs) : ['- 结果里没有团队信息']];
  const software = ['测的软件：', ...programLines([...a.runs, ...b.runs])];
  return ['对比：' + a.label + ' → ' + b.label, '', ...software, '', ...teams(a), '', ...teams(b), '', ...table(head, lines), ''].join('\n');
}
