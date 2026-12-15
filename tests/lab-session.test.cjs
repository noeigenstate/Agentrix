const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
require('./fixtures/lab-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { LabSession } = require('../electron/features/lab/session.cjs');
const { sandboxProfile } = require('../electron/features/lab/sandbox.cjs');
const { command, gitEnvironment, killMarked, markedPids } = require('../electron/features/lab/process.cjs');

async function fixture(t, Constructor = LabSession) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lab-session-')));
  const workspaceRoot = path.join(root, 'workspaces'); await fs.mkdir(workspaceRoot);
  const session = new Constructor({ directory: root, labRoot: root, workspaceRoot, runId: randomUUID(), hostPrompt: false, signal: t.signal });
  t.after(async () => { await session.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); }, { timeout: 10000 });
  return { root, session, workspaceRoot };
}

function request(descriptor, body, raw) {
  const config = JSON.parse(descriptor);
  return new Promise((resolve, reject) => {
    const socket = net.connect(config.address); let text = '';
    socket.setEncoding('utf8'); socket.setTimeout(3000, () => socket.destroy(new Error('fixture timeout')));
    socket.on('connect', () => socket.write(raw ?? JSON.stringify({ capability: config.capability, ...body }) + '\n'));
    socket.on('data', chunk => { text += chunk; });
    socket.on('error', reject);
    socket.on('close', () => { try { resolve(text ? JSON.parse(text) : null); } catch (error) { reject(error); } });
  });
}

function processHarness({ snapshot = () => '', signal = () => {}, closeOnDestroy = true, completes = false } = {}) {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const { promisify } = require('node:util');
  const child = new EventEmitter(), kills = [];
  Object.assign(child, { pid: 12345, labGroup: true, stdout: new PassThrough(), stderr: new PassThrough(), unref() { this.unreferenced = true; } });
  let streams = 2, scans = 0;
  for (const stream of [child.stdout, child.stderr]) stream.once('close', () => {
    if (--streams === 0 && closeOnDestroy) child.emit('close', 0, null);
  });
  const execFile = () => assert.fail('The timeout unit test must not spawn a process.');
  execFile[promisify.custom] = async (file, args, options) => {
    assert.equal(file, '/bin/ps'); assert.equal(args[1], 'pid=,ppid=,pgid=,stat=');
    assert.ok(options.timeout > 0 && options.timeout <= 1000);
    return { stdout: snapshot(++scans) };
  };
  const api = loadWithStubs(require.resolve('../electron/features/lab/process.cjs'), (name, localRequire) => {
    if (name === 'node:process') return { platform: 'darwin', pid: 99999, env: {}, kill: (pid, value) => { kills.push([pid, value]); signal(pid, value); } };
    return name === 'node:child_process' ? { execFile, spawn: () => {
      if (completes) queueMicrotask(() => { child.stdout.destroy(); child.stderr.destroy(); });
      return child;
    } } : localRequire(name);
  });
  return { api, child, kills, scans: () => scans };
}

test('process timeout closes retained pipes only after attempting the owned process group', { timeout: 3000 }, async () => {
  const { api, child, kills } = processHarness();
  await assert.rejects(api.command('synthetic', [], { ipc: true, timeoutMs: 20 }), /实验运行超时/);
  assert.ok(kills.some(([pid, signal]) => pid === -child.pid && signal === 'SIGKILL'));
  assert.equal(child.stdout.destroyed, true); assert.equal(child.stderr.destroyed, true);
});

const groupDenied = pid => { if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); };
for (const [name, rows] of [['absent', ''], ['zombie', '12345 1 12345 Z\n12346 1 12345 Z+\n']]) {
  test(`EPERM on a process group that is ${name} preserves the timeout after state verification`, { timeout: 3000 }, async () => {
    const fixture = processHarness({ snapshot: () => rows, signal: groupDenied });
    await assert.rejects(fixture.api.command('synthetic', [], { ipc: true, timeoutMs: 20 }), /实验运行超时/);
    assert.ok(fixture.scans() >= 3);
    assert.equal(fixture.kills.filter(([pid, signal]) => pid < 0 && signal === 'SIGKILL').length, 1, 'finally must not signal the reaped group again');
  });
}

test('a reap that fails after the child closed is reported once and never as an unhandled rejection', { timeout: 5000 }, async t => {
  const unhandled = [], record = error => unhandled.push(error);
  process.on('unhandledRejection', record); t.after(() => process.off('unhandledRejection', record));
  // The child closes during the reap; a member that never exits then fails the reap after close has won the wait.
  const fixture = processHarness({ closeOnDestroy: true, snapshot: scan => {
    if (scan === 2) { fixture.child.stdout.destroy(); fixture.child.stderr.destroy(); }
    return '12346 12345 12345 S\n';
  } });
  await assert.rejects(fixture.api.command('synthetic', [], { ipc: true, timeoutMs: 20 }), /cleanup failed/);
  for (let n = 0; n < 5 && !unhandled.length; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(unhandled, []);
});

test('EPERM on a retired group after normal completion is verified rather than replacing the result', { timeout: 3000 }, async () => {
  const fixture = processHarness({ signal: groupDenied, completes: true });
  assert.equal((await fixture.api.command('synthetic', [], { ipc: true, timeoutMs: 500 })).code, 0);
  assert.ok(fixture.scans() >= 3);
});

test('EPERM on the group still reaps a live member that changes group and parent', { timeout: 3000 }, async () => {
  const fixture = processHarness({ signal: groupDenied, snapshot: scan =>
    scan <= 2 ? '12346 12345 12345 S\n' : scan === 3 ? '12346 1 54321 S\n' : '' });
  await assert.rejects(fixture.api.command('synthetic', [], { ipc: true, timeoutMs: 20 }), /实验运行超时/);
  assert.ok(fixture.scans() >= 4);
  assert.equal(fixture.kills.filter(([pid, signal]) => pid === 12346 && signal === 'SIGKILL').length, 2);
});

test('EPERM with an empty initial scan still discovers a reparented group member', { timeout: 3000 }, async () => {
  const fixture = processHarness({ signal: groupDenied, snapshot: scan => scan === 2 ? '12346 1 12345 S\n' : '' });
  await fixture.api.stopTree(fixture.child);
  assert.ok(fixture.kills.some(([pid, signal]) => pid === 12346 && signal === 'SIGKILL'));
});

test('cleanup never signals an unowned group or an unrelated member of that group', { timeout: 3000 }, async () => {
  const fixture = processHarness({ snapshot: scan => scan <= 2 ? '12346 999 12345 S\n12347 12345 888 S\n' : '' });
  fixture.child.labGroup = false;
  await fixture.api.stopTree(fixture.child);
  assert.ok(fixture.kills.every(([pid]) => pid > 0 && pid !== 12346));
  assert.ok(fixture.kills.some(([pid, signal]) => pid === 12347 && signal === 'SIGKILL'));
});

test('EPERM on a surviving descendant fails within the reap deadline even when the child never closes', { timeout: 5000 }, async () => {
  const fixture = processHarness({ closeOnDestroy: false, snapshot: () => '12346 1 12345 S\n',
    signal: () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); } });
  const started = Date.now();
  await assert.rejects(fixture.api.command('synthetic', [], { ipc: true, timeoutMs: 20 }), error => {
    assert.equal(error.code, 'ERR_LAB_PROCESS_REAP'); assert.equal(error.fatal, true);
    assert.match(error.message, /reap deadline exceeded.*EPERM.*pid=12346 pgid=12345 state=S/); return true;
  });
  assert.ok(Date.now() - started < 3500);
  assert.equal(fixture.child.stdout.destroyed, true); assert.equal(fixture.child.unreferenced, true);
});

test('EPERM without a readable process listing cannot be mistaken for successful cleanup', { timeout: 3000 }, async () => {
  const fixture = processHarness({ signal: groupDenied, snapshot: () => { throw new Error('ps unavailable'); } });
  await assert.rejects(fixture.api.command('synthetic', [], { ipc: true, timeoutMs: 20 }), error => {
    assert.equal(error.code, 'ERR_LAB_PROCESS_REAP'); assert.equal(error.fatal, true);
    assert.match(error.message, /process state could not be verified.*EPERM/); return true;
  });
  assert.ok(fixture.kills.some(([pid, signal]) => pid === -12345 && signal === 'SIGKILL'), 'a failed scan must not leave the group frozen');
});

test('process timeout reaps an exited parent group whose descendant retains stdio', {
  timeout: 10000, skip: !['linux', 'darwin'].includes(process.platform),
}, async t => {
  const runId = randomUUID(); let descendant;
  t.after(() => killMarked(runId), { timeout: 6000 });
  const code = `const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],
    {stdio:['ignore',1,2]});console.log(child.pid);child.unref();`;
  const started = Date.now();
  await assert.rejects(command(process.execPath, ['-e', code], {
    ipc: true, timeoutMs: 1000, signal: t.signal,
    env: { ...process.env, AGENTRIX_LAB_RUN: runId, AGENTRIX_LAB_JOB: randomUUID() },
    onLine: line => { if (/^\d+$/.test(line)) descendant = Number(line); },
  }), /实验运行超时/);
  assert.ok(descendant > 0, 'the descendant started before the parent exited');
  assert.ok(Date.now() - started < 7000, 'an inherited pipe cannot prolong the timeout indefinitely');
  assert.deepEqual(await markedPids(runId), [], 'the reparented worker is no longer running');
});

test('trusted process input reaches the child for docker exec without entering the output log', { timeout: 10000 }, async t => {
  const { root } = await fixture(t), log = path.join(root, 'process.log');
  const result = await command(process.execPath, ['-e',
    "let n=0;process.stdin.on('data',b=>n+=b.length);process.stdin.on('end',()=>console.log(n));"],
  { stdin: 'synthetic input', log, env: require('../electron/features/lab/sandbox.cjs').cleanEnvironment() });
  assert.equal(result.code, 0); assert.equal(result.stdout.trim(), '15');
  assert.doesNotMatch(await fs.readFile(log, 'utf8'), /synthetic input/);
  assert.equal(gitEnvironment({ git_config_count: '1', ssh_auth_sock: 'fixture' }).git_config_count, undefined);
});

test('execute defaults to offline for every call and never retains a preparation allowance', { timeout: 15000 }, async t => {
  const { session, workspaceRoot } = await fixture(t), calls = [];
  session.launch = async (args, options) => { calls.push(options); return { code: 0, stdout: 'fixture', stderr: '' }; };
  for (const options of [{}, { network: true }, {}]) await session.execute('fixture', ['argument'], { cwd: workspaceRoot, ...options });
  assert.deepEqual(calls.map(call => call.network), [false, true, false]);
  assert.deepEqual(calls[0].command, { file: 'fixture', args: ['argument'] });
  for (const network of ['true', 1, null]) await assert.rejects(session.execute('fixture', [], { cwd: workspaceRoot, network }), /Invalid/);
  await assert.rejects(session.execute('fixture', ['bad\0argument'], { cwd: workspaceRoot }), /Invalid/);
});

test('dispatch arguments accept registered workers and validate wait and stop separately', async t => {
  const { session, workspaceRoot } = await fixture(t);
  for (const args of [['codex', '--detach'], ['claude', '--detach'], ['wait', 'run-1'], ['stop', 'run-1']]) {
    assert.deepEqual(await session.checkArguments(args, workspaceRoot), args);
  }
  await assert.rejects(session.checkArguments(['unregistered', '--detach'], workspaceRoot), /Invalid lab dispatch arguments/);
  await assert.rejects(session.checkArguments(['stop', 'run-1', '--detach'], workspaceRoot), /Unknown or repeated lab dispatch option/);
});

test('isolation refusal occurs before servers, launch jobs or model workers exist', { timeout: 15000 }, async t => {
  let launches = 0;
  const { LabSession } = loadWithStubs(require.resolve('../electron/features/lab/session.cjs'), (name, requireAt) =>
    name === './sandbox.cjs' ? { ...requireAt(name), requireIsolation: async () => {
      throw Object.assign(new Error('Windows 安全实验执行不可用，未启动工作者。'), { infrastructure: true });
    } } : requireAt(name));
  const { session } = await fixture(t, LabSession);
  session.launch = async () => { launches++; };
  await assert.rejects(session.start(), /Windows 安全实验执行不可用/);
  assert.equal(launches, 0); assert.equal(session.jobs.size, 0); assert.equal(session.server, undefined);
});

test('the broker forwards argv, input and the bounded timeout only for its active run', { timeout: 15000 }, async t => {
  const { session } = await fixture(t), calls = []; session.active = true;
  await session.broker(async (body, { signal }) => { calls.push(body); assert.equal(signal.aborted, false);
    return { code: 7, stdout: body.stdin, stderr: 'fixture error' }; });
  const result = await request(session.brokerEnvironment, { argv: ['printf', 'a b', 'line\nbreak'], stdin: 'input', timeoutMs: 1000 });
  assert.deepEqual(result, { code: 7, stdout: 'input', stderr: 'fixture error' });
  assert.deepEqual(calls, [{ argv: ['printf', 'a b', 'line\nbreak'], stdin: 'input', timeoutMs: 1000 }]);
  session.active = false;
  assert.equal((await request(session.brokerEnvironment, { argv: ['ignored'] })).code, 125);
  assert.equal(calls.length, 1);
});

test('foreign capabilities, invalid bounds and oversized frames cannot reach the broker handler', { timeout: 15000 }, async t => {
  const { session } = await fixture(t); session.active = true; let calls = 0;
  await session.broker(async () => { calls++; return { code: 0, stdout: '', stderr: '' }; });
  const invalid = [{ capability: 'foreign', argv: ['x'] }, { argv: [] }, { argv: ['bad\0argument'] },
    { argv: Array(257).fill('x') }, { argv: ['x'], timeoutMs: 0 }, { argv: ['x'], timeoutMs: 1200001 },
    { argv: ['x'], stdin: 'x'.repeat(128 * 1024 + 1) }];
  for (const body of invalid) assert.equal((await request(session.brokerEnvironment, body)).code, 125);
  assert.equal(await request(session.brokerEnvironment, {}, 'x'.repeat(256 * 1024 + 1) + '\n').catch(() => null), null);
  assert.equal(calls, 0);
});

test('broker failures redact handler details and preserve an infrastructure failure for the run', { timeout: 15000 }, async t => {
  const { session } = await fixture(t); session.active = true;
  await session.broker(async () => { throw Object.assign(new Error('synthetic private diagnostic'), { infrastructure: true }); });
  const result = await request(session.brokerEnvironment, { argv: ['fixture'] });
  assert.equal(result.code, 125); assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  assert.equal(session.brokerFailure.infrastructure, true);
});

test('a broker capability belongs to one run and is rejected by another run', { timeout: 15000 }, async t => {
  const first = (await fixture(t)).session, second = (await fixture(t)).session;
  first.active = second.active = true; let calls = 0;
  await first.broker(async () => ({ code: 0, stdout: '', stderr: '' }));
  await second.broker(async () => { calls++; return { code: 0, stdout: '', stderr: '' }; });
  const capability = JSON.parse(first.brokerEnvironment).capability;
  assert.equal((await request(second.brokerEnvironment, { capability, argv: ['fixture'] })).code, 125);
  assert.equal(calls, 0);
});

test('the broker admits at most four concurrent handler operations', { timeout: 5000 }, async t => {
  const { session } = await fixture(t); session.active = true;
  const release = []; let started;
  const full = new Promise((resolve, reject) => {
    started = resolve; t.signal.addEventListener('abort', () => reject(t.signal.reason), { once: true });
  });
  await session.broker(async () => new Promise(resolve => {
    release.push(() => resolve({ code: 0, stdout: '', stderr: '' }));
    if (release.length === 4) started();
  }));
  const running = Array.from({ length: 4 }, () => request(session.brokerEnvironment, { argv: ['fixture'] }));
  try {
    await full;
    assert.equal((await request(session.brokerEnvironment, { argv: ['fifth'] })).code, 125);
    assert.equal(release.length, 4);
  } finally { release.forEach(finish => finish()); await Promise.allSettled(running); }
  assert.ok((await Promise.all(running)).every(result => result.code === 0));
});

test('broker timeout aborts the handler and replies without waiting for an ignored signal', { timeout: 5000 }, async t => {
  const { session } = await fixture(t); session.active = true; let release, signal;
  await session.broker(async (body, options) => { signal = options.signal;
    return new Promise(resolve => { release = () => resolve({ code: 0, stdout: '', stderr: '' }); }); });
  try {
    const result = await request(session.brokerEnvironment, { argv: ['fixture'], timeoutMs: 30 });
    assert.equal(result.code, 125); assert.equal(signal.aborted, true);
  } finally { release?.(); }
});

test('closing the run aborts in-flight broker work and retires its endpoint', { timeout: 5000 }, async t => {
  const { session } = await fixture(t); session.active = true; let started, wasAborted = false;
  const entered = new Promise(resolve => { started = resolve; });
  await session.broker(async (body, { signal }) => { started(); return new Promise(resolve => {
    signal.addEventListener('abort', () => { wasAborted = true; resolve({ code: 1, stdout: '', stderr: '' }); }, { once: true });
  }); });
  const descriptor = session.brokerEnvironment, waiting = request(descriptor, { argv: ['fixture'] }).catch(() => null);
  await entered; await session.close(); await waiting;
  assert.equal(wasAborted, true); assert.equal(session.brokerWork.size, 0);
  await assert.rejects(request(descriptor, { argv: ['late'] }));
});

test('oversized broker output is refused instead of reaching the model', { timeout: 15000 }, async t => {
  const { session } = await fixture(t); session.active = true;
  await session.broker(async () => ({ code: 0, stdout: 'x'.repeat(8 * 1024 * 1024 + 1), stderr: '' }));
  assert.deepEqual(await request(session.brokerEnvironment, { argv: ['fixture'] }),
    { code: 125, stdout: '', stderr: 'Lab broker command failed.' });
});

test('a handler that refuses cancellation cannot cause live workspace cleanup', { timeout: 5000 }, async t => {
  const { session, workspaceRoot } = await fixture(t); session.active = true; let entered, release;
  t.signal.addEventListener('abort', () => release?.(), { once: true });
  const started = new Promise(resolve => { entered = resolve; });
  await fs.writeFile(path.join(workspaceRoot, 'still-live'), 'fixture');
  await session.broker(async () => { entered(); return new Promise(resolve => { release = () => resolve({ code: 0, stdout: '', stderr: '' }); }); });
  const waiting = request(session.brokerEnvironment, { argv: ['fixture'] }).catch(() => null);
  await started;
  await assert.rejects(session.close(), { fatal: true, infrastructure: true });
  assert.equal(await fs.readFile(path.join(workspaceRoot, 'still-live'), 'utf8'), 'fixture');
  release(); await waiting;
});

async function loopbackServer(t) {
  const state = { connections: 0, errors: [], sockets: new Set() };
  state.server = net.createServer(socket => {
    state.connections++;
    state.sockets.add(socket); socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', error => state.errors.push(error.code));
    socket.end('fixture');
  });
  await new Promise((resolve, reject) => {
    state.server.once('error', reject); state.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise(resolve => { state.server.close(resolve); for (const socket of state.sockets) socket.destroy(); });
    assert.deepEqual(state.errors, [], 'the loopback fixture must close without socket errors');
  }, { timeout: 3000 });
  return state;
}

const loopbackProbe = port => `const net=require('node:net');const c=net.connect(${port},'127.0.0.1');let reply='';
  c.setEncoding('utf8');c.setTimeout(1000,()=>{console.error('Loopback probe timed out.');process.exitCode=1;c.destroy()});
  c.on('data',chunk=>{reply+=chunk});
  c.on('end',()=>{if(reply==='fixture')console.log('allowed');else{console.error('Unexpected loopback response.');process.exitCode=1}});
  c.on('error',error=>console.log('denied:'+error.code));`;

test('the loopback probe consumes the complete response and closes without resetting its server', { timeout: 10000 }, async t => {
  const listener = await loopbackServer(t);
  const result = await command(process.execPath, ['-e', loopbackProbe(listener.server.address().port)],
    { timeoutMs: 5000, signal: t.signal, env: require('../electron/features/lab/sandbox.cjs').cleanEnvironment() });
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stdout.trim(), 'allowed');
  assert.equal(listener.connections, 1); assert.deepEqual(listener.errors, []);
});

test('macOS enforces an offline grade after a network-enabled preparation job', {
  timeout: 30000,
  skip: process.platform !== 'darwin' ? 'macOS Seatbelt runtime is required' : false,
}, async t => {
  const { root, session, workspaceRoot } = await fixture(t);
  session.nodePath = process.execPath; session.protectedPaths = [];
  session.env = { ...require('../electron/features/lab/sandbox.cjs').cleanEnvironment(),
    CODEX_HOME: path.join(root, 'synthetic-codex'), CLAUDE_CONFIG_DIR: path.join(root, 'synthetic-claude') };
  await session.start();
  const listener = await loopbackServer(t), code = loopbackProbe(listener.server.address().port);
  for (const network of [false, true, false]) {
    const connections = listener.connections;
    assert.equal(listener.server.listening, true);
    const result = await session.execute(session.nodePath, ['-e', code], { cwd: workspaceRoot, timeoutMs: 5000, network });
    assert.equal(result.code, 0, result.stderr);
    if (network) assert.equal(result.stdout.trim(), 'allowed');
    else assert.match(result.stdout.trim(), /^denied:(?:EPERM|EACCES|ECONNREFUSED|ECONNRESET)$/);
    assert.equal(listener.connections, connections + Number(network), 'offline jobs must not establish a loopback connection');
    assert.deepEqual(listener.errors, [], 'a reset on the fixture server is not proof of sandbox denial');
  }
});

test('offline macOS profiles allow only the explicitly admitted Unix IPC endpoints', () => {
  const options = { labRoot: '/fixture/lab', readRoots: ['/fixture/lab/workspace'], writeRoots: ['/fixture/lab/workspace'],
    protectedPaths: ['/fixture/protected'], ipcPaths: ['/fixture/lab/broker.sock'] };
  const offline = sandboxProfile({ ...options, network: false }), online = sandboxProfile({ ...options, network: true });
  assert.match(offline, /\(deny network\*\)/);
  assert.ok(offline.includes('(allow network-outbound (remote unix-socket (subpath "/fixture/lab/broker.sock")))'));
  assert.doesNotMatch(offline, /remote ip|network-inbound/);
  assert.doesNotMatch(online, /deny network\*/);
  assert.match(online, /deny file-read\*/);
});
