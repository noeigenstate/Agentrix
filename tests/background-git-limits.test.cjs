const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createGitRuntime } = require('../electron/features/git/runtime.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');
const { gitEnvironment } = require('../electron/project-git.cjs');

const dbModulePath = require.resolve('../electron/features/memory/db.cjs');
const history = { chunks: [], bytes: 0, trimmed: 0, sizes: [{ at: 0, cols: 80, rows: 24 }] };

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadDbWithExec(stubExecFileSync) {
  return loadWithStubs(dbModulePath, (name, load) => {
    if (name === 'node:child_process') return { ...load(name), execFileSync: stubExecFileSync };
    return load(name);
  });
}

test('resolveDbPath bounds synchronous git lookup and returns null on timeout without switching to standalone memory', t => {
  const repo = makeTempDir(t, 'agx-git-timeout-repo-');
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: repo, env: gitEnvironment(), windowsHide: true });
  const plain = makeTempDir(t, 'agx-git-timeout-plain-');

  const seenOptions = [];
  let failure = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM', stderr: '' });
  const { resolveDbPath: resolveStubbed } = loadDbWithExec((_file, _args, options) => {
    seenOptions.push(options);
    throw failure;
  });

  assert.equal(resolveStubbed(repo, { create: true }), null);
  assert.equal(seenOptions.length, 1);
  assert.ok(Number.isFinite(seenOptions[0]?.timeout) && seenOptions[0].timeout > 0 && seenOptions[0].timeout <= 5_000,
    'resolveDbPath must pass a bounded timeout to git');
  assert.equal(fs.existsSync(path.join(repo, '.agentrix')), false, 'timeout must not create or fall back to standalone memory');

  // Even if stderr mentions not a git repository before a timeout/signal kill, it must still return null.
  failure = Object.assign(new Error('ETIMEDOUT'), {
    code: 'ETIMEDOUT', status: null, signal: 'SIGTERM', stderr: 'fatal: not a git repository\n',
  });
  assert.equal(resolveStubbed(repo, { create: true }), null);
  assert.equal(fs.existsSync(path.join(repo, '.agentrix')), false);

  // A worktree whose main repository is gone keeps its records beside it, in the words of Git before and since 2.56.
  for (const stderr of ['fatal: not a git repository: ../gone\n', 'fatal: gitfile does not point to a valid repository: /tmp/wt/.git\n']) {
    failure = Object.assign(new Error('git'), { status: 128, stderr });
    assert.equal(path.resolve(resolveStubbed(plain).dbPath), path.join(plain, '.agentrix', 'memory.db'));
  }

  // Genuine non-git directories and normal git repositories keep their expected database locations.
  const standalone = resolveDbPath(plain);
  assert.equal(standalone.isGit, false);
  assert.equal(path.resolve(standalone.dbPath), path.join(plain, '.agentrix', 'memory.db'));
  const gitLocation = resolveDbPath(repo);
  assert.equal(gitLocation.isGit, true);
  assert.equal(path.resolve(gitLocation.dbPath), path.join(repo, '.git', 'agentrix', 'memory.db'));
});

test('createGitRuntime kills superseded and cancelled git probes and keeps results isolated', async () => {
  const projects = [{ id: 'p1', path: '/repo1' }, { id: 'p2', path: '/repo2' }];
  const calls = [];
  let broadcasts = 0;
  const runtime = createGitRuntime({
    getProjects: () => projects,
    broadcast: () => broadcasts++,
    execFile: (_file, args, _options, done) => {
      const entry = { args, done, killed: 0, child: { kill() { entry.killed++; } } };
      calls.push(entry);
      return entry.child;
    },
  });

  runtime.captureBranch(projects[0]);
  runtime.captureBranch(projects[1]);
  assert.equal(calls.length, 2);

  // A newer probe for p1 kills p1's old child without touching p2.
  runtime.captureBranch(projects[0]);
  assert.deepEqual([calls[0].killed, calls[1].killed], [1, 0]);
  // Late error or output from the superseded probe neither starts rev-parse nor overwrites p1.
  calls[0].done(new Error('killed'), '');
  assert.equal(calls.length, 3, 'superseded probe must not start rev-parse');
  calls[0].done(null, 'stale-branch\n');
  assert.equal(runtime.getBranch('p1'), undefined);
  calls[2].done(null, 'main\n');
  assert.deepEqual([runtime.getBranch('p1'), calls[2].killed, broadcasts], ['main', 0, 1]);

  // Superseding during step 2 (detached HEAD rev-parse) kills the rev-parse child too.
  runtime.captureBranch(projects[0]);
  calls[3].done(new Error('detached'), '');
  assert.equal(calls.length, 5);
  runtime.setBranch('p1', 'release');
  assert.equal(calls[4].killed, 1);
  calls[4].done(null, '1234567890abcdef\n');
  assert.equal(runtime.getBranch('p1'), 'release');

  // Forgetting a project kills its in-flight probe and drops late output.
  runtime.captureBranch(projects[0]);
  runtime.forgetBranch('p1');
  assert.equal(calls[5].killed, 1);
  calls[5].done(null, 'ghost\n');
  assert.equal(runtime.getBranch('p1'), undefined);
  calls[1].done(null, 'p2-branch\n');
  assert.equal(runtime.getBranch('p2'), 'p2-branch');

  // End-to-end with a real child process: the superseded process is terminated by OS signal.
  const firstEnded = Promise.withResolvers(), secondReady = Promise.withResolvers();
  let runCount = 0;
  const realRuntime = createGitRuntime({
    getProjects: () => [{ id: 'real', path: '/real' }],
    broadcast: () => secondReady.resolve(),
    execFile: (_file, _args, options, done) => {
      if (++runCount === 1) {
        return execFile(process.execPath, ['-e', 'process.stdin.resume()'], options, (error, stdout) => {
          firstEnded.resolve(error);
          done(error, stdout);
        });
      }
      return execFile(process.execPath, ['-e', 'process.stdout.write("fresh\\n")'], options, done);
    },
  });
  realRuntime.captureBranch({ id: 'real', path: '/real' });
  realRuntime.captureBranch({ id: 'real', path: '/real' });
  const firstError = await firstEnded.promise;
  await secondReady.promise;
  assert.equal(firstError?.killed, true);
  assert.equal(realRuntime.getBranch('real'), 'fresh');
});

test('terminal heldPastes clears after pastes end or terminal exits/closes without allowing duplicate writes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const handlers = {}, written = [], exits = [];
  const register = (name, fn) => { handlers[name] = fn; };
  const s = {
    ...history, sessionId: 's', status: 'shell', seq: 0, flush() {},
    gate: new InputGate(data => written.push(data)),
    terminal: { onExit: fn => exits.push(fn) },
  };
  let active = s;
  registerTerminalIpc({
    handle: register, listen: register, findProject() {}, getSession: () => active,
    confirmTerminalClose: async () => true, forgetRestorePlan() {}, disposeTerminal() {},
    removeTerminal() {}, clearStartupError() {}, broadcast() {}, scheduleState() {}, send() {},
  });
  const view = { sessionId: 's', viewId: 'a' };
  handlers['terminal:attach']('p', view);
  const hold = pasteId => handlers['terminal:hold']('p', view, pasteId);
  const write = (text, pasteId) => handlers['terminal:write']('p', text, undefined, 's', pasteId);

  // While a paste waits behind a cursor query, duplicate hold and duplicate write are both refused.
  s.gate.output('\x1b[6n', 1);
  const first = hold('a:1');
  assert.equal(s.heldPastes.size, 1);
  assert.equal(await hold('a:1'), false);
  assert.equal(write('one', 'a:1'), true);
  assert.equal(write('one', 'a:1'), false, 'same paste cannot be written twice while held');
  t.mock.timers.tick(351);
  assert.equal(await first, true);
  assert.equal(s.heldPastes.size, 0, 'completed paste is removed from heldPastes');
  assert.equal(write('one', 'a:1'), false, 'same paste cannot be written again after completion');
  assert.equal(await hold('a:1'), false, 'spent view paste number cannot be reused');

  // Many sequential pastes, an empty cancellation and a timed-out paste leave heldPastes empty.
  for (let i = 2; i <= 10; i++) {
    const pasteId = 'a:' + i, pending = hold(pasteId);
    assert.equal(write('v' + i, pasteId), true);
    assert.equal(await pending, true);
  }
  const cancelled = hold('a:11');
  assert.equal(write('', 'a:11'), true);
  assert.equal(await cancelled, false);
  const expired = hold('a:12');
  t.mock.timers.tick(2000);
  assert.equal(await expired, false);
  const opaque = hold('opaque-id');
  assert.equal(await hold('opaque-id'), false);
  assert.equal(write('ok', 'opaque-id'), true);
  assert.equal(write('ok', 'opaque-id'), false);
  assert.equal(await opaque, true);
  assert.equal(s.heldPastes.size, 0);
  assert.equal(written.filter(item => item === 'one').length, 1);
  assert.equal(written.filter(item => item === 'ok').length, 1);

  // Terminal exit clears any remaining heldPastes and refuses new holds without leaking.
  const pendingExit = hold('a:20');
  assert.equal(s.heldPastes.size, 1);
  s.status = 'exited';
  for (const fn of exits) fn({ exitCode: 0 });
  assert.equal(s.heldPastes.size, 0);
  s.gate.dispose();
  assert.equal(await pendingExit, false);
  assert.equal(await hold('a:21'), false);
  assert.equal(s.heldPastes.size, 0);

  // Terminal close clears heldPastes even when disposeTerminal does not touch gate.
  active = { ...history, sessionId: 's2', status: 'shell', seq: 0, flush() {}, gate: new InputGate(data => written.push(data)) };
  const view2 = { sessionId: 's2', viewId: 'b' };
  handlers['terminal:attach']('p', view2);
  handlers['terminal:hold']('p', view2, 'b:1');
  assert.equal(active.heldPastes.size, 1);
  assert.equal(await handlers['terminal:close']('p'), true);
  assert.equal(active.heldPastes.size, 0);
  active.gate.dispose();
});

test('project-git bounds concurrent git child processes and releases slots after failures', async t => {
  const repo = makeTempDir(t, 'agx-git-concurrency-');
  execFileSync('git', ['init', '-b', 'main', '--quiet', '--template='], { cwd: repo, env: gitEnvironment(), windowsHide: true });
  let inFlight = 0, maxInFlight = 0, notify = null;
  const queued = [];
  const { promisify } = require('node:util');
  const stubExec = (_file, args, _options, callback) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const fail = args.includes('fail.txt');
    queued.push(() => {
      inFlight--;
      if (fail) callback(Object.assign(new Error('synthetic git error'), { stderr: 'synthetic git error' }), '', 'synthetic git error');
      else callback(null, '', '');
    });
    if (notify) { const fn = notify; notify = null; fn(); }
    return { stdin: { on() {}, end() {} } };
  };
  stubExec[promisify.custom] = (file, args, options) => {
    let child;
    const promise = new Promise((resolve, reject) => {
      child = stubExec(file, args, options, (error, stdout, stderr) => {
        if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); }
        else resolve({ stdout, stderr });
      });
    });
    promise.child = child;
    return promise;
  };
  const stubbed = loadWithStubs(require.resolve('../electron/project-git.cjs'), (name, load) => (
    name === 'node:child_process' ? { ...load(name), execFile: stubExec } : load(name)
  ));

  const tasks = Array.from({ length: 10 }, (_, i) => stubbed.readGitRaw(repo, 'diff', { path: i === 0 ? 'fail.txt' : `file-${i}.txt` }));
  const done = Promise.allSettled(tasks);
  let settled = false;
  void done.then(() => { settled = true; if (notify) { const fn = notify; notify = null; fn(); } });
  const wait = () => new Promise(resolve => { notify = resolve; });
  while (!settled && queued.length < 4) await wait();
  assert.equal(inFlight, 4, 'first wave fills all 4 git slots while remaining calls wait');
  while (!settled) {
    if (queued.length) queued.shift()();
    else await wait();
  }
  const results = await done;
  assert.equal(maxInFlight, 4, `expected bounded concurrency of 4, got ${maxInFlight}`);
  assert.equal(results[0].status, 'rejected');
  assert.ok(results.slice(1).every(item => item.status === 'fulfilled'));
});
