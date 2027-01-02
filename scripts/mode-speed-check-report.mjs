// The summary and comparison of mode-speed-check.mjs, read only from the results.json that bench/run.cjs writes for each run,
// so runs measured before this script existed (.test-output/bench/<run>/) sit in the same tables as new ones.
// A group of runs is a batch folder (batch.json listing its runs), one run's results folder, or a folder of run folders.
import fs from 'node:fs';
import path from 'node:path';
import { programText } from '../bench/lib/program.cjs';
import { onePage } from '../bench/lib/page.cjs';
import { STAGES, stagesOf } from '../bench/lib/stages.cjs';
import { readGrade } from '../bench/lib/task.cjs';
import { makeRule } from '../bench/lib/verdict.cjs';

export const UNREAD = '未取到';
const UNKNOWN = '未知';
// team-same: a team whose builder seats ran on the orchestrator's model (bench/run.cjs --same-model), kept apart from team.
export const MODE_NAMES = { solo: '单兵', team: '团队', 'solo-codex': '单个 GPT 会话', 'team-probe': '团队（中途提问）',
  'two-lead': '研究员和工程经理', 'two-lead-probe': '研究员和工程经理（中途提问）', 'team-same': '团队（开发席位同总指挥模型）', 'team-wide': '团队（4 个开发席位）',
  'multi-claude': 'Claude 自带多代理', 'multi-codex': 'Codex 自带多代理', 'multi-agy': 'Antigravity 自带多代理' };
const SUBAGENT = 'orchestrator-subagent';
const TASKS_DIR = path.join(import.meta.dirname, '..', 'bench', 'tasks');
// The computer counts as busy when programs outside the run took this share of its whole processor on average while the task was
// worked on; on a quiet computer they take about 0.03.
const BUSY = 0.15;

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
  const others = resources.samples.filter(sample => work && sample.t > work.from && sample.t <= work.to).map(sample => {
    const all = sample.system?.cpu, own = total(Object.values(sample.groups).map(group => group.cpu));
    return known(all) && known(own) ? Math.max(0, all / 100 - own / 100 / resources.cores) : null;
  }).filter(known);
  return { cores: inWork.length ? inWork.reduce((all, value) => all + value, 0) / inWork.length / 100 : null, memMB: largest('memMB'), processes: largest('n'),
    seen: resources.seen.total, exitMs: resources.afterQuit.exitMs, left: resources.afterQuit.checks.at(-1)?.left.length ?? null,
    others: others.length ? others.reduce((all, value) => all + value, 0) / others.length : null };
}

// How many strict tests the run missed (bench/lib/strict.cjs): null for a task without them, unknown counts when not graded.
const strictRow = strict => strict === null ? null : { missed: strict?.missed?.length ?? null, total: strict?.tests?.length ?? null, names: strict?.missed ?? [] };

// The limit of a run saved before limitMs was: the task's limit of today, and never more than the run lasted.
function oldLimit({ task, sentAt, endedAt }) {
  let limit;
  try { limit = readGrade(path.join(TASKS_DIR, String(task), 'grade.json')).runTimeoutSec * 1000; } catch { return null; }
  return known(endedAt) && known(sentAt) ? Math.min(limit, endedAt - sentAt) : limit;
}

// How long the run took; one stopped at its limit took at least that, and one that failed has no time.
function timeRow(results) {
  if (results.status === 'timeout') return { timeMs: results.limitMs ?? oldLimit(results), atLeast: true };
  return { timeMs: results.status !== 'error' && known(results.elapsedMs) ? results.elapsedMs : null, atLeast: false };
}

// The run's stages, worked out from its records when it was saved without them.
function stageRow(results, dir, timeMs) {
  if (results.stages !== undefined || !known(results.sentAt) || !known(timeMs)) return results.stages ?? null;
  const file = dir && path.join(dir, 'lead-turns.json'), turns = file && isFile(file) ? readJson(file)?.turns : [];
  return stagesOf({ sentAt: results.sentAt, end: results.sentAt + timeMs, runs: results.usage?.runs, turns, agent: results.usage?.orchestrator?.agent });
}

// One run as the tables use it, from bench/run.cjs's results.json; a field the run never reached stays null.
export function runRow(results, dir = null) {
  const usage = results.usage, runs = usage?.runs ?? [];
  const parts = usage ? [usage.orchestrator ?? {}, ...usage.researcher ? [usage.researcher] : [], ...runs] : [];
  const tests = value => ({ passed: known(value?.passed) ? value.passed : null, failed: known(value?.failed) ? value.failed : null });
  const time = timeRow(results), { points, startedAt, endedAt } = results;
  return { task: String(results.task), mode: results.mode, status: results.status ?? 'error', error: results.error ?? null, dir, app: results.app ?? null, side: results.side ?? null,
    startedAt: known(startedAt) ? startedAt : null, elapsedMs: known(results.elapsedMs) ? results.elapsedMs : null, ...time, stages: stageRow(results, dir, time.timeMs),
    wallMs: known(startedAt) && known(endedAt) ? endedAt - startedAt : null, round: results.round ?? null, voided: results.voided ?? null, leak: results.leak ?? null,
    points: points && !points.error ? points : null, pointsError: points?.error ?? null, families: usage?.families ?? null, windows: results.contextWindows ?? null,
    visible: tests(results.npmTest), hidden: tests(results.grade), strict: strictRow(results.strict),
    turns: known(usage?.orchestrator?.turns) ? usage.orchestrator.turns : null,
    roleRuns: usage ? runs.filter(run => run.seat !== SUBAGENT).map(run => ({ seat: run.seat, model: run.model ?? null })) : null,
    subagents: runs.filter(run => run.seat === SUBAGENT).map(run => ({ seat: run.seat, model: run.model ?? null })),
    input: total(parts.map(part => part.inputTokens)), output: total(parts.map(part => part.outputTokens)), team: results.team ?? null,
    twoLead: results.twoLead ?? null, researcher: usage?.researcher ?? null, probes: results.probes ?? null,
    resources: resourceRow(readResources(dir)) };
}

const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// null for a run measured before resources were recorded, or one whose recording failed.
const readResources = dir => { const file = dir && path.join(dir, 'resources.json'); return file && isFile(file) ? readJson(file) : null; };

// A run listed in a batch: its results.json, or an error row when bench/run.cjs gave no results.
function entryRow(entry, base) {
  const dir = entry.dir ? path.resolve(base, entry.dir) : null, file = dir && path.join(dir, 'results.json');
  if (file && isFile(file)) return runRow({ app: entry.app, side: entry.side, round: entry.round, ...readJson(file) }, dir);
  return runRow({ app: entry.app, side: entry.side, round: entry.round, task: entry.task, mode: entry.mode, status: 'error', error: entry.error ?? '结果目录里没有 results.json' }, dir);
}

// The runs of a target folder. A folder of run folders gives every finished run in it except dry runs, which send no prompt.
export function readGroup(target, { root, label = null } = {}) {
  const batchFile = path.join(target, 'batch.json');
  if (isFile(batchFile)) {
    const batch = readJson(batchFile);
    return { label: label ?? batch.label ?? path.basename(target), sides: batch.sides ?? null, rule: batch.rule ?? null, taskHashes: batch.taskHashes ?? null,
      runs: batch.runs.map(entry => entryRow(entry, root ?? target)) };
  }
  if (isFile(path.join(target, 'results.json'))) return { label: label ?? path.basename(target), runs: [runRow(readJson(path.join(target, 'results.json')), target)] };
  const runs = fs.readdirSync(target, { withFileTypes: true }).filter(item => item.isDirectory())
    .map(item => path.join(target, item.name)).filter(dir => isFile(path.join(dir, 'results.json')))
    .map(dir => ({ dir, results: readJson(path.join(dir, 'results.json')) })).filter(item => !item.results.dryRun)
    .map(item => runRow(item.results, item.dir));
  return { label: label ?? path.basename(target), runs };
}

// The two builds of a comparison (batch.json's sides); a batch of one build has none.
export const sidesText = sides => sides ? Object.entries(sides).map(([side, program]) => side + ' ' + programText(program)).join('；') : '没有分 A、B 两个软件';

// Several targets as one group, for a summary of old and new runs together. Runs stay on sides A and B only when every target
// compared the same two builds; otherwise A would hold different ones.
export function readGroups(targets, options = {}) {
  const groups = targets.map(target => readGroup(target, options));
  const sides = new Set(groups.map(group => sidesText(group.sides))).size === 1 ? groups[0].sides ?? null : null, runs = groups.flatMap(group => group.runs);
  return { label: options.label ?? groups.map(group => group.label).join(' + '), sides, runs: sides ? runs : runs.map(run => ({ ...run, side: null })) };
}

const MODE_ORDER = ['solo', 'team', 'solo-codex', 'team-probe', 'two-lead', 'two-lead-probe', 'team-same', 'team-wide', 'multi-claude', 'multi-codex', 'multi-agy'];

const started = run => run.startedAt ?? Infinity;
const inOrder = runs => [...runs].sort((a, b) => started(a) - started(b));

// The runs of each task, mode and side, tasks in id order, solo, team then team-same, each mode's runs numbered in the order they started.
export function byTaskAndMode(runs) {
  const keyed = new Map();
  for (const run of runs) {
    const key = [run.task, run.mode, run.side ?? ''].join(' ');
    if (!keyed.has(key)) keyed.set(key, { task: run.task, mode: run.mode, side: run.side ?? null, runs: [] });
    keyed.get(key).runs.push(run);
  }
  return [...keyed.values()].map(group => ({ ...group, runs: inOrder(group.runs) }))
    .sort((a, b) => a.task.localeCompare(b.task, 'en', { numeric: true }) || MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode)
      || (a.side ?? '').localeCompare(b.side ?? ''));
}

const modeName = ({ mode, side }) => (MODE_NAMES[mode] ?? mode) + (side ? '（软件 ' + side + '）' : '');
const seconds = ms => known(ms) ? String(Math.round(ms / 1000)) : '—';
// A time as the tables show it: ≥ when it is a run's limit, or a median that would be higher had those runs gone on.
const secondsOf = ({ timeMs, atLeast }) => (atLeast && known(timeMs) ? '≥' : '') + seconds(timeMs);
const counted = runs => runs.filter(run => !run.voided);
function medianTime(runs) {
  const timed = counted(runs).filter(run => known(run.timeMs)), timeMs = median(timed.map(run => run.timeMs));
  return { timeMs, atLeast: median(timed.map(run => run.timeMs + (run.atLeast ? 1 : 0))) !== timeMs };
}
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

const strictCell = strict => strict ? known(strict.missed) ? number(strict.missed) + ' / ' + number(strict.total) : UNREAD : '这题没有';
const isBusy = run => run.resources?.others >= BUSY;
const busyCell = run => known(run.resources?.others) ? (isBusy(run) ? '忙' : '不忙') + '（其他程序占 ' + Math.round(run.resources.others * 100) + '%）' : UNREAD;

const runCells = (run, index) => [run.task, modeName(run), String(index + 1), run.status + (run.voided ? '（作废）' : ''), secondsOf(run),
  tests(run.visible), tests(run.hidden), number(run.turns), roleCell(run), tokens(run.input), tokens(run.output),
  ...resourceCells(name => run.resources?.[name]), strictCell(run.strict), busyCell(run)];

// Medians over the runs that have the value, without the void ones; a run stopped at its limit counts with the limit's time, an error has none.
function medianCells({ task, mode, side, runs: all }) {
  const runs = counted(all);
  const of = read => median(runs.map(read));
  const done = runs.filter(run => run.status === 'done');
  const strict = runs.some(run => run.strict) ? { missed: of(run => run.strict?.missed), total: of(run => run.strict?.total) } : null;
  return [task, modeName({ mode, side }), '中位数', done.length + '/' + all.length + ' 完成', secondsOf(medianTime(runs)),
    number(of(run => run.visible.passed)) + ' / ' + number(of(run => run.visible.failed)),
    number(of(run => run.hidden.passed)) + ' / ' + number(of(run => run.hidden.failed)), number(of(run => run.turns)),
    number(of(run => run.roleRuns?.length ?? null)), tokens(of(run => run.input)), tokens(of(run => run.output)),
    ...resourceCells(name => of(run => run.resources?.[name])), strictCell(strict), runs.filter(isBusy).length + '/' + runs.length + ' 忙'];
}

const SUMMARY_HEAD = ['题号', '模式', '第几次', '状态', '用时（秒）', '可见测试 过/失败', '隐藏测试 过/失败', '总指挥轮数',
  '角色运行（次数：席位 模型 ×次）', '输入 token', '输出 token', ...RESOURCES.map(([head]) => head), '更严验收 漏/总', '电脑忙不忙'];

const LEADS_HEAD = ['题号', '模式', '第几次', '交出任务（秒）', '信件 研究员写的 / 工程经理写的', '轮数 研究员 / 工程经理', '研究员 输入 / 输出 token',
  '问一 第一个字 / 最后一个字（秒）', '问二', '问三', '答对', '工作没被打断'];
const LEADS_NOTES = ['- “总指挥轮数”在两个岗位时是工程经理的；输入和输出 token 的合计含研究员。交出任务：从主人发出题目到研究员写下第一封任务信。',
  '- 问一到问三：工作进行中问主人那边的对话（两个岗位时是研究员，团队时是总指挥）三个固定的小问题，从发出到回答的第一个字和最后一个字。“没问”是活先做完了。',
  '- 工作没被打断：提问时正在进行的那一轮正常结束，没有在里面回答问题，工程经理也没有因此收到信。中位数把一组里的回答合在一起算。'];
const askedOf = run => (run.probes ?? []).filter(probe => probe.asked);
const waitCell = (first, last) => number(known(first) ? first / 1000 : null) + ' / ' + number(known(last) ? last / 1000 : null);
const probeCell = probe => !probe?.asked ? '没问' : known(probe.firstWordMs) ? waitCell(probe.firstWordMs, probe.lastWordMs) : probe.refused ? '没收下' : '没回答';
const share = (run, field) => run.probes ? askedOf(run).filter(probe => probe[field] === true).length + '/' + askedOf(run).length : '—';
const pair = (run, a, b) => run.twoLead ? number(a) + ' / ' + number(b) : '—';

function leadsCells(run, index) {
  const { twoLead, researcher } = run;
  return [run.task, modeName(run), String(index + 1), seconds(twoLead?.handOverMs), pair(run, twoLead?.letters?.toManager, twoLead?.letters?.toResearcher),
    pair(run, twoLead?.turns?.researcher, twoLead?.turns?.manager), twoLead ? tokens(researcher?.inputTokens) + ' / ' + tokens(researcher?.outputTokens) : '—',
    ...[0, 1, 2].map(at => run.probes ? probeCell(run.probes[at]) : '—'), share(run, 'correct'), share(run, 'untouched')];
}
function leadsMedian({ task, mode, side, runs }) {
  const of = read => median(runs.map(read)), waits = runs.flatMap(askedOf);
  const cell = (a, b, text = number) => runs.some(run => run.twoLead) ? text(of(a)) + ' / ' + text(of(b)) : '—';
  return [task, modeName({ mode, side }), '中位数', seconds(of(run => run.twoLead?.handOverMs)),
    cell(run => run.twoLead?.letters?.toManager, run => run.twoLead?.letters?.toResearcher), cell(run => run.twoLead?.turns?.researcher, run => run.twoLead?.turns?.manager),
    cell(run => run.researcher?.inputTokens, run => run.researcher?.outputTokens, tokens),
    waits.length ? '三问合计 ' + waitCell(median(waits.map(probe => probe.firstWordMs)), median(waits.map(probe => probe.lastWordMs))) : '—', '', '',
    ...['correct', 'untouched'].map(field => waits.length ? waits.filter(probe => probe[field] === true).length + '/' + waits.length : '—')];
}
// Two positions and the owner's wait, only where a run has either.
function leadsSection(runs) {
  const groups = byTaskAndMode(runs.filter(run => run.twoLead || run.probes));
  if (!groups.length) return [];
  const lines = groups.flatMap(group => [...group.runs.map((run, index) => row(leadsCells(run, index))), ...group.runs.length > 1 ? [row(leadsMedian(group))] : []]);
  return ['## 两个岗位和主人的等待', '', ...table(LEADS_HEAD, lines), '', ...LEADS_NOTES, ''];
}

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

const spanText = spans => spans.map(span => span.map(ms => Math.round(ms / 1000)).join('–')).join('、');
// When each stage of each run was worked in, in seconds since the task was sent, with who and how many new input tokens.
function stagesSection(runs) {
  const groups = byTaskAndMode(runs.filter(run => run.stages));
  if (!groups.length) return [];
  const cellOf = part => part ? spanText(part.spans) + '；' + part.members.length + ' 人；' + tokens(part.tokens.inputTokens) : '—';
  const lines = groups.flatMap(group => group.runs.map((run, index) => row([run.task, modeName(run), String(index + 1),
    ...Object.keys(STAGES).map(name => cellOf(run.stages.find(part => part.name === name))), secondsOf(run)])));
  return ['## 各阶段', '', ...table(['题号', '模式', '第几次', ...Object.values(STAGES), '全程（秒）'], lines), '',
    '- 每格：从第几秒到第几秒（有几段列几段）；几个成员；新输入 token。检查开始以后再派的制作算修复；阶段会重叠；没有派角色的运行只有“制作”一段。', ''];
}

// What each task tests, from the overview table of bench/tasks/README.md.
function taskKinds() {
  let text;
  try { text = fs.readFileSync(path.join(TASKS_DIR, 'README.md'), 'utf8'); } catch { return {}; }
  // A task of several parts is named again in a later table; the overview comes first.
  return Object.fromEntries([...text.matchAll(/^\| `([\w.-]+)` \| ([^|]+) \|/gm)].map(([, id, kind]) => [id, kind.trim()]).reverse());
}

// The rule put on a batch made without one, marked `after`, so its page never reads as a settled verdict.
function afterRule({ runs, sides = null }) {
  const tasks = [...new Set(runs.map(run => run.task))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })), modes = new Set(runs.map(run => run.mode));
  const made = fields => ({ ...makeRule({ tasks, runs: null, writtenAt: null, ...fields }), after: true });
  if (sides) return modes.size === 1 ? made({ kind: 'builds', by: 'side', base: 'B', candidate: 'A', mode: [...modes][0] }) : null;
  return modes.has('solo') && modes.has('team') ? made({ kind: 'modes', by: 'mode', base: 'solo', candidate: 'team', beside: ['solo-codex'].filter(mode => modes.has(mode)) }) : null;
}

// The one-page report of a batch (bench/lib/page.cjs); null when it has no two sides to compare.
export const reportPage = (group, against = null) => onePage({ ...group, rule: group.rule ?? afterRule(group), against, names: MODE_NAMES, kinds: taskKinds() });

export function summaryMarkdown({ label, runs, sides = null }) {
  const lines = byTaskAndMode(runs).flatMap(group => [...group.runs.map((run, index) => row(runCells(run, index))),
    ...group.runs.length > 1 ? [row(medianCells(group))] : []]);
  const list = field => runs.filter(run => run[field]).map(run => '- 题 ' + run.task + ' ' + modeName(run) + '：' + run[field]);
  const errors = list('error'), voided = list('voided');
  const [a, b] = ['A', 'B'].map(side => ({ label: side, runs: runs.filter(run => run.side === side) }));
  return [
    '# 团队模式与单兵模式用时对比', '',
    '标签：' + (label ?? '无') + ' · 共 ' + runs.length + ' 次运行 · 每次运行的记录是 bench/run.cjs 写的 results.json', '',
    '## 测的软件', '', ...sides ? [a, b].map(({ label: side, runs: own }) => '- ' + side + '：' + programText(sides[side]) + '（' + own.length + ' 次运行）')
      : programLines(runs), '',
    ...sides ? ['## 两个软件的对比', '', ...rangeTable(a, b), '', ...RANGE_NOTES, ''] : [],
    '## 团队（来自结果里的 team）', '', ...leadLine(runs), ...sides ? [a, b].flatMap(teamsOf) : teamsText(runs), '',
    ...table(SUMMARY_HEAD, lines), '',
    ...stagesSection(runs),
    ...leadsSection(runs),
    ...errors.length ? ['## 出错原因', '', ...errors, ''] : [],
    ...voided.length ? ['## 作废的运行', '', ...voided, ''] : [],
    '## 说明', '',
    '- 用时：从发出题目到总指挥空闲、没有角色在运行且之后 60 秒内没有新的一轮。到时限被停下的按时限算，写“≥”；出错的没有用时；作废的不进中位数。',
    '- 可见测试是做题方项目里的 `npm test`；隐藏测试在结束后才复制进项目运行。',
    '- 输入 token 不含缓存读取；总指挥、它的子代理和每次角色运行合计，任一部分没有记录就写“' + UNREAD + '”，不估算。',
    '- 资源来自结果目录里的 resources.json，算 Agentrix 和它启动的所有进程，不含测试脚本；CPU 是做题期间的平均，1 表示占满一个核心。',
    '- 没有这份资源记录的运行（例如以前的）写“' + UNREAD + '”。',
    '- 更严验收：题目有 strict/ 时每个成品评 3 次，同一条至少 2 次不过才算漏；没有评成或以前没评的写“' + UNREAD + '”。',
    '- 电脑忙：做题期间其他程序平均占了整台电脑处理器的 ' + BUSY * 100 + '% 以上，这次的用时可能偏长。', '',
  ].join('\n');
}

const change = (before, after) => known(before) && known(after) && before > 0 ? (after >= before ? '+' : '') + Math.round((after - before) / before * 100) + '%' : '—';
const allHidden = run => known(run.hidden.passed) && run.hidden.passed > 0 && run.hidden.failed === 0;

// What the two sides are compared on, and which runs count: time and tokens need a finished run, misses a graded one. `most` is the
// number of hidden tests seen in the task's runs: a project that does not load reports one failure, but misses them all.
const METRICS = [
  { name: '用时（秒）', of: run => run.timeMs, text: seconds, counts: ['done', 'timeout'], time: true },
  { name: '新输入 token', of: run => run.input, text: tokens, counts: ['done'] },
  { name: '输出 token', of: run => run.output, text: tokens, counts: ['done'] },
  { name: '隐藏测试漏几条', of: ({ hidden }, most) => hidden.passed === 0 && known(hidden.failed) ? most : hidden.failed, text: number, counts: ['done', 'timeout'] },
  { name: '更严验收漏几条', of: run => run.strict?.missed ?? null, text: number, counts: ['done', 'timeout'], strict: true },
];
const RANGE_NOTES = ['- 每格按运行先后列出每一次；新输入 token 不含缓存读取。token 只算完成的运行；用时和漏的条数也算超时的，超时的用时按时限算、写“≥”；出错和作废的都不算；读不到的写“' + UNREAD + '”。',
  '- 两边从最低到最高的范围有重叠，就写“没有可测出的差别”；某一边不到 2 次能用的数字，写“次数不够，看不出”。',
  '- 两边其实一样时，范围也可能碰巧不重叠：每边 2 次约有三分之一的机会，3 次约 10%，4 次约 3%。次数少时不要只凭一行下结论。'];

function rangeOf(runs, metric, most) {
  const values = counted(runs).filter(run => metric.counts.includes(run.status)).map(run => metric.of(run, most)).filter(known);
  const each = runs.map(run => {
    const value = metric.of(run, most), marks = [run.voided ? '作废，不算' : null,
      metric.counts.includes(run.status) ? null : run.status + '，不算', metric.time && isBusy(run) ? '电脑忙' : null].filter(Boolean);
    return (known(value) ? (metric.time && run.atLeast ? '≥' : '') + metric.text(value) : UNREAD) + (marks.length ? '（' + marks.join('，') + '）' : '');
  });
  return { each: each.join('、') || '—', count: values.length, median: median(values), low: Math.min(...values), high: Math.max(...values) };
}

function rangeVerdict(a, b, { text }, name) {
  if (Math.min(a.count, b.count) < 2) return '次数不够，看不出';
  if (a.low <= b.high && b.low <= a.high) return '没有可测出的差别';
  const share = change(a.median, b.median);
  return name + (b.median > a.median ? ' 更高' : ' 更低') + '（' + text(a.median) + ' → ' + text(b.median) + (share === '—' ? '' : '，' + share) + '）';
}

// Two sides, task × mode × what is compared: each run's number, the median with the lowest and highest, and whether they differ.
function rangeTable(a, b) {
  const lines = byTaskAndMode([...a.runs, ...b.runs].map(run => ({ ...run, side: null }))).flatMap(({ task, mode, runs }) => {
    const most = Math.max(...runs.map(({ hidden }) => hidden.passed + hidden.failed));
    const [mine, other] = [a, b].map(side => inOrder(side.runs.filter(run => run.task === task && run.mode === mode)));
    return METRICS.filter(metric => !metric.strict || runs.some(run => run.strict)).map(metric => {
      const ranges = [mine, other].map(list => rangeOf(list, metric, most));
      const cells = ranges.flatMap(({ each, count, median: middle, low, high }) => [each, count ? metric.text(middle) + '（' + metric.text(low) + '–' + metric.text(high) + '）' : '—']);
      return row([task, modeName({ mode }), metric.name, ...cells, rangeVerdict(...ranges, metric, b.label)]);
    });
  });
  return table(['题号', '模式', '比什么', ...[a, b].flatMap(({ label }) => [label + ' 每次', label + ' 中位数（最低–最高）']), '结论'], lines);
}

const teamsText = runs => teamLines(runs).length ? teamLines(runs) : ['- 结果里没有团队信息'];
const teamsOf = group => [group.label + ' 的团队：', ...teamsText(group.runs)];

// Two groups side by side, task × mode: median times and their change, how many runs passed every hidden test, median role runs and output.
export function compareTable(a, b) {
  const mixed = [a, b].find(group => group.sides);
  if (mixed) throw new Error(mixed.label + ' 里已经有 A、B 两个软件，对比写在它自己的 summary.md 里');
  const index = group => new Map(byTaskAndMode(group.runs).map(item => [item.task + ' ' + item.mode, item]));
  const before = index(a), after = index(b);
  const keys = byTaskAndMode([...a.runs, ...b.runs]).map(item => item.task + ' ' + item.mode);
  const time = group => group ? medianTime(group.runs) : { timeMs: null };
  const passed = group => group ? group.runs.filter(allHidden).length + '/' + group.runs.length : '—';
  const roles = group => group ? number(median(group.runs.map(run => run.roleRuns?.length ?? null))) : '—';
  const output = group => group ? tokens(median(group.runs.map(run => run.output))) : '—';
  const head = ['题号', '模式', a.label + ' 用时中位数（秒）', b.label + ' 用时中位数（秒）', '变化', a.label + ' 隐藏测试全过', b.label + ' 隐藏测试全过',
    a.label + ' 角色运行中位数', b.label + ' 角色运行中位数', a.label + ' 输出 token 中位数', b.label + ' 输出 token 中位数'];
  const lines = keys.map(key => {
    const [x, y] = [before.get(key), after.get(key)], [task, mode] = key.split(' ');
    return row([task, MODE_NAMES[mode] ?? mode, secondsOf(time(x)), secondsOf(time(y)), change(time(x).timeMs, time(y).timeMs), passed(x), passed(y),
      roles(x), roles(y), output(x), output(y)]);
  });
  const software = ['测的软件：', ...programLines([...a.runs, ...b.runs])];
  return ['对比：' + a.label + ' → ' + b.label, '', ...software, '', ...teamsOf(a), '', ...teamsOf(b), '', ...table(head, lines), '',
    ...rangeTable(a, b), '', ...RANGE_NOTES, ''].join('\n');
}
