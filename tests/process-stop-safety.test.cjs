const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');

// Every tree stop is recorded, and only one of a process this file started reaches the system. The module under test takes
// execFile as it loads, so this stands before it.
const started = new Set(), stops = [];
const { execFile } = childProcess, killOf = process.kill;
childProcess.execFile = (file, args, ...rest) => {
  if (!/taskkill/i.test(file)) return execFile(file, args, ...rest);
  const pid = Number(args[args.indexOf('/pid') + 1]);
  stops.push(pid);
  if (started.has(pid)) return execFile(file, args, ...rest);
  queueMicrotask(() => rest.at(-1)(null));
};
process.kill = (pid, signal) => {
  if (signal === 0) return killOf.call(process, pid, 0);
  stops.push(Math.abs(pid));
  return started.has(Math.abs(pid)) ? killOf.call(process, pid, signal) : true;
};
const { stopProcess } = require('../electron/features/codex-app-server/index.cjs');
const { stopLocalProcess } = require('../electron/features/agy-acp/session.cjs');
const { readUsage } = require('../electron/features/agy-acp/usage-reader.cjs');
const { readCodexAccount } = require('../electron/features/agents/codex-account-usage.cjs');
const { AgentsManager } = require('../electron/agents.cjs');
const { createCliUpdates } = require('../electron/features/updates/cli-updates.cjs');

afterEach(() => { stops.length = 0; });
const MADE_UP = 4_000_000;
const standIn = extra => {
  const child = Object.assign(new EventEmitter(), { pid: MADE_UP, exitCode: null, signalCode: null, signals: [],
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), ...extra });
  child.kill = signal => { child.signals.push(signal); child.signalCode = signal; child.emit('exit', null, signal); child.emit('close', null, signal); };
  return child;
};

test('an object that only carries a pid is asked to go itself; no system process of that number is stopped', async () => {
  for (const stop of [stopProcess, stopLocalProcess]) {
    const child = standIn(), failures = [];
    await stop(child, { onTreeStopFailure: error => failures.push(error) });
    assert.deepEqual([child.signals, failures, stops], [['SIGKILL'], [], []]);
    assert.ok(child.stdout.destroyed, 'our pipe ends are released as for a real child');
  }
});

test('a remote process with a pid ends through its own channel only', async () => {
  const child = standIn({ remote: true });
  await stopProcess(child);
  assert.deepEqual([child.signals, child.stdin.writableEnded, stops], [['SIGKILL'], true, []]);
});

// The account read, the install and the update each start the given child and stop it at their time limit.
const install = (child, timeout) => new AgentsManager({ env: { AGENTRIX_DATA_DIR: 'x' }, platform: 'win32', detect: () => true, launch: () => child, timeout }).install('codex');
function update(child, updateTimeoutMs) {
  const agents = { env: {}, installers: new Map(), getState: () => ({ claude: { installed: true, via: 'local-bin', path: 'claude' } }), changed() {} };
  return createCliUpdates({ agents, env: {}, platform: 'win32', launch: () => child, programs: { claude: () => 'claude' },
    processes: async () => [], updateTimeoutMs }).update('claude');
}
const readAccount = (child, timeout) => readCodexAccount({ env: {}, cwd: '.', executable: 'codex', launch: () => child, timeout });
// The platform the app sees while `run` works; the stops are recorded, so none of the other system reaches this one.
async function on(platform, run) {
  const own = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...own, value: platform });
  try { return await run(); } finally { Object.defineProperty(process, 'platform', own); }
}
const probe = child => on('linux', () => readUsage({ env: {}, locate: () => 'agy', spawnProcess: () => child, versionCache: new Map() }));

test('an install, an update and an account read past their time stop no process by the number of a stand-in', async () => {
  const runs = [install, update, readAccount].map(run => ['win32', run]);
  for (const [platform, run] of [...runs, ['linux', readAccount]]) {
    const child = standIn();
    await on(platform, () => run(child, 5));
    assert.deepEqual([child.signals.length, stops], [1, []], `${run.name} on ${platform}`);
  }
});

test('the group an agy usage command left is stopped only when this app started that command', async () => {
  const child = standIn({ exitCode: 0 });
  queueMicrotask(() => child.emit('close', 0));
  await probe(child);
  assert.deepEqual(stops, []);
  // Not listed as started: its group is only recorded, never signalled.
  const real = childProcess.spawn(process.execPath, ['-e', ''], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  await probe(real);
  assert.deepEqual(stops, [real.pid]);
});

const alive = pid => { try { return process.kill(pid, 0); } catch { return false; } };
async function startTree(t) {
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });"
    + 'console.log(c.pid); setInterval(() => {}, 1000);';
  const child = childProcess.spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  started.add(child.pid);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return { child, inner: Number(String((await once(child.stdout, 'data'))[0])) };
}
async function gone(inner) {
  for (let turn = 0; alive(inner) && turn < 100; turn++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(alive(inner), false, 'the process the child started has gone too');
}

test('a child this app started still ends with everything it started', async t => {
  const { child, inner } = await startTree(t), failures = [];
  await stopProcess(child, { onTreeStopFailure: error => failures.push(error) });
  assert.deepEqual([stops, failures], [[child.pid], []]);
  await gone(inner);
});

test('an install, an update and an account read past their time still end the whole tree they started', { skip: process.platform !== 'win32' }, async t => {
  await Promise.all([install, update, readAccount].map(async run => {
    const { child, inner } = await startTree(t);
    await run(child, 5);
    assert.ok(stops.includes(child.pid), run.name);
    await gone(inner);
  }));
});
