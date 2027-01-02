// bench/lib/stages.cjs: a run's stages from the times of its role runs, as saved runs hold them too, and the batch's progress line.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stagesOf, liveStage, progressLine } = require('../bench/lib/stages.cjs');
const { roleRuns } = require('../bench/lib/usage.cjs');

const SENT = 1_798_863_676_000;
const at = seconds => SENT + seconds * 1000;
const role = (seat, from, to, more) => ({ seat, startedAt: from === null ? null : at(from), endedAt: to === null ? null : at(to), inputTokens: 10, cachedTokens: 20, outputTokens: 1, ...more });
// The run of task 14 the design names, times in seconds since the task was sent.
const RUN = [role('developer', null, 157), role('developer', 118, 147), role('developer#2', 118, 231), role('devops', 118, 217), role('developer', 168, 203), role('reviewer', 212, 258),
  role('reviewer#3', 233, 342), role('developer', 234, 426), role('qa', 248, 359), role('developer#2', 372, 470), role('reviewer', 440, 622)];
const turn = (from, to, output) => ({ startedAt: at(from), completedAt: at(to), tokens: { input: 1, cachedInput: 2, cacheWrite: 3, output } });
const seconds = stages => Object.fromEntries(stages.map(({ name, spans }) => [name, spans.map(span => span.map(ms => ms / 1000))]));

test('plan, build, check, repair and report come out of the saved times, with their members and tokens', () => {
  const stages = stagesOf({ sentAt: SENT, end: at(656), runs: RUN, turns: [turn(3, 120, 100), turn(235, 240, 5), turn(623, 656, 7)], agent: 'claude' });
  assert.deepEqual(seconds(stages), { plan: [[0, 118]], build: [[118, 231]], check: [[212, 359], [440, 622]], repair: [[234, 470]], report: [[622, 656]] });
  const [plan, build, check, repair, report] = stages;
  assert.deepEqual([plan.members, build.members, repair.members], [['orchestrator'], ['developer', 'developer#2', 'devops'], ['developer', 'developer#2', 'orchestrator']]);
  assert.deepEqual([plan.tokens.outputTokens, build.tokens.inputTokens, repair.tokens.outputTokens, report.tokens.outputTokens], [100, 40, 7, 7]);
  assert.deepEqual([check.start, check.end, check.busyMs], [212000, 622000, 329000]);
});

test('solo has one stage, reading before the first builder is planning, and a run cut at its limit ends there', () => {
  const solo = stagesOf({ sentAt: SENT, end: at(90), runs: [role('orchestrator-subagent', 5, 20)], turns: [turn(1, 90, 4)], agent: 'claude' });
  assert.deepEqual([seconds(solo), solo[0].tokens.outputTokens], [{ build: [[0, 90]] }, 5]);
  const planned = stagesOf({ sentAt: SENT, end: at(100), runs: [role('architect', 10, 30), role('developer', 40, null, { readOnly: false, inputTokens: '未知' })] });
  assert.deepEqual([seconds(planned), planned[1].tokens.inputTokens], [{ plan: [[0, 40]], build: [[40, 100]] }, null]);
  assert.equal(stagesOf({ sentAt: SENT, end: null }), null);
});

test('the live stage follows the member begun last, and the progress line says it, the wait for the owner and the hours left', () => {
  assert.equal(liveStage([]), 'plan');
  assert.equal(liveStage([], false), 'build');
  const open = (...roles) => liveStage(roles);
  assert.equal(open(role('developer', 1, null)), 'build');
  assert.equal(open(role('developer', 1, 5), role('reviewer', 6, null)), 'check');
  assert.equal(open(role('developer', 1, 5), role('reviewer', 6, 8), role('developer', 9, null)), 'repair');
  assert.equal(open(role('developer', 1, 5)), 'lead');
  const spec = { task: '20', mode: 'team' }, now = at(14 * 60 + 5), live = { startedAt: SENT, sentAt: SENT, progress: { stage: 'check', waiting: false } };
  const line = more => progressLine({ nth: 7, total: 36, spec, modeName: '团队', live, finished: [], left: [], now, ...more });
  assert.match(line(), /^第 7 \/ 36 次 · 题 20 团队 · 正在检查 · 已 14 分钟 · 还要多久等跑完一次才估得出（\d\d:\d\d 更新）$/);
  const finished = [{ task: '20', mode: 'team', wallMs: 44 * 60000 }, { task: '20', mode: 'solo', wallMs: 90 * 60000 }];
  assert.match(line({ finished, left: [{ task: '20', mode: 'solo' }, { task: '21', mode: 'solo' }] }), /约还要 3\.5 小时/);
  assert.match(line({ live: { ...live, progress: { stage: 'check', waiting: true } } }), /在等主人决定/);
  assert.match(line({ live: null }), /正在准备 · 已 0 分钟/);
});

test('a project without a database has no role runs, so a run that has not begun reads as planning', () => {
  assert.equal(liveStage(roleRuns(__dirname)), 'plan');
});

// bench/run.cjs after the window closed, on a made-up project with a real `node --test`: what a run now leaves in results.json.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterRun, summary } = require('../bench/run.cjs');
const { loadTask } = require('../bench/lib/task.cjs');
const { createProject } = require('../bench/lib/project.cjs');

test('a finished run saves its points, stages, windows and actions, and one that read the answers is void', async t => {
  // Inside a test process a nested `node --test` runs nothing.
  delete process.env.NODE_TEST_CONTEXT;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-after-run-')), write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  write('tasks/90/prompt.md', 'made up');
  write('tasks/90/grade.json', '{"command":"node --test hidden/acceptance.test.js","timeoutSec":60,"time":false}');
  write('tasks/90/starter/package.json', '{"type":"module","scripts":{"test":"node --version"}}');
  write('tasks/90/starter/a.js', 'export const a = 0, b = 0;');
  write('tasks/90/solution/a.js', 'export const a = 1, b = 1;');
  write('tasks/90/hidden/acceptance.test.js', "import test from 'node:test';\nimport assert from 'node:assert';\nimport { a, b } from '../a.js';\n"
    + "test('a is one', () => assert.equal(a, 1));\ntest('b is one', () => assert.equal(b, 1));\n");
  const task = loadTask(path.join(dir, 'tasks'), '90'), project = createProject(task, path.join(dir, 'project')), resultsDir = path.join(dir, 'results', 'one');
  assert.equal(task.grade.time, false);
  write('project/a.js', 'export const a = 1, b = 0;');
  write('claude/projects/' + project.dir.replace(/[^a-zA-Z0-9]/g, '-') + '/lead.jsonl', JSON.stringify({ type: 'assistant', cwd: project.dir,
    message: { model: 'm', content: [{ type: 'tool_use', name: 'Read', input: { file_path: path.join(task.dir, 'solution', 'a.js') } }] } }));
  fs.mkdirSync(resultsDir, { recursive: true });
  const results = { task: '90', mode: 'solo', status: 'done', runId: '20270101-000000-90-solo-0000', sentAt: SENT, finishedAt: at(60), elapsedMs: 60000, limitMs: 3600000, resultsFile: 'r.json' };
  await afterRun({ task, project, resultsDir, profile: path.join(dir, 'profile'), lead: { agent: 'claude', model: 'claude-x' }, stage() {},
    leadTurns: { turns: [turn(1, 60, 9)], messages: [], windows: { lead: 200000 } }, homes: { home: dir, claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex') } }, results);
  assert.deepEqual([results.points.score, results.points.missed, results.grade.passed], [50, ['b is one'], 1]);
  assert.deepEqual([seconds(results.stages), results.stages[0].tokens.outputTokens], [{ build: [[0, 60]] }, 9]);
  assert.match(results.voided, /题库/);
  assert.match(summary(results), /^\[solo\] 90 done（作废）.* · 得分 50 · /);
  assert.equal(fs.readFileSync(path.join(resultsDir, 'solver-actions.jsonl'), 'utf8').trim().split('\n').length, 1);
});
