// What a run spent its time on: plan, build, check, repair, report. Worked out from the times of the role runs and the lead's
// turns, which results.json and lead-turns.json have always held, so runs saved before this file can be read too.
const { turnUsage, reportedSum, TOKENS } = require('./usage.cjs');

const STAGES = { plan: '计划', build: '制作', check: '检查', repair: '修复', report: '收尾' };
const NOW = { plan: '正在计划', build: '正在制作', check: '正在检查', repair: '正在修复', lead: '总指挥正在处理交回的结果' };
const SUBAGENT = 'orchestrator-subagent';
// The seats that only read, for runs saved before `readOnly` was.
const READERS = ['product', 'architect', 'designer', 'researcher', 'reviewer', 'qa', 'security'];

const finite = Number.isFinite;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const onlyReads = run => run.readOnly ?? READERS.includes(String(run.seat).split(/[#/]/)[0]);

// The started role runs in order, each with its stage. Reading before the first builder is planning; building once a check began is repair.
function withStages(runs) {
  const roles = runs.filter(run => run.seat !== SUBAGENT && finite(run.startedAt)).sort((a, b) => a.startedAt - b.startedAt);
  const firstBuild = roles.find(run => !onlyReads(run))?.startedAt ?? Infinity;
  const firstCheck = roles.find(run => onlyReads(run) && run.startedAt >= firstBuild)?.startedAt ?? Infinity;
  return roles.map(run => ({ ...run, stage: onlyReads(run) ? run.startedAt < firstBuild ? 'plan' : 'check' : run.startedAt > firstCheck ? 'repair' : 'build' }));
}

// Overlapping times joined, so members working side by side are not counted twice.
function joined(spans) {
  const out = [];
  for (const [from, to] of spans.filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0])) {
    if (out.length && from <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], to);
    else out.push([from, to]);
  }
  return out;
}

// The stages in order, times in ms since the task was sent: start, end, the spans worked in, members and tokens. Stages may
// overlap. A lead's turn belongs to the stage begun last when it started. Null without a start and an end.
function stagesOf({ sentAt, end, runs = [], turns = [], agent = null }) {
  if (!finite(sentAt) || !finite(end)) return null;
  const roles = withStages(runs).map(run => ({ ...run, endedAt: Math.min(finite(run.endedAt) ? run.endedAt : end, end) }));
  const parts = Object.fromEntries(Object.keys(STAGES).map(name => [name, { spans: [], members: new Set(), rows: [] }]));
  const first = roles[0]?.startedAt, last = Math.max(...roles.map(run => run.endedAt));
  if (!roles.length) parts.build.spans.push([sentAt, end]);
  else {
    parts.plan.spans.push([sentAt, roles.find(run => run.stage !== 'plan')?.startedAt ?? first]);
    parts.report.spans.push([last, end]);
  }
  for (const run of roles) {
    parts[run.stage].spans.push([run.startedAt, run.endedAt]);
    parts[run.stage].members.add(run.seat);
    parts[run.stage].rows.push(run);
  }
  const at = time => !roles.length ? 'build' : !finite(time) || time < first ? 'plan' : time >= last ? 'report' : roles.findLast(run => run.startedAt <= time).stage;
  const lead = [...turns.map(turn => ({ startedAt: turn.startedAt, ...turnUsage(turn, agent) })), ...runs.filter(run => run.seat === SUBAGENT)];
  for (const row of lead) {
    parts[at(row.startedAt)].members.add('orchestrator');
    parts[at(row.startedAt)].rows.push(row);
  }
  return Object.entries(parts).flatMap(([name, { spans, members, rows }]) => {
    const times = joined(spans).map(span => span.map(time => time - sentAt));
    if (!times.length) return [];
    return [{ name, start: times[0][0], end: times.at(-1)[1], spans: times, busyMs: times.reduce((sum, [from, to]) => sum + to - from, 0),
      members: [...members], tokens: Object.fromEntries(TOKENS.map(key => [key, reportedSum(rows.map(row => count(row[key])))])) }];
  });
}

// What a run is doing now, from its role runs as recorded so far.
function liveStage(runs, conductor = true) {
  if (!conductor) return 'build';
  const roles = withStages(runs);
  return roles.length ? roles.findLast(run => !finite(run.endedAt))?.stage ?? 'lead' : 'plan';
}

const middle = values => values.sort((a, b) => a - b)[values.length >> 1] ?? null;
// How long a run is likely to take in all, from the finished ones most like it; null before the first has finished.
const likely = (spec, finished) => [run => run.task === spec.task && run.mode === spec.mode, run => run.task === spec.task, () => true]
  .map(alike => middle(finished.filter(alike).map(run => run.wallMs).filter(finite))).find(value => value !== null) ?? null;
const span = ms => ms < 3600000 ? Math.max(1, Math.round(ms / 60000)) + ' 分钟' : Math.round(ms / 360000) / 10 + ' 小时';

// The line on top of summary.md while a batch runs. `live` is the current run's results.json so far; `left` the runs after it.
function progressLine({ nth, total, spec, modeName, live, finished, left, now = Date.now() }) {
  const doing = live?.progress ? live.progress.waiting ? '**在等主人决定**' : NOW[live.progress.stage] : live?.sentAt ? '刚发出题目' : '正在准备';
  const times = [spec, ...left].map(item => likely(item, finished)), known = times.every(value => value !== null);
  const spent = live?.startedAt ? now - live.startedAt : 0;
  const rest = known ? '约还要 ' + span(Math.max(60000, times[0] - spent) + times.slice(1).reduce((sum, value) => sum + value, 0)) : '还要多久等跑完一次才估得出';
  const clock = new Date(now), two = value => String(value).padStart(2, '0');
  return `第 ${nth} / ${total} 次 · 题 ${spec.task} ${modeName} · ${doing} · 已 ${live?.sentAt ? Math.floor((now - live.sentAt) / 60000) : 0} 分钟 · ${rest}`
    + `（${two(clock.getHours())}:${two(clock.getMinutes())} 更新）`;
}

module.exports = { STAGES, stagesOf, liveStage, progressLine };
