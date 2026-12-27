// What the report counts, read from each run's results.json and resources.json. A value nobody recorded stays null and is never estimated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { known, median, readGroups } from '../mode-speed-check-report.mjs';

export { known, median };
export const MODES = ['solo', 'team'];
export const NAMES = { solo: '单兵', team: '团队' };
// The process groups that belong to the app, in stacking order; driver (the test script itself) is never counted.
export const GROUPS = ['window', 'graphics', 'main', 'helpers', 'cli', 'commands'];
export const TOKENS = ['inputTokens', 'cachedTokens', 'outputTokens'];
const SUBAGENT = 'orchestrator-subagent';

const sum = values => values.reduce((total, value) => total + value, 0);
export const mean = values => { const got = values.filter(known); return got.length ? sum(got) / got.length : null; };
export const range = values => { const got = values.filter(known); return got.length ? { min: Math.min(...got), max: Math.max(...got) } : null; };
const maxOf = values => range(values)?.max ?? null;

// Text from a run may name the owner's folder; the report never shows it.
export const scrub = text => String(text ?? '').replaceAll(os.homedir(), '<home>').replace(/([a-z]:[\\/]+users[\\/]+|\/(?:Users|home)\/)[^\\/\s"']+/gi, '<home>');

function readJson(file) {
  try { return { value: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch (error) { return { value: null, problem: error.code === 'ENOENT' ? null : '读不懂 ' + path.basename(file) }; }
}

function readResources(dir) {
  const { value, problem } = readJson(path.join(dir, 'resources.json'));
  if (value && (value.version !== 1 || !Array.isArray(value.samples))) return { resources: null, problem: 'resources.json 的格式不认识' };
  return { resources: value, problem };
}

// The solo and team runs of the targets, each once; other modes and dry runs are left out and counted.
export function loadRuns(targets, root) {
  const seen = new Set(), runs = [];
  let otherModes = 0;
  for (const row of readGroups(targets, { root }).runs) {
    if (row.dir && seen.has(row.dir)) continue;
    seen.add(row.dir);
    const results = row.dir ? readJson(path.join(row.dir, 'results.json')).value : null;
    if (results?.dryRun) continue;
    if (!MODES.includes(row.mode)) { otherModes++; continue; }
    const { resources, problem } = row.dir ? readResources(row.dir) : { resources: null, problem: null };
    runs.push({ ...row, id: row.dir ? path.basename(row.dir) : null, results, resources, problem, stats: resources && resourceStats(resources, row.elapsedMs) });
  }
  return { runs, otherModes };
}

// One group's reading in a sample: a group that is not there had no process (0), a null one was not read.
const reading = (sample, group, key) => sample.groups?.[group] ? sample.groups[group][key] ?? null : 0;

// A series over the samples, the sum of the app's groups. A group that was never read is named in missing and left out;
// a sample where another group could not be read has no total.
export function totals(samples, key) {
  const missing = GROUPS.filter(group => samples.some(sample => sample.groups?.[group]) && samples.every(sample => !sample.groups?.[group] || !known(sample.groups[group][key])));
  const read = GROUPS.filter(group => !missing.includes(group));
  const rows = samples.map(sample => {
    const parts = Object.fromEntries(read.map(group => [group, reading(sample, group, key)]));
    const usable = !!sample.groups && read.length > 0 && Object.values(parts).every(known) && read.some(group => sample.groups[group]);
    return { t: sample.t, parts: usable ? parts : null, total: usable ? sum(Object.values(parts)) : null };
  });
  return { rows, missing };
}

// The part of a run between sending the question and its end.
export function workOf(resources, elapsedMs) {
  const phase = resources.phases?.find(item => item.name === 'work');
  const from = known(phase?.from) ? phase.from : 0;
  return { from, to: known(phase?.to) ? phase.to : known(elapsedMs) ? elapsedMs : maxOf(resources.samples.map(sample => sample.t)) ?? 0 };
}

// Peak, time-weighted average and integral of a series over the work; a hole between samples counts as one interval at most.
function measure(rows, { from, to }, intervalMs) {
  let area = 0, covered = 0, peak = null;
  rows.forEach((row, index) => {
    if (row.t <= from || row.t > to || !known(row.total)) return;
    const since = Math.max(from, rows[index - 1]?.t ?? from), gap = row.t - since;
    const step = known(intervalMs) && gap > intervalMs * 5 ? intervalMs : gap;
    area += row.total * step; covered += step; peak = Math.max(peak ?? 0, row.total);
  });
  return { peak, average: covered ? area / covered : null, area: covered ? area : null, coverage: to > from ? covered / (to - from) : 0 };
}

export function resourceStats(resources, elapsedMs) {
  const { samples, intervalMs } = resources, work = workOf(resources, elapsedMs);
  const cpu = totals(samples, 'cpu'), memory = totals(samples, 'memMB');
  const of = rows => measure(rows, work, intervalMs);
  const system = key => of(samples.map(sample => ({ t: sample.t, total: sample.system?.[key] ?? null })));
  const cpuUse = of(cpu.rows), memoryUse = of(memory.rows);
  const during = samples.filter(sample => sample.t > work.from && sample.t <= work.to);
  const gpu = during.map(sample => { const got = GROUPS.map(group => sample.groups?.[group]?.gpuMB).filter(known); return got.length ? sum(got) : null; });
  return { cpuPeak: cpuUse.peak, cpuAverage: cpuUse.average, cpuSeconds: known(cpuUse.area) ? cpuUse.area / 100 / 1000 : null, coverage: cpuUse.coverage,
    memoryPeak: memoryUse.peak, memoryAverage: memoryUse.average, gpuPeak: maxOf(gpu), systemCpu: system('cpu'), systemMemory: system('memUsedMB'),
    missing: { cpu: cpu.missing, memMB: memory.missing }, processes: resources.seen?.total ?? null };
}

const done = run => run.status === 'done' && known(run.elapsedMs);
const hiddenTotal = run => known(run.hidden.passed) && known(run.hidden.failed) ? run.hidden.passed + run.hidden.failed : null;
export const graded = run => hiddenTotal(run) > 0;
// Only a run that passed every hidden test did the task; the others' times are shown but never compared.
export const solved = run => done(run) && graded(run) && run.hidden.failed === 0;

// One mode's runs of one task. missed: ended as done without passing every hidden test, or never graded.
function side(runs) {
  const finished = runs.filter(done), right = finished.filter(solved), times = right.map(run => run.elapsedMs), marked = runs.filter(graded);
  const measured = runs.filter(run => run.stats), stat = key => median(measured.map(run => run.stats[key]));
  const cpuRuns = measured.filter(run => known(run.stats.cpuSeconds)), cpuSolved = cpuRuns.filter(solved).length;
  const middle = median((right.length ? right : finished).map(run => run.elapsedMs));
  const near = list => [...list].sort((a, b) => Math.abs((a.elapsedMs ?? Infinity) - middle) - Math.abs((b.elapsedMs ?? Infinity) - middle))[0] ?? null;
  return { runs, finished: finished.length, solved: right.length, missed: finished.filter(run => !solved(run)), time: median(times), times: range(times),
    passed: marked.length ? sum(marked.map(run => run.hidden.passed)) : null, tests: marked.length ? sum(marked.map(hiddenTotal)) : null, graded: marked.length,
    cpuPeak: stat('cpuPeak'), cpuAverage: stat('cpuAverage'), cpuSeconds: stat('cpuSeconds'), memoryPeak: stat('memoryPeak'), memoryAverage: stat('memoryAverage'),
    gpuPeak: stat('gpuPeak'), processes: stat('processes'),
    // What a task done right cost: everything the mode's recorded runs burnt, failed ones too, over the ones that passed every hidden test.
    cpuPerDone: cpuSolved ? sum(cpuRuns.map(run => run.stats.cpuSeconds)) / cpuSolved : null,
    exitMs: median(runs.map(run => run.resources?.afterQuit?.exitMs ?? null)), exits: range(runs.map(run => run.resources?.afterQuit?.exitMs)),
    typical: near(right) ?? near(finished) ?? runs[0] ?? null, measured: near(measured.filter(solved)) ?? near(measured) };
}

// excluded, undecided: { task: why its times are not compared, or are but name no winner }. size: how many hidden tests a task has, set before anyone ran it.
export function byTask(runs, { excluded = {}, undecided = {} } = {}) {
  const ids = [...new Set(runs.map(run => run.task))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  return ids.map(task => {
    const own = runs.filter(run => run.task === task);
    return { task, excluded: excluded[task] ?? null, undecided: undecided[task] ?? null, size: maxOf(own.filter(graded).map(hiddenTotal)),
      ...Object.fromEntries(MODES.map(mode => [mode, side(own.filter(run => run.mode === mode))])) };
  });
}

// Which side is faster and by how much, from the runs that did the task right; null when a side has none. Under 5% apart counts as even. overlap: both sides have several runs and their ranges meet.
export function faster(solo, team) {
  if (!known(solo.time) || !known(team.time) || !solo.time || !team.time) return null;
  const ratio = solo.time / team.time, times = Math.max(ratio, 1 / ratio);
  const overlap = solo.solved > 1 && team.solved > 1 && solo.times.min <= team.times.max && team.times.min <= solo.times.max;
  return { winner: times < 1.05 ? null : ratio > 1 ? 'team' : 'solo', times, overlap };
}

// The tasks with a comparable time, smallest first, and those larger than every task the team did not win. top: the largest such task's size.
export function sizeOrder(tasks) {
  const order = tasks.filter(item => known(item.size)).sort((a, b) => a.size - b.size), found = order.filter(item => against(item));
  const top = maxOf(found.filter(item => against(item).winner !== 'team').map(item => item.size)), above = found.filter(item => item.size > (top ?? 0));
  return { order, top, above, below: found.filter(item => !above.includes(item)) };
}

// faster for a task, null when its times are not to be compared.
export function against(item) {
  const found = item.excluded ? null : faster(item.solo, item.team);
  return found && item.undecided ? { ...found, winner: null } : found;
}

// The tasks both sides did right at least three times, enough to tell a difference from chance.
export const repeated = tasks => tasks.filter(item => !item.excluded && MODES.every(mode => item[mode].solved >= 3));

// Both sides' sum of a per-task value over the tasks where both have it, so neither side answers for a task the other skipped.
export function paired(tasks, read) {
  const both = tasks.filter(item => known(read(item.solo)) && known(read(item.team)));
  return both.length ? { tasks: both.map(item => item.task), solo: sum(both.map(item => read(item.solo))), team: sum(both.map(item => read(item.team))) } : null;
}

const partsOf = run => {
  const usage = run.results?.usage;
  if (!usage?.orchestrator) return [];
  return [{ ...usage.orchestrator, who: 'lead' }, ...(usage.runs ?? []).map(item => ({ ...item, who: item.seat === SUBAGENT ? 'lead' : 'role' }))];
};

// Tokens to do each paired task once: per task the mean of a mode's runs, added up over the tasks both modes have usage for.
// Rows are one mode, one of lead (with its own sub-agents) or role, and one model family.
export function usageRows(tasks) {
  const both = tasks.filter(item => MODES.every(mode => item[mode].runs.some(run => partsOf(run).length))), rows = new Map();
  let unread = 0;
  for (const item of both) for (const mode of MODES) {
    const runs = item[mode].runs.filter(run => partsOf(run).length);
    for (const part of runs.flatMap(partsOf)) {
      if (TOKENS.some(key => !known(part[key]))) unread++;
      const key = [mode, part.who, part.family].join(' ');
      if (!rows.has(key)) rows.set(key, { mode, who: part.who, family: part.family ?? '其他', inputTokens: 0, cachedTokens: 0, outputTokens: 0 });
      for (const token of TOKENS) if (known(part[token])) rows.get(key)[token] += part[token] / runs.length;
    }
  }
  return { tasks: both.map(item => item.task), rows: [...rows.values()], unread };
}

// The role runs of one team run as lanes over the time since the question was sent, a seat's overlapping runs in lanes of their own.
export function timeline(run) {
  const { sentAt, finishedAt, team, usage } = run.results ?? {}, all = usage?.runs ?? [];
  const timed = all.filter(item => known(item.startedAt) && known(item.endedAt) && item.endedAt >= item.startedAt).sort((a, b) => a.startedAt - b.startedAt);
  if (!known(sentAt) || !timed.length) return null;
  const nameOf = seat => {
    if (seat === SUBAGENT) return '总指挥的子代理';
    const [base, copy] = String(seat).split('#');
    return (team?.roles?.find(role => role.seat === base)?.name ?? base) + (copy ? ' ' + copy : '');
  };
  const seats = new Map(), edges = [];
  for (const item of timed) {
    const bar = { from: item.startedAt - sentAt, to: item.endedAt - sentAt, family: item.family };
    if (!seats.has(item.seat)) seats.set(item.seat, []);
    const lanes = seats.get(item.seat), lane = lanes.find(list => list.at(-1).to <= bar.from);
    if (lane) lane.push(bar); else lanes.push([bar]);
    edges.push([bar.from, 1], [bar.to, -1]);
  }
  let now = 0, most = 0;
  const steps = edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([t, change]) => { now += change; most = Math.max(most, now); return { t, n: now }; });
  const end = Math.max(known(finishedAt) ? finishedAt - sentAt : 0, ...timed.map(item => item.endedAt - sentAt));
  const busy = sum(timed.map(item => item.endedAt - item.startedAt)), active = sum(steps.map((step, index) => step.n ? steps[index + 1].t - step.t : 0));
  return { lanes: [...seats].flatMap(([seat, lanes]) => lanes.map((bars, index) => ({ name: index ? '' : nameOf(seat), bars }))), steps, most, end,
    count: timed.length, untimed: all.length - timed.length, busy, average: active ? busy / active : 0 };
}

// What still ran after the app was asked to quit, by process number and start time (a number is reused); the last look decides.
export function leftovers(run) {
  const checks = run.resources?.afterQuit?.checks;
  if (!checks?.length) return null;
  const ordered = [...checks].sort((a, b) => a.afterMs - b.afterMs), found = new Map();
  for (const check of ordered) for (const item of (check.left ?? []).filter(process => process.group !== 'driver')) {
    const key = item.pid + ' ' + item.startedAt;
    found.set(key, { ...item, run, lastSeen: check.afterMs, stayed: check === ordered.at(-1) });
  }
  return { lastCheck: ordered.at(-1).afterMs, items: [...found.values()], stayed: [...found.values()].filter(item => item.stayed).length };
}

// What the numbers cannot say for themselves, all optional: about (a line under the title), headline (the conclusion in one sentence), three maps of
// task to words (excluded: why its times are not compared, undecided: why they name no winner, remarks: what happened in its runs), trial: { title, points }.
export function loadNotes(file) {
  let notes;
  try { notes = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error('说明文件读不了：' + error.message); }
  const words = value => typeof value === 'string' && value.trim() !== '', { about, headline, excluded = {}, undecided = {}, remarks = {}, trial, ...rest } = notes ?? {};
  const right = notes && !Array.isArray(notes) && !Object.keys(rest).length && [about, headline].every(value => value === undefined || words(value))
    && [excluded, undecided, remarks].every(map => map && typeof map === 'object' && !Array.isArray(map) && Object.values(map).every(words))
    && (trial === undefined || words(trial?.title) && Array.isArray(trial.points) && trial.points.every(words));
  if (!right) throw new Error('说明文件的内容不对，只能有 about、headline（各一句话），excluded、undecided、remarks（题号对应一句话），以及 trial（title 和 points）');
  return { about: about ?? null, headline: headline ?? null, excluded, undecided, remarks, trial: trial ?? null };
}

// The separate quitting test: rows of { situation, quit, before: { n, memMB }, after: { n, memMB } }, before being the released version.
export function loadQuitCompare(file) {
  let rows;
  try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error('退出对照文件读不了：' + error.message); }
  const right = row => row?.situation && row.quit && [row.before, row.after].every(side => known(side?.n) && known(side.memMB));
  if (!Array.isArray(rows) || !rows.length || !rows.every(right)) throw new Error('退出对照文件的内容不对，每行要有情形、退出方式，以及修复前后的进程数和内存');
  return rows;
}

// By situation, the ways of quitting that left the same number before and the same number after as one group.
// A group that left nothing either time is dropped, and a situation without any other is named in clean.
export function quitGroups(rows) {
  const found = new Map();
  for (const row of rows) {
    const groups = found.get(row.situation) ?? found.set(row.situation, new Map()).get(row.situation), key = row.before.n + '/' + row.after.n;
    if (!groups.has(key)) groups.set(key, { before: row.before.n, after: row.after.n, rows: [] });
    groups.get(key).rows.push(row);
  }
  const all = [...found].map(([situation, groups]) => ({ situation, groups: [...groups.values()].filter(group => group.before || group.after) }));
  return { left: all.filter(item => item.groups.length), clean: all.filter(item => !item.groups.length).map(item => item.situation) };
}
