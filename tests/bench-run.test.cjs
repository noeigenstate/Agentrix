// bench/lib/driver.cjs with real processes: a bench run's GUI lock and its window do not outlive a driver that was ended
// from outside (a model's `taskkill /F /IM node.exe` ended one mid-run, and the next run then waited on its lock).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { alive, lockOwner, releaseDeadLock, driverEnv, watchDriver, NOTE_FILE } = require('../bench/lib/driver.cjs');

const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-driver-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};

// A real process that runs until killed, the way a driver runs during a run.
function driver(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => child.kill());
  return { pid: child.pid, end: () => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGKILL'); }) };
}

const until = async (check, timeout = 5000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (check()) return true;
  return false;
};

test('a lock left by a bench driver that was ended is removed; a running holder, an older or another holder keeps its lock', async t => {
  const dir = folder(t), file = path.join(dir, 'gui-probe.lock');
  assert.equal(releaseDeadLock(file), null);
  const run = driver(t), text = lockOwner('20261211-101618-06-team-d686', run.pid) + ' 2026-12-11T10:16:20.964Z\n';
  fs.writeFileSync(file, text);
  assert.deepEqual(releaseDeadLock(file), { held: text.trim() });
  assert.ok(fs.existsSync(file));
  await run.end();
  assert.deepEqual(releaseDeadLock(file), { released: text.trim(), runId: '20261211-101618-06-team-d686', pid: run.pid });
  assert.equal(fs.existsSync(file), false);
  for (const other of ['bench 20261211-101618-06-team-d686 2026-12-11T10:16:20.964Z\n', 'real roles 2026-12-11T10:16:20.964Z\n']) {
    fs.writeFileSync(file, other);
    assert.deepEqual(releaseDeadLock(file), { held: other.trim() });
    assert.equal(fs.readFileSync(file, 'utf8'), other);
  }
});

test('the window quits once its driver is gone, notes why in the results folder, and exits if the quit hangs', async t => {
  const dir = folder(t), run = driver(t), env = driverEnv(dir, run.pid), calls = [];
  let checks = 0;
  assert.deepEqual(env, { BENCH_DRIVER_PID: String(run.pid), BENCH_DRIVER_NOTE: path.join(dir, NOTE_FILE) });
  const stop = watchDriver({ pid: Number(env.BENCH_DRIVER_PID), note: env.BENCH_DRIVER_NOTE, every: 20, grace: 50,
    quit: () => calls.push('quit'), exit: code => calls.push('exit ' + code), isAlive: pid => { checks += 1; return alive(pid); } });
  t.after(stop);
  assert.ok(await until(() => checks >= 3), 'the watcher looked at the running driver');
  assert.deepEqual(calls, []);
  await run.end();
  assert.ok(await until(() => calls.length === 2), 'quit and exit after the driver ended: ' + calls);
  assert.deepEqual(calls, ['quit', 'exit 1']);
  const note = JSON.parse(fs.readFileSync(env.BENCH_DRIVER_NOTE, 'utf8'));
  assert.equal(note.driverPid, run.pid);
  assert.match(note.reason, /驱动进程已不在/);
});

// bench/run.cjs's command line and bench/lib/profile.cjs's isolated profile: --same-model puts every seat on the
// orchestrator's model, effort and speed in the copy only, --solo-agent picks the solo lead, and nothing changes without them.
const { options: parsed, summary } = require('../bench/run.cjs');
const { prepareProfile, templateLead, seatsOffLead, leadMismatch } = require('../bench/lib/profile.cjs');
// The orchestrator of the stand-in real template below, which solo and team runs take unless the command line names another.
const LEAD_MODEL = 'claude-fable-5-2';
const DEFAULT_LEAD = { agent: 'claude', model: LEAD_MODEL, effort: 'medium', fast: false };
const options = args => parsed(args, () => DEFAULT_LEAD);

test('--same-model runs a team named team-same, recorded as same-as-lead; without it the run is the template team', () => {
  const base = { task: '05', conductor: true, dryRun: false, lead: DEFAULT_LEAD, tasks: path.resolve(__dirname, '..', 'bench', 'tasks'),
    sourceProfile: path.resolve('real') };
  // run-list.sh passes "05 team --same-model" unquoted, so the shell splits it into these arguments.
  assert.deepEqual(options(['05', 'team', '--same-model', '--source-profile', 'real']),
    { ...base, mode: 'team-same', sameModel: true, seatModels: 'same-as-lead' });
  assert.deepEqual(options(['05', 'team', '--source-profile', 'real']), { ...base, mode: 'team', sameModel: false, seatModels: 'template' });
  assert.equal(options(['05', 'solo', '--source-profile', 'real']).mode, 'solo');
  assert.throws(() => options(['05', 'solo', '--same-model']), /--same-model 只用于 team/);
  assert.throws(() => options(['05', 'team-same']), /用法/);
});

// bench/lib/program.cjs: --app names a packaged program, whose version is read from its own files; without it a run uses this checkout.
const { programOf, appPathOf, programText } = require('../bench/lib/program.cjs');

test('--app takes a packaged program and its version; without it the run is of this checkout, and what is not one is refused', async t => {
  const dir = folder(t), file = path.join(dir, 'Agentrix.exe'), packed = path.join(dir, 'packed');
  assert.equal(options(['05', 'team', '--source-profile', 'real', '--app', file]).app, file);
  assert.equal('app' in options(['05', 'team', '--source-profile', 'real']), false);
  const { version } = require('../package.json'), root = path.resolve(__dirname, '..');
  assert.deepEqual([programOf(), appPathOf(programOf())], [{ version, path: root, packaged: false }, root]);
  assert.throws(() => programOf(file), /--app 要是打包好的/);
  fs.writeFileSync(file, '');
  assert.throws(() => programOf(file), /resources\/app\.asar/);
  fs.mkdirSync(packed);
  fs.writeFileSync(path.join(packed, 'package.json'), JSON.stringify({ version: '0.1.2' }));
  await require('@electron/asar').createPackage(packed, path.join(dir, 'resources', 'app.asar'));
  assert.deepEqual([programOf(file), appPathOf(programOf(file))], [{ version: '0.1.2', path: file, packaged: true }, path.join(dir, 'resources', 'app.asar')]);
  assert.equal(programText(programOf(file)), 'Agentrix 0.1.2，安装包 ' + file);
});

// bench/lib/seed.cjs: what the random parts of a task's hidden tests are drawn from.
const { drawSeed, gradingSeed, withoutSeed } = require('../bench/lib/seed.cjs');

test('--seed is a run\'s grading seed; a batch\'s gives every mode of a round the same one and each round and task another', () => {
  const seeded = (...flags) => options(['05', 'team', '--source-profile', 'real', ...flags]);
  assert.deepEqual([seeded('--seed', '0').seed, seeded('--seed', '2147483647').seed, 'seed' in seeded()], [0, 2147483647, false]);
  for (const seed of ['', '-1', '1.5', 'x', '2147483648']) assert.throws(() => seeded('--seed=' + seed), /--seed/, seed);
  assert.equal(gradingSeed(7, '20', 1), gradingSeed(7, '20', 1));
  const seeds = [gradingSeed(7, '20', 1), gradingSeed(7, '20', 2), gradingSeed(7, '21', 1), gradingSeed(8, '20', 1), drawSeed()];
  assert.equal(new Set(seeds).size, 5);
  for (const seed of seeds) assert.equal(seeded('--seed', String(seed)).seed, seed);
  assert.deepEqual(withoutSeed({ PATH: 'p', BENCH_SEED: '1', Bench_Seed: '2' }), { PATH: 'p' });
});

test('tasks 20 and 21 take their own variable first, then BENCH_SEED, and draw without either', () => {
  for (const [id, own, args] of [['20', 'TIDEWELL_SEED', '() => ({}), () => {}'], ['21', 'SPLITBOOK_SEED', "() => {}, 'node:fs'"]]) {
    const kit = require('node:url').pathToFileURL(path.join(__dirname, '..', 'bench', 'tasks', id, 'hidden', 'kit.js')).href;
    const used = given => {
      const env = { ...withoutSeed(process.env), ...given };
      delete env.NODE_TEST_CONTEXT;
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', `import { point } from '${kit}'; point('x', ${args});`], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return Number(run.stdout.match(new RegExp(own + '=(\\d+)'))[1]);
    };
    assert.deepEqual([used({ BENCH_SEED: '5' }), used({ BENCH_SEED: '5', [own]: '6' })], [5, 6]);
    assert.notEqual(used({}), used({}));
  }
});

test('--solo-agent picks the solo lead\'s CLI, model, effort and speed; the default lead keeps the plain solo run', () => {
  const solo = (...flags) => options(['05', 'solo', '--source-profile', 'real', ...flags]);
  for (const flags of [[], ['--solo-agent', 'claude'], ['--solo-agent', 'claude', '--solo-model', LEAD_MODEL]]) {
    assert.deepEqual([solo(...flags).mode, solo(...flags).lead], ['solo', DEFAULT_LEAD], flags.join(' '));
  }
  assert.deepEqual([solo('--solo-agent', 'codex').mode, solo('--solo-agent', 'codex').lead], ['solo-codex', { agent: 'codex', model: 'gpt-6.2-sol' }]);
  assert.deepEqual(solo('--solo-agent', 'agy', '--solo-model', 'gemini-4-carbon', '--effort', 'high', '--no-fast').lead,
    { agent: 'agy', model: 'gemini-4-carbon', effort: 'high', fast: false });
  assert.equal(solo('--solo-agent', 'agy').lead.model, 'gemini-4-neon');
  const claude = solo('--solo-agent', 'claude', '--effort', 'low', '--fast');
  assert.deepEqual([claude.mode, claude.lead, claude.conductor], ['solo-claude', { ...DEFAULT_LEAD, effort: 'low', fast: true }, false]);
  assert.throws(() => solo('--solo-agent', 'gemini'), /--solo-agent 只能是/);
  assert.throws(() => solo('--solo-agent', 'codex', '--solo-model', 'claude-opus-5-5'), /不归 codex 运行/);
  assert.throws(() => solo('--solo-agent', 'agy', '--solo-model', 'gpt-6.2-sol'), /不归 agy 运行/);
  assert.throws(() => solo('--solo-agent', 'codex', '--effort', 'xhigh'), /--effort 只能是/);
  assert.throws(() => solo('--solo-agent', 'codex', '--fast', '--no-fast'), /只能选一个/);
  assert.throws(() => solo('--effort', 'high'), /要和 --solo-agent 一起用/);
  assert.throws(() => solo('--solo-model', 'gpt-6.2-sol'), /要和 --solo-agent 一起用/);
  assert.throws(() => options(['05', 'team', '--solo-agent', 'codex']), /只用于 solo/);
});

const TEMPLATE = { conductor: false, order: ['developer', 'backend', 'qa'], roles: {
  orchestrator: { model: 'claude-fable-5-2', effort: 'medium', fast: false },
  developer: { model: 'gpt-6.2-sol', effort: 'medium', fast: true, enabled: true },
  backend: { model: 'gpt-6.2-sol', effort: 'high', fast: true, ultracode: true, enabled: true, name: '后端' },
  reviewer: { enabled: true }, qa: { model: 'sonnet', effort: 'high', enabled: true }, researcher: { model: 'gpt-6.2-sol', effort: 'high', fast: true } } };

function realProfile(t, template) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-profile-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const source = path.join(dir, 'real'), file = path.join(source, 'routing-settings.json');
  fs.mkdirSync(source, { mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ routing: { template, local: { x: 1 } }, seatDefaultModels: { developer: 'gpt-6.2-sol' } }), { mode: 0o600 });
  const written = () => JSON.parse(fs.readFileSync(path.join(dir, 'profile', 'routing-settings.json'), 'utf8')).routing.template;
  return { source, profile: path.join(dir, 'profile'), file, text: fs.readFileSync(file, 'utf8'), written };
}

test('--same-model sets every seat of the copied template to the lead\'s model, effort and speed and keeps their other fields', t => {
  const real = realProfile(t, TEMPLATE);
  const lead = { model: LEAD_MODEL, effort: 'medium', fast: false };
  const { template } = prepareProfile(real.source, real.profile, true, { sameModel: true });
  assert.deepEqual(real.written(), template);
  assert.deepEqual(template, { ...TEMPLATE, conductor: true, roles: { orchestrator: lead, developer: { ...lead, enabled: true },
    backend: { ...lead, enabled: true, name: '后端' }, reviewer: { ...lead, enabled: true }, qa: { ...lead, enabled: true }, researcher: lead } });
  assert.equal(fs.readFileSync(real.file, 'utf8'), real.text, 'the real profile is only read');
});

test('solo and team run on the orchestrator the real template names now: its model, effort and speed', t => {
  const real = realProfile(t, TEMPLATE);
  assert.deepEqual(templateLead(real.source), DEFAULT_LEAD);
  const [solo, team] = ['solo', 'team'].map(mode => parsed(['05', mode, '--source-profile', real.source]));
  assert.deepEqual([solo.lead, team.lead, solo.mode], [DEFAULT_LEAD, DEFAULT_LEAD, 'solo']);
  const other = realProfile(t, { roles: { orchestrator: { model: 'gpt-6.2-sol', effort: 'high' } } });
  assert.deepEqual(parsed(['05', 'solo', '--source-profile', other.source]).lead, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
  const unnamed = realProfile(t, { roles: {} });
  assert.throws(() => templateLead(unnamed.source), /没有写总指挥的模型/);
  assert.throws(() => templateLead(path.join(real.source, 'missing')), /读不了/);
});

test('without --same-model the copied template keeps every seat as the real one has it', t => {
  const real = realProfile(t, TEMPLATE);
  const { template } = prepareProfile(real.source, real.profile, true);
  assert.deepEqual(template, { ...TEMPLATE, conductor: true, roles: { ...TEMPLATE.roles, orchestrator: { ...TEMPLATE.roles.orchestrator, model: LEAD_MODEL } } });
  assert.deepEqual(prepareProfile(real.source, real.profile, false, { sameModel: false }).template.roles, template.roles);
});

test('--developers runs a team named team-wide with that many developer seats, the copies inheriting the developer', t => {
  const wide = options(['05', 'team', '--developers', '4', '--source-profile', 'real']);
  assert.deepEqual([wide.mode, wide.developers, wide.seatModels], ['team-wide', 4, 'template']);
  assert.equal('developers' in options(['05', 'team', '--source-profile', 'real']), false);
  assert.throws(() => options(['05', 'solo', '--developers', '4']), /--developers 只用于/);
  assert.throws(() => options(['05', 'team', '--same-model', '--developers', '4']), /--developers 只用于/);
  for (const count of ['1', '7', '2.5', 'x']) assert.throws(() => options(['05', 'team', '--developers', count]), /--developers/, count);
  const real = realProfile(t, { ...TEMPLATE, roles: { ...TEMPLATE.roles, 'x-developer-1': { from: 'qa', name: '测试 2' } } });
  const { roles } = prepareProfile(real.source, real.profile, true, { developers: 3 }).template;
  assert.deepEqual(roles, { ...TEMPLATE.roles, orchestrator: { ...TEMPLATE.roles.orchestrator, model: LEAD_MODEL },
    'x-developer-1': { from: 'qa', name: '测试 2' }, 'x-developer-2': { from: 'developer', name: '开发 2' },
    'x-developer-3': { from: 'developer', name: '开发 3' } });
});

test('a template without a developer seat gains one on the lead\'s model, and a seat it leaves out stays out', t => {
  const real = realProfile(t, { roles: { orchestrator: { model: LEAD_MODEL, effort: 'high' }, qa: { enabled: true } } });
  const { roles } = prepareProfile(real.source, real.profile, true, { sameModel: true }).template;
  assert.deepEqual(roles, { orchestrator: { effort: 'high', model: LEAD_MODEL }, qa: { enabled: true, model: LEAD_MODEL, effort: 'high' },
    developer: { model: LEAD_MODEL, effort: 'high' } });
});

test('every seat the app resolved is checked against the lead, the non-builder seats too', () => {
  const lead = { seat: 'orchestrator', agent: 'claude', model: LEAD_MODEL, effort: 'medium', fast: false };
  const same = { seat: 'developer', agent: 'claude', model: LEAD_MODEL, effort: 'medium', fast: false };
  assert.deepEqual(seatsOffLead(lead, [same, { ...same, seat: 'reviewer' }]), []);
  const others = [{ seat: 'qa', model: 'sonnet', effort: 'high' }, { ...same, seat: 'product', model: 'claude-opus-5-5' },
    { ...same, seat: 'architect', effort: 'high' }, { ...same, seat: 'devops', fast: true }, { seat: 'researcher', model: LEAD_MODEL }];
  assert.deepEqual(seatsOffLead(lead, [same, ...others]).map(role => role.seat), ['qa', 'product', 'architect', 'devops', 'researcher']);
});

test('--solo-agent puts the copied orchestrator on its model and the effort and speed it names, and keeps the other seats', t => {
  const real = realProfile(t, { ...TEMPLATE, roles: { ...TEMPLATE.roles, orchestrator: { ...TEMPLATE.roles.orchestrator, ultracode: true } } });
  const lead = lead => prepareProfile(real.source, real.profile, false, { lead }).template;
  const codex = lead({ agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: true });
  assert.deepEqual(codex.roles, { ...TEMPLATE.roles, orchestrator: { model: 'gpt-6.2-sol', effort: 'high', fast: true } });
  assert.equal('conductor' in codex, false);
  assert.deepEqual(real.written(), codex);
  assert.deepEqual(lead({ agent: 'agy', model: 'gemini-4-neon' }).roles.orchestrator, { model: 'gemini-4-neon', effort: 'medium', fast: false });
  assert.deepEqual(lead(DEFAULT_LEAD).roles.orchestrator, { model: LEAD_MODEL, effort: 'medium', fast: false, ultracode: true });
  assert.deepEqual(lead(undefined).roles, lead(DEFAULT_LEAD).roles);
  assert.equal(fs.readFileSync(real.file, 'utf8'), real.text, 'the real profile is only read');
});

test('the lead the app resolved must be the run\'s: model and CLI always, effort and speed when the run names them', () => {
  const app = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: true };
  assert.deepEqual(leadMismatch(app, { agent: 'codex', model: 'gpt-6.2-sol' }), []);
  assert.deepEqual(leadMismatch(app, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: true }), []);
  assert.deepEqual(leadMismatch(app, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false }),
    ['effort medium，应为 high', 'fast true，应为 false']);
  assert.deepEqual(leadMismatch({ ...app, model: LEAD_MODEL }, { ...DEFAULT_LEAD, fast: true }), ['CLI codex，应为 claude']);
  assert.deepEqual(leadMismatch({ model: 'claude-opus-5-5' }, { model: LEAD_MODEL }), ['model claude-opus-5-5，应为 ' + LEAD_MODEL]);
  assert.deepEqual(leadMismatch({ model: LEAD_MODEL }, { model: LEAD_MODEL }), []);
});

// bench/lib/usage.cjs: the lead's turns are counted by its CLI's own rule, so a Claude, Codex or Antigravity solo lead and
// the role runs total by family on the same terms (uncached input, cached input, output).
const { leadUsage, usageReport } = require('../bench/lib/usage.cjs');

test('the lead\'s tokens of a Claude, Codex and Antigravity solo run are totalled per family on the same terms', () => {
  const turns = tokens => ({ turns: tokens.map(value => ({ startedAt: 1, completedAt: 2, tokens: value })), messages: ['m1'] });
  const claude = leadUsage(turns([{ input: 10, cachedInput: 100, cacheWrite: 5, output: 7 }, { input: 2, cachedInput: 50, cacheWrite: 0, output: 3 }]), LEAD_MODEL);
  assert.deepEqual(claude, { seat: 'orchestrator', agent: 'claude', model: LEAD_MODEL, family: 'Claude', turns: 2, messages: 1,
    inputTokens: 17, cachedTokens: 150, outputTokens: 10 });
  // Codex reports cached reads inside its input; Antigravity apart from it, with cache writes that may be missing.
  const codex = leadUsage(turns([{ input: 120, cachedInput: 100, cacheWrite: null, output: 9 }]), 'gpt-6.2-sol', 'codex');
  assert.deepEqual([codex.agent, codex.family, codex.inputTokens, codex.cachedTokens, codex.outputTokens], ['codex', 'GPT', 20, 100, 9]);
  const agy = leadUsage(turns([{ input: 30, cachedInput: 40, cacheWrite: null, output: 11 }, { input: 5, cachedInput: 0, cacheWrite: 2, output: 1 }]), 'gemini-4-neon');
  assert.deepEqual([agy.agent, agy.family, agy.inputTokens, agy.cachedTokens, agy.outputTokens], ['agy', 'Gemini', 37, 40, 12]);
  assert.equal(leadUsage(turns([{ input: 10, cachedInput: 1, cacheWrite: null, output: 1 }]), LEAD_MODEL).inputTokens, null, 'Claude without cache writes is unknown');
  assert.equal(leadUsage(turns([null]), 'gpt-6.2-sol').outputTokens, null);
  const role = { id: 'r1', seat: 'developer', agent: 'codex', model: 'gpt-6.2-sol', family: 'GPT', messages: 2, inputTokens: 5, cachedTokens: 1, outputTokens: 4 };
  const report = (lead, roles = []) => usageReport({ lead, roles, subagents: [] }).families;
  assert.deepEqual(report(claude), { Claude: { conversations: 1, messages: 1, inputTokens: 17, cachedTokens: 150, outputTokens: 10, unreportedRuns: 0 } });
  assert.deepEqual(report(codex, [role]), { GPT: { conversations: 2, messages: 3, inputTokens: 25, cachedTokens: 101, outputTokens: 13, unreportedRuns: 0 } });
  assert.deepEqual(report(agy), { Gemini: { conversations: 1, messages: 1, inputTokens: 37, cachedTokens: 40, outputTokens: 12, unreportedRuns: 0 } });
  assert.equal(usageReport({ lead: leadUsage(null, null), roles: [], subagents: [] }).orchestrator.inputTokens, '未知');
});

test('a family\'s tokens total the runs that reported them: one stopped run without usage is counted apart, not made unknown', () => {
  const run = (id, fields) => ({ id, seat: 'developer', agent: 'codex', model: 'gpt-6.2-sol', family: 'GPT', messages: 1,
    inputTokens: 10, cachedTokens: 5, outputTokens: 4, ...fields });
  const roles = [1, 2, 3, 4, 5].map(n => run('r' + n)).concat(run('stopped', { inputTokens: null, cachedTokens: null, outputTokens: null }));
  const report = usageReport({ lead: leadUsage(null, null), roles, subagents: [] });
  assert.deepEqual(report.families.GPT, { conversations: 6, messages: 6, inputTokens: 50, cachedTokens: 25, outputTokens: 20, unreportedRuns: 1 });
  assert.deepEqual(report.seats[0], { seat: 'developer', models: ['gpt-6.2-sol'], conversations: 6, messages: 6,
    inputTokens: 50, cachedTokens: 25, outputTokens: 20, unreportedRuns: 1 });
  assert.equal(report.runs.at(-1).outputTokens, '未知', 'the stopped run itself stays unknown');
  // Unknown only when no run of the family reported a value.
  assert.deepEqual(report.families['其他'], { conversations: 1, messages: '未知', inputTokens: '未知', cachedTokens: '未知', outputTokens: '未知', unreportedRuns: 1 });
  const none = usageReport({ lead: leadUsage(null, null), roles: [run('a', { outputTokens: null }), run('b', { outputTokens: null })], subagents: [] });
  assert.deepEqual([none.families.GPT.outputTokens, none.families.GPT.inputTokens, none.families.GPT.unreportedRuns], ['未知', 20, 2]);
});

test('the summary line names the solo lead\'s CLI, model, effort and speed', () => {
  const results = { mode: 'solo-codex', task: '05', status: 'done', elapsedMs: 61000, resultsFile: 'r.json', npmTest: { passed: 3, failed: 0 },
    grade: { passed: 9, failed: 1 }, usage: { families: { GPT: { outputTokens: 2500 } } },
    soloLead: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: true } };
  assert.equal(summary(results), '[solo-codex] 05 done · 单兵 codex gpt-6.2-sol high 快速 · 用时 1:01 · npm test 3 过 / 0 失败'
    + ' · 隐藏测试 9 过 / 1 失败 · GPT 输出 2.5k · r.json');
  assert.doesNotMatch(summary({ ...results, mode: 'team', soloLead: undefined }), /单兵/);
});

// bench/lib/watch.cjs and run.cjs: a run whose lead never got going (every turn failed, or the last one failed with no role
// run and no message) ends as an error with no time, not as done; a run that recovers from one failed turn stays done.
const { failedRun } = require('../bench/lib/watch.cjs');
const { endRecord } = require('../bench/run.cjs');

test('a run whose first turn failed with nothing done ends as an error; one failed turn later recovered stays done', () => {
  const turn = status => ({ startedAt: 1, completedAt: 2, status });
  const rec = (statuses, messages = []) => ({ turns: statuses.map(turn), messages });
  assert.match(failedRun(rec(['failed']), 0), /failed/);
  assert.match(failedRun(rec(['completed', 'interrupted']), 0), /interrupted/);
  assert.match(failedRun(rec(['failed', 'failed'], ['m1']), 2), /failed/, 'every turn failed');
  assert.equal(failedRun(rec(['failed', 'completed'], ['m1']), 0), null);
  assert.equal(failedRun(rec(['completed', 'failed'], ['m1']), 1), null, 'a last failed turn after real work is not an empty run');
  const sent = { status: 'error', error: '总指挥首轮失败', finishedAt: null, last: { waitingForOwner: null } };
  assert.deepEqual(endRecord(sent, 100), { status: 'error', error: '总指挥首轮失败', finishedAt: null, waitingForOwner: null, elapsedMs: null });
  assert.deepEqual(endRecord({ status: 'done', finishedAt: 160, last: null }, 100), { status: 'done', finishedAt: 160, waitingForOwner: null, elapsedMs: 60 });
});

// bench/lib/task.cjs: grade.json may give a long task a longer wait for the solver (runTimeoutSec); without it a run waits
// the usual 60 minutes, and a wait that is not a positive number stops the run before anything starts.
const { loadTask, RUN_TIMEOUT_SEC } = require('../bench/lib/task.cjs');

test('a task\'s runTimeoutSec sets how long a run waits; without it the run waits 3600 seconds', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-task-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const task = (id, grade) => {
    for (const part of ['starter', 'hidden']) fs.mkdirSync(path.join(root, id, part), { recursive: true });
    fs.writeFileSync(path.join(root, id, 'prompt.md'), '题目\n');
    fs.writeFileSync(path.join(root, id, 'grade.json'), JSON.stringify({ command: 'node --test hidden/acceptance.test.js', timeoutSec: 120, ...grade }));
    return id;
  };
  assert.equal(RUN_TIMEOUT_SEC, 3600);
  assert.equal(loadTask(root, task('plain', {})).grade.runTimeoutSec, 3600);
  assert.deepEqual(loadTask(root, task('long', { runTimeoutSec: 5400 })).grade,
    { command: 'node --test hidden/acceptance.test.js', timeoutSec: 120, runTimeoutSec: 5400 });
  for (const [id, runTimeoutSec] of [['zero', 0], ['negative', -5], ['text', '5400']]) {
    assert.throws(() => loadTask(root, task(id, { runTimeoutSec })), /runTimeoutSec 必须是正数/);
  }
  assert.equal(loadTask(path.resolve(__dirname, '..', 'bench', 'tasks'), '07').grade.runTimeoutSec, 3600);
});

// bench/run.cjs --own-agents: a solo lead on Claude, Codex or Antigravity asked to use its CLI's own sub-agents, named
// multi-<CLI>; Claude's lead runs with ultracode; the app's own-agents rule and the sub-agent usage it can or cannot record.
const { OWN_AGENTS_ASK, ownAgentsPrompt, ownAgentsCheck, ownAgentsUsage } = require('../bench/lib/own-agents.cjs');

test('--own-agents names the run multi-<CLI>, turns ultracode on for a Claude lead only and is refused outside solo', () => {
  const solo = (...flags) => options(['05', 'solo', '--source-profile', 'real', '--own-agents', ...flags]);
  assert.deepEqual([solo().mode, solo().lead, solo().ownAgents, solo().conductor], ['multi-claude', { ...DEFAULT_LEAD, ultracode: true }, true, false]);
  assert.deepEqual([solo('--solo-agent', 'codex').mode, solo('--solo-agent', 'codex').lead], ['multi-codex', { agent: 'codex', model: 'gpt-6.2-sol' }]);
  assert.deepEqual([solo('--solo-agent', 'agy', '--effort', 'high').mode, solo('--solo-agent', 'agy', '--effort', 'high').lead],
    ['multi-agy', { agent: 'agy', model: 'gemini-4-neon', effort: 'high' }]);
  assert.equal(solo('--solo-agent', 'claude', '--solo-model', 'claude-opus-5-5').mode, 'multi-claude');
  assert.equal('ownAgents' in options(['05', 'solo', '--source-profile', 'real']), false);
  assert.throws(() => options(['05', 'team', '--own-agents']), /--own-agents 只用于 solo/);
  assert.throws(() => solo('--effort', 'high'), /要和 --solo-agent 一起用/);
});

test('the own-agents lead\'s copied seat has ultracode on, and the app\'s lead without it does not match', t => {
  const real = realProfile(t, TEMPLATE);
  const claude = prepareProfile(real.source, real.profile, false, { lead: { ...DEFAULT_LEAD, ultracode: true } }).template;
  assert.deepEqual(claude.roles, { ...TEMPLATE.roles, orchestrator: { model: LEAD_MODEL, effort: 'medium', fast: false, ultracode: true } });
  assert.equal(prepareProfile(real.source, real.profile, false, { lead: { agent: 'codex', model: 'gpt-6.2-sol' } }).template.roles.orchestrator.ultracode, undefined);
  assert.deepEqual(leadMismatch(DEFAULT_LEAD, { ...DEFAULT_LEAD, ultracode: true }), ['ultracode false，应为 true']);
  assert.deepEqual(leadMismatch({ ...DEFAULT_LEAD, ultracode: true }, { ...DEFAULT_LEAD, ultracode: true }), []);
});

test('the prompt gets the one fixed sentence, and the check reads the mode file the app wrote for the lead\'s session', t => {
  assert.equal(ownAgentsPrompt('题目\n\n'), '题目\n\n' + OWN_AGENTS_ASK);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-own-'));
  t.after(() => fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  assert.deepEqual([ownAgentsCheck(profile, 't1', false).off, ownAgentsCheck(profile, 't1', true).off], [false, true]);
  const runtime = path.join(profile, 'runtime-x'), mode = name => 'format=agentrix.session-mode\nversion=1\nmode=' + name + '\n';
  fs.mkdirSync(runtime, { mode: 0o700 });
  fs.writeFileSync(path.join(runtime, 't1-s1.json.mode.env'), mode('native'), { mode: 0o600 });
  fs.writeFileSync(path.join(runtime, 't2.json.mode.env'), mode('conductor'), { mode: 0o600 });
  const check = ownAgentsCheck(profile, 't1', false);
  assert.deepEqual([check.by, check.off, check.sessions.map(item => item.mode)], ['会话模式文件', false, ['native']]);
  fs.writeFileSync(path.join(runtime, 't1.json.mode.env'), mode('conductor'), { mode: 0o600 });
  assert.equal(ownAgentsCheck(profile, 't1', false).off, true);
});

test('own sub-agent usage is counted for Claude from its dashboard records and is 未取到 for Codex and Antigravity', () => {
  const run = fields => ({ seat: 'orchestrator-subagent', inputTokens: 10, cachedTokens: 5, outputTokens: 4, ...fields });
  assert.deepEqual(ownAgentsUsage('claude', [run(), run({ outputTokens: null })]),
    { recorded: true, runs: 2, inputTokens: 20, cachedTokens: 10, outputTokens: 4, unreportedRuns: 1 });
  assert.deepEqual(ownAgentsUsage('claude', []), { recorded: true, runs: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, unreportedRuns: 0 });
  for (const agent of ['codex', 'agy']) {
    assert.deepEqual(ownAgentsUsage(agent, []), { recorded: false, runs: '未取到', inputTokens: '未取到', cachedTokens: '未取到', outputTokens: '未取到' });
  }
  const results = { mode: 'multi-claude', task: '05', status: 'done', elapsedMs: 61000, resultsFile: 'r.json', npmTest: { passed: 3, failed: 0 },
    grade: { passed: 9, failed: 0 }, soloLead: { agent: 'claude', model: LEAD_MODEL, effort: 'medium', fast: false, ultracode: true },
    ownAgents: { ask: OWN_AGENTS_ASK, usage: { runs: 2 } } };
  assert.match(summary(results), /^\[multi-claude\] 05 done · 自带多代理 claude claude-fable-5-2 medium 非快速 ultracode · 自带子代理 2 次 · 用时 1:01/);
});
