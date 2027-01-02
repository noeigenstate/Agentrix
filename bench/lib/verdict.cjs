// The verdict on two sides, by a rule written into batch.json before the first run: so many runs a side and task, and a difference
// that is both large enough and rare among shuffles of the side labels inside each task. Every time here is at least the limit's for
// a run that hit it. Also the rule that keeps or rolls back one change (bench/README.md).
const STANDARD = { shuffles: 100000, seed: 20270101, chance: 0.025, points: 3, time: 0.9 };
const ITERATION = { runs: 2, again: 1.15, rollBack: 1.2, pointsLost: 5 };
const EPS = 1e-9;

const known = Number.isFinite;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

// kind: 'modes' compares two modes of one build, 'builds' two builds, 'iteration' a change with the last accepted build.
const makeRule = ({ kind, by, base, candidate, mode = null, beside = [], tasks, timeTasks = tasks, runs, writtenAt = new Date().toISOString() }) => ({
  version: 1, writtenAt, kind, by, base, candidate, mode, beside, tasks, timeTasks, runs, ...STANDARD, ...(kind === 'iteration' && { iteration: ITERATION }) });
// A resumed batch keeps its rule; it may not change what is compared, on which tasks or how often.
const sameRule = (a, b) => ['kind', 'by', 'base', 'candidate', 'mode', 'beside', 'tasks', 'timeTasks', 'runs'].every(key => JSON.stringify(a?.[key]) === JSON.stringify(b?.[key]));

// Runs saved before points were: out of the most tests any run of the task reported, so a crashed file does not shrink its own total.
function withScores(rows) {
  const most = new Map();
  for (const { task, hidden } of rows) most.set(task, Math.max(most.get(task) ?? 0, (hidden?.passed ?? 0) + (hidden?.failed ?? 0)));
  return rows.map(row => row.points || row.pointsError || !known(row.hidden?.passed) || !most.get(row.task) ? { ...row, score: row.points?.score ?? null }
    : { ...row, score: row.hidden.passed / most.get(row.task) * 100, oldScore: true });
}

// A run that counts ended by itself or at its limit, was graded and is not void.
const counts = row => !row.voided && ['done', 'timeout'].includes(row.status) && known(row.score) && known(row.timeMs);
const sideOf = (rule, row) => rule.mode && row.mode !== rule.mode ? null : row[rule.by];

// The counted runs of each task, and the slots still missing one.
function cellsOf(rule, rows) {
  const scored = withScores(rows).filter(counts), pick = (task, side) => scored.filter(row => row.task === task && sideOf(rule, row) === side);
  const cells = rule.tasks.map(task => ({ task, base: pick(task, rule.base), candidate: pick(task, rule.candidate) }));
  const gaps = cells.flatMap(({ task, ...sides }) => ['base', 'candidate'].filter(side => rule.runs ? sides[side].length !== rule.runs : !sides[side].length)
    .map(side => ({ task, side: rule[side], have: sides[side].length, want: rule.runs })));
  return { cells, gaps };
}

// A small seeded generator (mulberry32), so the same runs always give the same verdict.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = state + 0x6D2B79F5 >>> 0;
    let t = Math.imul(state ^ state >>> 15, 1 | state);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// Shuffles the side labels inside each task and counts how often chance alone does as well, and as badly, as what was measured.
// A pool: one task's runs, the candidate's first, as [points, log time or null].
function shuffleTest(pools, { shuffles, seed }) {
  const next = random(seed), timed = pools.filter(pool => pool.timed).length;
  const gap = () => {
    let points = 0, time = 0;
    for (const { runs, size, timed: hasTime } of pools) {
      const own = [0, 0], all = [0, 0];
      for (let i = 0; i < runs.length; i++) for (const k of [0, 1]) { all[k] += runs[i][k]; if (i < size) own[k] += runs[i][k]; }
      const differ = k => own[k] / size - (all[k] - own[k]) / (runs.length - size);
      points += differ(0) / pools.length;
      if (hasTime) time += differ(1) / timed;
    }
    return { points, time };
  };
  const real = gap(), high = { points: 0, time: 0 }, low = { points: 0, time: 0 };
  for (let n = 0; n < shuffles; n++) {
    for (const { runs, size } of pools) for (let i = 0; i < size; i++) {
      const j = i + Math.floor(next() * (runs.length - i));
      [runs[i], runs[j]] = [runs[j], runs[i]];
    }
    const one = gap();
    for (const key of ['points', 'time']) { high[key] += one[key] >= real[key] - EPS; low[key] += one[key] <= real[key] + EPS; }
  }
  const share = value => value / shuffles;
  return { points: real.points, ratio: timed ? Math.exp(real.time) : null,
    chance: { morePoints: share(high.points), fewerPoints: share(low.points), faster: share(low.time), slower: share(high.time) } };
}

// A faster side that lost as many points as count as a difference has not won, even where those points may be chance.
function overallOf(points, time, diff, size) {
  if (time === 'better' && diff <= -size + EPS) return 'faster-less-correct';
  if (points === 'better' && time === 'worse') return 'more-correct-slower';
  if (points === 'worse' || time === 'worse') return 'worse';
  return points === 'better' || time === 'better' ? 'better' : 'chance';
}

// Null verdicts while a planned run is missing. `rule.after` marks a rule put on runs that were made without one.
function judge(rule, rows) {
  const { cells, gaps } = cellsOf(rule, rows), full = cells.filter(cell => cell.base.length && cell.candidate.length);
  if (!full.length) return { gaps, tasks: cells, complete: false, points: null, time: null, overall: null };
  const pools = full.map(({ task, base, candidate }) => ({ size: candidate.length, timed: rule.timeTasks.includes(task),
    runs: [...candidate, ...base].map(row => [row.score, Math.log(Math.max(1, row.timeMs))]) }));
  const test = shuffleTest(pools, rule), complete = !gaps.length, { chance } = test;
  const atLimit = side => full.some(cell => rule.timeTasks.includes(cell.task) && cell[side].some(row => row.atLeast));
  const points = !complete ? null : test.points >= rule.points - EPS && chance.morePoints <= rule.chance ? 'better'
    : test.points <= -rule.points + EPS && chance.fewerPoints <= rule.chance ? 'worse' : 'chance';
  const time = !complete || test.ratio === null ? null : test.ratio <= rule.time + EPS && chance.faster <= rule.chance ? 'better'
    : test.ratio >= 1 / rule.time - EPS && chance.slower <= rule.chance ? 'worse' : 'chance';
  const average = side => mean(full.map(cell => mean(cell[side].map(row => row.score))));
  return { gaps, tasks: cells, complete, chance, points: { base: average('base'), candidate: average('candidate'), diff: test.points, verdict: points },
    time: { ratio: test.ratio, verdict: time, atLimit: { base: atLimit('base'), candidate: atLimit('candidate') } },
    overall: complete ? overallOf(points, time, test.points, rule.points) : null };
}

// Whether a change stays, by its two sides' runs: 'keep', 'roll-back', 'again' (a second batch is due) or 'incomplete'.
// The second batch is run for a slower first one and, as the design leaves open, also for one that lost the points.
function decideIteration(rule, rows) {
  const { runs, again, rollBack, pointsLost } = rule.iteration, part = (from, to) => rows.filter(row => row.round > from && row.round <= to);
  const look = (list, count) => judge({ ...rule, runs: count, shuffles: 1 }, list), first = look(part(0, runs), runs);
  const numbers = result => ({ gaps: result.gaps, ratio: result.time?.ratio ?? null, points: result.points?.diff ?? null });
  if (!first.complete) return { decision: 'incomplete', batches: 1, ...numbers(first) };
  const fell = first.points.diff <= -pointsLost + EPS;
  if (!(first.time.ratio > again + EPS) && !fell) return { decision: 'keep', batches: 1, ...numbers(first) };
  if (!part(runs, runs * 2).length) return { decision: 'again', batches: 1, ...numbers(first) };
  const both = look(part(0, runs * 2), runs * 2);
  const back = both.time?.ratio > rollBack + EPS || both.points?.diff <= -pointsLost + EPS;
  return { decision: !both.complete ? 'incomplete' : back ? 'roll-back' : 'keep', batches: 2, ...numbers(both) };
}

module.exports = { STANDARD, ITERATION, makeRule, sameRule, withScores, counts, sideOf, judge, decideIteration };
