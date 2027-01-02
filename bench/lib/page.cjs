// The one-page report of a batch: the verdict in words, one row per task, where the single agent was better, what the team got
// wrong, the last official version, where the time went, and what the numbers rest on. Only the verdict line judges; a row's
// "who was ahead" is what was seen in those few runs.
const { STAGES } = require('./stages.cjs');
const { programText } = require('./program.cjs');
const { withScores, counts, judge, decideIteration } = require('./verdict.cjs');

const known = Number.isFinite;
const USAGE = [['inputTokens', '新输入'], ['cachedTokens', '缓存输入'], ['outputTokens', '输出']];
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const one = value => known(value) ? String(Math.round(value * 10) / 10) : '—';
const percent = value => Math.round(value * 1000) / 10 + '%';
const row = cells => '| ' + cells.join(' | ') + ' |';
const table = (head, lines) => [row(head), row(head.map(() => '---')), ...lines.map(row)];

// Mean with lowest and highest; a time that holds a run stopped at its limit is at least that.
function cell(rows, read, scale = 1) {
  const values = rows.map(read).filter(known).map(value => value / scale);
  if (!values.length) return '—';
  const low = one(Math.min(...values)), high = one(Math.max(...values));
  return one(mean(values)) + (low === high ? '' : '（' + low + '–' + high + '）');
}
const score = rows => cell(rows, item => item.score);
const minutes = rows => (rows.some(item => item.atLeast) ? '≥' : '') + cell(rows, item => item.timeMs, 60000);

// The tokens of a family, or of all, in these runs; unreported parts make it a lower bound.
function usageOf(rows, key, family = null) {
  const parts = rows.flatMap(item => Object.entries(item.families ?? {}).filter(([name]) => !family || name === family).map(([, value]) => value));
  const values = parts.map(part => part[key]).filter(known);
  return { sum: values.length ? values.reduce((sum, value) => sum + value, 0) : null, partial: parts.some(part => part.unreportedRuns > 0) };
}
const perRun = (rows, key, family) => { const { sum } = usageOf(rows, key, family); return sum === null || !rows.length ? null : sum / rows.length; };
const times = (a, b) => known(a) && b > 0 ? one(a / b) + ' 倍' : '—';

// A change in time as words; a side stopped at its limit was slower still.
function speed(time, verdict) {
  if (verdict === 'chance') return '用时看不出差别';
  const { base, candidate } = time.atLimit, faster = time.ratio < 1;
  const bound = base && candidate ? '约' : base ? faster ? '至少' : '最多' : candidate ? faster ? '最多' : '至少' : '';
  return bound + (faster ? '快 ' + percent(1 - time.ratio) : '慢 ' + percent(time.ratio - 1));
}
const correct = ({ diff, verdict }) => verdict === 'better' ? '答得更对（多 ' + one(diff) + ' 分）'
  : verdict === 'worse' ? '答对得更少（少 ' + one(-diff) + ' 分）' : '答对多少看不出差别';

const gapText = (gaps, name) => '还缺：' + gaps.map(gap => '题 ' + gap.task + ' ' + name(gap.side) + ' '
  + (known(gap.want) ? gap.have + '/' + gap.want : '一次也没有')).join('、');

// The first line. 'Improved' is said of a build only when it is proven better.
function verdictLine(rule, result, name) {
  const who = name(rule.candidate);
  if (!result.complete) return who + '：还没有结论。' + gapText(result.gaps, name) + '。';
  const less = '更快但答对更少（少 ' + one(-result.points.diff) + ' 分' + (result.points.verdict === 'chance' ? '，可能是碰巧' : '') + '），';
  const builds = { better: '有改进', worse: '变差，要退回', chance: '没有证实的变化', 'faster-less-correct': less + '不算改进', 'more-correct-slower': '更对但更慢，不算改进' };
  const words = (rule.kind === 'builds' ? builds : { 'faster-less-correct': less + '不算赢', 'more-correct-slower': '更对但更慢' })[result.overall];
  const parts = [...result.overall === 'faster-less-correct' ? [] : [correct(result.points)], ...result.time.verdict ? [speed(result.time, result.time.verdict)] : []].join('；');
  return who + '：' + (words ? words + '。' : '') + parts + '。';
}

function iterationLine(rule, rows, name) {
  const { decision, batches, ratio, points, gaps } = decideIteration(rule, rows), { again, rollBack, pointsLost } = rule.iteration;
  const numbers = known(ratio) ? '用时是 ' + name(rule.base) + ' 的 ' + percent(ratio) + '，分数' + (points < 0 ? '少 ' : '多 ') + one(Math.abs(points)) + ' 分' : '';
  const limits = `限度：慢 ${percent(rollBack - 1)}，或少 ${pointsLost} 分`;
  return { incomplete: '还没有结论。' + gapText(gaps, name) + '。', keep: '留下：没有证实的变化。' + numbers + '（' + batches + ' 批）。',
    again: `要再跑一批才能定：${numbers}（第一批慢了 ${percent(again - 1)} 以上，或少了 ${pointsLost} 分以上）。`,
    'roll-back': '退回这次改动：' + numbers + '（两批合计，' + limits + '）。做法：`git revert` 这次改动，并在 dev-docs/log.json 记一条；'
      + '以后只能凭新跑的结果再回来一次。' }[decision];
}

const logTime = rows => mean(rows.map(item => Math.log(Math.max(1, item.timeMs))));
// Who was ahead on one task in these runs: more points first, then less time.
function ahead({ base, candidate }, timed, name, rule) {
  if (!base.length || !candidate.length) return '—';
  const gap = mean(candidate.map(item => item.score)) - mean(base.map(item => item.score));
  const faster = timed ? logTime(candidate) - logTime(base) : 0;
  const quick = faster < 0 ? rule.candidate : rule.base;
  if (Math.abs(gap) < 1e-9) return faster ? name(quick) + ' 更快' : '一样';
  const right = gap > 0 ? rule.candidate : rule.base;
  return name(right) + ' 分高' + (faster ? quick === right ? '也更快' : '，' + name(quick) + ' 更快' : '');
}

// The tests a side lost, by task: name, and in how many of its runs. Strict tests are marked.
function lostTests(rows) {
  const lost = new Map();
  for (const { points, strict } of rows) {
    const broken = (points?.lostGuards ?? []).map(test => '原本就对、被改坏：' + test), stricter = (strict?.names ?? []).map(test => '更严验收：' + test);
    for (const test of [...points?.missed ?? [], ...broken, ...stricter]) lost.set(test, (lost.get(test) ?? 0) + 1);
  }
  return lost;
}

const LISTED = 8;
function wrongLines(cells) {
  return cells.flatMap(({ task, candidate }) => {
    const lost = [...lostTests(candidate)].sort((a, b) => b[1] - a[1]), old = candidate.filter(item => item.oldScore && item.score < 100).length;
    const shown = lost.slice(0, LISTED).map(([test, times]) => '  - ' + test + '（' + candidate.length + ' 次里 ' + times + ' 次）');
    const more = [...lost.length > LISTED ? ['  - 另有 ' + (lost.length - LISTED) + ' 条'] : [], ...old ? ['  - 旧记录只有条数：' + old + ' 次没有全过'] : []];
    return shown.length || more.length ? ['- 题 ' + task + '：', ...shown, ...more] : [];
  });
}

// Points one side lost in every run and the other in none, the strongest form a few runs allow. Needs 3 runs a side.
function alwaysLost(cells, loser, keeper) {
  return cells.flatMap(cell => {
    if (cell[loser].length < 3 || cell[keeper].length < 3 || [...cell[loser], ...cell[keeper]].some(item => item.oldScore)) return [];
    const kept = lostTests(cell[keeper]);
    return [...lostTests(cell[loser])].filter(([test, times]) => times === cell[loser].length && !kept.has(test)).map(([test]) => '题 ' + cell.task + ' ' + test);
  });
}

function usageTable(sides, name) {
  const families = [...new Set(sides.flatMap(({ rows }) => rows.flatMap(item => Object.keys(item.families ?? {}))))].sort();
  const million = value => known(value) ? String(Math.round(value / 10000) / 100) : '—';
  return table(['平均每次用量（百万 token）', ...families.flatMap(family => USAGE.map(([, label]) => family + ' ' + label))],
    sides.map(({ side, rows }) => [name(side) + (families.some(family => usageOf(rows, 'inputTokens', family).partial) ? '（有没报的，至少）' : ''),
      ...families.flatMap(family => USAGE.map(([key]) => million(perRun(rows, key, family))))]));
}

// Where the candidate's time went: each stage's worked time, as a mean over its runs. Stages overlap, so they add up to more than the run.
function stageBars(rows) {
  const measured = rows.filter(item => item.stages);
  if (!measured.length) return ['没有阶段记录。'];
  const whole = mean(measured.map(item => item.timeMs)), stage = (item, name) => item.stages.find(part => part.name === name);
  return table(['阶段', '平均分钟', '占全程', '', '新输入 token'], Object.entries(STAGES).map(([name, label]) => {
    const busy = mean(measured.map(item => stage(item, name)?.busyMs ?? 0)), fresh = mean(measured.map(item => stage(item, name)?.tokens.inputTokens).filter(known));
    return [label, one(busy / 60000), percent(busy / whole), '█'.repeat(Math.round(busy / whole * 20)), known(fresh) ? Math.round(fresh) : '—'];
  }));
}

function againstLines(against) {
  if (!against) return ['这份报告没有带和上一个正式版的对比（`--against <两版对比的批次目录>`）。'];
  const { rule, runs, sides } = against, name = side => 'Agentrix ' + sides[side].version + '（' + side + '）';
  if (!rule) return ['给的批次没有事先写下规则，不下结论。'];
  return [rule.kind === 'iteration' ? iterationLine(rule, runs, name) : verdictLine(rule, judge(rule, runs), name)];
}

function besideLines(rule, rows, cells, name) {
  return rule.beside.flatMap(side => {
    const own = rows.filter(item => item[rule.by] === side && counts(item)), same = cells.filter(cell => cell.candidate.length && own.some(item => item.task === cell.task));
    if (!same.length) return [];
    const mine = cell => own.filter(item => item.task === cell.task), points = mean(same.map(cell => mean(mine(cell).map(item => item.score))));
    const team = mean(same.map(cell => mean(cell.candidate.map(item => item.score))));
    const timed = same.filter(cell => rule.timeTasks.includes(cell.task));
    const ratio = timed.length ? Math.exp(mean(timed.map(cell => logTime(mine(cell)) - logTime(cell.candidate)))) : null;
    return [`${name(side)}：平均 ${one(points)} 分（同样的题${name(rule.candidate)} ${one(team)} 分）`
      + (known(ratio) ? '，用时是' + name(rule.candidate) + '的 ' + percent(ratio) : '') + '。'
      + '这只是看到的数，不是结论；它若不比团队差，团队的领先可能来自模型，而不是协作。', ''];
  });
}

// The rule and how often chance did as well this time.
function ruleText(rule, { chance }) {
  if (rule.kind === 'iteration') return ['规则写于 ' + rule.writtenAt];
  const text = `规则${rule.after ? '是事后套用的' : '写于 ' + rule.writtenAt}：${rule.shuffles} 次打乱，种子 ${rule.seed}，`
    + `至少差 ${rule.points} 分或用时比 ${rule.time}，碰巧不超过 ${percent(rule.chance)}；误报最多约 5%`;
  if (!chance) return [text];
  const least = [[chance.morePoints, chance.fewerPoints], [chance.faster, chance.slower]].map(pair => percent(Math.min(...pair)));
  return [text, '这次碰巧的比例：分数 ' + least[0] + '，用时 ' + least[1]];
}

// Whether batch.json held a hash of every task's files before its first run (scripts/mode-speed-check.mjs refuses changed ones).
const fixedText = ({ tasks }, hashes) => tasks.every(task => hashes?.[task]) ? '各题的文件在第一次运行之前已经定下，之后有改动就不能再跑进这一批（哈希在 batch.json）'
  : '没有记下各题的文件在第一次运行之前的样子';

// What the numbers rest on, in one line.
function basisLine(rule, rows, result, taskHashes) {
  const list = (read, empty = '没有记录') => [...new Set(rows.flatMap(read).filter(Boolean))].sort().join('、') || empty;
  const dates = rows.map(item => item.startedAt).filter(known).map(at => new Date(at).toISOString().slice(0, 10)).sort();
  const voided = rows.filter(item => item.voided).map(item => '题 ' + item.task + ' ' + item.voided), errors = rows.filter(item => item.status === 'error').length;
  const unread = rows.filter(item => !item.voided && (!item.leak || item.leak.error || item.leak.unread?.length)).length;
  return ['日期 ' + (dates.length ? [...new Set([dates[0], dates.at(-1)])].join(' 到 ') : '没有记录'), '软件 ' + list(item => [programText(item.app)]),
    '总指挥 ' + list(item => item.team?.lead ? [item.team.lead.model + ' ' + (item.team.lead.effort ?? '默认强度')] : []),
    '角色模型 ' + list(item => (item.roleRuns ?? []).map(run => run.model), '没有'),
    '上下文窗口 ' + list(item => (item.windows ?? []).map(({ model, window }) => model + ' ' + window)),
    `共 ${rows.length} 次，出错 ${errors} 次，作废 ${voided.length} 次${voided.length ? '（' + voided.join('；') + '）' : ''}，没有查过或没查全越界的 ${unread} 次`,
    ...ruleText(rule, result), fixedText(rule, taskHashes), '每次运行的原始记录见同目录的 summary.md 和 batch.json'].join(' · ');
}

// One row per task, and the total, whose last cell alone is a verdict.
function taskTable({ rule, rows, result, name, kinds, beside, verdict }) {
  const { tasks: cells } = result, sides = [rule.base, rule.candidate, ...beside], timed = cell => rule.timeTasks.includes(cell.task);
  const other = (cell, side) => rows.filter(item => item.task === cell.task && item[rule.by] === side && counts(item));
  const fresh = (mine, theirs) => times(perRun(mine, 'inputTokens'), perRun(theirs, 'inputTokens')), blank = beside.map(() => '');
  const lines = cells.map(cell => {
    const groups = [cell.base, cell.candidate, ...beside.map(side => other(cell, side))];
    return [cell.task, kinds[cell.task] ?? '—', ...groups.map(score), ...groups.map(minutes), fresh(cell.candidate, cell.base),
      ahead(cell, timed(cell), name, rule) + (timed(cell) ? '' : '（不比用时）')];
  });
  const both = cells.filter(cell => cell.base.length && cell.candidate.length), price = fresh(both.flatMap(cell => cell.candidate), both.flatMap(cell => cell.base));
  const ratio = known(result.time?.ratio) ? '用时比 ' + Math.round(result.time.ratio * 100) / 100 : '—';
  const total = ['合计', '', one(result.points?.base), one(result.points?.candidate), ...blank, '', ratio, ...blank, price, verdict];
  const head = ['题', '考什么', ...sides.map(side => name(side) + ' 得分'), ...sides.map(side => name(side) + ' 分钟'), '新输入用量比', '这几次里谁领先'];
  return { price, lines: table(head, [...lines, total]) };
}

// `names` the modes' names, `kinds` what each task tests. Null when the batch holds no two sides to compare.
function onePage({ label = null, rule, runs, sides = null, against = null, names = {}, kinds = {}, taskHashes = null }) {
  if (!rule) return null;
  const name = side => rule.by === 'side' ? 'Agentrix ' + (sides?.[side]?.version ?? '') + '（' + side + '）' : names[side] ?? side;
  const rows = withScores(runs), result = judge(rule, runs), { tasks: cells } = result, [solo, team] = [name(rule.base), name(rule.candidate)];
  const first = rule.kind === 'iteration' ? iterationLine(rule, runs, name) : verdictLine(rule, result, name);
  const beside = rule.beside.filter(side => rows.some(item => item[rule.by] === side));
  const main = taskTable({ rule, rows, result, name, kinds, beside, verdict: first.split('。')[0].replace(/^[^：]*：/, '') });
  const usage = [{ side: rule.base, rows: cells.flatMap(cell => cell.base) }, { side: rule.candidate, rows: cells.flatMap(cell => cell.candidate) },
    ...beside.map(side => ({ side, rows: rows.filter(item => item[rule.by] === side && counts(item)) }))];
  const better = cells.map(cell => [cell.task, ahead(cell, rule.timeTasks.includes(cell.task), name, rule)]).filter(([, text]) => text.includes(solo));
  const [onlySolo, onlyTeam] = [alwaysLost(cells, 'base', 'candidate'), alwaysLost(cells, 'candidate', 'base')], wrong = wrongLines(cells);
  const old = rows.some(item => item.oldScore) ? '旧记录没有逐条得分，按这题见过的最多条数折算。' : '';
  return [(rule.after ? '（事后试算，不算正式结论：这批开跑前没有写下规则）' : '') + first + ' 新输入用量是' + solo + '的 ' + main.price + '。', '',
    ...label ? ['批次：' + label, ''] : [], ...main.lines, '',
    '每格是平均（最低–最高）；≥ 表示有到时限被停下的。只有合计那行是结论。' + old, '',
    ...besideLines(rule, rows, cells, name), ...usageTable(usage, name), '',
    '## ' + solo + '更好的地方', '', ...better.length ? better.map(([task, text]) => '- 题 ' + task + '：' + text) : ['这几次里没有。'],
    ...onlyTeam.map(test => '- ' + team + '每次都丢、' + solo + '一次没丢：' + test), '',
    '## ' + team + '做错了什么', '', ...wrong.length ? wrong : ['这几次里没有丢分。'], '',
    ...onlySolo.length ? ['## ' + solo + '每次都丢、' + team + '一次没丢', '', ...onlySolo.map(test => '- ' + test), ''] : [],
    ...rule.by === 'mode' ? ['## 和上一个正式版比', '', ...againstLines(against), ''] : [],
    '## 时间花在哪里（' + team + '）', '', ...stageBars(cells.flatMap(cell => cell.candidate)), '', '阶段会重叠，加起来可以超过全程。', '',
    basisLine(rule, rows, result, taskHashes), ''].join('\n');
}

module.exports = { onePage, verdictLine, iterationLine };
