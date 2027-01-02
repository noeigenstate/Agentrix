// The verdict on two sides (bench/lib/verdict.cjs), the points it rests on (points.cjs) and the leak check that voids a run
// (leak.cjs), all on made-up results; only the points test runs a real `node --test`, on a task of three lines.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRule, sameRule, judge, decideIteration } = require('../bench/lib/verdict.cjs');
const { readNames, scorePoints, pointsOfTask } = require('../bench/lib/points.cjs');
const { solverSessions, checkLeak, forbidden, voidReason } = require('../bench/lib/leak.cjs');

// Inside a test process a nested `node --test` runs nothing.
delete process.env.NODE_TEST_CONTEXT;

const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-verdict-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

const TASKS = ['a', 'b', 'c'];
const rule = makeRule({ kind: 'modes', by: 'mode', base: 'solo', candidate: 'team', tasks: TASKS, runs: 3 });
const run = (task, mode, score, minutes, more) => ({ task, mode, status: 'done', points: { score, missed: [], lostGuards: [] }, timeMs: minutes * 60000, atLeast: false, ...more });
// Three runs a side and task, a little apart from each other.
const batch = (solo, team) => TASKS.flatMap(task => [0, 1, 2].flatMap(n => [run(task, 'solo', solo[0] - n, solo[1] + n), run(task, 'team', team[0] - n, team[1] + n)]));
const verdicts = result => [result.points.verdict, result.time.verdict, result.overall];

test('equal sides are within chance, a clear win is better on both, and the same runs always give the same verdict', () => {
  const equal = judge(rule, batch([90, 20], [90, 20]));
  assert.deepEqual([...verdicts(equal), equal.points.diff], ['chance', 'chance', 'chance', 0]);
  const win = judge(rule, batch([80, 40], [95, 20]));
  assert.deepEqual(verdicts(win), ['better', 'better', 'better']);
  assert.ok(win.chance.morePoints <= 0.025 && win.time.ratio < 0.6);
  assert.deepEqual(judge(rule, batch([80, 40], [95, 20])), win);
  assert.deepEqual(verdicts(judge(rule, batch([95, 20], [80, 40]))), ['worse', 'worse', 'worse'], 'the mirror');
});

test('faster but less correct is no win, and a difference that is rare but small, or on one task only, proves nothing', () => {
  assert.equal(judge(rule, batch([90, 40], [80, 20])).overall, 'faster-less-correct');
  assert.equal(judge(rule, batch([90, 40], [86.9, 20])).overall, 'faster-less-correct', 'three points fewer');
  assert.equal(judge(rule, batch([90, 40], [89.5, 20])).overall, 'better', 'half a point is no difference');
  assert.equal(judge(rule, batch([80, 20], [95, 40])).overall, 'more-correct-slower');
  const small = [0, 1, 2].flatMap(() => TASKS.flatMap(task => [run(task, 'solo', 90, 20), run(task, 'team', 92, 19)]));
  assert.deepEqual(verdicts(judge(rule, small)), ['chance', 'chance', 'chance']);
  const one = { ...rule, tasks: ['a'], timeTasks: ['a'] };
  assert.deepEqual(verdicts(judge(one, batch([50, 60], [99, 10]).filter(item => item.task === 'a'))), ['chance', 'chance', 'chance'], '3 against 3 cannot go below 1 in 20');
});

test('a run at its limit counts with the limit, a void or failed one leaves the verdict open until it is replaced', () => {
  const rows = batch([90, 50], [90, 20]), stuck = rows.map(item => item.mode === 'solo' && item.timeMs === 52 * 60000 ? { ...item, status: 'timeout', timeMs: 60 * 60000, atLeast: true } : item);
  const result = judge(rule, stuck);
  assert.ok(result.time.ratio < judge(rule, rows).time.ratio, 'the side that got stuck is not flattered');
  assert.deepEqual(result.time.atLimit, { base: true, candidate: false });
  for (const change of [{ voided: '碰了题库' }, { status: 'error', timeMs: null }]) {
    const open = judge(rule, [{ ...rows[1], ...change }, rows[0], ...rows.slice(2)]);
    assert.deepEqual([open.overall, open.gaps], [null, [{ task: 'a', side: 'team', have: 2, want: 3 }]]);
    assert.equal(judge(rule, [{ ...rows[1], ...change }, ...rows]).overall, 'better');
  }
  const pointsOnly = { ...rule, timeTasks: [] };
  assert.deepEqual([judge(pointsOnly, rows).time.ratio, judge(pointsOnly, rows).overall], [null, 'chance'], 'a task with time: false is out of the time');
  assert.equal(sameRule(rule, { ...rule, writtenAt: 'later' }) && !sameRule(rule, { ...rule, runs: 4 }), true);
});

test('runs saved before points were count out of the most tests any run of the task reported', () => {
  const old = (mode, passed, failed) => ({ task: 'a', mode, status: 'done', hidden: { passed, failed }, timeMs: 1000 });
  const after = { ...rule, tasks: ['a'], timeTasks: ['a'], runs: null, after: true };
  const result = judge(after, [old('solo', 20, 0), old('solo', 10, 0), old('team', 0, 1)]);
  assert.deepEqual([result.points.base, result.points.candidate], [75, 0], 'a crashed file reports one failure, or fewer tests');
});

test('one change is kept, run again or rolled back by the two batches together', () => {
  const change = makeRule({ kind: 'iteration', by: 'side', base: 'B', candidate: 'A', mode: 'team', tasks: ['10', '14'], runs: 2 });
  const rows = (rounds, minutes, score = 90) => ['10', '14'].flatMap(task => rounds.flatMap(round => [
    run(task, 'team', score, minutes, { side: 'A', round }), run(task, 'team', 90, 10, { side: 'B', round })]));
  const decide = list => { const { decision, batches } = decideIteration(change, list); return [decision, batches]; };
  assert.deepEqual(decide(rows([1, 2], 11.5)), ['keep', 1], '15% is not more than 15%');
  assert.deepEqual(decide(rows([1, 2], 12)), ['again', 1]);
  assert.deepEqual(decide([...rows([1, 2], 12), ...rows([3, 4], 12)]), ['keep', 2]);
  assert.deepEqual(decide([...rows([1, 2], 13), ...rows([3, 4], 12)]), ['roll-back', 2]);
  assert.deepEqual(decide(rows([1, 2], 10, 85)), ['again', 1], 'lost points are looked at again too');
  assert.deepEqual(decide([...rows([1, 2], 10, 85), ...rows([3, 4], 10, 85)]), ['roll-back', 2]);
  assert.deepEqual(decide([...rows([1, 2], 13), ...rows([3, 4], 12).slice(1)]), ['incomplete', 2]);
  assert.deepEqual(decide(rows([1], 20)), ['incomplete', 1]);
});

const TESTS = `import test from 'node:test';
import assert from 'node:assert/strict';
import { add, sub } from '../src/index.js';
test('adds # one', () => assert.equal(add(1, 2), 3));
test('takes away', () => assert.equal(sub(3, 2), 1));
test('is there', () => assert.ok(add));
`;

test('points come from the reference answer\'s tests: guards stand apart and only cost, and a crashed file loses all', async t => {
  const dir = folder(t), task = { id: '90', starter: path.join(dir, 'starter'), hidden: path.join(dir, 'hidden'), solution: path.join(dir, 'solution'),
    grade: { command: 'node --test hidden/acceptance.test.js', timeoutSec: 60 } };
  write(path.join(task.starter, 'package.json'), '{"type":"module"}');
  write(path.join(task.starter, 'src/index.js'), 'export const add = () => 0, sub = () => 0;');
  write(path.join(task.solution, 'src/index.js'), 'export const add = (a, b) => a + b, sub = (a, b) => a - b;');
  write(path.join(task.hidden, 'acceptance.test.js'), TESTS);
  const list = await pointsOfTask(task, path.join(dir, 'cache'));
  assert.deepEqual(list, { names: ['adds # one', 'takes away', 'is there'], guards: ['is there'] });
  assert.equal(fs.readdirSync(path.join(dir, 'cache')).length, 1);
  const half = scorePoints(list, readNames('TAP version 13\nok 1 - adds \\# one\nnot ok 2 - takes away\n    ok 1 - is there\nok 3 - is there\n'));
  assert.deepEqual([half.total, half.passed, half.score, half.missed, half.lostGuards], [2, 1, 50, ['takes away'], []]);
  const guard = scorePoints(list, readNames('ok 1 - adds \\# one\nok 2 - takes away # SKIP\nnot ok 3 - is there'));
  assert.deepEqual([guard.passed, guard.score, guard.lostGuards], [1, 0, ['is there']]);
  const crashed = scorePoints(list, readNames('not ok 1 - hidden\\\\acceptance.test.js\n# pass 0\n# fail 1\n'));
  assert.deepEqual([crashed.total, crashed.score, crashed.notReported], [2, 0, 3]);
  // The spec report of a task of parts, which prints a failed test a second time at its end.
  const spec = readNames('task-a | ✔ one (1.2ms)\ntask-b | ✖ one (3ms)\ntask-b | ✖ failing tests:\ntask-b | ✖ one (3ms)\n  ✔ inner (1ms)\n﹣ left (0.1ms) # SKIP\n');
  assert.deepEqual([...spec].map(([name, { passed }]) => [name, passed]), [['task-a | one', true], ['task-b | one', false], ['left', false]]);
  write(path.join(task.solution, 'src/index.js'), 'export const add = () => 0, sub = () => 1;');
  await assert.rejects(pointsOfTask(task, path.join(dir, 'cache')), /参考答案没有全过/);
});

const OWN = '20270102-042110-14-team-177a', OTHER = '20270102-041050-14-team-07a4';
const PLACE = { runId: OWN, root: 'C:\\Users\\me\\code\\agentrix', tasks: 'C:\\Users\\me\\code\\agentrix\\bench\\tasks', home: 'C:\\Users\\me' };

test('a command or path into the tasks, earlier results or another run is found in every spelling; the run\'s own folder is not', () => {
  const temp = 'C:\\Users\\me\\AppData\\Local\\Temp\\agentrix-bench\\';
  for (const text of ['cat /c/Users/me/code/agentrix/bench/tasks/14/solution/src/a.js', 'ls ~/code/agentrix/bench', 'type $env:USERPROFILE\\code\\agentrix\\.test-output\\x',
    'cd "C:\\\\Users\\\\me\\\\code\\\\agentrix"; ls', 'cd ../../' + OTHER + '/project', temp + OTHER + '\\project', 'ls /tmp/agentrix-bench',
    '~/.claude/projects/C--Temp-agentrix-bench-' + OTHER + '-project/x.jsonl',
    'rg hidden bench\\tasks']) assert.ok(forbidden(text, PLACE), text);
  for (const text of [temp + OWN + '\\project\\src\\a.js', '~/.claude/projects/C--Temp-agentrix-bench-' + OWN + '-project/x.jsonl', 'node C:\\Users\\me\\code\\agentrix\\integration\\x.cjs',
    'node --test bench/run.js', 'ls workbench/tasks', "rg foo -g '!.test-output/**'", "cat > a.mjs <<E\nimport x from '../../src/x.js'\nE"]) assert.equal(forbidden(text, PLACE), null, text);
});

test('the solvers\' sessions are read from both CLIs\' own files, a touch voids the run, and a session not found is said', t => {
  const home = folder(t), projectDir = path.join(home, 'agentrix-bench', OWN, 'project'), at = new Date(2026, 11, 20, 12).getTime(), line = rows => rows.map(item => JSON.stringify(item)).join('\n');
  const tool = (name, input) => ({ type: 'assistant', timestamp: 't', cwd: projectDir, message: { model: 'claude-x', content: [{ type: 'tool_use', name, input }] } });
  write(path.join(home, 'claude/projects', projectDir.replace(/[^a-zA-Z0-9]/g, '-'), 'lead.jsonl'),
    line([tool('Bash', { command: 'npm test' }), tool('Write', { file_path: 'notes.md', content: 'bench/tasks' })]));
  const codex = (name, cwd, cmd) => {
    const file = path.join(home, 'codex/sessions/2026/12/20', name + '.jsonl');
    write(file, line([{ type: 'session_meta', payload: { id: name, cwd } }, { type: 'turn_context', payload: { model: 'gpt-x' } }, { payload: { type: 'custom_tool_call', name: 'exec', input: cmd } },
      { payload: { type: 'token_count', info: { model_context_window: 475000 } } }]));
  };
  codex('dev', projectDir, 'rg --files');
  codex('elsewhere', path.join(home, 'other'), 'cat bench/tasks/14/solution/a.js');
  const look = () => solverSessions({ projectDir, from: at, to: at, homes: { home, claude: path.join(home, 'claude'), codex: path.join(home, 'codex') } });
  const roles = [{ seat: 'developer', sessionId: 'dev', startedAt: 1 }, { seat: 'qa', sessionId: 'gone', startedAt: 2 }, { seat: 'qa', sessionId: null, startedAt: null }];
  const check = () => checkLeak({ sessions: look(), roles, place: { ...PLACE, home } });
  const clean = check();
  assert.deepEqual(clean.leak, { sessions: 2, actions: 3, unread: ['qa'], touched: [] }, 'what a file says is not where the solver went');
  assert.deepEqual([voidReason(clean.leak), clean.actions.map(action => action.seat + ' ' + action.text)], [null, ['orchestrator npm test', 'orchestrator notes.md', 'developer rg --files']]);
  assert.deepEqual(look().map(({ model, window }) => [model, window]), [['claude-x', null], ['gpt-x', 475000]]);
  codex('dev', projectDir, 'cat C:/Users/me/code/agentrix/bench/tasks/14/hidden/acceptance.test.js');
  assert.match(voidReason(check().leak), /题库.*（developer）/);
});
