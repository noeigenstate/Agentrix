// A run's points: the total is the list of tests the reference answer passes, so a test file that crashes loses its points
// instead of shrinking the total. Tests the untouched starter passes already are guards: listed apart, each lost one takes a point away.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomic } = require('../../electron/atomic-write.cjs');
const { copyTree } = require('./project.cjs');
const { grade } = require('./grade.cjs');
const { hashTree } = require('./strict.cjs');

// A top-level test in a TAP or spec report; a task of several parts prints "<part> | " before each line.
const LINE = /^((?:[\w.-]+ \| )?)(?:(ok|not ok) \d+ - (.*)|(✔|✖|﹣) (.*?) \(\d+(?:\.\d+)?ms\)(.*))$/;
const DIRECTIVE = / # (?:SKIP|TODO)/;

// The grading command, asked for TAP where it is plain `node --test`: there a project's own output cannot break a test's line.
const namedGrade = task => ({ ...task, grade: { ...task.grade,
  command: task.grade.command.replace(/^node --test (?!.*--test-reporter)/, 'node --test --test-reporter=tap ') } });

// Name to { passed, times }. The spec report prints a failed test twice; one failure is enough, and skipped or todo is no pass.
function readNames(output) {
  const tests = new Map();
  for (const text of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const line = text.match(LINE);
    if (!line) continue;
    const [, part, tap, tapName, mark, specName, rest] = line;
    const name = part + (tap ? tapName.split(DIRECTIVE)[0].replace(/\\(.)/g, '$1') : specName), known = tests.get(name);
    const passed = (tap === 'ok' || mark === '✔') && !DIRECTIVE.test(tap ? tapName : rest);
    tests.set(name, { passed: passed && known?.passed !== false, times: (known?.times ?? 0) + 1 });
  }
  return tests;
}

async function gradeNames(task, work, name, parts, seed) {
  const dir = path.join(work, name), output = path.join(work, name + '.txt');
  for (const part of parts) copyTree(part, dir);
  const run = await grade(namedGrade(task), dir, output, seed);
  return { run, tests: readNames(fs.readFileSync(output, 'utf8')) };
}

// The task's tests and which of them are guards; throws when the reference answer does not pass every one.
async function listPoints(task, seed) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-points-'));
  try {
    const { run, tests } = await gradeNames(task, work, 'reference', [task.starter, task.solution], seed);
    const off = [...tests].filter(([, { passed, times }]) => !passed || times > 1).map(([name]) => name);
    if (!tests.size || off.length || run.failed || run.timedOut) throw new Error('题 ' + task.id + ' 的参考答案没有全过，或有同名测试，算不了分：' + off.join('；'));
    const names = [...tests.keys()], starter = (await gradeNames(task, work, 'starter', [task.starter], seed)).tests;
    const guards = names.filter(name => starter.get(name)?.passed);
    if (guards.length === names.length) throw new Error('题 ' + task.id + ' 的起始项目已经全过，没有可得的分');
    return { names, guards };
  } finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

// The same list, kept in `cache` for as long as the task's files stay the same: a starter can take a minute to grade.
// Its seed comes from those files too, so the same files always give the same guards.
async function pointsOfTask(task, cache) {
  const parts = [task.starter, task.hidden, task.solution].map(hashTree);
  const key = crypto.createHash('sha256').update(JSON.stringify([...parts, task.grade.command])).digest('hex').slice(0, 16);
  const file = path.join(cache, task.id + '-' + key + '.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = await listPoints(task, Number.parseInt(key.slice(0, 7), 16));
  writeFileAtomic(file, JSON.stringify(list, null, 2) + '\n');
  return list;
}

// One project's points out of 100; a test that never reported did not pass.
function scorePoints({ names, guards }, tests) {
  const isGuard = new Set(guards), lost = name => !tests.get(name)?.passed;
  const scored = names.filter(name => !isGuard.has(name)), missed = scored.filter(lost), lostGuards = guards.filter(lost);
  return { total: scored.length, passed: scored.length - missed.length, missed, guards: guards.length, lostGuards,
    notReported: names.filter(name => !tests.has(name)).length,
    score: Math.max(0, scored.length - missed.length - lostGuards.length) / scored.length * 100 };
}

module.exports = { namedGrade, readNames, pointsOfTask, scorePoints };
