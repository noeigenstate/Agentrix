// bench/regrade.cjs on a small made-up task: real copies graded by a real `node --test`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { regrade, readTap } = require('../bench/regrade.cjs');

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
