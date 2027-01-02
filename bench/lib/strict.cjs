// The stricter acceptance a task may have, bench/tasks/<id>/strict/acceptance.test.js: how one finished project is graded with it.
// bench/run.cjs grades every run by it and bench/regrade.cjs grades earlier batches again, both by the same rules: a project is
// graded RUNS times, each time on a fresh copy; one test is one requirement, missed when it does not pass in at least MISSED_AT
// of them. The reference answer has to pass every test first; its tests are the list a project is held to.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDirectory } = require('./task.cjs');
const { copyTree } = require('./project.cjs');
const { grade } = require('./grade.cjs');

const RUNS = 3, MISSED_AT = 2;
const RULES = { runs: RUNS, missedAt: MISSED_AT, requirement: '一条测试算一条要求', atOnce: 1 };
// grade.cjs copies the tests in as <project>/hidden/.
const COMMAND = 'node --test --test-reporter=tap hidden/acceptance.test.js';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

function hashFiles(dir) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(files.map(file => [path.relative(dir, file).replaceAll('\\', '/'), sha256(fs.readFileSync(file))]));
}
const hashTree = dir => sha256(JSON.stringify(hashFiles(dir)));

// One hash over everything of a task that a run uses: what the solver gets, what it is graded by and the reference answer.
const TASK_PARTS = ['prompt.md', 'grade.json', 'starter', 'hidden', 'solution', 'strict'];
const hashTask = dir => sha256(JSON.stringify(TASK_PARTS.map(part => path.join(dir, part))
  .map(part => isDirectory(part) ? hashTree(part) : fs.existsSync(part) ? sha256(fs.readFileSync(part)) : null)));

// The file's own tests in a TAP report, name to passed; a skipped or todo test did not pass. Subtests are indented and left out.
function readTap(output) {
  const tests = new Map();
  for (const [, result, text] of output.matchAll(/^(ok|not ok) \d+ - (.*?)\r?$/gm)) {
    const [name, directive] = text.split(/ # (?=SKIP|TODO)/), key = name.replace(/\\(.)/g, '$1');
    if (tests.has(key)) throw new Error('两条测试同名，分不开：' + key);
    tests.set(key, result === 'ok' && !directive);
  }
  return tests;
}

// Freezes the task's strict tests in `work`; `basis` is what a verdict rests on: the rules, the command and the tests' hashes.
function freezeStrict(task, work, raw) {
  const strict = path.join(work, task.id + '-strict');
  copyTree(path.join(task.dir, 'strict'), strict);
  fs.mkdirSync(raw, { recursive: true });
  return { task, strict, raw, work, basis: { rules: RULES, command: COMMAND, timeoutSec: task.grade.timeoutSec, testFiles: hashFiles(strict) } };
}

// Grades a fresh copy of `source` once; the copy's folder carries only `name`.
async function gradeCopy({ task, strict, raw, work }, source, name, seed) {
  const copy = path.join(work, name), output = path.join(raw, name + '.txt');
  fs.cpSync(source, copy, { recursive: true, filter: from => path.relative(source, from) !== '.git' });
  try {
    const { ms, timedOut } = await grade({ hidden: strict, grade: { command: COMMAND, timeoutSec: task.grade.timeoutSec } }, copy, output, seed);
    return { tests: readTap(fs.readFileSync(output, 'utf8')), ms, timedOut, output };
  } finally { fs.rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

// Grades the reference answer; throws unless it passes every test.
async function gradeReference(place, seed) {
  const { task, raw, work } = place, source = path.join(work, task.id + '-answer');
  copyTree(task.starter, source);
  copyTree(task.solution, source);
  const { tests, timedOut, ms } = await gradeCopy(place, source, 'reference', seed);
  const failed = [...tests].filter(([, passed]) => !passed).map(([name]) => name);
  if (!tests.size || failed.length || timedOut) {
    throw new Error(`题 ${task.id} 的参考答案没有全过，已停止，没有评任何成品${timedOut ? '（超时）' : ''}：\n${failed.join('\n') || '没有读到测试结果'}\n${raw}`);
  }
  return { names: [...tests.keys()], reference: { passed: tests.size, ms } };
}

// The gradings of one project against the task's list of tests; a test that never reported did not pass.
function verdict(names, runs) {
  const failures = names.map(name => ({ name, failed: runs.filter(run => !run.tests.get(name)).length }));
  return {
    missed: failures.filter(({ failed }) => failed >= MISSED_AT).map(({ name }) => name),
    unstable: failures.filter(({ failed }) => failed > 0 && failed < runs.length),
    runs: runs.map(({ tests, ms, timedOut, output }) => ({ passed: names.filter(name => tests.get(name)).length,
      notReported: names.filter(name => !tests.has(name)).length, ms, timedOut, output: path.basename(output) })),
  };
}

// One run's project by the strict tests, for its results.json; null for a task without them. The outputs stay in `raw`.
async function gradeStrict(task, project, raw, seed) {
  if (!isDirectory(path.join(task.dir, 'strict'))) return null;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-strict-'));
  try {
    const place = freezeStrict(task, work, raw), { names, reference } = await gradeReference(place, seed), runs = [];
    for (let nth = 1; nth <= RUNS; nth++) runs.push(await gradeCopy(place, project, String(nth), seed));
    return { ...place.basis, reference, tests: names, ...verdict(names, runs) };
  } finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

module.exports = { RUNS, MISSED_AT, readTap, hashTree, hashTask, freezeStrict, gradeCopy, gradeReference, verdict, gradeStrict };
