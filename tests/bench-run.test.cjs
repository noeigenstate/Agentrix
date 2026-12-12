// bench/lib/driver.cjs with real processes: a bench run's GUI lock and its window do not outlive a driver that was ended
// from outside (a model's `taskkill /F /IM node.exe` ended one mid-run, and the next run then waited on its lock).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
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

// bench/run.cjs's command line and bench/lib/profile.cjs's isolated profile: --same-model puts every builder seat on the
// orchestrator's model, effort and speed in the copy only, and nothing changes without it.
const { options } = require('../bench/run.cjs');
const { prepareProfile, seatsOffLead, LEAD_MODEL } = require('../bench/lib/profile.cjs');

test('--same-model runs a team named team-same, recorded as same-as-lead; without it the run is the template team', () => {
  const base = { task: '05', conductor: true, dryRun: false, tasks: path.resolve(__dirname, '..', 'bench', 'tasks'), sourceProfile: path.resolve('real') };
  // run-list.sh passes "05 team --same-model" unquoted, so the shell splits it into these arguments.
  assert.deepEqual(options(['05', 'team', '--same-model', '--source-profile', 'real']),
    { ...base, mode: 'team-same', sameModel: true, seatModels: 'same-as-lead' });
  assert.deepEqual(options(['05', 'team', '--source-profile', 'real']), { ...base, mode: 'team', sameModel: false, seatModels: 'template' });
  assert.equal(options(['05', 'solo', '--source-profile', 'real']).mode, 'solo');
  assert.throws(() => options(['05', 'solo', '--same-model']), /--same-model 只用于 team/);
  assert.throws(() => options(['05', 'team-same']), /用法/);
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

test('--same-model sets the builder seats of the copied template to the lead\'s model, effort and speed and keeps every other seat', t => {
  const real = realProfile(t, TEMPLATE);
  const lead = { model: LEAD_MODEL, effort: 'medium', fast: false };
  const { template } = prepareProfile(real.source, real.profile, true, { sameModel: true });
  assert.deepEqual(real.written(), template);
  assert.deepEqual(template, { ...TEMPLATE, conductor: true, roles: { ...TEMPLATE.roles, orchestrator: lead,
    developer: { ...lead, enabled: true }, backend: { ...lead, enabled: true, name: '后端' } } });
  assert.equal(fs.readFileSync(real.file, 'utf8'), real.text, 'the real profile is only read');
});

test('without --same-model the copied template keeps every seat as the real one has it', t => {
  const real = realProfile(t, TEMPLATE);
  const { template } = prepareProfile(real.source, real.profile, true);
  assert.deepEqual(template, { ...TEMPLATE, conductor: true, roles: { ...TEMPLATE.roles, orchestrator: { ...TEMPLATE.roles.orchestrator, model: LEAD_MODEL } } });
  assert.deepEqual(prepareProfile(real.source, real.profile, false, { sameModel: false }).template.roles, template.roles);
});

test('a template without a developer seat gains one on the lead\'s model, and a builder seat it leaves out stays out', t => {
  const real = realProfile(t, { roles: { orchestrator: { effort: 'high' }, qa: { enabled: true } } });
  const { roles } = prepareProfile(real.source, real.profile, true, { sameModel: true }).template;
  assert.deepEqual(roles, { orchestrator: { effort: 'high', model: LEAD_MODEL }, qa: { enabled: true }, developer: { model: LEAD_MODEL, effort: 'high' } });
});

test('the app\'s resolved builder seats are checked against the lead; other seats may differ', () => {
  const lead = { seat: 'orchestrator', agent: 'claude', model: LEAD_MODEL, effort: 'medium', fast: false };
  const same = { seat: 'developer', agent: 'claude', model: LEAD_MODEL, effort: 'medium', fast: false };
  const qa = { seat: 'qa', model: 'sonnet', effort: 'high' };
  assert.deepEqual(seatsOffLead(lead, [same, qa]), []);
  const slow = { ...same, seat: 'backend', model: 'gpt-6.2-sol', fast: true };
  assert.deepEqual(seatsOffLead(lead, [same, slow, qa, { ...same, seat: 'frontend', effort: 'high' }]).map(role => role.seat), ['backend', 'frontend']);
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
