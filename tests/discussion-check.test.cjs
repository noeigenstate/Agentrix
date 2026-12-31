// scripts/discussion-check.mjs without a model: the answer key proven on the product itself, what a researcher is given, and the
// three arms, their failures and the stop over a stand-in for both CLIs (bench/discussion/stand-in.cjs).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { CASES, FAULTS, writeCase, writeAnswer } = require('../bench/discussion/cases.cjs');
const { gradeClaims, runExample } = require('../bench/discussion/grade.cjs');

const ROOT = path.join(__dirname, '..'), STAND_IN = path.join(ROOT, 'bench', 'discussion', 'stand-in.cjs');
let cli, lib;
before(async () => {
  [cli, lib] = await Promise.all(['discussion-check.mjs', 'lib/discussion-check.mjs'].map(name => import(pathToFileURL(path.join(ROOT, 'scripts', name)).href)));
});

const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-discussion-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const claimOf = (name, more = {}) => ({ file: FAULTS[name].file, line: 1, rule: FAULTS[name].rules[0], problem: name, example: JSON.stringify(FAULTS[name].example), ...more });
const WRONG = { file: 'src/cli.js', line: 3, rule: '15.2', problem: 'nothing is wrong here', example: JSON.stringify([{ call: 'state' }]) };

test('the command line plans the calls, and refuses what it does not know', () => {
  const plan = cli.options(['--cases', '02,04', '--repeat', '2', '--researchers', '2', '--models', 'claude:opus:high,codex:gpt-6.2-sol:medium', '--dry-run']);
  assert.deepEqual([plan.cases, plan.repeat, plan.dryRun], [['02', '04'], 2, true]);
  assert.deepEqual(plan.models[1], { cli: 'codex', model: 'gpt-6.2-sol', effort: 'medium', text: 'codex:gpt-6.2-sol:medium' });
  assert.match(cli.planText(plan), /= 28 次模型调用/);
  assert.equal(cli.options([]).models.length, 3);
  for (const args of [['--researchers', '1'], ['--repeat', '0'], ['--cases', '99'], ['--models', 'claude:opus:high'], ['--researchers', '2', '--models', 'claude:opus:high,agy:gemini-4-neon:high'],
    ['--researchers', '2', '--models', 'claude:opus:high,codex:opus:high'], ['--researchers', '2', '--models', 'claude:opus:high,claude:opus:most']]) {
    assert.throws(() => cli.options(args), /用法/, args.join(' '));
  }
});

test('each fault of the key shows in its example, alone and in its case, and stands where the key says', async t => {
  const proven = fs.readFileSync(path.join(ROOT, 'bench', 'tasks', '17', 'variants', 'variants.test.js'), 'utf8').replaceAll("\\'", "'");
  assert.deepEqual(Object.values(CASES).flatMap(({ faults }) => faults).sort(), Object.keys(FAULTS).sort());
  for (const id of Object.keys(CASES)) {
    const answer = writeAnswer(path.join(folder(t), 'key'), id);
    for (const { name, file, from, dir } of answer.faults) {
      const { example, wrong, variant } = FAULTS[name], [right, single, broken] = await Promise.all([answer.right, dir, answer.broken].map(product => runExample(product, example)));
      assert.ok(Array.isArray(right), name);
      assert.notDeepEqual(single, right, name);
      assert.notDeepEqual(broken, right, name);
      assert.ok(proven.includes(variant), variant);
      assert.ok(fs.readFileSync(path.join(answer.broken, file), 'utf8').split('\n')[from - 1].includes(wrong.trim().split('\n')[0]), name);
    }
    if (!CASES[id].rewrites) continue;
    for (const { example } of Object.values(FAULTS)) assert.deepEqual(await runExample(answer.broken, example), await runExample(answer.right, example));
  }
});

test('a researcher gets the statement and the product, and nothing that tells the fault', t => {
  const dir = path.join(folder(t), 'project');
  writeCase(dir, '08');
  const files = fs.readdirSync(dir, { recursive: true }).map(name => name.replaceAll('\\', '/')).filter(name => fs.statSync(path.join(dir, name)).isFile());
  assert.deepEqual(files.filter(name => !name.startsWith('src/')).sort(), ['README.md', 'TASK.md', 'bin/makerhall.js', 'package.json']);
  assert.equal(new Set(files.map(name => fs.statSync(path.join(dir, name)).mtimeMs)).size, 1);
  for (const name of files.filter(file => file.endsWith('.js'))) assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /^\s*\/\//m, name);
});

test('a claim counts by its example, else by place and rule, and one fault counts once', async t => {
  const answer = writeAnswer(path.join(folder(t), 'key'), '04'), { from } = answer.faults[1];
  const usage = claimOf('usageRefund', { file: '.\\src\\reports.js', line: from + 2, example: 'not steps' });
  const graded = await gradeClaims([claimOf('sponsorHolds'), claimOf('sponsorHolds', { file: 'src/draft.js' }), usage, { ...usage, line: from + 9 }, { ...usage, rule: '14.5' }, WRONG], answer);
  assert.deepEqual(graded.found, [{ fault: 'sponsorHolds', by: 'example' }, { fault: 'usageRefund', by: 'place' }]);
  assert.deepEqual(graded.claims.map(({ by }) => by), ['example', 'example', 'place', null, null, null]);
  assert.equal(graded.wrong, 3);
});

// Runs case 04 with one Claude and one Codex researcher over the stand-in; `plan` says what each call answers.
function setUp(t, plan, more = {}) {
  const dir = folder(t), out = path.join(dir, 'out'), signals = new EventEmitter();
  fs.mkdirSync(path.join(dir, 'calls'));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan));
  const opts = cli.options(['--cases', '04', '--researchers', '2', '--models', 'claude:opus:high,codex:gpt-6.2-sol:medium', '--out', out]);
  const run = () => lib.runCheck(opts, { signals, log: () => {}, locate: async name => ({ file: process.execPath, prefix: [STAND_IN, name, dir] }), ...more });
  const calls = () => fs.readdirSync(path.join(dir, 'calls')).map(name => JSON.parse(fs.readFileSync(path.join(dir, 'calls', name), 'utf8')));
  return { dir, out, signals, run, calls };
}
const PLAN = { 'research opus': { claims: [claimOf('sponsorHolds'), WRONG] }, 'research gpt-6.2-sol': { claims: [claimOf('usageRefund')] },
  reply: { verdicts: [{ id: '1-2', verdict: 'disproved', evidence: 'src/cli.js 3' }] },
  'summary-alone': { claims: [claimOf('sponsorHolds'), claimOf('usageRefund'), WRONG] }, 'summary-discuss': { claims: [claimOf('sponsorHolds'), claimOf('usageRefund')] } };

test('the three arms: B and C share the first answers, only C has replies, and each arm is graded and costed', async t => {
  const { run, calls, out } = setUp(t, PLAN), { status, rounds: [round] } = await run(), { one, alone, discuss } = round.arms;
  assert.equal(status, 'done');
  assert.deepEqual([one, alone, discuss].map(arm => [arm.status, arm.found.length, arm.wrong]), [['done', 1, 1], ['done', 2, 1], ['done', 2, 0]]);
  assert.deepEqual([one, alone, discuss].map(arm => [arm.inputTokens, arm.cachedTokens, arm.outputTokens]), [[105, 40, 7], [315, 120, 21], [525, 200, 35]]);
  const given = calls(), by = step => given.filter(call => call.step === step);
  assert.equal(given.length, lib.callsPerCase(2));
  assert.deepEqual(['research', 'reply', 'summary-alone', 'summary-discuss'].map(step => by(step).length), [3, 2, 1, 1]);
  assert.ok(by('research').every(call => call.files.join() === 'README.md,TASK.md,bin,package.json,src'));
  assert.deepEqual(by('summary-alone')[0].files, []);
  const [toClaude, toCodex] = ['claude', 'codex'].map(name => by('reply').find(call => call.cli === name));
  assert.ok(toClaude.prompt.includes('"2-1"') && !toClaude.prompt.includes('"1-1"') && toCodex.prompt.includes('"1-2"') && !toCodex.prompt.includes('"2-1"'));
  assert.ok(by('summary-discuss')[0].prompt.includes('src/cli.js 3'));
  assert.equal(toClaude.args[toClaude.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(toCodex.args[toCodex.args.indexOf('--sandbox') + 1], 'read-only');
  assert.match(fs.readFileSync(path.join(out, 'summary.md'), 'utf8'), /\| B 各自研究再汇总 \| 1 \| 2\/2 \| 0 \| 1 \|/);
  await assert.rejects(run(), /已有结果/);
});

test('a failed call fails its arms and is never counted as nothing found', async t => {
  for (const [answer, reason] of [['crash', /exit 3: no more credit/], [{ found: [] }, /does not have the asked form/]]) {
    const { run, calls, out } = setUp(t, { ...PLAN, reply: answer }), { rounds: [{ arms }] } = await run();
    if (answer === 'crash') assert.match(arms.discuss.reason, /reply 1: exit 3/);
    assert.deepEqual([arms.one.status, arms.alone.status, arms.discuss.status, arms.discuss.found], ['done', 'done', 'failed', undefined]);
    assert.equal(calls().filter(call => call.step === 'summary-discuss').length, 0);
    const report = fs.readFileSync(path.join(out, 'summary.md'), 'utf8');
    assert.match(report, reason);
    assert.match(report, /\| 04 \| C 互相反驳再汇总 \| 0\/1 \| 2 \| — \|/);
  }
});

const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async holds => { for (let tries = 0; !holds() && tries < 1000; tries++) await new Promise(resolve => setTimeout(resolve, 20)); return holds(); };

test('a call over its time limit is ended and failed', async t => {
  const { run } = setUp(t, { research: 'hang' }, { limitMs: 600 }), { status, rounds: [{ arms }] } = await run();
  assert.equal(status, 'done');
  assert.ok(Object.values(arms).every(arm => arm.status === 'failed' && /over the time limit/.test(arm.reason)));
});

test('Ctrl+C ends the running call with its children, starts no other and keeps the results', async t => {
  const { dir, out, signals, run, calls } = setUp(t, { research: 'hang' }), checked = run();
  const hanging = () => fs.readdirSync(dir).find(name => name.startsWith('hanging-'));
  assert.ok(await until(hanging));
  const pids = JSON.parse(fs.readFileSync(path.join(dir, hanging()), 'utf8'));
  signals.emit('SIGINT');
  const { rounds: [{ arms }] } = await checked;
  assert.ok(await until(() => !pids.some(isAlive)), 'the call and its child are gone');
  assert.equal(calls().length, 1);
  assert.match(arms.one.reason, /stopped/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'results.json'), 'utf8')).status, 'stopped');
  assert.equal(signals.listenerCount('SIGINT'), 0);
});
