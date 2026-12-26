const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { argumentsOf, startDetached, waitDetached, run, renderDispatchLine } = require('../integration/dispatch.cjs');
const { started: startEvent, ended: endEvent, waiting: waitingEvent } = require('./helpers/dispatch-events.cjs');
const { DetachedRuns } = require('../integration/dispatch-outbox.cjs');
const { updateDispatchSeats, updateDispatchLaunchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');

test('receipt rename retries sharing errors with bounded backoff while a reader holds the file', async t => {
  const base = receipts(t), id = randomUUID(), delays = [], failures = ['EPERM', 'EACCES', 'EBUSY'];
  base.create({ id, createdAt: Date.now() });
  const reader = await fs.promises.open(base.file(id), 'r');
  let attempts = 0;
  const store = new DetachedRuns(base.directory, {
    rename: async (from, to) => {
      assert.equal(JSON.parse(await reader.readFile('utf8') || '{}').id || id, id);
      if (attempts < failures.length) throw Object.assign(new Error('Synthetic reader sharing violation'), { code: failures[attempts++] });
      attempts++; await reader.close(); return fs.promises.rename(from, to);
    }, delay: async ms => { delays.push(ms); },
  });
  await store.update(id, { startedLine: 'started' });
  assert.equal(attempts, 4); assert.deepEqual(delays, [5, 10, 20]); assert.equal(store.read(id).startedLine, 'started');
});

test('receipt retries stop at their bound and a later update retains failed changes', async t => {
  const base = receipts(t), id = randomUUID(), delays = []; let blocked = true, attempts = 0;
  base.create({ id, createdAt: Date.now() });
  const store = new DetachedRuns(base.directory, { rename: async (from, to) => {
    attempts++; if (blocked) throw Object.assign(new Error('Synthetic locked receipt'), { code: 'EPERM' });
    return fs.promises.rename(from, to);
  }, delay: async ms => { delays.push(ms); } });
  await assert.rejects(store.update(id, { startedLine: 'started' }), { code: 'EPERM' });
  assert.equal(attempts, 8); assert.equal(delays.reduce((sum, ms) => sum + ms, 0), 635);
  blocked = false; await store.update(id, { endedLine: 'ended', settled: true });
  assert.equal(store.read(id).startedLine, 'started'); assert.equal(store.read(id).endedLine, 'ended');
});

test('receipt readers retain the last complete value across missing and partial replacements', t => {
  const store = receipts(t), id = randomUUID(); store.create({ id, createdAt: Date.now() });
  fs.writeFileSync(store.file(id), '{'); assert.equal(store.read(id).id, id);
  const fresh = new DetachedRuns(store.directory); assert.equal(fresh.read(id), undefined);
  fs.unlinkSync(store.file(id)); assert.equal(store.read(id).id, id); assert.equal(fresh.read(id), null);
});

test('wait reports an unknown id and still collects a known run, printing its start once across waits', async t => {
  const store = receipts(t), id = randomUUID(), unknown = randomUUID(); let text = '';
  store.create({ id, createdAt: Date.now(), settled: true, exitCode: 0, started: startEvent(id), ended: endEvent(id),
    startedLine: 'stale start', endedLine: 'stale end' });
  const output = { write: value => { text += value; } };
  assert.equal(await waitDetached({ ids: [unknown, id], timeout: 0 }, { store, stdout: output }), 1);
  assert.match(text, new RegExp(`unknown run ${unknown}`)); assert.match(text, new RegExp(`ended ${id}`));
  await waitDetached({ ids: [id], timeout: 0 }, { store: new DetachedRuns(store.directory), stdout: output });
  assert.equal(text.split(`[dispatch] started ${id}`).length, 2);
  assert.doesNotMatch(text, /stale/);
});

test('legacy receipt text remains opaque and cannot set the machine-readable outcome', async t => {
  const store = receipts(t), id = randomUUID(), events = [];
  const endedLine = `[dispatch] ended ${id} · exit 0 reason permission`;
  fs.writeFileSync(store.file(id), JSON.stringify({ id, settled: true, exitCode: 0, endedLine }));
  assert.equal(store.read(id).legacy, true);
  let text = '';
  assert.equal(await waitDetached({ ids: [id], timeout: 0 }, { store, onEvent: event => events.push(event), stdout: { write: value => { text += value; } } }), 0);
  assert.equal(text, endedLine + '\n');
  assert.deepEqual(events.map(event => [event.type, event.reason, event.result.source]), [['dispatch.ended', 'unknown', 'legacy']]);
  fs.writeFileSync(store.file(id), JSON.stringify({ id, format: 'agentrix.detached-run', version: 3, endedLine }));
  assert.throws(() => store.read(id), { code: 'wire.unsupported_version' });
});

test('wait for any returns on a missing receipt while ordinary wait keeps observing the other runs', async t => {
  const store = receipts(t), id = randomUUID(), unknown = randomUUID();
  store.create({ id, createdAt: Date.now() });
  for (const untilAny of [true, false]) {
    let text = '', observed = false;
    const status = await waitDetached({ ids: [unknown, id], timeout: 240 }, {
      store, untilAny, stdout: { write: value => { text += value; } },
      observe: async () => { observed = true; },
    });
    assert.equal(observed, !untilAny);
    assert.equal(status, untilAny ? 1 : 75);
    assert.ok(text.includes(`[dispatch] unknown run ${unknown}\n`));
    assert.ok(text.includes(`[dispatch] still running ${id} `));
  }
});

test('detached startup reports an owner wait while status can read it and claim the eventual start', async t => {
  const store = receipts(t), statuses = [];
  let id, text = '', status = '';
  const launch = (_file, args) => {
    id = path.basename(args.at(-1), '.json');
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  store.observe = async (check, timeout) => {
    assert.equal(timeout, 60_000);
    await store.update(id, { admitted: true, waiting: waitingEvent(id, 'waiting for the owner') });
    assert.equal(check(), undefined);
    assert.equal(await waitDetached({ ids: [id], timeout: 0 }, { store, stdout: { write: line => { status += line; } } }), 75);
    await store.update(id, { started: startEvent(id), waiting: null });
    assert.equal(store.claimStart(id), true);
    return check();
  };
  const code = await startDetached(['codex', '--detach', '--role', 'review', '--title', 'Synthetic wait', '--model', 'gpt-6.1-sol', '--effort', 'high',
    '--cwd', store.directory, '--brief', 'brief', '--out', 'out'], {
    store, env: {}, launch, stdout: { write: line => { text += line; } }, onTiming: info => statuses.push(info),
  });
  assert.equal(code, 0);
  assert.match(status, /still running.*waiting for the owner/);
  assert.match(text, /waiting for the owner\n\[dispatch\] started/);
  assert.equal(statuses[0].waiting.message, 'waiting for the owner');
  assert.equal(store.read(id).waiting, null);
});

test('detached launcher saves absolute cwd and notices a helper load failure immediately', async t => {
  const store = receipts(t); let saved, text = '';
  const result = await startDetached(['claude', '--detach', '--role', 'review', '--title', 'Synthetic crash', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', path.relative(process.cwd(), store.directory), '--brief', 'brief.md', '--out', 'answer.md'], {
    store, stdout: { write: value => { text += value; } }, launch: (_file, args, options) => {
      const id = path.basename(args.at(-1), '.json'), child = new EventEmitter(); saved = store.read(id);
      assert.equal(saved.argv[saved.argv.indexOf('--cwd') + 1], options.cwd); assert.ok(path.isAbsolute(options.cwd));
      child.unref = () => {}; queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 1, null); }); return child;
    },
  });
  assert.equal(result, 1); assert.match(text, /failed to start/); assert.equal(store.read(saved.id).settled, true);
});

test('unadmitted helper timeout records settlement after observing its exit', async t => {
  const store = receipts(t); let id, killed = false;
  store.observe = async () => null;
  const code = await startDetached(['claude', '--detach', '--role', 'review', '--title', 'Synthetic timeout', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', 'brief', '--out', 'out'], {
    store, stdout: { write() {} }, launch: (_file, args) => {
      id = path.basename(args.at(-1), '.json');
      const child = new EventEmitter();
      child.unref = () => {};
      child.kill = () => { killed = true; queueMicrotask(() => child.emit('exit', 1, null)); };
      queueMicrotask(() => child.emit('spawn')); return child;
    },
  });
  assert.equal(code, 1); assert.equal(killed, true); assert.equal(store.read(id).settled, true);
});

test('a detached Codex helper keeps the seat it parsed if the bootstrap changes before the child starts', async t => {
  const store = receipts(t), bootstrap = path.join(store.directory, 'bootstrap.json');
  const first = { developer: { model: 'gpt-6.2-sol', effort: 'high', fast: true } };
  updateDispatchSeats(bootstrap, first);
  const argv = ['codex', '--detach', '--role', 'review', '--title', 'Fixture', '--seat', 'developer',
    '--cwd', store.directory, '--brief', 'brief.md', '--out', 'answer.md', '--model', 'gpt-6.1-sol', '--effort', 'medium'];
  let childOptions;
  const launchSnapshot = { developer: { model: 'gpt-6.1-sol', effort: 'medium', fast: false } };
  updateDispatchLaunchSeats(bootstrap, launchSnapshot);
  const launchEnv = { AGENTRIX_BOOTSTRAP: bootstrap };
  const code = await startDetached(argv, { store, env: launchEnv, stdout: { write() {} },
    launch: (_file, args, { env }) => {
      updateDispatchSeats(bootstrap, { developer: { model: 'gpt-6.2-astra', effort: 'xhigh', fast: false } });
      updateDispatchLaunchSeats(bootstrap, { developer: { model: 'gpt-6.2-astra', effort: 'xhigh', fast: false } });
      const { argv: saved } = store.read(path.basename(args.at(-1), '.json'));
      childOptions = argumentsOf(saved, env, JSON.parse(env.AGENTRIX_DISPATCH_PINNED_SEATS ?? 'null'));
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 1, null); });
      return child;
    },
  });
  assert.equal(code, 1);
  assert.deepEqual([childOptions?.model, childOptions?.effort, childOptions?.fast], ['gpt-6.2-sol', 'high', true]);
});

test('wait rejects a reused PID whose socket identity differs from the run lease', async t => {
  const store = receipts(t), id = randomUUID(), filename = path.resolve(__dirname, '../integration/dispatch.cjs');
  const { Module, createRequire } = require('node:module'), realRequire = createRequire(filename), loaded = new Module(filename, module);
  loaded.filename = filename; loaded.paths = module.paths;
  loaded.require = name => name === 'node:net' ? { createConnection: () => {
    const socket = new EventEmitter(); socket.setTimeout = () => {}; socket.destroy = () => {};
    queueMicrotask(() => socket.emit('data', Buffer.from(randomUUID()))); return socket;
  } } : realRequire(name);
  loaded._compile(fs.readFileSync(filename, 'utf8'), filename);
  store.create({ id, createdAt: Date.now(), helperPid: process.pid, lease: { port: 123, token: randomUUID() } });
  store.decide(id, 'begun');
  let text = '';
  assert.equal(await loaded.exports.waitDetached({ ids: [id], timeout: 0 }, { store, stdout: { write: value => { text += value; } } }), 0);
  assert.match(text, /helper exited without a final receipt/); assert.doesNotMatch(text, /still running/);
});

test('an uncertain identity probe cannot declare a live helper dead', async t => {
  const store = receipts(t), id = randomUUID(); store.create({ id, helperPid: 123, createdAt: Date.now() }); let text = '';
  assert.equal(await waitDetached({ ids: [id], timeout: 0 }, { store, alive: () => null, stdout: { write: value => { text += value; } } }), 75);
  assert.match(text, /still running/); assert.doesNotMatch(text, /helper exited/);
});

test('a dead detached helper from a previous app runtime receives a durable interruption receipt', async t => {
  const store = receipts(t), id = randomUUID(), events = [];
  store.create({ id, cwd: store.directory, helperPid: 123, createdAt: Date.now(), launchRuntime: 'runtime-old' });
  store.decide(id, 'begun');
  const env = { AGENTRIX_BOOTSTRAP: path.join(store.directory, 'runtime-new', 'pane.json') };
  await waitDetached({ ids: [id], timeout: 0 }, { store, env, alive: () => false, onEvent: event => events.push(event) });
  assert.deepEqual(events.map(event => event.reason), ['restart-interrupted']);
  assert.equal(store.read(id).ended.detail, '应用重启时中断');
});

test('wait reads the receipt written while checking whether the helper exited', async t => {
  const store = receipts(t), id = randomUUID(), at = Date.now(), events = [];
  store.create({ id, helperPid: 123, createdAt: at });
  const ended = endEvent(id, 'exit', { at });
  const alive = async () => {
    await store.update(id, { settled: true, exitCode: 0, endedAt: at, ended });
    return false;
  };
  assert.equal(await waitDetached({ ids: [id], timeout: 0 }, { store, alive, onEvent: event => events.push(event) }), 0);
  assert.deepEqual(events, [ended]);
});

test('receipt pruning removes old receipts no live helper holds and their launcher logs', t => {
  const store = receipts(t), old = randomUUID(), running = randomUUID(), now = Date.now();
  store.create({ id: old, createdAt: now - 8 * 86400000, settled: true });
  store.create({ id: running, createdAt: now - 8 * 86400000, helperPid: process.pid });
  fs.writeFileSync(store.file(old) + '.log', 'old'); store.prune(now);
  assert.equal(fs.existsSync(store.file(old)), false); assert.equal(fs.existsSync(store.file(old) + '.log'), false);
  assert.equal(fs.existsSync(store.file(running)), true);
});

test('detached receipt watches use the physical Windows directory', async t => {
  const store = receipts(t), watcher = new EventEmitter();
  watcher.close = () => {};
  const watch = t.mock.method(fs, 'watch', () => watcher);
  assert.equal(await store.observe(() => 'ready', 0), 'ready');
  const expected = process.platform === 'win32' ? fs.realpathSync.native(store.directory) : store.directory;
  assert.deepEqual(watch.mock.calls.map(call => call.arguments[0]), [expected]);
});

test('concurrent reader process cannot break four hundred receipt replacements', async t => {
  const store = receipts(t), id = randomUUID(); store.create({ id, createdAt: Date.now() });
  const code = `const fs = require('node:fs'), path = require('node:path'), file = process.argv[1];
    let reads = 0;
    const watcher = fs.watch(fs.realpathSync.native(path.dirname(file)), (_, name) => {
      if (name && name !== path.basename(file)) return;
      if (Number.isInteger(JSON.parse(fs.readFileSync(file, 'utf8')).index)) reads++;
    });
    process.on('message', () => { watcher.close(); process.exitCode = reads ? 0 : 1; process.disconnect(); });
    process.send('ready');`;
  const reader = spawn(process.execPath, ['-e', code, store.file(id)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  const closed = once(reader, 'close'); t.after(() => { if (reader.exitCode === null) reader.kill(); });
  await once(reader, 'message');
  try {
    for (let index = 0; index < 400; index++) await store.update(id, { index });
    assert.equal(store.read(id).index, 399);
  } finally { reader.send('stop'); assert.equal((await closed)[0], 0, 'the concurrent reader saw complete updated receipts'); }
});

test('receipt write failures cannot prevent the signed start and end events', async t => {
  const store = receipts(t), id = randomUUID(), filename = path.resolve(__dirname, '../integration/dispatch.cjs');
  const { Module, createRequire } = require('node:module'), { PassThrough } = require('node:stream');
  const realRequire = createRequire(filename), loaded = new Module(filename, module), attempts = [];
  loaded.filename = filename; loaded.paths = module.paths;
  const bootstrap = path.join(store.directory, 'bootstrap.json'), brief = path.join(store.directory, 'brief.md');
  fs.writeFileSync(brief, 'Synthetic receipt failure'); fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'synthetic-pipe', projectId: 'synthetic', sessionKey: 'synthetic-key' }));
  loaded.require = name => {
    if (name.replaceAll('\\', '/').endsWith('/features/team/team.cjs')) return { ...realRequire(name), projectTeam: () => null };
    if (name.endsWith('dispatch-outbox.cjs')) return { ...realRequire(name), DetachedRuns: class extends DetachedRuns {
      update(runId, changes) {
        if (changes.startedLine || changes.endedLine) { attempts.push(changes); throw Object.assign(new Error('Synthetic locked receipt'), { code: 'EPERM' }); }
        return super.update(runId, changes);
      }
    } };
    if (name === 'node:net') return {
      createServer: () => { const server = new EventEmitter(); server.listen = (_port, _host, callback) => queueMicrotask(callback); server.address = () => ({ port: 123 }); server.close = callback => callback(); return server; },
    };
    return realRequire(name);
  };
  loaded._compile(fs.readFileSync(filename, 'utf8'), filename);
  store.create({ id, source: 'dispatch', createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Synthetic failure', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', path.join(store.directory, 'answer.md')] });
  // Claude Code runs only in the Virtual Lab, so its meter carries the signed events.
  const events = [];
  const code = await loaded.exports.runDetached(store.file(id), {
    env: { PATH: '', HOME: store.directory, USERPROFILE: store.directory, CODEX_HOME: path.join(store.directory, 'codex'), CLAUDE_CONFIG_DIR: path.join(store.directory, 'claude'), AGENTRIX_BOOTSTRAP: bootstrap },
    labMeter: async event => { events.push(event); return true; },
    resolveExecutable: () => ({ file: 'synthetic-worker', args: [] }), launch: () => {
      const child = new EventEmitter(); child.pid = 123; child.exitCode = null; child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin.once('finish', () => queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, model: 'claude-sonnet-5-5', effort: 'high', fast_mode: false }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: id, result: 'done' }) + '\n');
        child.stdout.end(); child.stderr.end(); child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0, null);
      })); return child;
    },
  });
  assert.equal(code, 0); assert.equal(events.filter(event => event.type === 'dispatch-start').length, 1);
  assert.equal(events.filter(event => event.type === 'dispatch-end').length, 1); assert.equal(attempts.length, 2);
  const { settled, endedAt } = store.read(id);
  const { startedAt, confirmedAt } = attempts[0];
  assert.equal(settled, true);
  assert.ok(startedAt <= confirmedAt && confirmedAt <= endedAt && endedAt <= Date.now());
});

test('a failed Claude broker turn acknowledges finish and saves the failed receipt', async t => {
  const store = receipts(t), id = randomUUID(), session = randomUUID();
  const bootstrap = path.join(store.directory, 'bootstrap.json'), brief = path.join(store.directory, 'brief.md');
  const out = path.join(store.directory, 'answer.md'), answer = 'I cannot complete that request.';
  fs.writeFileSync(brief, 'Synthetic failed turn');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: 'synthetic', controlCapability: 'synthetic', projectId: 'fixture', sessionKey: 'fixture' }));
  const remote = Promise.withResolvers(), finishes = [];
  const dispatch = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (!name.endsWith('dispatch-control.cjs')) return load(name);
    return { connectDispatchControl: async ({ onEvent }) => ({ close() {}, async request(method, payload) {
      if (method === 'control.finish') {
        finishes.push(payload);
        remote.resolve({ status: 'failed' });
        return { status: 'queued' };
      }
      assert.equal(method, 'claude-sdk.run');
      const push = (type, payload) => onEvent({ type, payload, providerSessionId: session, turnId: 'turn' });
      push('path.changed', { selected: 'subscription' });
      push('turn.started', {});
      push('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: answer, phase: 'commentary' } });
      push('turn.completed', { status: 'failed' });
      // Let the broken helper unwind even when it never acknowledges the fake worker.
      const watchdog = setTimeout(() => remote.resolve({ status: 'failed' }), 1500);
      return remote.promise.finally(() => clearTimeout(watchdog));
    } }) };
  });
  store.create({ id, out, source: 'dispatch', createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Synthetic failed turn',
    '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', out] });
  let helperLog = '';
  const code = await dispatch.runDetached(store.file(id), {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, stdout: null, helperLog: { write: text => { helperLog += text; } },
    resolveExecutable: () => assert.fail('the fixture broker needs no CLI'),
  });
  // Every startup stage reached is in helper.log once, in order, through the session's confirmation.
  const stages = helperLog.trim().split('\n');
  assert.deepEqual(stages.map(line => line.split(' ')[3]),
    ['start', 'createRun_done', 'prompt_built', 'admitted', 'control_ready', 'spawn_agent', 'session_confirmed']);
  assert.match(stages[1], /createRun_done ms=\d+ spooled=(?:yes|no) codeState=(?:yes|no)$/);
  assert.match(stages[4], /control_ready ok=yes$/);
  assert.match(stages[5], /spawn_agent mode=broker agent=claude$/);
  assert.deepEqual(finishes, [{ allowContinuation: false }]);
  assert.equal(code, 1);
  const receipt = store.read(id);
  assert.equal(receipt.settled, true);
  assert.equal(receipt.ended.reason, 'error');
  assert.equal(fs.existsSync(out), false, 'a commentary reply is not the role’s answer');
});

test('a broker request refused before the session leaves its scrubbed code and message as the last helper.log stage', async t => {
  const store = receipts(t), id = randomUUID(), home = os.userInfo().homedir;
  const bootstrap = path.join(store.directory, 'bootstrap.json'), brief = path.join(store.directory, 'brief.md'), out = path.join(store.directory, 'answer.md');
  fs.writeFileSync(brief, 'Synthetic refused broker');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: 'synthetic', controlCapability: 'synthetic', projectId: 'fixture', sessionKey: 'fixture' }));
  const dispatch = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => name.endsWith('dispatch-control.cjs')
    ? { connectDispatchControl: async () => ({ close() {}, async request() {
      throw Object.assign(new Error(`model refused, sessionKey=abc123def456 in ${home}`), { code: 'broker_refused' });
    } }) } : load(name));
  store.create({ id, out, source: 'dispatch', createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Synthetic refused broker',
    '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', out] });
  let helperLog = '';
  const code = await dispatch.runDetached(store.file(id), { env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, stdout: null,
    helperLog: { write: text => { helperLog += text; } }, resolveExecutable: () => assert.fail('the fixture broker needs no CLI') });
  assert.equal(code, 1);
  const stages = helperLog.trim().split('\n');
  assert.deepEqual(stages.slice(-2).map(line => line.split(' ')[3]), ['spawn_agent', 'broker_error']);
  assert.match(stages.at(-1), /broker_error code=broker_refused message="model refused, sessionKey=<secret> in <home>"$/);
  assert.ok(!helperLog.includes('abc123def456') && !helperLog.includes(home));
});

function receipts(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-detach-receipts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new DetachedRuns(root);
}

test('standalone Linux receipts use separate uid roots while Windows keeps its per-user temp root', t => {
  const store = receipts(t), filename = path.resolve(__dirname, '../integration/dispatch.cjs');
  const temporary = fs.realpathSync(store.directory);
  const legacy = path.join(temporary, 'agentrix-dispatch'); fs.mkdirSync(legacy);
  function locate(platform, uid) {
    const processView = Object.create(process);
    Object.defineProperty(processView, 'platform', { value: platform });
    processView.getuid = () => uid;
    const { detachedRuns } = loadWithStubs(filename, (name, realRequire) => {
      if (name === 'node:process') return processView;
      if (name === 'node:os') return { ...realRequire(name), tmpdir: () => store.directory };
      if (name === 'node:fs') return { ...fs, lstatSync: (...args) => {
        if (platform === 'linux') assert.notEqual(args[0], legacy, 'Linux must never inspect the other owner\'s shared root');
        const stat = fs.lstatSync(...args);
        return stat && { ...stat, uid, mode: 0o40700, isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
      } };
      if (name.replaceAll('\\', '/').endsWith('/features/team/team.cjs')) return { ...realRequire(name), projectTeam: () => null };
      return realRequire(name);
    });
    return detachedRuns(store.directory, true).directory;
  }
  const first = locate('linux', 1001), second = locate('linux', 1002);
  assert.ok(first.startsWith(path.join(temporary, 'agentrix-dispatch-1001') + path.sep));
  assert.ok(second.startsWith(path.join(temporary, 'agentrix-dispatch-1002') + path.sep));
  assert.notEqual(first, second);
  fs.rmdirSync(legacy);
  // Windows's temp root is already per-user; its legacy receipt path remains stable.
  assert.ok(locate('win32', 1001).startsWith(legacy + path.sep));
});

test('a Linux receipt folder this user owns with a widened mode is narrowed to 0700; another user\'s folder is still refused', t => {
  const { standaloneReceiptDirectory } = require('../electron/session-files.cjs');
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-receipt-mode-')));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const cwd = fs.realpathSync(temporary);
  // Every level exists with the given owner and mode until chmodSync narrows it (unless chmod fails).
  function locate({ owner, mode, chmodFails = false }) {
    const modes = new Map(), chmods = [];
    const files = { ...fs, mkdirSync: () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); },
      lstatSync: folder => ({ uid: owner, mode: modes.get(folder) ?? mode, isDirectory: () => true }),
      chmodSync: (folder, value) => { chmods.push(value); if (chmodFails) throw Object.assign(new Error('denied'), { code: 'EPERM' }); modes.set(folder, 0o40000 | value); } };
    try { return { directory: standaloneReceiptDirectory(cwd, { create: true, files, temporary, platform: 'linux', uid: 1000 }), chmods }; }
    catch (error) { return { error: error.message, chmods }; }
  }
  const widened = locate({ owner: 1000, mode: 0o40775 });
  assert.ok(widened.directory?.startsWith(path.join(temporary, 'agentrix-dispatch-1000') + path.sep), JSON.stringify(widened));
  assert.deepEqual(widened.chmods, [0o700, 0o700, 0o700]);
  assert.deepEqual(locate({ owner: 1000, mode: 0o40700 }).chmods, [], 'a private folder is left as it is');
  const foreign = locate({ owner: 1001, mode: 0o40700 });
  assert.match(foreign.error, /^Unsafe standalone receipt directory: /);
  assert.deepEqual(foreign.chmods, [], 'another user\'s folder is never changed');
  assert.match(locate({ owner: 1000, mode: 0o40775, chmodFails: true }).error, /^Unsafe standalone receipt directory: /);
});

test('prune removes old orphaned receipt temp files and preserves recent replacements', t => {
  const store = receipts(t), now = Date.now(), old = store.file(randomUUID()) + '.123.tmp', recent = store.file(randomUUID()) + '.456.tmp';
  fs.writeFileSync(old, 'orphan'); fs.writeFileSync(recent, 'active');
  const past = new Date(now - 8 * 86400000); fs.utimesSync(old, past, past);
  store.prune(now);
  assert.equal(fs.existsSync(old), false); assert.equal(fs.existsSync(recent), true);
});

test('a fate copy a crash left behind, linked to the decided fate, is never written into: the fate stays, and prune clears new copies', t => {
  const store = receipts(t), id = randomUUID(), fate = store.file(id) + '.fate';
  store.create({ id, argv: [], source: 'dispatch', cwd: store.directory, out: path.join(store.directory, 'out.md'), createdAt: Date.now(), fenced: true });
  // A helper of this same pid linked its copy to the fate and died before it removed the copy.
  fs.writeFileSync(fate, 'begun'); fs.linkSync(fate, `${fate}.${process.pid}.tmp`);
  assert.equal(store.decide(id, 'settled'), false, 'a settler loses to the begun fate');
  assert.equal(store.decided(id), 'begun');
  assert.deepEqual(fs.readdirSync(store.directory).filter(name => name.endsWith('.tmp')), [`${id}.json.fate.${process.pid}.tmp`], 'its own copy is gone');
  const copy = `${fate}.0123456789abcdef.tmp`, past = new Date(Date.now() - 8 * 86400000);
  fs.writeFileSync(copy, 'settled'); fs.utimesSync(copy, past, past); fs.utimesSync(`${fate}.${process.pid}.tmp`, past, past);
  store.prune();
  assert.deepEqual(fs.readdirSync(store.directory).filter(name => name.endsWith('.tmp')), [], 'prune clears old copies of either name');
  assert.equal(store.decided(id), 'begun');
  // Every field a launcher writes into a receipt is one its format names.
  const { required, optional } = require('../electron/features/agents/dispatch-events.cjs').WIRE_FIELDS.files['agentrix.detached-run'];
  assert.deepEqual(Object.keys(store.read(id, { fresh: true })).filter(key => !['format', 'version', ...required, ...optional].includes(key)), []);
});

test('a fast helper exit cannot overwrite a finished receipt through the parent stale cache', async t => {
  const store = receipts(t), disk = new DetachedRuns(store.directory), read = store.read.bind(store); let id, initial;
  store.observe = () => new Promise(() => {});
  store.read = (runId, options) => options?.fresh ? read(runId, options) : initial || read(runId);
  const code = await startDetached(['claude', '--detach', '--role', 'review', '--title', 'Synthetic fast exit', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', 'brief', '--out', 'out'], {
    store, stdout: { write() {} }, launch: (_file, args) => {
      id = path.basename(args.at(-1), '.json'); initial = read(id);
      const child = new EventEmitter(); child.unref = () => {};
      queueMicrotask(() => {
        child.emit('spawn');
        const ended = endEvent(id);
        void disk.update(id, { started: startEvent(id), ended, endedLine: renderDispatchLine(ended), settled: true, exitCode: 0 }).then(() => child.emit('exit', 0, null));
      }); return child;
    },
  });
  assert.equal(code, 0); assert.equal(disk.read(id).exitCode, 0); assert.match(disk.read(id).endedLine, /exit 0/);
});

test('admission timeout waits for helper exit, keeps a concurrently finished receipt and reports the configured deadline', async t => {
  const store = receipts(t), disk = new DetachedRuns(store.directory);
  const args = ['claude', '--detach', '--role', 'review', '--title', 'Fixture', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', store.directory, '--brief', 'brief', '--out', 'out'];
  store.observe = async () => null;
  for (const completed of [true, false]) {
    const events = [];
    let id;
    const code = await startDetached(args, {
      store, timeout: 2500, onEvent: event => events.push(event), launch: (_file, words) => {
        id = path.basename(words.at(-1), '.json');
        const child = new EventEmitter();
        child.unref = () => {};
        child.kill = () => {
          queueMicrotask(async () => {
            if (completed) await disk.update(id, { started: startEvent(id), ended: endEvent(id), settled: true, exitCode: 0 });
            child.emit('exit', completed ? 0 : 1, null);
          });
        };
        queueMicrotask(() => child.emit('spawn'));
        return child;
      },
    });
    assert.equal(code, completed ? 0 : 1);
    assert.equal(disk.read(id).exitCode, code);
    if (completed) assert.equal(events[0].type, 'dispatch.started');
    else {
      assert.equal(events[0].type, 'dispatch.start-failed');
      assert.match(renderDispatchLine(events[0]), /within 2\.5 s/);
    }
  }
});

test('an unreadable receipt stays running while other selected receipts settle', async t => {
  const store = receipts(t), damaged = randomUUID(), healthy = randomUUID();
  for (const id of [damaged, healthy]) store.create({ id, createdAt: Date.now() });
  const initial = store.read(damaged);
  fs.writeFileSync(store.file(damaged), JSON.stringify({ ...initial, version: 27 }));
  await store.update(healthy, { settled: true, ended: endEvent(healthy), exitCode: 0 });
  const events = [];
  assert.equal(await waitDetached({ ids: [damaged, healthy], timeout: 0 }, { store, onEvent: event => events.push(event) }), 75);
  assert.deepEqual(events.filter(event => event.type !== 'dispatch.notice').map(event => [event.type, event.id]), [
    ['dispatch.ended', healthy], ['dispatch.running', damaged],
  ]);
  fs.writeFileSync(store.file(damaged), JSON.stringify(initial));
  await store.update(damaged, { settled: true, ended: endEvent(damaged), exitCode: 0 });
  assert.equal(await waitDetached({ ids: [damaged], timeout: 0 }, { store, onEvent: event => events.push(event) }), 0);
  assert.equal(events.at(-1).id, damaged);
  assert.equal(events.at(-1).type, 'dispatch.ended');
});

test('conditional parent settlement refuses a transient fresh read and preserves an ended receipt', async t => {
  const store = receipts(t), id = randomUUID(); store.create({ id, settled: true, exitCode: 0, endedLine: 'ended' });
  const disk = new DetachedRuns(store.directory), read = store.read.bind(store);
  store.read = (runId, options) => options?.fresh ? undefined : read(runId);
  assert.equal(await store.update(id, { settled: true, exitCode: 1 }, { unlessEnded: true }), undefined);
  assert.equal(disk.read(id).exitCode, 0);
});

test('parent settlement rechecks completion after a sharing-error backoff', async t => {
  const disk = receipts(t), id = randomUUID(); disk.create({ id, createdAt: Date.now() }); let attempts = 0;
  const store = new DetachedRuns(disk.directory, {
    rename: async () => { attempts++; throw Object.assign(new Error('Synthetic sharing violation'), { code: 'EPERM' }); },
    delay: async () => {
      // Simulate the other process's distinct temporary file without sharing this process's PID suffix.
      const temporary = disk.file(id) + '.helper.tmp';
      fs.writeFileSync(temporary, JSON.stringify({ ...disk.read(id), endedLine: 'ended successfully', settled: true, exitCode: 0 }));
      fs.renameSync(temporary, disk.file(id));
    },
  });
  const final = await store.update(id, { settled: true, exitCode: 1 }, { unlessEnded: true });
  assert.equal(attempts, 1); assert.equal(final.exitCode, 0); assert.equal(disk.read(id).exitCode, 0);
});

test('detach is opt-in and wait has a bounded timeout and strict run ids', () => {
  const id = randomUUID();
  assert.equal(argumentsOf(['wait', id]).timeout, 540);
  assert.equal(argumentsOf(['wait', id, '--timeout', '570']).timeout, 570);
  for (const args of [[id, '--timeout', '571'], [id, '--timeout', '-1'], [id, '--timeout', 'NaN'], [id, id], ['../run'], []]) {
    assert.throws(() => argumentsOf(['wait', ...args]));
  }
  const args = ['claude', '--role', 'review', '--title', 'Synthetic', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', '.', '--brief', 'brief', '--out', 'out'];
  assert.equal(argumentsOf(args).detach, undefined);
  assert.equal(argumentsOf([...args, '--detach']).detach, true);
  assert.throws(() => argumentsOf([...args, '--detach', '--detach']));
});

test('wait prints both normal end receipts, including nonzero worker exit codes, and exits zero', async t => {
  const store = receipts(t), ids = [randomUUID(), randomUUID()];
  let text = '';
  for (const [index, id] of ids.entries()) store.create({ id, createdAt: Date.now(), settled: true, exitCode: index,
    ended: endEvent(id, 'exit', { agent: 'claude', exitCode: index }) });
  assert.equal(await waitDetached({ ids, timeout: 0 }, { store, stdout: { write: value => { text += value; } } }), 0);
  for (const id of ids) assert.equal(text.split(`[dispatch] ended ${id}`).length, 2);
  assert.match(text, /exit 1 reason exit/);
});

test('wait timeout returns 75 and reports elapsed time and last activity for each unfinished run', async t => {
  const store = receipts(t), ids = [randomUUID(), randomUUID()];
  let text = '';
  for (const id of ids) store.create({ id, createdAt: Date.now(), admitted: true });
  assert.equal(await waitDetached({ ids, timeout: 0 }, { store, stdout: { write: value => { text += value; } } }), 75);
  for (const id of ids) assert.match(text, new RegExp(`still running ${id} .*last activity `));
});

test('wait reports a helper crash as an error instead of claiming it is still running', async t => {
  const store = receipts(t), id = randomUUID(); let text = '';
  store.create({ id, createdAt: Date.now(), helperPid: 123 });
  store.decide(id, 'begun');
  assert.equal(await waitDetached({ ids: [id], timeout: 0 }, { store, alive: () => false, stdout: { write: value => { text += value; } } }), 0);
  assert.match(text, /exit 1 reason error.*without a final receipt/);
  assert.doesNotMatch(text, /still running/);
});

test('receipt replacement wakes wait and each ended line is printed only once', async t => {
  const store = receipts(t), ids = [randomUUID(), randomUUID()];
  for (const id of ids) store.create({ id, createdAt: Date.now() });
  let inspect, text = '', registered;
  const ready = new Promise(resolve => { registered = resolve; });
  const waiting = waitDetached({ ids, timeout: 10 }, { store, stdout: { write: value => { text += value; } },
    observe: check => new Promise(resolve => { inspect = async () => { if (await check()) resolve(true); }; registered(); void inspect(); }) });
  await ready;
  await store.update(ids[1], { settled: true, ended: endEvent(ids[1]) }); await inspect(); await inspect();
  await store.update(ids[0], { settled: true, ended: endEvent(ids[0]) }); await inspect();
  assert.equal(await waiting, 0);
  assert.equal(text.split('[dispatch] ended ').length, 3);
  assert.ok(text.indexOf(ids[1]) < text.indexOf(ids[0]));
});

test('wait for any detached run returns when the first settles and reports the others as running', { timeout: 5000 }, async t => {
  const store = receipts(t), ids = [randomUUID(), randomUUID()];
  for (const id of ids) store.create({ id, createdAt: Date.now() });
  const watching = Promise.withResolvers(), controller = new AbortController();
  t.after(() => controller.abort());
  let text = '';
  const waiting = waitDetached({ ids, timeout: 240 }, { store, untilAny: true, signal: controller.signal, stdout: { write: value => { text += value; } },
    observe: (check, timeout, options) => {
      const observed = store.observe(check, timeout, options);
      watching.resolve();
      return observed;
    } });
  await watching.promise;
  await store.update(ids[1], { settled: true, ended: endEvent(ids[1]) });
  assert.equal(await waiting, 0);
  assert.ok(text.includes(`[dispatch] ended ${ids[1]} `));
  assert.ok(text.includes(`[dispatch] still running ${ids[0]} `));
});

test('wait notices a helper that died without a word within 2 s, and asks after it less than once a second', async t => {
  const store = receipts(t), id = randomUUID(), watching = Promise.withResolvers();
  store.create({ id, createdAt: Date.now(), admitted: true, helperPid: 123 });
  const mute = { on() {}, close() {} }, answers = [true, true, false], origInterval = globalThis.setInterval, stop = new AbortController();
  let asked = 0, tick, text = '';
  t.after(() => stop.abort());
  const waiting = waitDetached({ ids: [id], timeout: 240 }, { store, env: {}, signal: stop.signal, stdout: { write: value => { text += value; } },
    alive: async () => { asked++; return answers.shift(); },
    observe: (check, timeout, options) => {
      globalThis.setInterval = (fn, ms) => { assert.equal(ms, 1000); tick = fn; return origInterval(() => {}, 1 << 30); };
      try { return store.observe(() => check().finally(watching.resolve), timeout, { ...options, watch: () => mute }); }
      finally { globalThis.setInterval = origInterval; }
    } });
  await watching.promise;
  const second = async () => { tick(); for (let step = 0; step < 20; step++) await null; };
  await second();
  assert.equal(asked, 2, 'one second later nothing is asked');
  await second();
  assert.equal(asked, 3);
  await waiting;
  assert.match(text, /helper exited without a final receipt/);
});

test('detached helper uses an independent process group, file stdio and the original start receipt', async t => {
  const store = receipts(t), brief = path.join(store.directory, 'brief.md');
  fs.writeFileSync(brief, 'Synthetic brief');
  let text = '', launched, timing;
  const args = ['claude', '--detach', '--role', 'review', '--title', 'Synthetic', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', path.join(store.directory, 'answer.md')];
  const result = await startDetached(args, { store, stdout: { write: value => { text += value; } }, onTiming: status => { timing = status; }, launch: (file, argv, options) => {
    assert.equal(file, process.execPath); assert.equal(options.detached, true); assert.equal(options.windowsHide, true);
    assert.equal(options.stdio[0], 'ignore'); assert.equal(typeof options.stdio[1], 'number');
    assert.equal(options.stdio[1], options.stdio[2]);
    const id = path.basename(argv.at(-1), '.json'), child = new EventEmitter();
    launched = store.read(id); assert.ok(!launched.argv.includes('--detach'));
    child.unref = () => {}; child.kill = () => assert.fail('A confirmed detached helper must survive');
    queueMicrotask(() => {
      child.emit('spawn');
      void store.update(id, { admitted: true, startedAt: 1000, confirmedAt: 2000, started: startEvent(id, 'claude', { model: 'synthetic', pid: 123 }) });
    });
    return child;
  } });
  assert.equal(result, 0); assert.match(text, new RegExp(`started ${launched.id} .*session synthetic`));
  assert.equal(store.read(launched.id).settled, undefined);
  assert.deepEqual(timing, { id: launched.id, startedAt: 1000, confirmedAt: 2000, endedAt: undefined });
});

test('without detach the helper waits for the worker and preserves its exit code', async t => {
  const store = receipts(t), filename = path.resolve(__dirname, '../integration/dispatch.cjs');
  const { Module, createRequire } = require('node:module'), { PassThrough } = require('node:stream');
  const realRequire = createRequire(filename), loaded = new Module(filename, module);
  loaded.filename = filename; loaded.paths = module.paths;
  loaded.require = name => name.replaceAll('\\', '/').endsWith('/features/team/team.cjs')
    ? { ...realRequire(name), projectTeam: () => null } : realRequire(name);
  loaded._compile(fs.readFileSync(filename, 'utf8'), filename);
  const brief = path.join(store.directory, 'brief.md'), out = path.join(store.directory, 'answer.md'), session = randomUUID();
  fs.writeFileSync(brief, 'Synthetic foreground task');
  let worker, release, launched, text = '', finished = false;
  const ready = new Promise(resolve => { launched = resolve; });
  const completed = loaded.exports.run(['claude', '--role', 'review', '--title', 'Synthetic foreground', '--model', 'sonnet', '--effort', 'high', '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', out], {
    env: { PATH: '', HOME: store.directory, USERPROFILE: store.directory, CODEX_HOME: path.join(store.directory, 'codex'), CLAUDE_CONFIG_DIR: path.join(store.directory, 'claude') },
    // Claude Code runs only in the Virtual Lab: elsewhere a Claude role runs on main's SDK broker.
    stdout: { write: value => { text += value; } }, resolveExecutable: () => ({ file: 'synthetic-worker', args: [] }), labMeter: async () => true,
    launch: () => {
      worker = new EventEmitter(); worker.pid = 123; worker.exitCode = null;
      worker.stdin = new PassThrough(); worker.stdout = new PassThrough(); worker.stderr = new PassThrough();
      release = () => {
        worker.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-5-5', effort: 'high', fast_mode: false }) + '\n');
        worker.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: session, result: 'done' }) + '\n');
        worker.stdout.end(); worker.stderr.end(); worker.exitCode = 7; worker.emit('exit', 7); worker.emit('close', 7, null);
      };
      launched(); return worker;
    },
  }).then(code => { finished = true; return code; });
  await ready;
  assert.equal(finished, false);
  release(); assert.equal(await completed, 7);
  assert.match(text, /\[dispatch\] started /); assert.match(text, /exit 7 reason error/);
});

// Real subprocess acceptance uses Node stand-ins only. The helper/worker inherit isolated provider homes;
// resolveExecutable bypasses every installed CLI search. No provider API or owner profile is used.
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-detach-worker-')), repo = path.join(root, 'repo');
  fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'a.txt'), 'base');
  const git = args => execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true });
  git(['init', '-q']); git(['add', '.']); git(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'base']);
  const helper = path.resolve(__dirname, '../integration/dispatch.cjs'), worker = path.join(root, 'worker.cjs'), brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Synthetic task');
  fs.writeFileSync(worker, `const fs=require('node:fs'); const release=process.env.SYNTHETIC_RELEASE;
    (async()=>{for await(const chunk of process.stdin){};
    const directory=fs.realpathSync.native(require('node:path').dirname(release));
    const watcher=fs.watch(directory,()=>{
      if(!fs.existsSync(release)) return;
      watcher.close();
      process.stdout.write(JSON.stringify({type:'result',subtype:'success',session_id:process.env.SYNTHETIC_SESSION,result:'done'})+'\\n');
    });
    process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:process.env.SYNTHETIC_SESSION,model:'claude-sonnet-5-5',effort:'high',fast_mode:false})+'\\n');})();`);
  const env = { ...dispatchEnvironment(), HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') };
  for (const key of Object.keys(env)) if (/^CLAUDECODE$|^ANTHROPIC_/.test(key)) delete env[key];
  const store = new DetachedRuns(path.join(repo, '.git/agentrix/detached')), ids = [], releases = new Map();
  t.after(async () => {
    for (const id of ids) {
      if (!store.read(id).settled) {
        await run(['stop', id, '--no-resume', '--cwd', repo], { env, launch: () => assert.fail('stop launches no CLI') });
        await waitDetached({ ids: [id], timeout: 5 }, { store, stdout: { write() {} } });
      }
      assert.equal(store.read(id).settled, true, `detached run ${id} did not settle during cleanup`);
    }
    // A settled receipt precedes helper exit. On Windows its repo cwd can still block removal.
    if (process.platform === 'win32') {
      const live = new Map();
      for (const id of ids) {
        const { helperPid, started } = store.read(id);
        const workerPid = started?.pid;
        if (helperPid) live.set(helperPid, 'helper');
        if (workerPid) live.set(workerPid, 'worker');
      }
      if (live.size) await store.observe(() => {
        for (const pid of live.keys()) {
          try { process.kill(pid, 0); } catch (error) {
            if (error.code !== 'ESRCH') throw error;
            live.delete(pid);
          }
        }
        return live.size ? undefined : true;
      }, 5000);
      assert.equal(live.size, 0, `detached processes still alive: ${[...live].map(([pid, kind]) => `${kind} ${pid}`).join(', ')}`);
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function start(scope) {
    const out = path.join(root, randomUUID() + '.md'), release = out + '.release';
    const args = ['claude', '--detach', '--role', 'exec', '--title', 'Synthetic detached', '--model', 'sonnet', '--effort', 'high',
      '--permission', 'acceptEdits', '--cwd', repo, '--brief', brief, '--out', out, '--allow', scope];
    // The foreground launcher exits; its detached Node helper and stand-in must remain alive.
    const script = `const h=require(${JSON.stringify(helper)}),cp=require('node:child_process');h.startDetached(JSON.parse(process.argv[1]),{launch:(file,args,options)=>cp.spawn(file,['-e',${JSON.stringify(`require(${JSON.stringify(helper)}).runDetached(process.argv[1], {resolveExecutable:()=>({file:process.execPath,args:[${JSON.stringify(worker)}]}),locate:()=>null,locateClaude:()=>null,labMeter:async()=>true}).then(code=>{process.exitCode=code;});`)},args.at(-1)],options)}).then(code=>{process.exitCode=code;});`;
    const child = spawn(process.execPath, ['-e', script, JSON.stringify(args)], { env: { ...env, SYNTHETIC_RELEASE: release, SYNTHETIC_SESSION: randomUUID() }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let text = '', errors = ''; child.stdout.on('data', bytes => { text += bytes; }); child.stderr.on('data', bytes => { errors += bytes; });
    const [code] = await once(child, 'close');
    const id = text.match(/\[dispatch\] started ([a-f\d-]{36})/)?.[1];
    if (id) { ids.push(id); releases.set(id, release); }
    return { code, id, text, errors };
  }
  return { repo, store, start, release: id => fs.writeFileSync(releases.get(id), 'done'), env };
}

test('detached stand-ins survive launcher exit; wait handles timeout, parallel completion and stop', async t => {
  const f = await fixture(t), first = await f.start('a.txt'), second = await f.start('b.txt');
  assert.equal(first.code, 0, first.text + first.errors); assert.equal(second.code, 0, second.text + second.errors);
  assert.equal(f.store.read(first.id).settled, undefined);
  assert.equal(await waitDetached({ ids: [first.id, second.id], timeout: 0 }, { store: f.store, stdout: { write() {} } }), 75);
  let text = '';
  const waiting = waitDetached({ ids: [first.id, second.id], timeout: 15 }, { store: f.store, stdout: { write: value => { text += value; } } });
  f.release(second.id); f.release(first.id);
  assert.equal(await waiting, 0); assert.match(text, /exit 0 reason no-result/);
  const third = await f.start('a.txt'); assert.equal(third.code, 0, third.text + third.errors);
  assert.equal(await run(['stop', third.id, '--no-resume', '--cwd', f.repo], { env: f.env, launch: () => assert.fail('stop launches no CLI') }), 0);
  assert.equal(await waitDetached({ ids: [third.id], timeout: 15 }, { store: f.store, stdout: { write: value => { text += value; } } }), 0);
  assert.match(text.split('\n').find(line => line.startsWith(`[dispatch] ended ${third.id} `)) || '', /reason killed/, text);
});

test('detached workers with overlapping scopes both start and settle', async t => {
  const f = await fixture(t), first = await f.start('a.txt'), second = await f.start('a.txt');
  assert.equal(first.code, 0, first.text + first.errors);
  assert.equal(second.code, 0, second.text + second.errors);
  assert.equal(f.store.read(first.id).settled, undefined);
  assert.equal(f.store.read(second.id).settled, undefined);
  f.release(first.id); f.release(second.id);
  let text = '';
  assert.equal(await waitDetached({ ids: [first.id, second.id], timeout: 15 }, { store: f.store, stdout: { write: value => { text += value; } } }), 0);
  assert.match(text, new RegExp(first.id + '.*exit 0 reason no-result'));
  assert.match(text, new RegExp(second.id + '.*exit 0 reason no-result'));
});

// A caller that took the run at launch (role-tools start_role in a lead's turn) no longer waits for it: a helper that exited before
// its own run began sent the app nothing, so the launcher reports that start and its end, signed, as the helper's failed start would.
test('a launcher that returned at launch reports a helper that died before its run began to the app; one that waited reports nothing', async t => {
  const { dispatchDirectory, validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
  for (const early of [true, false]) {
    const store = receipts(t), bootstrap = path.join(store.directory, 'runtime-a', 'pane.json');
    fs.mkdirSync(path.dirname(bootstrap));
    fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: `agentrix-test-${randomUUID()}`, projectId: 'pane', sessionKey: randomUUID() }));
    let launched = null, id;
    const code = await startDetached(['claude', '--detach', '--role', 'exec', '--title', 'Synthetic crash', '--model', 'sonnet', '--effort', 'high',
      '--permission', 'acceptEdits', '--cwd', store.directory, '--brief', 'brief.md', '--out', 'answer.md', '--allow', 'src/**'], {
      store, env: { AGENTRIX_BOOTSTRAP: bootstrap }, stdout: { write() {} }, ...(early && { onLaunched: run => { launched = run; } }),
      launch: (_file, args) => {
        id = path.basename(args.at(-1), '.json');
        const child = new EventEmitter();
        child.unref = () => {};
        queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 1, null); });
        return child;
      },
    });
    assert.equal(code, 1);
    assert.equal(launched, early ? id : null, 'the launch is told once the helper spawned');
    assert.equal(store.read(id).startFailed.code, 'helper-exit');
    const outbox = path.join(dispatchDirectory(bootstrap), id);
    if (!early) { assert.equal(fs.existsSync(outbox), false); continue; }
    const frames = fs.readdirSync(outbox).filter(name => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b))
      .map(name => JSON.parse(fs.readFileSync(path.join(outbox, name), 'utf8')));
    assert.deepEqual(frames.map(frame => [frame.type, frame.id]), [['dispatch-start', id], ['dispatch-end', id]]);
    assert.equal(frames[0].unconfirmed, true);
    assert.equal(frames[1].reason, 'unconfirmed');
    for (const frame of frames) assert.ok(validDispatch(frame), JSON.stringify(frame));
  }
});

test('a run whose helper never began its run, read after the app restarted, ends as a failed start; one just created still starts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-detach-board-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const board = path.join(root, 'board');
  fs.mkdirSync(board);
  const store = new DetachedRuns(path.join(root, 'detached'), { board });
  const env = { AGENTRIX_BOOTSTRAP: path.join(root, 'runtime-new', 'pane.json') };
  const stale = randomUUID(), fresh = randomUUID(), events = [];
  store.create({ id: stale, cwd: root, createdAt: Date.now() - 10 * 60_000, launchRuntime: 'runtime-old' });
  store.create({ id: fresh, cwd: root, createdAt: Date.now(), launchRuntime: 'runtime-old' });
  assert.equal(await waitDetached({ ids: [stale, fresh], timeout: 0 }, { store, env, onEvent: event => events.push(event) }), 75);
  assert.deepEqual(events.filter(event => event.type === 'dispatch.ended').map(event => [event.id, event.reason]), [[stale, 'unconfirmed']]);
  assert.equal(store.read(stale).startFailed.code, 'timeout');
  assert.equal(store.read(stale).settled, true);
  assert.equal(store.read(fresh).settled, undefined);
});

// A broker that never reports the role's session cannot hold the helper: at the start limit the run is stopped, its channel closed
// (which ends the broker request) and it ends as an unconfirmed start.
test('a broker run that never reports its session is stopped at the start limit and ends unconfirmed', async t => {
  const store = receipts(t), bootstrap = path.join(store.directory, 'bootstrap.json'), brief = path.join(store.directory, 'brief.md');
  fs.writeFileSync(brief, 'Synthetic silent broker');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: 'synthetic', controlCapability: 'synthetic', projectId: 'fixture', sessionKey: 'fixture' }));
  const methods = [], pending = new Set();
  let closed = false;
  const dispatch = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (!name.endsWith('dispatch-control.cjs')) return load(name);
    return { connectDispatchControl: async ({ timeout }) => {
      assert.equal(timeout, 5000, 'a local registration waits 5 s');
      return { close() { closed = true; for (const reject of pending) reject(Object.assign(new Error('control_disconnected'), { uncertain: true })); },
        request(method) {
          methods.push(method);
          return method === 'resources.hold' ? Promise.resolve() : new Promise((_resolve, reject) => pending.add(reject));
        } };
    } };
  });
  const events = [];
  const code = await dispatch.run(['claude', '--role', 'review', '--title', 'Synthetic silent broker', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', store.directory, '--brief', brief, '--out', path.join(store.directory, 'answer.md')], {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, stdout: null, onEvent: event => events.push(event), startTimeout: 100,
    resolveExecutable: () => assert.fail('the fixture broker needs no CLI'),
  });
  assert.equal(code, 1);
  assert.equal(closed, true);
  assert.deepEqual(methods.filter(method => method !== 'resources.hold').slice(0, 2), ['claude-sdk.run', 'control.deliver'], 'the run is asked to stop');
  assert.deepEqual(events.filter(event => event.type === 'dispatch.start-failed').map(event => [event.code, event.message]),
    [['timeout', 'session not reported within 0.1 s']]);
  assert.equal(events.find(event => event.type === 'dispatch.ended')?.reason, 'unconfirmed');
});
