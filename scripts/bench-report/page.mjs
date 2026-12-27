// The report page: every sentence and figure comes from the runs given; what they do not hold reads 没有记录.
import { GROUPS, MODES, NAMES, TOKENS, against, byTask, faster, graded, known, leftovers, mean, median, paired, quitGroups, range, repeated, scrub, sizeOrder, solved, timeline, usageRows } from './data.mjs';
import { FAMILY_COLORS, GROUP_LOOK, INK, MODE_COLORS, NONE, esc, gantt, leftBars, minuteTicks, pairBars, resourceCurves, svg, ticks, usageBars } from './charts.mjs';
import { STYLE } from './style.mjs';

const WIDE = 1072, PHONE = 340;
const orNone = (value, show) => known(value) ? show(value) : NONE;
const fixed = value => String(Math.round(value * 10) / 10);
// An axis can step by a quarter, which one decimal would misstate.
const tick = value => String(Math.round(value * 100) / 100);
export function duration(ms) {
  const seconds = Math.round(ms / 1000), minutes = Math.floor(seconds / 60);
  if (ms < 10000) return fixed(ms / 1000) + ' 秒';
  if (seconds < 60) return seconds + ' 秒';
  return minutes < 60 ? minutes + ' 分 ' + seconds % 60 + ' 秒' : Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分';
}
export const tokenText = value => value >= 1e8 ? fixed(value / 1e8) + ' 亿' : value >= 1e4 ? fixed(value / 1e4) + ' 万' : String(Math.round(value));
const cores = value => (value < 100 ? Math.round(value) / 100 : fixed(value / 100)) + ' 个核心';
const memory = value => value < 1024 ? Math.round(value) + ' MB' : fixed(value / 1024) + ' GB';
const percent = value => (value > 99 && value < 100 ? '99+' : Math.round(value)) + '%';
const times = value => fixed(value) + '×';
const versus = ({ solo, team }, show) => show === percent ? Math.abs(team - solo) < .5 ? '一样' : (team > solo ? '高 ' : '低 ') + fixed(Math.abs(team - solo)) + ' 个百分点' : solo ? fixed(team / solo) + ' 倍' : '—';
// Marks on whole or half gigabytes, up to the largest megabytes given.
const memoryTicks = megabytes => ticks(megabytes / 1024).map(value => value * 1024);
const names = tasks => '题 ' + tasks.join('、');
const date = ms => { const day = new Date(ms); return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')).join('-'); };
const span = (list, show = String) => { const got = range(list); return got ? [...new Set([show(got.min), show(got.max)])].join(' 到 ') : NONE; };

const rate = side => side.tests ? side.passed / side.tests * 100 : null;
const allRuns = tasks => tasks.flatMap(item => MODES.flatMap(mode => item[mode].runs));
const isSample = runs => runs.some(run => run?.resources?.sample || run?.results?.sample);
const none = words => `<p class="none">${esc(NONE)}：${esc(words)}</p>`;
const legend = items => `<ul class="legend">${items.map(([name, color]) => `<li><i style="background:${color}"></i>${esc(name)}</li>`).join('')}</ul>`;
const modeLegend = extra => legend([...MODES.map(mode => [NAMES[mode], MODE_COLORS[mode]]), ...extra ?? []]);

function figure({ id, title, note, alt, sample = false, keys = '' }, draw) {
  const drawing = width => svg(width, draw(width), { alt: title + '。' + alt, sample });
  return `<figure id="${id}" data-figure="${id}"><h3>${esc(title)}</h3>${keys}<div class="wide">${drawing(WIDE)}</div><div class="phone">${drawing(PHONE)}</div><figcaption>${esc(note)}</figcaption></figure>`;
}

function table(head, rows) {
  const cells = row => row.map((cell, index) => `<td data-label="${esc(head[index])}">${esc(cell)}</td>`).join('');
  return `<table><thead><tr>${head.map(name => `<th scope="col">${esc(name)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${cells(row)}</tr>`).join('')}</tbody></table>`;
}

const cellAlt = item => item.text + (item.missed?.length ? `，没全过 ${item.missed.length} 次（${item.missed.map(miss => miss.text).join('、')}）` : '');
const rowAlt = rows => rows.map(row => row.label + (row.note ? '（' + row.note + '）' : '') + '：单兵 ' + cellAlt(row.solo) + '，团队 ' + cellAlt(row.team) + (row.verdict ? '，' + row.verdict : '')).join('；');
const once = item => MODES.every(mode => item[mode].runs.length === 1);
const onceNote = item => once(item) ? '只跑 1 轮' : null;
const rowsOf = (tasks, cell, verdict = () => null) => tasks.map(item => ({ label: '题 ' + item.task, note: onceNote(item), verdict: verdict(item), solo: cell(item.solo), team: cell(item.team) }));
const absent = side => ({ value: null, text: side.runs.length ? NONE : '没有运行' });

// Why a side has no time to compare.
const gap = side => !side.runs.length ? '没有运行' : !side.finished ? '没有做完' : side.missed.some(graded) ? '没有一次全过' : '没有评分';
function whyNot(item) {
  const empty = MODES.filter(mode => !item[mode].solved), reasons = empty.map(mode => gap(item[mode]));
  return empty.length === 2 && reasons[0] === reasons[1] ? '单兵和团队都' + reasons[0] : empty.map((mode, index) => NAMES[mode] + reasons[index]).join('，');
}

const verdictText = item => {
  const found = against(item);
  if (item.excluded) return '不比快慢';
  if (!found) return '不给倍数：' + whyNot(item);
  if (item.undecided) return '分不出快慢';
  return (found.winner ? NAMES[found.winner] + '更快 ' + times(found.times) : '差不多') + (found.overlap ? '（范围有重叠）' : '');
};

function fewRuns(tasks) {
  const few = tasks.filter(item => against(item) && !once(item) && MODES.some(mode => item[mode].solved < 3)), single = tasks.filter(once), list = items => names(items.map(item => item.task));
  if (!few.length && !single.length) return '';
  return (single.length === tasks.length ? '每题两边都只跑了一轮' : [single.length ? list(single) + ' 两边都只跑了一轮' : '', few.length ? list(few) + ' 有一边全过的不到 3 轮' : ''].filter(Boolean).join('，')) + '，差别可能只是波动';
}
const without = tasks => tasks.filter(item => !item.excluded);
const excludedNames = tasks => names(tasks.filter(item => item.excluded).map(item => item.task));

// The tasks run often enough apart from the others, so a single run never stands beside a median unmarked; null when all are alike.
function split(tasks) {
  const often = repeated(tasks), rest = tasks.filter(item => !often.includes(item));
  return often.length && rest.length ? { often, rest, name: `跑满 3 轮的 ${often.length} 题`, restName: `${rest.every(once) ? '只跑了 1 轮' : '没跑满 3 轮'}的 ${rest.length} 题，只能参考` } : null;
}
// The tasks to look at beside all of them, and what to call them.
function closer(tasks) {
  const parts = split(tasks);
  if (parts) return { tasks: parts.often, name: '只看' + parts.name };
  return tasks.some(item => item.excluded) ? { tasks: without(tasks), name: `去掉${excludedNames(tasks)}后` } : null;
}

function quitState(runs) {
  const checked = runs.map(run => ({ run, found: leftovers(run) })).filter(item => item.found);
  return { checked, dirty: checked.filter(item => item.found.stayed), items: checked.flatMap(item => item.found.items), stayed: checked.reduce((all, item) => all + item.found.stayed, 0) };
}

// The numbers side by side: [name, solo, team, how to show one]. Each is over the tasks both sides have it for.
function keyFigures(tasks) {
  const usage = usageRows(tasks), used = (mode, key) => usage.rows.filter(row => row.mode === mode).reduce((all, row) => all + row[key], 0);
  const tokens = key => usage.tasks.length ? { tasks: usage.tasks, solo: used('solo', key), team: used('team', key) } : null;
  const average = read => { const pair = paired(tasks, read); return pair && { tasks: pair.tasks, solo: pair.solo / pair.tasks.length, team: pair.team / pair.tasks.length }; };
  return [['每题各做一遍的总用时（只算全过的）', paired(tasks, side => side.time), duration], ['隐藏测试通过率（各题平均）', average(rate), percent],
    ['新输入 token（每题各做一遍）', tokens('inputTokens'), tokenText], ['重复读取的缓存 token（每题各做一遍）', tokens('cachedTokens'), tokenText],
    ['输出 token（每题各做一遍）', tokens('outputTokens'), tokenText],
    ['每完成一题用掉的处理器时间', average(side => side.cpuPerDone), value => duration(value * 1000)], ['内存峰值（各题平均）', average(side => side.memoryPeak), memory],
    ['退出用时（各题平均）', average(side => side.exitMs), duration]];
}

const missedText = run => duration(run.elapsedMs) + (graded(run) ? '' : '（没评分）');

const totalTime = tasks => paired(tasks, side => side.time);
function speedText(time) {
  const all = faster({ time: time.solo }, { time: time.team });
  return all.winner ? `${NAMES[all.winner]}的速度是${NAMES[all.winner === 'team' ? 'solo' : 'team']}的 ${fixed(all.times)} 倍` : '总体差不多';
}

function speedLine(tasks) {
  const time = totalTime(tasks), fair = totalTime(without(tasks)), found = tasks.map(against).filter(Boolean), left = time && time.tasks.length > (fair?.tasks.length ?? 0);
  if (!time) return '没有一题两边都有隐藏测试全过的运行，现在还比不出快慢。';
  const counts = [['team', '团队更快的有 '], ['solo', '单兵更快的有 '], [null, tasks.some(item => item.undecided) ? '分不出快慢的有 ' : '差不多的有 ']].map(([winner, words]) => [words, found.filter(item => item.winner === winner).length])
    .filter(([, count]) => count).map(([words, count]) => words + count + ' 题');
  return `只算隐藏测试全过的运行，两边都有的是 ${time.tasks.length} 题，${left ? `${excludedNames(tasks)} 不拿来比快慢，其余 ${found.length} 题里` : ''}${counts.join('，')}。`
    + `每题各做一遍，单兵合计 ${duration(time.solo)}，团队 ${duration(time.team)}，${speedText(time)}${split(tasks) ? heavyText(tasks, time) : left && fair ? `；去掉${excludedNames(tasks)}，${speedText(fair)}` : ''}。`;
}

// One task that is more than half of a side's total decides that total.
function heavyText(tasks, time) {
  const [most] = tasks.filter(item => time.tasks.includes(item.task)).flatMap(item => MODES.map(mode => ({ task: item.task, mode, share: item[mode].time / time[mode] }))).sort((a, b) => b.share - a.share);
  return most.share > .5 ? `。这个合计主要由题 ${most.task} 决定，它一题就占${NAMES[most.mode]}的 ${percent(most.share * 100)}` : '';
}

const STEADY = [['team', false, '团队最慢的一轮也快过单兵最快的一轮'], ['solo', false, '单兵最慢的一轮也快过团队最快的一轮'], ['team', true, '团队的中位数更快，但两边各轮有重叠'], ['solo', true, '单兵的中位数更快，但两边各轮有重叠']];
// How many of the tasks run often enough came out the same way every time.
function steadyLine(tasks) {
  const often = repeated(tasks).map(item => ({ task: item.task, ...against(item) })), say = (words, own) => own.length ? [`${words}的有 ${own.length} 题（${names(own.map(item => item.task))}）`] : [];
  if (!often.length) return null;
  const parts = [...STEADY.flatMap(([winner, overlap, words]) => say(words, often.filter(item => item.winner === winner && item.overlap === overlap))), ...say('分不出快慢', often.filter(item => !item.winner))];
  return `两边都跑满 3 轮的有 ${often.length} 题：${parts.join('；')}。这 ${often.length} 题合起来，${speedText(totalTime(repeated(tasks)))}。`;
}

// The team's roles by another maker than its lead, so a difference in time is not the splitting alone.
function modelLine(runs) {
  const mixed = new Map(), leads = new Set(setups(runs).map(item => item.seats[0][1]));
  for (const { results } of runs.filter(run => run.mode === 'team')) for (const item of results?.usage?.runs ?? []) {
    const seat = String(item.seat).split('#')[0], role = results.team?.roles?.find(role => role.seat === seat);
    if (role && item.family && item.family !== results.usage.orchestrator?.family) mixed.set(role.name ?? seat, item.family + (role.fast ? ' 的快速模型' : ' 的模型'));
  }
  if (!mixed.size) return null;
  const makers = [...new Set(mixed.values())].map(maker => [...mixed].filter(([, own]) => own === maker).map(([name]) => name).join('、') + '角色用的是另一家 ' + maker);
  return (leads.size === 1 ? `两边的总指挥相同（${[...leads][0]}），但团队的` : '团队的') + makers.join('，') + '。所以快慢的差别里既有分工的作用，也有换模型的作用，这组数据分不开。';
}

// From which size on the team won every task, told by the number of hidden tests.
function sizeLine(tasks) {
  if (split(tasks)) return repeatedSizeLine(tasks);
  const { top, above, below } = sizeOrder(tasks), first = above[0], time = above.length ? totalTime(above) : null;
  if (!first) return below.length ? '按题的大小看，还看不出从哪里开始团队更值。' : null;
  const saved = above.map(item => item.solo.time - item.team.time), speeds = above.map(item => item.solo.time / item.team.time);
  const start = `按题的大小（隐藏测试条数）看，从题 ${first.task}（${first.size} 条，单兵要 ${duration(first.solo.time)}）开始团队明显更值：`
    + `这 ${above.length} 题${above.length > 1 ? '全是' : '是'}团队更快，合起来${speedText(time)}；各题从 ${span(speeds, value => fixed(value) + ' 倍')}不等，省下 ${span(saved, duration)}`;
  return start + (below.length ? `。更小的${names(below.map(item => item.task))}（最多 ${top} 条）不值得；${top} 到 ${first.size} 条之间没有能比的题，所以起点只是大概。` : '。');
}

// The same with some tasks run often enough: only those carry the claim, and the others are named with their single result.
function repeatedSizeLine(tasks) {
  const { order } = sizeOrder(tasks), often = order.filter(item => split(tasks).often.includes(item)), won = often.filter(item => against(item).winner === 'team');
  const rest = order.filter(item => !often.includes(item) && against(item)), sized = list => '题 ' + list.map(item => `${item.task}（${item.size} 条）`).join('、');
  const single = ['solo', 'team'].map(mode => [mode, rest.filter(item => against(item).winner === mode)]).filter(([, list]) => list.length).map(([mode, list]) => NAMES[mode] + '更快的是' + sized(list));
  return `按题的大小（隐藏测试条数）看，跑满 3 轮的 ${often.length} 题在 ${often[0].size} 到 ${often.at(-1).size} 条之间，其中 ${won.length} 题团队更快，各题从 ${span(won.map(item => against(item).times), value => fixed(value) + ' 倍')}不等。`
    + (single.length ? `没跑满 3 轮的题里，${single.join('，')}，所以多小或多大的题就不值得用团队，还说不准。` : '');
}

// The highest moment of any single run, and whose it was.
function peakLine(runs) {
  const most = (mode, key, show) => { const [run] = runs.filter(item => item.mode === mode && known(item.stats?.[key])).sort((a, b) => b.stats[key] - a.stats[key]); return NAMES[mode] + ' ' + (run ? `${show(run.stats[key])}（题 ${run.task}）` : NONE); };
  return '单次运行里最高的一刻，' + [['处理器', 'cpuPeak', cores], ['内存', 'memoryPeak', memory]].map(([name, key, show]) => name + '是' + MODES.map(mode => most(mode, key, show)).join('、')).join('；') + '。';
}

// What the team used against solo for the same tasks, one sentence.
function costText(tasks) {
  const [, , input, cached, output, cpu, peak] = keyFigures(tasks).map(([, pair]) => pair), more = [[input, '新输入'], [output, '输出'], [cached, '重复读取的缓存'], [cpu, '每完成一题的处理器时间'], [peak, '内存峰值']];
  return more.filter(([pair]) => pair?.solo).map(([pair, name]) => name + ' ' + versus(pair, tokenText) + (pair.tasks.length < tasks.length ? `（${pair.tasks.length} 题能比）` : '')).join('，');
}

export function conclusions(tasks, { remarks = {}, quitRows = null } = {}) {
  const runs = allRuns(tasks), mark = isSample(runs) ? '样例：' : '', parts = split(tasks), lines = [parts && steadyLine(tasks), speedLine(tasks)].filter(Boolean), uneven = tasks.filter(item => !item.excluded && !against(item));
  if (uneven.length) lines.push(`不给倍数的有 ${uneven.length} 题：${uneven.map(item => '题 ' + item.task + ' ' + whyNot(item)).join('；')}。`);
  lines.push(...[sizeLine(tasks), modelLine(runs)].filter(Boolean));
  const [, quality, input, cached, output, cpu, peak] = keyFigures(tasks).map(([, pair]) => pair), marked = runs.filter(graded);
  const allRight = mode => { const own = marked.filter(run => run.mode === mode); return `${NAMES[mode]} ${own.length} 次里 ${own.filter(solved).length} 次`; };
  lines.push(quality ? `隐藏测试通过率，单兵平均 ${percent(quality.solo)}，团队平均 ${percent(quality.team)}。评过分的运行里全过的，${allRight('solo')}，${allRight('team')}。` : '两边没有都评过分的题，质量还比不了。');
  const more = [[input, '新输入'], [output, '输出'], [cached, '重复读取的缓存']].filter(([pair]) => pair?.solo).map(([pair, name]) => name + '是单兵的 ' + versus(pair, tokenText));
  if (parts) lines.push(`团队更费资源。${parts.name}里，团队是单兵的：${costText(parts.often)}。${tasks.length} 题全算上是：${costText(tasks)}。`, peakLine(runs));
  else if (more.length) lines.push('团队用掉的 token，' + more.join('，') + '。');
  if (peak) { if (!parts) lines.push(mark + (cpu?.solo ? `每完成一题，团队用掉的处理器时间是单兵的 ${fixed(cpu.team / cpu.solo)} 倍；` : '没有两边都全过又记下处理器时间的题，每完成一题的消耗还比不了；')
    + `内存峰值平均是单兵 ${memory(peak.solo)}，团队 ${memory(peak.team)}，是单兵的 ${versus(peak, memory)}。`); }
  else lines.push('没有两边都记下系统资源的题，资源占用还比不了。');
  const quit = quitState(runs);
  if (!quit.checked.length) lines.push('没有退出检查的记录，还不能说退出后是否干净。');
  else lines.push(mark + (quit.stayed ? `检查了 ${quit.checked.length} 次退出，其中 ${quit.dirty.length} 次到最后仍有相关进程活着，共 ${quit.stayed} 个。` : `检查了 ${quit.checked.length} 次退出，最后一次查看时都没有相关进程留下。`));
  if (quitRows) lines.push(quitSummary(quitRows));
  const cautions = tasks.filter(item => item.excluded).map(item => `题 ${item.task} 不拿来比快慢：${item.excluded}`);
  cautions.push(...tasks.filter(item => item.undecided).map(item => `题 ${item.task} 分不出快慢：${item.undecided}`), ...tasks.filter(item => remarks[item.task]).map(item => `题 ${item.task}：${remarks[item.task]}`));
  const few = fewRuns(tasks), missed = tasks.flatMap(item => MODES.flatMap(mode => item[mode].missed));
  if (few) cautions.unshift(few + '，只能当参考。');
  if (missed.length) cautions.push(`${missed.length} 次运行做完了，但隐藏测试没全过或没有评分（${missed.map(run => '题 ' + run.task + ' ' + NAMES[run.mode] + ' ' + missedText(run)).join('、')}），没有算进用时、倍数和合计。`);
  return { lines, cautions };
}

function summarySection(tasks, { headline, ...more }) {
  const { lines, cautions } = conclusions(tasks, more), [lead, ...points] = headline ? [headline, ...lines] : lines, sample = isSample(allRuns(tasks));
  const near = closer(tasks), fair = near && keyFigures(near.tasks), ratio = (pair, show) => pair ? versus(pair, show) : '—';
  const rows = keyFigures(tasks).map(([name, pair, show], index) => [(sample && index > 4 ? '样例：' : '') + name, pair ? show(pair.solo) : NONE, pair ? show(pair.team) : NONE, ratio(pair, show),
    ...fair ? [ratio(fair[index][1], show)] : [], pair ? pair.tasks.length + ' 题' : '—']);
  const head = ['项目', '单兵', '团队', '团队和单兵比', ...near ? [near.name] : [], '两边都有记录'];
  return `<section><h2>一眼看懂</h2>${sample ? '<p class="sample">样例数据：下面的资源占用和退出情况是编出来的，只用来看版式，不是实测。</p>' : ''}<p class="lead">${esc(lead)}</p>`
    + `<ul class="points">${points.map(line => `<li>${esc(line)}</li>`).join('')}</ul>${table(head, rows)}`
    + cautions.map(line => `<p class="caution">${esc(line)}</p>`).join('') + '</section>';
}

const seatModel = item => [item.model ?? '默认模型', item.effort ?? '默认强度', item.fast ? '快速' : null].filter(Boolean).join(' · ');

// The distinct set-ups each mode ran with: one column per set-up, a row per seat.
function setups(runs) {
  const found = new Map();
  for (const run of runs) {
    const team = run.results?.team, lead = run.mode === 'solo' ? run.results?.soloLead ?? team?.lead : team?.lead;
    if (!lead) continue;
    const seats = [['总指挥', seatModel(lead)], ...run.mode === 'team' ? (team.roles ?? []).map(role => [role.name ?? role.seat, seatModel(role)]) : []], key = run.mode + JSON.stringify(seats);
    if (!found.has(key)) found.set(key, { mode: run.mode, seats, tasks: new Set() });
    found.get(key).tasks.add(run.task);
  }
  return MODES.flatMap(mode => [...found.values()].filter(item => item.mode === mode));
}

// The version each run recorded, the given one for a run without; several are counted, so a mixed comparison shows.
function versionText(runs, given) {
  const counts = new Map();
  for (const { results } of runs) {
    const app = results?.app, name = app?.version ? app.version + (app.packaged === false ? '（从源代码运行）' : '') : given ?? NONE;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts.size === 1 ? [...counts.keys()][0] : [...counts].map(([name, count]) => `${name}：${count} 次`).join('；') + '。注意：这些运行的软件版本不完全相同。';
}

function conditionsSection(tasks, { appVersion, otherModes }) {
  const runs = allRuns(tasks), machine = [...new Set(runs.filter(run => run.resources).map(({ resources }) => orNone(resources.cores, value => value + ' 个逻辑核心') + '，内存 ' + orNone(resources.memoryTotalMB, memory)))];
  const started = range(runs.map(run => run.startedAt)), days = started && [...new Set([date(started.min), date(started.max)])].join(' 到 ');
  const unfinished = runs.filter(run => run.status !== 'done'), problems = runs.filter(run => run.problem), seats = setups(runs);
  const facts = [['软件版本', versionText(runs, appVersion)], ['机器', machine.join('；') || NONE], ['测试日期', days ?? NONE],
    ['轮数', MODES.map(mode => NAMES[mode] + '每题 ' + span(tasks.map(item => item[mode].runs.length)) + ' 轮').join('，') + '，共 ' + runs.length + ' 次运行'],
    ['计时口径', '用时、倍数和合计只算隐藏测试全过的运行；没全过的在用时图上单独标出，并列在质量部分。每完成一题的消耗，把没做完和没全过的也算进去，再除以全过的次数。'],
    ['没做完的运行', unfinished.length ? unfinished.map(run => '题 ' + run.task + ' ' + NAMES[run.mode] + '（' + ({ timeout: '超时', running: '中途断开', error: '出错' }[run.status] ?? run.status) + (run.error ? '：' + scrub(run.error).replace(/\s+/g, ' ').slice(0, 120) : '') + '）').join('；') : '没有'],
    ...otherModes ? [['没有画进来的', otherModes + ' 次其它模式的运行；这份报告只比单兵和团队']] : [],
    ...problems.length ? [['读不了的资源记录', problems.map(run => '题 ' + run.task + ' ' + NAMES[run.mode] + '：' + run.problem).join('；')]] : []];
  return `<section><h2>测试条件</h2><dl>${facts.map(([name, value]) => `<div><dt>${esc(name)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`
    + (seats.length ? seats.map(item => `<h3>${esc(NAMES[item.mode] + '用的模型和强度（' + names([...item.tasks]) + '）')}</h3>${table(['席位', '模型 · 强度'], item.seats)}`).join('') : none('结果里没有模型和强度')) + '</section>';
}

function timeSection(tasks) {
  const parts = split(tasks);
  return '<section><h2>逐题用时</h2>' + (parts ? timeFigure(parts.often, 'time', '每题用时：' + parts.name) + timeFigure(parts.rest, 'time-few', '每题用时：' + parts.restName) : timeFigure(tasks, 'time', '每题用时')) + '</section>';
}

function timeFigure(tasks, id, title) {
  const rows = rowsOf(tasks, side => ({ missed: side.missed.map(run => ({ value: run.elapsedMs, text: missedText(run) })),
    ...known(side.time) ? { value: side.time, ...side.times, text: duration(side.time) + (side.solved > 1 ? '（' + side.solved + ' 轮）' : '') } : { value: null, text: gap(side) } }), verdictText);
  const few = fewRuns(tasks), anyMissed = rows.some(row => MODES.some(mode => row[mode].missed.length));
  const longest = Math.max(1, ...rows.flatMap(row => MODES.flatMap(mode => [row[mode].max ?? 0, ...row[mode].missed.map(miss => miss.value)])));
  const note = '从发出题目到全部停下的时间，越短越好。只算隐藏测试全过的运行；做过多轮的画中位数，细线是最快到最慢。1.8× 表示速度是对方的 1.8 倍，相差不到 5% 算差不多。'
    + (anyMissed ? '圆圈是没全过（或没评分）的运行，只标出用时，不参与比较。' : '') + (few ? few + '。' : '') + (tasks.some(item => item.excluded) ? excludedNames(tasks) + ' 不比快慢，原因在最上面。' : '');
  return figure({ id, title, note, alt: rowAlt(rows), keys: modeLegend(anyMissed ? [['没全过，不计入', INK.warning]] : []) },
    width => pairBars(width, rows, { tickList: minuteTicks(longest, width > 600 ? 6 : 3).map(value => value * 60000), tickText: value => value ? value / 60000 + ' 分' : '0' }));
}

const SIZE_BARS = [['速度', MODE_COLORS.team], ['用量', INK.warning]];

function sizeSection(tasks) {
  const { order } = sizeOrder(tasks), shown = order.filter(item => known(item.solo.time) || known(item.team.time));
  if (!shown.length) return '';
  const multiple = value => known(value) ? fixed(value) + ' 倍' : NONE;
  const list = shown.map(item => {
    const used = keyFigures([item]).slice(2).map(([, pair]) => pair?.solo ? pair.team / pair.solo : null), [input, , output, cpu, peak] = used, usage = usageRows([item]).rows;
    const both = mode => usage.filter(row => row.mode === mode).reduce((all, row) => all + row.inputTokens + row.outputTokens, 0);
    return { item, input, output, cpu, peak, tokens: both('solo') ? both('team') / both('solo') : null, speed: faster(item.solo, item.team) && item.solo.time / item.team.time, saved: item.solo.time - item.team.time };
  });
  const drawn = list.map(({ item, speed, saved, tokens }) => ({ label: '题 ' + item.task, note: onceNote(item), quits: [item.size + ' 条隐藏测试'], bars: SIZE_BARS.map(([name, color], index) => index
    ? { name, color, value: tokens ?? 0, text: multiple(tokens) } : item.excluded || !speed ? { name, color, value: 0, text: verdictText(item) }
      : { name, color, value: speed, text: `${multiple(speed)}，${item.undecided ? '分不出快慢，中位数' : ''}${saved < 0 ? '多花' : '省'} ${duration(Math.abs(saved))}` }) }));
  const cells = list.map(({ item, speed, input, output, cpu, peak }) => ['题 ' + item.task, item.size + ' 条', Math.min(...MODES.map(mode => item[mode].runs.length)) + ' 轮', ...MODES.map(mode => known(item[mode].time) ? duration(item[mode].time) : gap(item[mode])),
    item.excluded || !speed ? verdictText(item) : multiple(speed), ...[input, output, cpu, peak].map(value => known(value) ? multiple(value) : '—')]);
  return `<section><h2>题多大才值得用团队</h2><p>${esc(sizeLine(tasks) ?? '还没有能比快慢的题。')}</p>${figure({ id: 'size', title: '从小题到大题，团队是单兵的几倍',
    keys: legend([['速度，越长越好', SIZE_BARS[0][1]], ['输入加输出的用量，越短越省', SIZE_BARS[1][1]]]), alt: drawn.map(row => row.label + (row.note ? '（' + row.note + '）' : '') + '：' + row.bars.map(bar => bar.name + ' ' + bar.text).join('，')).join('；'),
    note: '题按隐藏测试的条数从少到多排，条数是出题时就定好的，不受谁做得快影响。白线是 1 倍，也就是和单兵一样。用量是新输入加输出，不含重复读取的缓存。' }, width => leftBars(width, drawn, { mark: 1 }))}`
    + `${table(['题', '大小', '轮数', '单兵用时', '团队用时', '团队速度', '新输入', '输出', '处理器时间', '内存峰值'], cells)}<p class="small">后五列都是团队除以单兵的倍数。</p></section>`;
}

function qualitySection(tasks) {
  const rows = rowsOf(tasks, side => known(rate(side)) ? { value: rate(side), text: `${percent(rate(side))}（${side.passed}/${side.tests}）` } : absent(side));
  const body = rows.some(row => MODES.some(mode => known(row[mode].value))) ? figure({ id: 'quality', title: '隐藏测试通过率', alt: rowAlt(rows), keys: modeLegend(),
    note: '隐藏测试在做完后才拿出来跑，做题的模型事先看不到。括号里是通过条数和总条数，多轮的加在一起；没全过的、没做完但评过分的运行也都算在内。' },
  width => pairBars(width, rows, { limit: 100, tickText: value => value + '%' })) : none('没有一次运行评过分');
  const failed = tasks.flatMap(item => MODES.flatMap(mode => item[mode].runs.filter(run => graded(run) && !solved(run))));
  const cells = failed.map(run => ['题 ' + run.task, NAMES[run.mode], `${run.hidden.passed}/${run.hidden.passed + run.hidden.failed}`, orNone(run.elapsedMs, duration)]);
  return `<section><h2>质量</h2>${body}${cells.length ? '<h3>没算进用时的运行</h3>' + table(['题', '模式', '隐藏测试通过', '用时'], cells) : ''}</section>`;
}

function usageSection(tasks) {
  const usage = usageRows(tasks), who = { lead: '总指挥', role: '角色' };
  if (!usage.tasks.length) return `<section><h2>模型用量</h2>${none('没有一题两边都记下了用量')}</section>`;
  const order = [...usage.rows].sort((a, b) => MODES.indexOf(a.mode) - MODES.indexOf(b.mode) || a.who.localeCompare(b.who) || b.outputTokens - a.outputTokens);
  const cells = order.map(row => [NAMES[row.mode], who[row.who], row.family, ...TOKENS.map(key => tokenText(row[key]))]);
  return `<section><h2>模型用量</h2>${figure({ id: 'usage', title: '每题各做一遍用掉的 token', keys: legend(Object.entries(FAMILY_COLORS).filter(([family]) => usage.rows.some(row => row.family === family))),
    alt: cells.map(row => row.slice(0, 3).join(' ') + ' 新输入 ' + row[3] + '，缓存 ' + row[4] + '，输出 ' + row[5]).join('；'),
    note: `${names(usage.tasks)} 两边都有用量，每题取各轮平均后相加，没全过的运行也算在内。三组各用自己的刻度，不能跨组比长短；总指挥自己开的子代理算在总指挥里。${usage.unread ? `有 ${usage.unread} 段对话没报全用量，实际会比图上多。` : ''}` },
  width => usageBars(width, usage, tokenText))}${table(['模式', '谁用的', '模型家族', '新输入', '重复读取（缓存）', '输出'], cells)}</section>`;
}

function rolesSection(tasks) {
  const drawn = tasks.filter(item => item.team.typical).map(item => ({ task: item.task, run: item.team.typical, line: timeline(item.team.typical) })), empty = drawn.filter(item => !item.line);
  const figures = drawn.filter(item => item.line).map(({ task, run, line }) => figure({ id: 'roles-' + task, title: `题 ${task} 的角色怎么并行`, sample: !!run.results.sample,
    keys: legend([...new Set(line.lanes.flatMap(lane => lane.bars.map(bar => bar.family)))].map(family => [family, FAMILY_COLORS[family] ?? FAMILY_COLORS.其他])),
    alt: `共 ${line.count} 次角色运行，最多 ${line.most} 个同时工作`,
    note: `派了 ${line.count} 次活，最多 ${line.most} 个角色同时工作；有角色在干活的时候平均 ${fixed(line.average)} 个。总指挥自己干活的时间没有画出来。${line.untimed ? `另有 ${line.untimed} 次没有起止时间，没画。` : ''}` },
  width => gantt(width, line)));
  return `<section><h2>角色并行时间线</h2><p>每条横条是一个角色干一次活。同一题跑过多轮时，在全过的运行里画用时最接近中位数的那一轮；没有全过的，就从做完的里挑。</p>${figures.join('')}${empty.length ? none(names(empty.map(item => item.task)) + ' 的团队运行里没有带起止时间的角色运行') : ''}</section>`;
}

const METRICS = [{ id: 'cpu', key: 'cpu', name: '处理器', divide: 100, tickText: value => value + ' 核', peak: 'cpuPeak', average: 'cpuAverage', show: cores,
  note: '纵轴是相当于占满几个核心' }, { id: 'memory', key: 'memMB', name: '内存', divide: 1024, tickText: value => tick(value) + ' GB', peak: 'memoryPeak', average: 'memoryAverage', show: memory,
  note: '纵轴是这些进程自己占用的内存' }];

function curves(item, metric) {
  const runs = Object.fromEntries(MODES.map(mode => [mode, item[mode].measured])), present = Object.values(runs).filter(Boolean);
  const panels = Object.fromEntries(MODES.map(mode => [mode, runs[mode] && { ...runs[mode], title: `峰值 ${orNone(runs[mode].stats[metric.peak], metric.show)}，平均 ${orNone(runs[mode].stats[metric.average], metric.show)}` }]));
  const missing = [...new Set(present.flatMap(run => run.stats.missing[metric.key]))], holes = present.some(run => run.stats.coverage < .9);
  return figure({ id: metric.id + '-' + item.task, title: `题 ${item.task} 的${metric.name}占用`, sample: isSample(present), keys: legend(GROUPS.filter(group => !missing.includes(group)).map(group => GROUP_LOOK[group])),
    alt: MODES.map(mode => NAMES[mode] + ' ' + (panels[mode]?.title ?? NONE)).join('；'),
    note: `${metric.note}，上下两幅刻度相同；0 是发出题目的时刻。峰值和平均只算做题这一段，运行时间长时，曲线会把相邻几次采样取平均，图上的尖峰可能比峰值矮。`
      + (missing.length ? `${missing.map(group => GROUP_LOOK[group][0]).join('、')}没有记录，没算进去。` : '') + (holes ? '有一成以上的时间没采到，合计会偏少。' : '') },
  width => resourceCurves(width, panels, metric));
}

function headroom(tasks, sample) {
  const read = (side, key) => ({ peak: range(side.runs.map(run => run.stats?.[key].peak))?.max ?? null, average: mean(side.runs.map(run => run.stats?.[key].average)) });
  const chart = (id, title, key, limit, show, tickText, left) => {
    const rows = rowsOf(tasks, side => { const { peak, average } = read(side, key); return known(peak) ? { value: peak, mark: average, text: `最高 ${show(peak)}，平均 ${orNone(average, show)}` } : absent(side); });
    const top = Math.max(...rows.flatMap(row => MODES.map(mode => row[mode].value ?? -1)));
    if (top < 0) return `<h3>${esc(title)}</h3>${none('没有整机读数')}`;
    return figure({ id, title, sample, keys: modeLegend([['平均', INK.text]]), alt: rowAlt(rows), note: '整条是这台机器的全部，竖线是平均。这是整机读数，也包含当时开着的其它软件。' + (known(limit) ? `最紧张的时候还剩 ${left(limit - top)}。` : '机器总量没有记录，看不出还剩多少。') },
      width => pairBars(width, rows, { limit: limit ?? undefined, tickText, tickList: show === memory ? memoryTicks(limit ?? top) : undefined }));
  };
  const total = range(allRuns(tasks).map(run => run.resources?.memoryTotalMB))?.max ?? null;
  return chart('headroom-cpu', '整机处理器还有多少余量', 'systemCpu', 100, percent, value => value + '%', percent)
    + chart('headroom-memory', '整机内存还有多少余量', 'systemMemory', total, memory, value => value ? tick(value / 1024) + ' GB' : '0', memory);
}

function resourcesSection(tasks) {
  const measured = tasks.filter(item => MODES.some(mode => item[mode].measured)), without = tasks.filter(item => !measured.includes(item));
  const intro = '<h2>系统资源</h2><p>只算这次测试自己开的软件和它启动的程序，测试脚本不算在内。</p>';
  if (!measured.length) return `<section>${intro}${none('这些运行没有系统资源数据')}</section>`;
  const sample = isSample(allRuns(measured)), parts = split(measured), bars = (id, title, key, show, tickText, note, shown = measured) => {
    const rows = rowsOf(shown, side => known(side[key]) ? { value: side[key], text: show(side[key]) } : absent(side));
    return figure({ id, title, sample, note, alt: rowAlt(rows), keys: modeLegend() }, width => pairBars(width, rows, { tickText, tickList: show === memory ? memoryTicks(Math.max(...rows.flatMap(row => MODES.map(mode => row[mode].value ?? 0)))) : undefined }));
  };
  const cells = measured.flatMap(item => MODES.map(mode => { const side = item[mode]; return ['题 ' + item.task, NAMES[mode], orNone(side.cpuPeak, cores), orNone(side.cpuAverage, cores), orNone(side.cpuSeconds, value => Math.round(value) + ' 秒'),
    known(side.cpuSeconds) && !known(side.cpuPerDone) ? '没有一次全过' : orNone(side.cpuPerDone, value => Math.round(value) + ' 秒'), orNone(side.memoryPeak, memory), orNone(side.memoryAverage, memory), orNone(side.gpuPeak, memory), orNone(side.processes, value => value + ' 个')]; }));
  const cpuBars = (id, title, shown) => bars(id, title, 'cpuSeconds', value => Math.round(value) + ' 秒', value => value + ' 秒', '一个核心满负荷跑 1 秒算 1 秒，所以多个核心同时干活时会比实际用时长。多轮取中位数，没全过的运行也算在内。', shown), cpuTitle = '每题合计用掉的处理器时间';
  return `<section>${intro}${parts ? cpuBars('cpu-total', cpuTitle + '：' + parts.name, parts.often) + cpuBars('cpu-total-few', cpuTitle + '：' + parts.restName, parts.rest) : cpuBars('cpu-total', cpuTitle)}`
    + bars('memory-total', '每题的内存峰值', 'memoryPeak', memory, value => value ? memory(value) : '0', '做题过程中占用最高的那一刻，多轮取中位数，没全过的运行也算在内。')
    + `<h3>每题明细${sample ? '（样例）' : ''}</h3>` + table(['题', '模式', '处理器峰值', '处理器平均', '合计处理器时间', '每完成一次的消耗', '内存峰值', '内存平均', '显存峰值', '开过的进程'], cells)
    + '<p class="small">每完成一次的消耗把没做完和没全过的运行也算进去，再除以隐藏测试全过的次数。</p>'
    + `<h2>占用随时间的变化</h2><p>颜色分出是哪类程序在用。同一题跑过多轮时，在全过的运行里画用时最接近中位数的那一轮；没有全过的，就从有记录的里挑。</p>${measured.map(item => METRICS.map(metric => curves(item, metric)).join('')).join('')}`
    + (without.length ? none(names(without.map(item => item.task)) + ' 没有系统资源数据') : '') + `<h2>整机余量</h2>${headroom(measured, sample)}</section>`;
}

// The main process itself was still there after the quit, so there is no quitting time to give.
const stuck = run => run.resources?.afterQuit?.exitMs === null && !!leftovers(run)?.items.some(item => item.group === 'main');

function quitSection(tasks) {
  const runs = allRuns(tasks), state = quitState(runs), timed = tasks.filter(item => MODES.some(mode => known(item[mode].exitMs) || item[mode].runs.some(stuck))), sample = isSample(runs);
  const rows = rowsOf(timed, side => known(side.exitMs) ? { value: side.exitMs, ...side.exits, text: duration(side.exitMs) } : side.runs.some(stuck) ? { value: null, text: '没等到退出' } : absent(side));
  const chart = timed.length ? figure({ id: 'exit', title: '退出要多久', sample, alt: rowAlt(rows), keys: modeLegend(), note: '从要求软件退出，到主进程消失。多轮取中位数，细线是最快到最慢。' },
    width => pairBars(width, rows, { tickText: value => value ? tick(value / 1000) + ' 秒' : '0' })) : none('没有退出用时');
  const verdict = !state.checked.length ? none('没有退出后的进程检查') : `<p class="${state.stayed ? 'caution' : 'clean'}">${esc((sample ? '样例数据：' : '') + (state.stayed ? `${state.checked.length} 次检查里有 ${state.dirty.length} 次没退干净，到最后仍有 ${state.stayed} 个相关进程活着。`
    : `${state.checked.length} 次检查，最后一次查看（退出后 ${span(state.checked.map(item => item.found.lastCheck), duration)}）时都没有相关进程留下。`))}</p>`;
  const cells = [...state.items].sort((a, b) => b.stayed - a.stayed).map(item => ['题 ' + item.run.task + ' ' + NAMES[item.run.mode], item.stayed ? '一直没退' : '晚一点退了', duration(item.lastSeen), item.name ?? NONE, GROUP_LOOK[item.group]?.[0] ?? item.group ?? NONE,
    item.pid ?? NONE, item.parent ?? NONE, orNone(item.memMB, memory), orNone(item.cpu, value => fixed(value) + '%'), item.command ? scrub(item.command).slice(0, 160) : NONE]);
  const unchecked = runs.length - state.checked.length;
  return `<section><h2>退出和残留进程</h2><p>Windows 没有严格意义上的僵尸进程，这里查的是软件退出后还活着的相关进程。</p>${chart}<h3>残留进程${sample ? '（样例）' : ''}</h3>${verdict}`
    + (cells.length ? table(['运行', '结果', '最后看到（退出后）', '程序', '类别', '进程号', '父进程号', '内存', '处理器', '命令'], cells) : '') + (state.checked.length && unchecked ? `<p class="small">另有 ${unchecked} 次运行没有退出检查的记录。</p>` : '') + '</section>';
}

// The separate quitting test, in the owner's words where its own names are technical.
const PLAIN = { '终端用 Start-Process 另起的程序': '终端里用系统命令另起的程序', '终端另起的脱离进程': '终端里另起、不随终端关闭的程序', '终端里的看门任务': '终端里改了文件就重跑的任务',
  '终端里的子命令行': '终端里再开一层的命令行', 'Claude 的 MCP 服务': 'Claude 接的外部工具', 'Codex 的 MCP 服务': 'Codex 接的外部工具',
  'SSH 连接中与登录中': '远程连接中与登录中', 'Antigravity 正在跑命令（替身）': 'Antigravity 正在跑命令（用替身测）', '关机消息': '关机（模拟）' };
const plain = name => PLAIN[name] ?? name;
const VERSIONS = [['before', '1.7.3', INK.warning], ['after', '修复后', '#70bfa4']];
const QUIT_FACTS = ['这是另外单独做的测试，和上面「退出和残留进程」不是同一组数：上面是对比测试每做完一题顺带查的，这里是特意开着各种程序再退出。两组数不能相加，也不能互相比。',
  '1.7.3 是正式版；修复随测试版 1.7.4-beta.1 发布，只对 Windows 有效。', '测试里开的服务和命令都是空转的小程序，真实的服务会占用更多内存。',
  '关机是模拟的：只给软件发了系统关机时的消息，没有真的关机。', '只在 Windows 上测过；其它系统没有这次修复，退出后的情况还不知道。'];
const QUIT_NOTE = '条越长，剩下的进程越多；后面是进程数和它们占的内存。留下个数相同的退出方式并成一行，内存写最小到最大。测过但图上没列出的退出方式，两版都没有留下进程。'
  + '合计里还算进了命令行外壳这类附带的进程，所以比各项相加多。';
const leftAmount = (group, side) => group[side] + ' 个' + (group[side] ? '，' + span(group.rows.map(row => row[side].memMB), memory) : '');

function quitSummary(rows) {
  const told = side => { const dirty = rows.filter(row => row[side].n); return dirty.length ? `${dirty.length} 项留下进程，最多 ${Math.max(...dirty.map(row => row[side].n))} 个` : '没有一项留下进程'; };
  return `另外专门开着各种程序测退出，共 ${rows.length} 项：1.7.3 有 ${told('before')}；修复后${rows.some(row => row.after.n) ? '有 ' : ''}${told('after')}。修复随测试版 1.7.4-beta.1 发布，只对 Windows 有效。`;
}

function quitLead(rows, left, quits) {
  const most = item => Math.max(...item.groups.map(group => group.before)), worst = [...left].sort((a, b) => most(b) - most(a))[0], dirty = rows.filter(row => row.after.n);
  const before = worst ? `留下最多的情形是「${plain(worst.situation)}」，1.7.3 的结果：`
    + worst.groups.map(group => quits(group).join('、') + '，剩 ' + leftAmount(group, 'before')).join('；') + '。' : '';
  return before + (dirty.length ? `修复后，${rows.length} 项测量里还有 ${dirty.length} 项留下进程，最多 ${Math.max(...dirty.map(row => row.after.n))} 个。`
    : `修复后，${rows.length} 项测量都没有留下进程。`);
}

function quitCompareSection(rows) {
  const { left, clean } = quitGroups(rows), ways = new Set(rows.map(row => row.quit)).size;
  const quits = group => group.rows.length === ways && ways > 1 ? [`全部 ${ways} 种退出方式`] : group.rows.map(row => plain(row.quit));
  const drawn = left.flatMap(({ situation, groups }) => groups.map((group, index) => ({ label: index ? null : plain(situation), situation: plain(situation), quits: quits(group),
    bars: VERSIONS.map(([side, name, color]) => ({ name, color, value: group[side], text: leftAmount(group, side) })) })));
  const tested = Map.groupBy(rows, row => row.situation), partly = [...tested].filter(([, own]) => own.length < ways);
  const alt = drawn.map(row => row.situation + '，' + row.quits.join('、') + '：' + row.bars.map(bar => bar.name + ' ' + bar.text).join('，')).join('；');
  const chart = drawn.length ? figure({ id: 'quit-compare', title: '退出 2 分钟后还剩几个进程', alt, note: QUIT_NOTE, keys: legend(VERSIONS.map(([, name, color]) => [name, color])) },
    width => leftBars(width, drawn)) : '';
  const small = words => `<p class="small">${esc(words)}</p>`;
  return `<section><h2>退出后还剩什么：1.7.3 和修复后对照</h2><p class="lead">${esc(quitLead(rows, left, quits))}</p>`
    + `<ul class="points">${QUIT_FACTS.map(line => `<li>${esc(line)}</li>`).join('')}</ul>${chart}`
    + (clean.length ? small('测过的退出方式下，两版都没有留下进程的情形：' + clean.map(plain).join('、') + '。') : '')
    + (partly.length ? small(`没有测全 ${ways} 种退出方式的情形：` + partly.map(([name, own]) => `${plain(name)}（只测了${own.map(row => plain(row.quit)).join('、')}）`).join('、') + '。') : '') + '</section>';
}

// Something tried apart from the comparison: the team's runs of the same tasks before and with it, round by round.
function trialSection(tasks, trialRuns, { title, points } = { title: '试过的另一种做法', points: [] }) {
  const tried = byTask(trialRuns.filter(run => run.mode === 'team')), sides = tried.flatMap(({ task, team }) => {
    const old = tasks.find(item => item.task === task)?.team.runs ?? [];
    return [['原来的做法', INK.soft, old], ['试的做法', MODE_COLORS.team, team.runs]].map(([name, color, runs]) => ({ task, name, color, runs: [...runs].sort((a, b) => a.startedAt - b.startedAt) }));
  });
  const wrong = run => solved(run) ? '' : graded(run) ? `，错 ${run.hidden.failed} 项` : '，没评分', took = run => orNone(run.elapsedMs, duration) + wrong(run);
  const drawn = sides.map(({ task, name, color, runs }, index) => ({ label: index % 2 ? null : '题 ' + task, quits: [name], bars: runs.map((run, round) => ({ name: `第 ${round + 1} 轮`, color, value: run.elapsedMs ?? 0, text: took(run) })) }));
  const middle = runs => orNone(median(runs.map(run => run.elapsedMs)), duration);
  return `<section><h2>${esc(title)}</h2><ul class="points">${points.map(line => `<li>${esc(line)}</li>`).join('')}</ul>`
    + figure({ id: 'trial', title: '同一题，团队换做法前后每一轮的用时', keys: legend([['原来的做法', INK.soft], ['试的做法', MODE_COLORS.team]]), note: '越短越好。每一轮都画出来，没全过的也画，并写明错了几项。',
      alt: sides.map(side => `题 ${side.task} ${side.name}：${side.runs.map(took).join('、')}`).join('；') }, width => leftBars(width, drawn))
    + table(['题', '做法', '各轮用时', '中位数（全部轮次）', '中位数（只算全过的）'], sides.map(({ task, name, runs }) => ['题 ' + task, name, runs.map(took).join('；'), middle(runs), middle(runs.filter(solved))])) + '</section>';
}

export function reportHtml(runs, { appVersion = null, otherModes = 0, quitRows = null, trialRuns = [], about = null, headline = null, excluded, undecided, remarks, trial, now = Date.now() } = {}) {
  const tasks = byTask(runs, { excluded, undecided });
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>团队与单兵：效率和系统资源对比</title><style>${STYLE}</style></head><body><main>`
    + `<header><h1>团队与单兵：效率和系统资源对比</h1><p>单兵是一个总指挥自己做完，团队是总指挥把活分给多个角色。报告生成于 ${date(now)}。</p>${about ? `<p>${esc(about)}</p>` : ''}</header>`
    + summarySection(tasks, { headline, remarks, quitRows }) + conditionsSection(tasks, { appVersion, otherModes }) + timeSection(tasks) + sizeSection(tasks) + qualitySection(tasks) + usageSection(tasks) + rolesSection(tasks) + resourcesSection(tasks) + quitSection(tasks)
    + (quitRows ? quitCompareSection(quitRows) : '') + (trialRuns.length ? trialSection(tasks, trialRuns, trial ?? undefined) : '')
    + '</main></body></html>';
}
