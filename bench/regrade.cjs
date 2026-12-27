// Grades finished benchmark projects again with a task's stricter acceptance, bench/tasks/<id>/strict/acceptance.test.js.
// The rules are fixed before any project is graded: every project is graded RUNS times, each time on a fresh copy; one test is one
// requirement, missed when it does not pass in at least MISSED_AT of them. The reference answer has to pass every test first.
// A project already graded by the same tests keeps its verdict, so a later batch is graded without touching the earlier ones.
// Copies are graded one at a time, so no two share a port or the processor, under random numbers matched to their runs at the end.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadTask, isDirectory } = require('./lib/task.cjs');
const { copyTree } = require('./lib/project.cjs');
const { grade } = require('./lib/grade.cjs');

const RUNS = 3, MISSED_AT = 2;
const RULES = { runs: RUNS, missedAt: MISSED_AT, requirement: '一条测试算一条要求', atOnce: 1 };
// grade.cjs copies the tests in as <project>/hidden/.
const COMMAND = 'node --test --test-reporter=tap hidden/acceptance.test.js';
const GROUPS = { solo: '单兵', team173: '1.7.3 团队', teamBeta: '试验版团队', team174: '1.7.4 团队', team174r2: '1.7.4 第二版', team174rc: '1.7.4 发布候选' };
const BATCHES = [{ folder: 'v173-solo-team', team: 'team173' }, { folder: 'v174b1-team', team: 'teamBeta' }, { folder: 'v174b2', team: 'team174' },
  { folder: 'v174b2r2', team: 'team174r2' }, { folder: 'v174b2r3', team: 'team174rc' }];

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const saveJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

function hashFiles(dir) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(files.map(file => [path.relative(dir, file).replaceAll('\\', '/'), sha256(fs.readFileSync(file))]));
}
const hashTree = dir => sha256(JSON.stringify(hashFiles(dir)));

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

// Every run of the task the batches name, with the group its result belongs to.
function finishedRuns(root, id) {
  return BATCHES.flatMap(({ folder, team }) => readJson(path.join(root, '.test-output/mode-speed', folder, 'batch.json')).runs
    .filter(run => run.task === id)
    .map(run => {
      const project = path.join(root, run.dir, 'project');
      if (!isDirectory(project)) throw new Error('找不到成品 ' + project);
      return { group: run.mode === 'solo' ? 'solo' : team, version: run.app.version, round: run.round, dir: run.dir, project };
    }));
}

// Grades a fresh copy of `source` once; the copy's folder carries only `name`.
async function gradeCopy({ task, strict, raw, work }, source, name) {
  const copy = path.join(work, name), output = path.join(raw, name + '.txt');
  fs.cpSync(source, copy, { recursive: true, filter: from => path.relative(source, from) !== '.git' });
  try {
    const { ms, timedOut } = await grade({ hidden: strict, grade: { command: COMMAND, timeoutSec: task.grade.timeoutSec } }, copy, output);
    return { tests: readTap(fs.readFileSync(output, 'utf8')), ms, timedOut, output };
  } finally { fs.rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

// Freezes the task's strict tests, records their hashes, and grades the reference answer; throws unless it passes every test.
async function prepare(root, out, work, id) {
  const task = loadTask(path.join(root, 'bench/tasks'), id), startedAt = new Date().toISOString();
  const place = { task, strict: path.join(work, id + '-strict'), raw: path.join(out, 'raw', id + '-' + startedAt.replace(/\D/g, '')), work };
  copyTree(path.join(task.dir, 'strict'), place.strict);
  fs.mkdirSync(place.raw, { recursive: true });
  const before = { task: id, startedAt, rules: RULES, command: COMMAND, timeoutSec: task.grade.timeoutSec, testFiles: hashFiles(place.strict) };
  saveJson(path.join(out, 'before', id + '.json'), before);
  const reference = path.join(work, id + '-answer');
  copyTree(task.starter, reference);
  copyTree(task.solution, reference);
  const { tests, timedOut, ms } = await gradeCopy(place, reference, 'reference');
  const failed = [...tests].filter(([, passed]) => !passed).map(([name]) => name);
  if (!tests.size || failed.length || timedOut) {
    throw new Error(`题 ${id} 的参考答案没有全过，已停止，没有评任何成品${timedOut ? '（超时）' : ''}：\n${failed.join('\n') || '没有读到测试结果'}\n${place.raw}`);
  }
  return { ...place, before, names: [...tests.keys()], reference: { passed: tests.size, ms } };
}

// Three gradings of one project against the task's list of tests; a test that never reported did not pass.
function verdict(names, runs) {
  const failures = names.map(name => ({ name, failed: runs.filter(run => !run.tests.get(name)).length }));
  return {
    missed: failures.filter(({ failed }) => failed >= MISSED_AT).map(({ name }) => name),
    unstable: failures.filter(({ failed }) => failed > 0 && failed < runs.length),
    runs: runs.map(({ tests, ms, timedOut, output }) => ({ passed: names.filter(name => tests.get(name)).length,
      notReported: names.filter(name => !tests.has(name)).length, ms, timedOut, output: path.basename(output) })),
  };
}

// The products of the task's last result, each with the folder of its raw output; none when other tests or rules graded them.
function gradedBefore(file, before) {
  if (!fs.existsSync(file)) return [];
  const last = readJson(file), basis = ({ rules, command, testFiles }) => JSON.stringify([rules, command, testFiles]);
  return basis(last) === basis(before) ? last.products.map(product => ({ raw: last.raw, ...product })) : [];
}

async function regradeTask(root, out, ready, log) {
  const { before, names, reference } = ready, id = before.task, file = path.join(out, id + '.json');
  const raw = path.relative(root, ready.raw).replaceAll('\\', '/');
  const kept = gradedBefore(file, before), known = new Set(kept.map(product => product.dir));
  const sealed = new Map(finishedRuns(root, id).filter(run => !known.has(run.dir)).map(run => [crypto.randomBytes(4).toString('hex'), { ...run, hash: hashTree(run.project) }]));
  const queue = [...sealed.keys()].flatMap(number => Array.from({ length: RUNS }, (_, i) => ({ number, nth: i + 1, order: crypto.randomUUID() })))
    .sort((a, b) => a.order < b.order ? -1 : 1);
  const graded = new Map([...sealed.keys()].map(number => [number, []]));
  for (const [i, { number, nth }] of queue.entries()) {
    graded.get(number).push(await gradeCopy(ready, sealed.get(number).project, `${number}-${nth}`));
    log(`题 ${id}  ${i + 1}/${queue.length}  编号 ${number} 第 ${nth} 次评完`);
  }
  const products = [...sealed].map(([number, { project, hash, ...run }]) => {
    if (hashTree(project) !== hash) throw new Error('评分期间原成品变了，结果作废：' + run.dir);
    return { raw, number, ...run, hash, ...verdict(names, graded.get(number)) };
  });
  const result = { ...before, finishedAt: new Date().toISOString(), raw, reference, tests: names, products: [...kept, ...products] };
  saveJson(file, result);
}

const row = cells => `| ${cells.join(' | ')} |`;
const table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');
const cell = text => text.replaceAll('|', '\\|');

// The summary of every task graded so far, so a task graded later joins the earlier ones.
function summary(results) {
  const groups = Object.keys(GROUPS), of = (result, group) => result.products.filter(product => product.group === group);
  const overview = results.flatMap(result => groups.map(group => {
    const products = of(result, group), missed = products.reduce((sum, product) => sum + product.missed.length, 0);
    return [result.task, result.tests.length, GROUPS[group], products.length, ...products.length
      ? [(missed / products.length).toFixed(2), products.filter(product => !product.missed.length).length] : ['—', '—']];
  }));
  const parts = ['# 更严验收的重评结果', `每个成品评 ${RUNS} 次，同一条至少 ${MISSED_AT} 次不过才算漏；一条测试算一条要求。`,
    table(['题', '要求数', '组', '份数', '平均漏几条', '整题全对几份'], overview)];
  for (const result of results) {
    const unstable = result.products.flatMap(product => product.unstable.map(({ name, failed }) =>
      [GROUPS[product.group], product.dir.split('/').at(-1), cell(name), `${failed}/${RUNS}`, failed >= MISSED_AT ? '是' : '否']));
    parts.push(`## 题 ${result.task}：每条测试漏的份数`, table(['测试', ...groups.map(group => GROUPS[group])], result.tests.map(name =>
      [cell(name), ...groups.map(group => {
        const products = of(result, group);
        return products.length ? `${products.filter(product => product.missed.includes(name)).length}/${products.length}` : '—';
      })])), `### 题 ${result.task}：不稳定（几次里有过有不过）`,
      unstable.length ? table(['组', '成品', '测试', '不过次数', '算漏'], unstable) : '没有。');
  }
  return parts.join('\n\n') + '\n';
}

async function regrade(ids, { root = path.join(__dirname, '..'), log = console.log } = {}) {
  const out = path.join(root, '.test-output/strict'), work = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-regrade-'));
  try {
    const ready = [];
    for (const id of ids) {
      ready.push(await prepare(root, out, work, id));
      log(`题 ${id}  参考答案 ${ready.at(-1).names.length} 条全过`);
    }
    for (const task of ready) await regradeTask(root, out, task, log);
  } finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  const results = fs.readdirSync(out).filter(name => name.endsWith('.json')).sort().map(name => readJson(path.join(out, name)));
  const file = path.join(out, 'summary.md');
  fs.writeFileSync(file, summary(results));
  return file;
}

if (require.main === module) {
  const ids = [...new Set(process.argv.slice(2))];
  if (!ids.length) { console.error('用法：node bench/regrade.cjs <题号> [题号…]'); process.exitCode = 1; }
  else regrade(ids).then(file => console.log(file), error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { regrade, readTap };
