// bench/regrade.cjs on a small made-up task: real copies graded by a real `node --test`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { regrade, readTap } = require('../bench/regrade.cjs');
const { afterRun, summary } = require('../bench/run.cjs');
const { loadTask } = require('../bench/lib/task.cjs');
const { createProject } = require('../bench/lib/project.cjs');

// Inside a test process a nested `node --test` runs nothing.
delete process.env.NODE_TEST_CONTEXT;

const STRICT = `import test from 'node:test';
import assert from 'node:assert/strict';
import { add, half, steady } from '../src/index.js';
test('adds | #1', () => assert.equal(add(1, 2), 3));
test('halves', () => assert.equal(half(4), 2));
test('steady', () => assert.ok(steady()));
`;
const GOOD = 'export const add = (a, b) => a + b, half = n => n / 2, steady = () => true;\n';

function fixture(t, { strict = STRICT, solution = GOOD, products }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-regrade-test-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const task = 'bench/tasks/90/';
  write(task + 'prompt.md', 'made up');
  write(task + 'grade.json', '{"command":"unused","timeoutSec":60}');
  write(task + 'hidden/unused.js', '');
  write(task + 'starter/package.json', '{"type":"module"}');
  write(task + 'solution/src/index.js', solution);
  write(task + 'strict/acceptance.test.js', strict);
  const runs = { 'v173-solo-team': [], 'v174b1-team': [], v174b2: [], v174b2r2: [], v174b2r3: [] };
  for (const [i, { batch, mode, source }] of products.entries()) {
    const dir = '.test-output/bench/run-' + i;
    write(dir + '/project/package.json', '{"type":"module"}');
    write(dir + '/project/src/index.js', typeof source === 'function' ? source(root) : source);
    runs[batch].push({ task: '90', mode, round: 1, app: { version: batch }, dir });
  }
  for (const [batch, list] of Object.entries(runs)) write(`.test-output/mode-speed/${batch}/batch.json`, JSON.stringify({ runs: list }));
  return root;
}

// `steady` fails in the first `times` gradings, counted in a file outside the graded copy.
const shaky = (name, times) => root => `import fs from 'node:fs';
const file = ${JSON.stringify(path.join(root, name))};
export const add = (a, b) => a + b, half = n => n / 2;
export const steady = () => { fs.appendFileSync(file, 'x'); return fs.readFileSync(file, 'utf8').length > ${times}; };
`;

test('two failures of three are a miss, one is only unstable, and a project that does not load misses everything', async t => {
  const root = fixture(t, { products: [
    { batch: 'v173-solo-team', mode: 'solo', source: GOOD.replace('n / 2', 'n') },
    { batch: 'v173-solo-team', mode: 'solo', source: shaky('one', 1) },
    { batch: 'v173-solo-team', mode: 'team', source: shaky('two', 2) },
    { batch: 'v174b1-team', mode: 'team', source: 'export const add = ;' },
  ] });
  const lines = [], file = await regrade(['90'], { root, log: line => lines.push(line) });
  const result = JSON.parse(fs.readFileSync(path.join(root, '.test-output/strict/90.json'), 'utf8'));
  const names = ['adds | #1', 'halves', 'steady'];
  assert.deepEqual(result.tests, names);
  assert.deepEqual(result.products.map(({ group, missed, unstable }) => [group, missed, unstable]), [
    ['solo', ['halves'], []],
    ['solo', [], [{ name: 'steady', failed: 1 }]],
    ['team173', ['steady'], [{ name: 'steady', failed: 2 }]],
    ['teamBeta', names, []],
  ]);
  const before = JSON.parse(fs.readFileSync(path.join(root, '.test-output/strict/before/90.json'), 'utf8'));
  assert.match(before.testFiles['acceptance.test.js'], /^[0-9a-f]{64}$/);
  assert.equal(lines.length, 1 + 4 * 3);
  assert.doesNotMatch(lines.join('\n'), /solo|team|单兵|团队|run-\d/);
  assert.deepEqual(fs.readdirSync(path.join(root, '.test-output/bench/run-0/project')).sort(), ['package.json', 'src']);
  const report = fs.readFileSync(file, 'utf8');
  for (const line of ['| 90 | 3 | 单兵 | 2 | 0.50 | 1 |', '| 90 | 3 | 1.7.3 团队 | 1 | 1.00 | 0 |', '| 90 | 3 | 试验版团队 | 1 | 3.00 | 0 |',
    '| adds \\| #1 | 0/2 | 0/1 | 1/1 |', '| 单兵 | run-1 | steady | 1/3 | 否 |', '| 1.7.3 团队 | run-2 | steady | 2/3 | 是 |']) assert.ok(report.includes(line), line);
});

test('a later batch is graded as its own group and the earlier verdicts stay; changed tests grade everything again', async t => {
  const root = fixture(t, { products: [
    { batch: 'v173-solo-team', mode: 'team', source: GOOD.replace('n / 2', 'n') }, { batch: 'v174b2', mode: 'team', source: GOOD }] });
  const batch = path.join(root, '.test-output/mode-speed/v174b2/batch.json'), later = fs.readFileSync(batch, 'utf8');
  const grade = async () => {
    const lines = [];
    await regrade(['90'], { root, log: line => lines.push(line) });
    return { graded: lines.length - 1, products: JSON.parse(fs.readFileSync(path.join(root, '.test-output/strict/90.json'), 'utf8')).products };
  };
  fs.writeFileSync(batch, '{"runs":[]}');
  const first = await grade();
  fs.writeFileSync(batch, later);
  const second = await grade();
  assert.equal(second.graded, 3);
  assert.deepEqual(second.products[0], first.products[0]);
  assert.deepEqual(second.products.map(({ group, missed }) => [group, missed]), [['team173', ['halves']], ['team174', []]]);
  assert.notEqual(second.products[0].raw, second.products[1].raw);
  fs.appendFileSync(path.join(root, 'bench/tasks/90/strict/acceptance.test.js'), '// changed\n');
  assert.equal((await grade()).graded, 6);
});

test('a reference answer that fails a test stops everything before a project is graded', async t => {
  const root = fixture(t, { solution: GOOD.replace('n / 2', 'n'), products: [{ batch: 'v173-solo-team', mode: 'solo', source: GOOD }] });
  await assert.rejects(regrade(['90'], { root, log() {} }), /参考答案没有全过[^]*halves/);
  assert.deepEqual(fs.readdirSync(path.join(root, '.test-output/strict')).sort(), ['before', 'raw']);
  const [raw] = fs.readdirSync(path.join(root, '.test-output/strict/raw'));
  assert.deepEqual(fs.readdirSync(path.join(root, '.test-output/strict/raw', raw)), ['reference.txt']);
});

test('skipped and todo tests did not pass, subtests are left out, and two tests of one name are refused', () => {
  assert.deepEqual([...readTap('ok 1 - a \\# b\r\n    ok 1 - inner\nok 2 - c # SKIP later\nnot ok 3 - d # TODO\nnot ok 4 - e\n')],
    [['a # b', true], ['c', false], ['d', false], ['e', false]]);
  assert.throws(() => readTap('ok 1 - a\nok 2 - a\n'), /同名/);
});

// What bench/run.cjs does once the window closed, on a made-up project the solver left with `source` in it.
async function gradedRun(root, name, source, seed) {
  const task = loadTask(path.join(root, 'bench/tasks'), '90'), resultsDir = path.join(root, name), stages = [], results = { task: '90', mode: 'solo', status: 'done' };
  fs.mkdirSync(resultsDir);
  const project = createProject(task, path.join(root, name + '-project'));
  fs.mkdirSync(path.join(project.dir, 'src'));
  fs.writeFileSync(path.join(project.dir, 'src/index.js'), source);
  await afterRun({ task, seed, project, resultsDir, profile: path.join(root, 'profile'), leadTurns: null, stage: stage => stages.push(stage) }, results);
  return { results, resultsDir, stages, project };
}

test('every run is graded by strict/ on its own copies; a task without it records none, and strict tests that do not hold end nothing', async t => {
  t.mock.method(console, 'error', () => {});
  const root = fixture(t, { products: [] }), strict = path.join(root, 'bench/tasks/90/strict');
  const { results, resultsDir, stages, project } = await gradedRun(root, 'one', GOOD.replace('n / 2', 'n'));
  assert.deepEqual([results.strict.missed, results.strict.tests, results.strict.reference.passed, results.strict.runs.map(run => run.passed)],
    [['halves'], ['adds | #1', 'halves', 'steady'], 3, [2, 2, 2]]);
  assert.deepEqual(fs.readdirSync(path.join(resultsDir, 'strict-output')).sort(), ['1.txt', '2.txt', '3.txt', 'reference.txt']);
  assert.deepEqual([stages, fs.readdirSync(project.dir).sort()], [['更严验收'], ['.git', 'package.json', 'src']]);
  assert.match(summary(results), / · 更严验收 漏 1 \/ 3 · /);
  assert.deepEqual((await gradedRun(root, 'broken', 'export const add = ;')).results.strict.missed, ['adds | #1', 'halves', 'steady']);
  fs.appendFileSync(path.join(strict, 'acceptance.test.js'), "test('never', () => assert.fail());\n");
  const failed = (await gradedRun(root, 'two', GOOD)).results;
  assert.match(failed.strict.error, /参考答案没有全过[^]*never/);
  assert.deepEqual([failed.status, 'error' in failed], ['done', false]);
  fs.rmSync(strict, { recursive: true });
  assert.equal((await gradedRun(root, 'three', GOOD)).results.strict, null);
});

test('the run\'s seed reaches the grading commands alone, never the solver\'s npm test, and regrading uses the stored one', async t => {
  t.mock.method(console, 'error', () => {});
  const before = process.env.BENCH_SEED;
  process.env.BENCH_SEED = '7';
  t.after(() => { if (before === undefined) delete process.env.BENCH_SEED; else process.env.BENCH_SEED = before; });
  const noted = root => `import fs from 'node:fs';
export const add = (a, b) => a + b, half = n => n / 2;
export const steady = () => { fs.appendFileSync(${JSON.stringify(path.join(root, 'seeds'))}, process.env.BENCH_SEED + ' '); return true; };`;
  const root = fixture(t, { products: [{ batch: 'v174b2', mode: 'team', source: noted }] }), task = path.join(root, 'bench/tasks/90');
  const seeds = () => { const text = fs.readFileSync(path.join(root, 'seeds'), 'utf8'); fs.rmSync(path.join(root, 'seeds')); return text; };
  fs.writeFileSync(path.join(task, 'grade.json'), '{"command":"node hidden/unused.js","timeoutSec":60}');
  fs.writeFileSync(path.join(task, 'hidden/unused.js'), "console.log('seed ' + process.env.BENCH_SEED);");
  fs.writeFileSync(path.join(task, 'starter/package.json'), '{"type":"module","scripts":{"test":"node seen.js"}}');
  fs.writeFileSync(path.join(task, 'starter/seen.js'), "console.log('seed ' + process.env.BENCH_SEED);");
  const { resultsDir } = await gradedRun(root, 'seeded', noted(root), 41), output = name => fs.readFileSync(path.join(resultsDir, name), 'utf8');
  assert.match(output('grade-output.txt'), /^seed 41\b/);
  assert.match(output('npm-test-output.txt'), /^seed undefined\b/m);
  assert.equal(seeds(), '41 41 41 ');
  await regrade(['90'], { root, log() {} });
  assert.equal(seeds(), 'undefined undefined undefined ', 'a run without a stored seed draws its own');
  fs.writeFileSync(path.join(root, '.test-output/bench/run-0/results.json'), '{"seed":42}');
  fs.rmSync(path.join(root, '.test-output/strict/90.json'));
  await regrade(['90'], { root, log() {} });
  assert.equal(seeds(), '42 42 42 ');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.test-output/strict/90.json'), 'utf8')).products[0].seed, 42);
});
