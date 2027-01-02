// Grades finished benchmark projects again with a task's stricter acceptance, bench/tasks/<id>/strict/acceptance.test.js.
// The rules are bench/lib/strict.cjs's, fixed before any project is graded; the reference answer has to pass every test first.
// A project already graded by the same tests keeps its verdict, so a later batch is graded without touching the earlier ones.
// Copies are graded one at a time, so no two share a port or the processor, under random numbers matched to their runs at the end.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadTask, isDirectory } = require('./lib/task.cjs');
const { RUNS, MISSED_AT, readTap, hashTree, freezeStrict, gradeCopy, gradeReference, verdict } = require('./lib/strict.cjs');

const GROUPS = { solo: '单兵', team173: '1.7.3 团队', teamBeta: '试验版团队', team174: '1.7.4 团队', team174r2: '1.7.4 第二版', team174rc: '1.7.4 发布候选' };
const BATCHES = [{ folder: 'v173-solo-team', team: 'team173' }, { folder: 'v174b1-team', team: 'teamBeta' }, { folder: 'v174b2', team: 'team174' },
  { folder: 'v174b2r2', team: 'team174r2' }, { folder: 'v174b2r3', team: 'team174rc' }];

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const saveJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

// The seed the run was graded by; a run saved before seeds were has none, and its tests draw their own.
function storedSeed(dir) {
  const file = path.join(dir, 'results.json');
  return fs.existsSync(file) ? readJson(file).seed : undefined;
}

// Every run of the task the batches name, with the group its result belongs to.
function finishedRuns(root, id) {
  return BATCHES.flatMap(({ folder, team }) => readJson(path.join(root, '.test-output/mode-speed', folder, 'batch.json')).runs
    .filter(run => run.task === id)
    .map(run => {
      const project = path.join(root, run.dir, 'project');
      if (!isDirectory(project)) throw new Error('找不到成品 ' + project);
      return { group: run.mode === 'solo' ? 'solo' : team, version: run.app.version, round: run.round, dir: run.dir, seed: storedSeed(path.join(root, run.dir)), project };
    }));
}

// Freezes the task's strict tests, records their hashes, and grades the reference answer; throws unless it passes every test.
async function prepare(root, out, work, id) {
  const task = loadTask(path.join(root, 'bench/tasks'), id), startedAt = new Date().toISOString();
  const place = freezeStrict(task, work, path.join(out, 'raw', id + '-' + startedAt.replace(/\D/g, '')));
  const before = { task: id, startedAt, ...place.basis };
  saveJson(path.join(out, 'before', id + '.json'), before);
  return { ...place, before, ...await gradeReference(place) };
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
    const { project, seed } = sealed.get(number);
    graded.get(number).push(await gradeCopy(ready, project, `${number}-${nth}`, seed));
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
