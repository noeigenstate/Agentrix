require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createEventServer } = require('../electron/events.cjs');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
const { openDispatchMemory } = require('../electron/features/agents/dispatch-memory.cjs');
const { isolatedRoot } = require('../electron/features/cli-adapters/worker-git.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { TranscriptTail } = require('../electron/transcript-tail.cjs');
const { DispatchOutbox, DetachedRuns } = require('../integration/dispatch-outbox.cjs');
const { run, startDetached, CodexRollout, WorkerOutput, createStepTracker, compileCacheDir } = require('../integration/dispatch.cjs');

const ROOT = path.resolve(__dirname, '..');
const DISPATCH = path.join(ROOT, 'integration', 'dispatch.cjs');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ['AGENTRIX_BOOTSTRAP', 'AGENTRIX_SEATS', 'AGENTRIX_SHIMS', 'AGENTRIX_SHIM_NODE',
    'AGENTRIX_DISPATCH_DEPTH', 'AGENTRIX_DATA_DIR', 'AGENTRIX_REMOTE_ROLE_TOOLS', 'NODE_COMPILE_CACHE',
    'NODE_DISABLE_COMPILE_CACHE']) delete env[key];
  return { ...env, ...extra };
}

function makeDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(dir) {
  const git = args => cp.execFileSync('git', args, { cwd: dir, stdio: 'ignore', windowsHide: true });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  git(['add', 'a.txt']);
  git(['commit', '-q', '-m', 'init']);
}

function createBrokerHarness(t, cwd, brokerRun) {
  const root = makeDir(t, 'agx-res-ctl-');
  const runtimeDir = path.join(root, 'runtime-test1');
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const bootstrapFile = path.join(runtimeDir, 'pane.json');
  const events = [];
  let server, control, releaseBroker;
  const brokerDone = new Promise(resolve => { releaseBroker = resolve; });
  t.after(async () => { releaseBroker?.(); await control?.close(); await server?.close(); });
  return {
    root, runtimeDir, bootstrapFile, events, releaseBroker: () => releaseBroker(),
    async start() {
      server = await createEventServer(event => events.push(event));
      control = createDispatchControl({
        resolveRun: auth => ({ runId: auth.runId, projectId: 'term-1', cwd, allow: [], agent: 'claude' }),
      });
      control.onRequest('claude-sdk.run', async (runCtx, params, stream) => {
        if (brokerRun) return await brokerRun(runCtx, params, stream);
        stream.emit({ type: 'path.changed', payload: { previous: null, selected: 'subscription', reason: null } });
        stream.emit({ providerSessionId: 'sess-1', type: 'turn.started', turnId: 't1', payload: { origin: 'user' } });
        await brokerDone;
        stream.emit({ providerSessionId: 'sess-1', type: 'turn.completed', turnId: 't1', payload: { status: 'completed' } });
        return { status: 'completed' };
      });
      const { address } = await control.listen();
      const bootstrap = {
        version: 1, projectId: 'term-1', sessionKey: 'k'.repeat(32),
        pipeName: server.name.startsWith('agentrix-') ? server.name : server.address,
        controlAddress: address, controlCapability: 'c'.repeat(32),
      };
      fs.writeFileSync(bootstrapFile, JSON.stringify(bootstrap), { mode: 0o600 });
      return bootstrap;
    },
  };
}

test('dispatch.cjs lazy-loads heavy adapters, guard-command skips team/codex, and step tracker defers run-steps', () => {
  const probe = `
    require(${JSON.stringify(DISPATCH)});
    console.log(JSON.stringify(Object.keys(require.cache).map(f => f.replace(/\\\\/g, '/'))));
  `;
  const loaded = JSON.parse(cp.execFileSync(process.execPath, ['-e', probe], { env: cleanEnv(), encoding: 'utf8', windowsHide: true }));
  const forbiddenAtRequire = [
    'features/codex-app-server/index.cjs', 'features/codex-app-server/process-guard.cjs',
    'features/agy-acp/index.cjs', 'features/agy-acp/messages.cjs', 'features/agents/dispatch-control.cjs',
    'features/codex-runtime/locator.cjs', 'features/claude-runtime/locator.cjs', 'features/agents/token-rate.cjs',
    'features/agents/agent-settings.cjs', 'transcript-tail.cjs', 'boundaries.cjs', 'features/team/team.cjs',
    'features/team/inbox.cjs', 'dispatch-outbox.cjs', 'features/agents/dispatch-memory.cjs',
    'features/run-steps/run-steps.mjs', 'role-tools.cjs', 'role-artifacts.cjs',
  ];
  for (const suffix of forbiddenAtRequire) {
    assert.ok(!loaded.some(file => file.endsWith('/' + suffix)), `${suffix} must not load on require(dispatch.cjs)`);
  }

  const guardProbe = `
    const { Readable, Writable } = require('node:stream');
    const { run } = require(${JSON.stringify(DISPATCH)});
    (async () => {
      let out = '';
      const code = await run(['guard-command'], {
        stdin: Readable.from([JSON.stringify({ tool_input: { command: 'echo ok' } })]),
        stdout: new Writable({ write(c, _e, cb) { out += c; cb(); } }),
      });
      console.log(JSON.stringify({ code, loaded: Object.keys(require.cache).map(f => f.replace(/\\\\/g, '/')) }));
    })();
  `;
  const guard = JSON.parse(cp.execFileSync(process.execPath, ['-e', guardProbe], { env: cleanEnv(), encoding: 'utf8', windowsHide: true }));
  assert.equal(guard.code, 0);
  assert.ok(guard.loaded.some(f => f.endsWith('/features/codex-app-server/process-guard.cjs')));
  for (const suffix of ['features/codex-app-server/index.cjs', 'features/agy-acp/index.cjs', 'features/team/team.cjs', 'features/team/inbox.cjs', 'dispatch-outbox.cjs', 'features/agents/dispatch-memory.cjs']) {
    assert.ok(!guard.loaded.some(f => f.endsWith('/' + suffix)), `guard-command must not load ${suffix}`);
  }

  let repoCalls = 0;
  const frames = [];
  const tracker = createStepTracker({ id: randomUUID(), cwd: ROOT, repo: () => { repoCalls++; return { root: ROOT, files: [] }; }, send: f => frames.push(f) });
  tracker.accept({ type: 'session.state', payload: { state: 'running' } });
  tracker.flush();
  assert.equal(repoCalls, 0, 'step tracker must not scan repo when no steps occur');
  assert.equal(frames.length, 0);
});

test('compileCacheDir resolves Agentrix data dir, skips SSH/disabled, propagates to detached child, and strips from workerEnv', async t => {
  const dir = makeDir(t, 'agx-res-cache-');
  const dataDir = path.join(dir, 'data');
  const expected = path.join(dataDir, 'node-compile-cache');
  assert.equal(compileCacheDir({ AGENTRIX_DATA_DIR: dataDir }), expected);
  assert.equal(compileCacheDir({ AGENTRIX_BOOTSTRAP: path.join(dataDir, 'runtime-abc123', 'pane.json') }), expected);
  assert.equal(compileCacheDir({ AGENTRIX_DATA_DIR: dataDir, AGENTRIX_REMOTE_ROLE_TOOLS: '1' }), null);
  assert.equal(compileCacheDir({ AGENTRIX_DATA_DIR: dataDir, NODE_DISABLE_COMPILE_CACHE: '1' }), null);
  const custom = path.join(dir, 'custom-cache');
  assert.equal(compileCacheDir({ AGENTRIX_DATA_DIR: dataDir, NODE_COMPILE_CACHE: custom }), custom);

  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const brief = path.join(dir, 'brief.md'), out = path.join(dir, 'out.md');
  fs.writeFileSync(brief, 'task\n', { mode: 0o600 });
  const store = new DetachedRuns(path.join(dir, 'detached'));
  let launchedEnv = null;
  const fakeChild = () => {
    const child = new (require('node:events').EventEmitter)();
    child.unref = () => {};
    child.kill = () => {};
    queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 0, null); });
    return child;
  };
  await startDetached(['claude', '--role', 'exec', '--title', 't', '--model', 'claude-sonnet-4-6', '--effort', 'medium',
    '--permission', 'dontAsk', '--cwd', cwd, '--brief', brief, '--out', out, '--detach'], {
    env: cleanEnv({ AGENTRIX_DATA_DIR: dataDir }), store, timeout: 1000, stdout: null, onEvent: () => {},
    launch: (_file, _args, opts) => { launchedEnv = opts.env; return fakeChild(); },
  });
  assert.equal(launchedEnv?.NODE_COMPILE_CACHE, expected);
  assert.ok(fs.statSync(expected).isDirectory());
  if (process.platform !== 'win32') assert.equal(fs.statSync(expected).mode & 0o777, 0o700);

  // Verify runWorker strips Agentrix's own NODE_COMPILE_CACHE from workerEnv but preserves a custom one.
  const workerEnvs = [];
  for (const cacheEnv of [{ AGENTRIX_DATA_DIR: dataDir, NODE_COMPILE_CACHE: expected }, { AGENTRIX_DATA_DIR: dataDir, NODE_COMPILE_CACHE: custom },
    { AGENTRIX_DATA_DIR: dataDir, NODE_COMPILE_CACHE: expected.toUpperCase() }]) {
    await run(['codex', '--role', 'review', '--title', 't', '--model', 'synthetic-model', '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out], {
      env: cleanEnv(cacheEnv), stdout: null, onEvent: () => {},
      resolveExecutable: (_a, args) => ({ file: process.execPath, args }),
      launch: (_file, _args, opts) => {
        workerEnvs.push(opts.env.NODE_COMPILE_CACHE);
        const child = new (require('node:events').EventEmitter)();
        child.stdin = new (require('node:stream').PassThrough)();
        child.stdout = new (require('node:stream').PassThrough)();
        child.stderr = new (require('node:stream').PassThrough)();
        child.kill = () => {}; child.pid = 999999;
        queueMicrotask(() => { child.stdout.end(); child.stderr.end(); child.emit('exit', 1, null); child.emit('close', 1, null); });
        return child;
      },
    });
  }
  assert.equal(workerEnvs[0], undefined, 'Agentrix own NODE_COMPILE_CACHE must be stripped from workerEnv');
  assert.equal(workerEnvs[1], custom, 'user-configured NODE_COMPILE_CACHE must be preserved in workerEnv');
  if (process.platform === 'win32') assert.equal(workerEnvs[2], undefined, 'Windows folders compare without case');
});

test('idle brokered worker skips inbox locks, omits rate and board timers/watchers, skips dirtyBytes, and delivers watched stop', async t => {
  const dir = makeDir(t, 'agx-res-idle-');
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  initGitRepo(cwd);
  const dirtyFile = path.join(cwd, 'dirty.bin');
  fs.writeFileSync(dirtyFile, Buffer.alloc(128 * 1024, 0x41));
  const brief = path.join(dir, 'brief.md'), out = path.join(dir, 'out.md');
  fs.writeFileSync(brief, 'Fix a.txt\n', { mode: 0o600 });

  let brokerReady, notifyBrokerReady;
  brokerReady = new Promise(resolve => { notifyBrokerReady = resolve; });
  let finishTurn, turnGate = new Promise(resolve => { finishTurn = resolve; });
  let runPromise;
  t.after(async () => { finishTurn?.(); await runPromise?.catch(() => {}); });
  const broker = createBrokerHarness(t, cwd, async (_runCtx, _params, stream) => {
    stream.emit({ type: 'path.changed', payload: { previous: null, selected: 'subscription', reason: null } });
    stream.emit({ providerSessionId: 'sess-idle', type: 'turn.started', turnId: 't1', payload: { origin: 'user' } });
    notifyBrokerReady();
    await turnGate;
    stream.emit({ providerSessionId: 'sess-idle', type: 'item.upsert', turnId: 't1', payload: { kind: 'agent-message', status: 'completed', content: { text: 'done' } } });
    stream.emit({ providerSessionId: 'sess-idle', type: 'turn.completed', turnId: 't1', payload: { status: 'completed' } });
    return { status: 'completed' };
  });
  await broker.start();

  const origTake = RunInbox.prototype.take, origWatch = fs.watch, origInterval = globalThis.setInterval;
  const origExecFileSync = cp.execFileSync, origReadFileSync = fs.readFileSync;
  let takeCalls = 0, boardWatches = 0, dirtyReads = 0, gitSpawns = 0;
  const intervals = [];
  let inboxFilePath = null;
  RunInbox.prototype.take = function (...args) { takeCalls++; return origTake.apply(this, args); };
  fs.watch = function (target, ...rest) {
    const str = String(target);
    if (str.endsWith(`${path.sep}board`) || str.endsWith('/board')) boardWatches++;
    if (str.endsWith('.jsonl') && str.includes(`${path.sep}inbox${path.sep}`)) inboxFilePath = str;
    return origWatch.call(this, target, ...rest);
  };
  globalThis.setInterval = function (fn, ms, ...args) {
    const handle = origInterval.call(this, fn, ms, ...args);
    intervals.push({ fn, ms, handle });
    return handle;
  };
  cp.execFileSync = function (file, args, ...rest) {
    if (file === 'git') gitSpawns++;
    return origExecFileSync.call(this, file, args, ...rest);
  };
  fs.readFileSync = function (target, ...rest) {
    if (String(target) === dirtyFile) dirtyReads++;
    return origReadFileSync.call(this, target, ...rest);
  };
  t.after(() => {
    RunInbox.prototype.take = origTake;
    fs.watch = origWatch;
    globalThis.setInterval = origInterval;
    cp.execFileSync = origExecFileSync;
    fs.readFileSync = origReadFileSync;
  });

  runPromise = run(['claude', '--role', 'exec', '--title', 'idle-check', '--model', 'claude-sonnet-4-6', '--effort', 'medium',
    '--permission', 'acceptEdits', '--allow', 'a.txt', '--no-auto-tests', '--cwd', cwd, '--brief', brief, '--out', out], {
    env: cleanEnv({ AGENTRIX_BOOTSTRAP: broker.bootstrapFile, AGENTRIX_DATA_DIR: broker.root }),
    stdout: null, onEvent: () => {},
    openMemory: () => ({ available: false, reason: 'disabled' }),
    launch: () => assert.fail('brokered Claude must not spawn local CLI'),
    locate: async () => null, locateClaude: async () => null,
  });

  await brokerReady;
  assert.ok(inboxFilePath, 'inbox file should be watched via fs.watch');
  assert.equal(boardWatches, 0, 'main checkout must not open a boardWatch');
  assert.equal(dirtyReads, 1, 'main checkout reads dirty file only for snapshot, not dirtyBytes');
  assert.equal(intervals.length, 1, 'brokered Claude should register only one safety-net interval');
  assert.equal(intervals[0].ms, 1000, 'a lost watch event is found within a second');

  const takesBeforeIdle = takeCalls;
  for (let i = 0; i < 20; i++) intervals[0].fn();
  await Promise.resolve();
  assert.equal(takeCalls, takesBeforeIdle, '20 idle safety-net ticks must perform 0 RunInbox.take locks');

  // Append a real control line and verify inboxWatch picks it up without polling.
  const controlSeen = new Promise(resolve => {
    const wrapped = RunInbox.prototype.take;
    RunInbox.prototype.take = function (...args) {
      const res = wrapped.apply(this, args);
      Promise.resolve(res).then(items => { if (items?.length) resolve(items); });
      return res;
    };
  });
  fs.appendFileSync(inboxFilePath, JSON.stringify({ v: 1, id: randomUUID(), type: 'intervention', at: Date.now(), text: 'hello' }) + '\n');
  const delivered = await controlSeen;
  assert.equal(delivered[0].text, 'hello');

  finishTurn();
  const code = await runPromise;
  assert.equal(code, 0);
  assert.ok(gitSpawns <= 6, `expected <=6 git spawns for main checkout run, got ${gitSpawns}`);
});

test('read-only brokered worker skips git ls-files (repoFiles) when no step arrives', async t => {
  const dir = makeDir(t, 'agx-res-ro-');
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  initGitRepo(cwd);
  const brief = path.join(dir, 'brief.md'), out = path.join(dir, 'out.md');
  fs.writeFileSync(brief, 'Inspect repo\n', { mode: 0o600 });

  const broker = createBrokerHarness(t, cwd, async (_runCtx, _params, stream) => {
    stream.emit({ type: 'path.changed', payload: { previous: null, selected: 'subscription', reason: null } });
    stream.emit({ providerSessionId: 'sess-ro', type: 'turn.started', turnId: 't1', payload: { origin: 'user' } });
    stream.emit({ providerSessionId: 'sess-ro', type: 'item.upsert', turnId: 't1', payload: { kind: 'agent-message', status: 'completed', content: { text: 'ok' } } });
    stream.emit({ providerSessionId: 'sess-ro', type: 'turn.completed', turnId: 't1', payload: { status: 'completed' } });
    return { status: 'completed' };
  });
  await broker.start();

  const origExecFileSync = cp.execFileSync;
  const gitCmds = [];
  cp.execFileSync = function (file, args, ...rest) {
    if (file === 'git') gitCmds.push(args[0]);
    return origExecFileSync.call(this, file, args, ...rest);
  };
  t.after(() => { cp.execFileSync = origExecFileSync; });

  const code = await run(['claude', '--role', 'investigate', '--title', 'ro', '--model', 'claude-sonnet-4-6', '--effort', 'medium',
    '--permission', 'dontAsk', '--cwd', cwd, '--brief', brief, '--out', out], {
    env: cleanEnv({ AGENTRIX_BOOTSTRAP: broker.bootstrapFile, AGENTRIX_DATA_DIR: broker.root }),
    stdout: null, onEvent: () => {},
    launch: () => assert.fail('brokered Claude must not spawn local CLI'),
    locate: async () => null, locateClaude: async () => null,
  });
  assert.equal(code, 0);
  assert.ok(!gitCmds.includes('ls-files'), `read-only run should not spawn git ls-files: ${gitCmds.join(', ')}`);
  assert.ok(!gitCmds.includes('symbolic-ref'), `fast gitState should skip git symbolic-ref: ${gitCmds.join(', ')}`);
  assert.ok(!gitCmds.includes('rev-parse') || gitCmds.filter(c => c === 'rev-parse').length <= 1);
});

test('a branch checked out in another case still tells its commit, so a file committed during the run is reported', async t => {
  const dir = makeDir(t, 'agx-res-case-'), cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  initGitRepo(cwd);
  const git = (...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  git('branch', '-M', 'main');
  git('symbolic-ref', 'HEAD', 'refs/heads/MAIN');
  if (cp.spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, windowsHide: true }).status !== 0) return t.skip('branch names are case-sensitive here');
  const base = git('rev-parse', 'HEAD'), brief = path.join(dir, 'brief.md');
  fs.writeFileSync(brief, 'Inspect repo\n', { mode: 0o600 });
  const broker = createBrokerHarness(t, cwd, async (_runCtx, _params, stream) => {
    stream.emit({ providerSessionId: 'sess-case', type: 'turn.started', turnId: 't1', payload: { origin: 'user' } });
    fs.writeFileSync(path.join(cwd, 'b.txt'), 'new\n');
    git('add', 'b.txt'); git('commit', '-q', '-m', 'during the run');
    stream.emit({ providerSessionId: 'sess-case', type: 'turn.completed', turnId: 't1', payload: { status: 'completed' } });
    return { status: 'completed' };
  });
  await broker.start();
  // The tests' ceiling (team-isolation.cjs) sends every HEAD question to Git; without it HEAD is read from its file.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  t.after(() => { process.env.GIT_CEILING_DIRECTORIES = ceiling; });
  delete process.env.GIT_CEILING_DIRECTORIES;
  let ended;
  await run(['claude', '--role', 'investigate', '--title', 'case', '--model', 'claude-sonnet-4-6', '--effort', 'medium',
    '--permission', 'dontAsk', '--cwd', cwd, '--brief', brief, '--out', path.join(dir, 'out.md')], {
    env: cleanEnv({ AGENTRIX_BOOTSTRAP: broker.bootstrapFile, AGENTRIX_DATA_DIR: broker.root }),
    stdout: null, onEvent: event => { if (event.type === 'dispatch.ended') ended = event; },
    launch: () => assert.fail('brokered Claude must not spawn local CLI'),
    locate: async () => null, locateClaude: async () => null,
  });
  assert.deepEqual([ended.gitChange.before, ended.gitChange.after], [{ branch: 'MAIN', commit: base }, { branch: 'MAIN', commit: git('rev-parse', 'HEAD') }]);
  assert.equal(ended.scope.state, 'changed');
  assert.equal(ended.scope.count, 1);
});

test('CodexRollout skips TranscriptTail reads when unchanged and wakes via fs.watch on append', async t => {
  const home = makeDir(t, 'agx-res-rollout-');
  const now = new Date(), pad = n => String(n).padStart(2, '0');
  const dayDir = path.join(home, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
  fs.mkdirSync(dayDir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const rolloutFile = path.join(dayDir, `rollout-test-${id}.jsonl`);
  const line = obj => JSON.stringify(obj) + '\n';
  fs.writeFileSync(rolloutFile, line({ type: 'session_meta', payload: { id } })
    + line({ type: 'turn_context', payload: { model: 'gpt-5.4', effort: 'high' } }));

  let changedWaiter;
  const output = new WorkerOutput('codex', () => { changedWaiter?.(); });
  output.sessionId = id;
  const rollout = new CodexRollout(home, output);
  t.after(() => rollout.close());

  const origTailRead = TranscriptTail.prototype.read;
  let tailReads = 0;
  TranscriptTail.prototype.read = function (...args) { tailReads++; return origTailRead.apply(this, args); };
  t.after(() => { TranscriptTail.prototype.read = origTailRead; });

  await rollout.read();
  assert.equal(tailReads, 1);
  assert.equal(output.model, 'gpt-5.4');

  for (let i = 0; i < 20; i++) await rollout.read({ periodic: true });
  assert.equal(tailReads, 1, '20 periodic reads on unchanged rollout file must perform 0 TranscriptTail reads');

  rollout.watch();
  const updated = new Promise(resolve => {
    changedWaiter = () => { if (output.usage().totalOutputTokens === 42) resolve(); };
  });
  fs.appendFileSync(rolloutFile, line({
    type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 42 } } },
  }));
  await updated;
  assert.equal(tailReads, 2, 'appending a line triggers exactly one watched read');
  assert.equal(output.usage().totalOutputTokens, 42);
});

test('a forced rollout read begins after the read under way, so it sees the lines that one missed', async t => {
  const rollout = new CodexRollout(makeDir(t, 'agx-res-force-'), new WorkerOutput('codex', () => {}));
  t.after(() => rollout.close());
  const reads = [], gates = [];
  rollout.update = options => { reads.push(options.force); return new Promise(resolve => gates.push(resolve)); };
  const first = rollout.read();
  let forcedDone = false;
  const forced = rollout.read({ force: true }).then(() => { forcedDone = true; });
  gates[0](); await first;
  assert.deepEqual([reads, forcedDone], [[false, true], false]);
  gates[1](); await forced;
});

test('DetachedRuns.observe finds a receipt change whose watch event was lost by its stat, and reads nothing while it stays the same', async t => {
  const store = new DetachedRuns(path.join(makeDir(t, 'agx-res-lost-'), 'detached')), id = randomUUID();
  store.create({ id, createdAt: Date.now(), settled: false });
  const origInterval = globalThis.setInterval;
  let tick, period, checks = 0;
  t.after(() => { globalThis.setInterval = origInterval; });
  globalThis.setInterval = (fn, ms) => { tick = fn; period = ms; return origInterval(() => {}, 1 << 30); };
  const mute = { on() { return mute; }, close() {}, unref() {} };
  const seen = store.observe(() => { checks++; return store.read(id)?.settled ? 'done' : undefined; }, 1 << 30,
    { files: new Set([id + '.json']), pollInterval: 0, watch: () => mute });
  globalThis.setInterval = origInterval;
  // The check itself runs in promise steps alone, so it is done after a few of them.
  const settled = async () => { for (let step = 0; step < 20; step++) await null; };
  await settled();
  for (let i = 0; i < 5; i++) tick();
  await settled();
  assert.deepEqual([period, checks], [1000, 1]);
  await store.update(id, { settled: true });
  tick();
  assert.equal(await seen, 'done');
});

test('DispatchOutbox.acknowledged caches ack stat, DetachedRuns.observe filters peers, and startDetached throttles prune', async t => {
  const dir = makeDir(t, 'agx-res-outbox-');
  const outboxDir = path.join(dir, 'outbox');
  const runId = randomUUID();
  const outbox = new DispatchOutbox({ directory: outboxDir, id: runId, projectId: 'p1', sessionKey: 'k'.repeat(32) });
  outbox.append({ type: 'dispatch-declared', id: runId });
  outbox.append({ type: 'dispatch-notice', id: runId, controlFailure: null, at: Date.now() });
  const ackFile = path.join(outbox.directory, 'ack.json');

  const origRead = fs.readFileSync, origLstat = fs.lstatSync;
  let ackReads = 0;
  // Windows can give two writes in a row the same times: here every ack.json carries those of one tick.
  fs.lstatSync = function (target, ...rest) {
    const stat = origLstat.call(this, target, ...rest);
    return String(target) === ackFile ? Object.assign(stat, { mtimeNs: 1n, ctimeNs: 1n }) : stat;
  };
  fs.readFileSync = function (target, ...rest) {
    if (String(target) === ackFile) ackReads++;
    return origRead.call(this, target, ...rest);
  };
  t.after(() => { fs.readFileSync = origRead; fs.lstatSync = origLstat; });

  const writeAck = seq => {
    const frame = dispatchFrame({ type: 'dispatch-ack', id: runId }, { projectId: 'p1', sessionKey: outbox.sessionKey, seq });
    // A new file renamed over the old one, as main writes it (dispatch-inbox.cjs): its number tells the two apart.
    fs.writeFileSync(ackFile + '.tmp', JSON.stringify(frame));
    fs.renameSync(ackFile + '.tmp', ackFile);
  };
  writeAck(1);
  for (let i = 0; i < 10; i++) assert.equal(outbox.acknowledged(), 1);
  assert.equal(ackReads, 1, 'unchanged ack.json must be read once across 10 checks while ack < seq');

  writeAck(2);
  assert.equal(outbox.acknowledged(), 2);
  const readsAtSync = ackReads;
  for (let i = 0; i < 10; i++) assert.equal(outbox.acknowledged(), 2);
  assert.equal(ackReads, readsAtSync, 'acknowledged() must read 0 times once ack >= seq');

  // DetachedRuns.observe ignores unrelated sibling receipt files
  const detDir = path.join(dir, 'detached');
  const store = new DetachedRuns(detDir);
  const targetId = randomUUID();
  store.create({ id: targetId, createdAt: Date.now(), settled: false });
  let checks = 0;
  const donePromise = store.observe(() => {
    checks++;
    return store.read(targetId)?.settled ? 'done' : undefined;
  }, 5000, { files: new Set([targetId + '.json']), pollInterval: 0 });
  for (let i = 0; i < 6; i++) store.create({ id: randomUUID(), createdAt: Date.now(), settled: true });
  await store.update(targetId, { settled: true });
  assert.equal(await donePromise, 'done');
  assert.ok(checks <= 4, `peer receipt churn must not trigger repeated target checks (got ${checks})`);

  // startDetached throttles store.prune() to once per window per directory
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const brief = path.join(dir, 'b.md');
  fs.writeFileSync(brief, 'hi\n', { mode: 0o600 });
  const pruneStore = new DetachedRuns(path.join(dir, 'det-prune'));
  let prunes = 0;
  const origPrune = pruneStore.prune.bind(pruneStore);
  pruneStore.prune = (...args) => { prunes++; return origPrune(...args); };
  for (let i = 0; i < 4; i++) {
    await startDetached(['claude', '--role', 'exec', '--title', 'p', '--model', 'claude-sonnet-4-6', '--effort', 'medium',
      '--permission', 'dontAsk', '--cwd', cwd, '--brief', brief, '--out', path.join(dir, `o${i}.md`), '--detach'], {
      env: cleanEnv(), store: pruneStore, timeout: 1000, stdout: null, onEvent: () => {},
      launch: () => {
        const child = new (require('node:events').EventEmitter)();
        child.unref = () => {}; child.kill = () => {};
        queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 0, null); });
        return child;
      },
    });
  }
  assert.equal(prunes, 1, '4 launches in same detached directory must prune at most once');
});

test('isolatedRoot and openDispatchMemory avoid git spawns on main checkout, and connectDispatchControl reports onDisconnect', async t => {
  const dir = makeDir(t, 'agx-res-git-');
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  initGitRepo(cwd);

  const origExecFileSync = cp.execFileSync;
  let gitSpawns = 0;
  cp.execFileSync = function (file, args, ...rest) {
    if (file === 'git') gitSpawns++;
    return origExecFileSync.call(this, file, args, ...rest);
  };
  t.after(() => { cp.execFileSync = origExecFileSync; });

  assert.equal(isolatedRoot(cwd, cwd), null);
  assert.equal(gitSpawns, 0, 'isolatedRoot with main checkout must spawn 0 git processes');

  // GIT_COMMON_DIR alone also moves the repository: Git, not the folder's own .git, then says which checkout is the main one.
  const other = path.join(dir, 'other'), before = process.env.GIT_COMMON_DIR;
  fs.mkdirSync(other, { mode: 0o700 });
  initGitRepo(other);
  gitSpawns = 0;
  process.env.GIT_COMMON_DIR = path.join(other, '.git');
  try { assert.equal(isolatedRoot(cwd, cwd), fs.realpathSync.native(cwd)); }
  finally { if (before === undefined) delete process.env.GIT_COMMON_DIR; else process.env.GIT_COMMON_DIR = before; }

  const mem = openDispatchMemory(cwd, { env: cleanEnv(), readOnly: true, existing: true });
  mem.close?.();
  assert.equal(gitSpawns, 0, 'openDispatchMemory with fromFiles must spawn 0 git processes');

  // Verify onDisconnect fires when control server closes socket
  const control = createDispatchControl({
    resolveRun: auth => ({ runId: auth.runId, projectId: 'term-1', cwd, allow: [], agent: 'codex', readOnly: true }),
  });
  const { address } = await control.listen();
  let disconnected = 0, resolveDisc;
  const discPromise = new Promise(resolve => { resolveDisc = resolve; });
  const client = await connectDispatchControl({
    address, runId: randomUUID(), projectId: 'term-1', sessionKey: 'k'.repeat(32), capability: 'c'.repeat(32),
    cwd, agent: 'codex', allow: [], readOnly: true, timeout: 2000,
    onDisconnect: () => { disconnected++; resolveDisc(); },
  });
  t.after(() => client.close());
  await control.close();
  await discPromise;
  assert.equal(disconnected, 1);
  assert.equal(client.connected, false);
});

test('readCodeFingerprint matches query.codeFingerprint, shares repo stage and disk digest cache across processes, and feeds snapshot', t => {
  const dir = makeDir(t, 'agx-res-fp-');
  const cwd = path.join(dir, 'repo'), cacheDir = path.join(dir, 'fp-cache');
  fs.mkdirSync(cwd, { mode: 0o700 });
  initGitRepo(cwd);
  const past = Date.now() / 1000 - 3600;
  const writePast = (rel, text) => {
    const full = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    fs.utimesSync(full, past, past);
  };
  writePast('a.txt', 'modified-a\n');
  writePast('sub/b.js', 'console.log(1);\n');
  writePast('.agentrix/memory.db', 'ignored-internal');
  const { repoFiles, snapshot } = require('../electron/boundaries.cjs');
  const { readCodeFingerprint } = require('../electron/features/agents/dispatch-memory.cjs');
  const { codeFingerprint } = require('../electron/features/memory/query.cjs');

  const expected = codeFingerprint(cwd);
  assert.match(expected, /^sha256-v1:[a-f0-9]{64}$/);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 3_600_000);

  const repo = repoFiles(cwd);
  const digests = new Map();
  const fp1 = readCodeFingerprint(cwd, repo.root, { maxMs: 5000, maxBytes: 64 * 1024 * 1024, repo, digests, cacheDir });
  assert.equal(fp1, expected, 'shared readCodeFingerprint matches stored sha256-v1 value');
  assert.ok(digests.has('a.txt') && digests.has('sub/b.js'), 'digests map populated for snapshot sharing');

  const snapReads = [];
  const origRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const s = String(file);
    if (s.startsWith(cwd)) snapReads.push(s);
    return origRead.call(fs, file, ...args);
  });
  const snap = snapshot(cwd, repo, { digests });
  assert.deepEqual(snapReads, [], 'snapshot reuses SHA-256 digests from readCodeFingerprint with 0 dirty file reads');
  assert.ok(snap.files.has('a.txt') && snap.files.has('sub/b.js'));

  // Fresh child process reuses disk digest cache with 0 repo file reads and 0 git ls-files when repo stage is supplied.
  const childProbe = `
    const fs = require('node:fs'), cp = require('node:child_process');
    const origNow = Date.now;
    Date.now = () => origNow() + 3600000;
    let repoReads = 0, lsFiles = 0;
    const cwd = process.argv[1], cacheDir = process.argv[2], boundsPath = process.argv[3], dmemPath = process.argv[4];
    const origRead = fs.readFileSync, origExec = cp.execFileSync;
    let phase = '';
    fs.readFileSync = function(f, ...a) {
      if (phase === 'fp' && String(f).startsWith(cwd)) repoReads++;
      return origRead.call(this, f, ...a);
    };
    cp.execFileSync = function(file, args, ...a) {
      if (phase === 'fp' && file === 'git' && args[0] === 'ls-files') lsFiles++;
      return origExec.call(this, file, args, ...a);
    };
    const { repoFiles } = require(boundsPath);
    const { readCodeFingerprint } = require(dmemPath);
    const repo = repoFiles(cwd);
    phase = 'fp';
    const fp = readCodeFingerprint(cwd, repo.root, { maxMs: 5000, maxBytes: 64 * 1024 * 1024, repo, cacheDir });
    console.log(JSON.stringify({ fp, repoReads, lsFiles }));
  `;
  const child = JSON.parse(cp.execFileSync(process.execPath, [
    '-e', childProbe, cwd, cacheDir,
    require.resolve('../electron/boundaries.cjs'),
    require.resolve('../electron/features/agents/dispatch-memory.cjs'),
  ], { env: cleanEnv(), encoding: 'utf8', windowsHide: true }));
  assert.equal(child.fp, expected);
  assert.equal(child.repoReads, 0, 'fresh process reads 0 unchanged files from disk');
  assert.equal(child.lsFiles, 0, 'readCodeFingerprint reuses repo stage without spawning git ls-files');

  // Modifying one file changes fingerprint to match query.codeFingerprint again.
  writePast('a.txt', 'MODIFIED-A\n');
  const nextExpected = codeFingerprint(cwd);
  assert.notEqual(nextExpected, expected);
  assert.equal(readCodeFingerprint(cwd, repo.root, { maxMs: 5000, maxBytes: 64 * 1024 * 1024, cacheDir }), nextExpected);
});

test('process-guard loads cleanly inside Lab memoryModules and lazily resolves process-kill.cjs on disk', () => {
  const { runtimeFiles } = require('../integration/dispatch.cjs');
  const { memoryModules } = require('../electron/features/lab/executor.cjs');
  const carried = Object.fromEntries(Object.entries(runtimeFiles()).map(([file, text]) => ['electron/' + file, text]));
  carried['dispatch.cjs'] = fs.readFileSync(DISPATCH, 'utf8');
  const guard = memoryModules(carried, 'electron/features/codex-app-server/process-guard.cjs');
  assert.equal(typeof guard.guardHookCommand, 'function');
  assert.equal(typeof guard.runGuard, 'function');
  const diskGuard = require('../electron/features/codex-app-server/process-guard.cjs');
  const cmd = diskGuard.guardHookCommand({ command: process.execPath, args: ['/x/dispatch.cjs', 'guard-command'] }, 'linux');
  assert.match(cmd, /process-kill\.cjs/);
  assert.doesNotMatch(cmd, /dispatch\.cjs/);
});

test('res-dispatch: a role tool server starts two file threads on Windows and hands its own number to no child', { skip: process.platform !== 'win32' }, async t => {
  const dir = makeDir(t, 'agx-res-threads-'), probe = path.join(dir, 'probe.cjs'), seen = path.join(dir, 'seen.json');
  fs.writeFileSync(probe, `const fs = require('fs'), stat = fs.stat, first = [];
fs.stat = function (...args) { first.push(process.env.UV_THREADPOOL_SIZE ?? null); return stat.apply(this, args); };
process.on('exit', () => fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify([first[0], process.env.UV_THREADPOOL_SIZE ?? null])));`);
  for (const [own, expected] of [[undefined, ['2', null]], ['6', [null, '6']]]) {
    const env = cleanEnv(own ? { UV_THREADPOOL_SIZE: own } : {});
    if (!own) delete env.UV_THREADPOOL_SIZE;
    const child = cp.spawn(process.execPath, ['-r', probe, path.join(__dirname, '../integration/dispatch.cjs'), 'mcp', 'claude'], { cwd: dir, env, windowsHide: true });
    child.stdin.end();
    const code = await new Promise(resolve => child.once('close', resolve));
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')).map((value, index) => index || value !== own ? value : null), expected, `own number: ${own}`);
  }
});
