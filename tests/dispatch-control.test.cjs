const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
require('./fixtures/team-isolation.cjs');
const { test, resources, codexReadDelayEnv } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { run, locateCodex } = require('../integration/dispatch.cjs');

// The registration protocol over real Node streams, without opening a named pipe.
function registrationChannel() {
  const { Duplex } = require('node:stream'), { EventEmitter } = require('node:events');
  let accept;
  const net = {
    createServer(receive) {
      const server = new EventEmitter(); accept = receive;
      server.listen = (_address, ready) => queueMicrotask(ready); server.close = finish => finish?.();
      return server;
    },
    connect() {
      const socket = peer => new Duplex({ allowHalfOpen: false, read() {},
        write(chunk, _encoding, done) { peer().push(Buffer.from(chunk)); done(); },
        final(done) { peer().push(null); done(); },
        destroy(error, done) { if (!peer().destroyed) peer().destroy(); done(error); } });
      const client = socket(() => server), server = socket(() => client);
      server.setTimeout = () => {};
      queueMicrotask(() => { accept(server); client.emit('connect'); }); return client;
    },
  };
  const file = require.resolve('../electron/features/agents/dispatch-control.cjs');
  // The stand-in has no socket file for the POSIX permission step.
  const control = loadWithStubs(file, (name, load) =>
    name === 'node:net' ? net : name === 'node:fs' ? { ...fs, chmodSync() {} } : load(name));
  return { ...control, net };
}

test('finished control receipts make room in both directions without admitting recent duplicates', async t => {
  const transport = registrationChannel(), ready = Promise.withResolvers(), finish = Promise.withResolvers();
  const runId = 'control-cap', projectId = 'project', cwd = os.tmpdir();
  let pushed = 0, delivered = 0;
  const server = transport.createDispatchControl({ resolveRun: () => ({ runId, projectId, cwd, allow: [], agent: 'claude' }) });
  t.after(() => { finish.resolve(); server.close(); });
  server.onRequest('claude-sdk.run', async (_run, _payload, stream) => {
    stream.onControl(control => { if (control.type === 'intervene') delivered++; return 'delivered'; });
    ready.resolve();
    await finish.promise;
  });
  const { address } = await server.listen();
  const client = await transport.connectDispatchControl({ address, runId, projectId, onControl: () => { pushed++; return 'delivered'; } });
  t.after(() => client.close());
  const broker = client.request('claude-sdk.run', {});
  void broker.catch(() => {});
  await ready.promise;
  for (let number = 0; number <= 4000; number++) {
    assert.equal(await client.request('control.deliver', { type: 'intervene', messageId: 'deliver-' + number, text: 'synthetic' }), 'delivered');
  }
  await client.request('control.deliver', { type: 'intervene', messageId: 'deliver-4000', text: 'synthetic' });
  assert.equal(delivered, 4001);
  for (let number = 0; number <= 10000; number++) {
    assert.equal((await server.pushControl(runId, { type: 'stop', messageId: 'push-' + number })).status, 'delivered');
  }
  await server.pushControl(runId, { type: 'stop', messageId: 'push-10000' });
  assert.equal(pushed, 10001);
  finish.resolve();
  await broker;
});

test('the Unix control socket listens inside a private directory', { skip: process.platform === 'win32' }, async t => {
  const server = createDispatchControl({});
  t.after(() => server.close());
  const { address } = await server.listen();
  assert.equal(fs.statSync(path.dirname(address)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(address).mode & 0o777, 0o600);
});

test('registration rejection reports the failed binding without exposing credentials', async t => {
  const { createDispatchControl, connectDispatchControl, net } = registrationChannel();
  const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
  const session = { sessionKey: 'synthetic-session-secret', controlCapability: 'synthetic-capability-secret', agent: 'claude' };
  const project = { id: 'project', path: os.tmpdir(), kind: 'local' };
  const worker = { id: 'admitted-worker', agent: 'claude', cwd: project.path, allow: ['src/**'], role: 'execution' };
  const deps = { sessions: new Map([['terminal', session]]), store: { findTerminal: () => ({ project }) },
    locateTeam: async (cwd, options) => {
      const team = { live: () => [worker] };
      return options?.details ? { status: 'found', common: cwd, team } : team;
    } };
  const channel = createDispatchControl({ resolveRun: registration => resolveRegistration(deps, registration) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  const registration = { runId: worker.id, projectId: 'terminal', sessionKey: session.sessionKey, capability: session.controlCapability,
    cwd: worker.cwd, agent: worker.agent, allow: worker.allow, readOnly: false };
  const client = await connectDispatchControl({ address, ...registration }); t.after(() => client.close());
  for (const [patch, code] of [
    [{ sessionKey: 'synthetic-stale-secret' }, 'dispatch.session_mismatch'],
    [{ capability: 'synthetic-wrong-secret' }, 'dispatch.control_unbound'],
    [{ runId: 'missing-worker' }, 'dispatch.unknown_run'],
    [{ cwd: path.join(project.path, 'synthetic-other-repository') }, 'dispatch.project_mismatch'],
    [{}, 'dispatch.duplicate_run'],
  ]) {
    await assert.rejects(connectDispatchControl({ address, ...registration, ...patch }), error => {
      assert.equal(error.message, 'control_unavailable'); assert.equal(error.stage, 'control_register'); assert.equal(error.category, code);
      assert.doesNotMatch(JSON.stringify(error), /synthetic-.*secret/); return true;
    });
    const wire = await new Promise((resolve, reject) => {
      const socket = net.connect(address); let received = '';
      socket.on('data', data => { received += data; }); socket.once('error', reject); socket.once('close', () => resolve(received));
      socket.once('connect', () => socket.write(JSON.stringify({ v: 1, type: 'register', ...registration, ...patch }) + '\n'));
    });
    assert.deepEqual(JSON.parse(wire), { v: 1, type: 'refused', runId: patch.runId || registration.runId, code,
      ...(!Object.hasOwn(patch, 'sessionKey') && !Object.hasOwn(patch, 'capability') ? { leadMode: 'native' } : {}) });
    assert.doesNotMatch(wire, /synthetic-.*secret/);
    assert.equal(client.connected, true, 'a refused duplicate never replaces the admitted client');
  }
});

test('worker registration refuses the orchestrator seat and its replicas', async t => {
  const transport = registrationChannel();
  const server = transport.createDispatchControl({ resolveRun: ({ runId, projectId }) => ({
    runId, projectId, cwd: os.tmpdir(), allow: [], seat: runId === 'lead' ? 'orchestrator' : 'orchestrator#2',
  }) });
  t.after(() => server.close());
  const { address } = await server.listen();
  for (const runId of ['lead', 'replica']) {
    await assert.rejects(transport.connectDispatchControl({ address, runId, projectId: 'pane' }), { category: 'dispatch.seat_busy' });
  }
});

test('a registration naming a purpose, the room-only one included, is refused before main resolves it', async t => {
  const { createDispatchControl, net } = registrationChannel();
  const resolved = [];
  const channel = createDispatchControl({ resolveRun: registration => { resolved.push(registration); return { refused: 'dispatch.unknown_run' }; } });
  const { address } = await channel.listen(); t.after(() => channel.close());
  for (const purpose of ['room', 'other']) {
    const wire = await new Promise((resolve, reject) => {
      const socket = net.connect(address); let received = '';
      socket.on('data', data => { received += data; }); socket.once('error', reject); socket.once('close', () => resolve(received));
      socket.once('connect', () => socket.write(JSON.stringify({ v: 1, type: 'register', runId: 'room-run', projectId: 'terminal',
        cwd: os.tmpdir(), agent: 'codex', allow: [], readOnly: true, purpose }) + '\n'));
    });
    assert.deepEqual(JSON.parse(wire), { v: 1, type: 'refused', runId: 'room-run', code: 'dispatch.control_unbound' }, purpose);
  }
  assert.deepEqual(resolved, []);
});

test('the register frame carries the worker declaration and never accepts its claimed lead mode', async t => {
  const { createDispatchControl, connectDispatchControl } = registrationChannel();
  const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-control-outside-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'worker'), project = { id: 'project', kind: 'local', path: path.join(root, 'project') };
  fs.mkdirSync(cwd); fs.mkdirSync(project.path);
  const session = { agent: 'claude', nativeStructured: true,
    sessionKey: 'synthetic-session', controlCapability: 'synthetic-control' };
  const channel = createDispatchControl({ resolveRun: registration => resolveRegistration({ sessions: new Map([['terminal', session]]),
    store: { findTerminal: () => ({ project }) }, locateTeam: async () => ({ status: 'outside_git', common: null, team: null }) }, registration) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  const client = await connectDispatchControl({ address, runId: 'boardless-worker', projectId: 'terminal', sessionKey: session.sessionKey,
    capability: session.controlCapability, cwd, agent: 'claude', allow: ['docs/**'], readOnly: true, leadMode: 'terminal' });
  t.after(() => client.close());
  let binding;
  channel.onRequest('inspect', run => { binding = run; });
  await client.request('inspect', {});
  assert.equal(binding.leadMode, 'native'); assert.equal(binding.agent, 'claude'); assert.equal(binding.cwd, cwd);
  assert.deepEqual(binding.allow, ['docs/**']); assert.equal(binding.readOnly, true);
  assert.equal(binding.sessionKey, undefined); assert.equal(binding.capability, undefined);
});

test('authenticated refusals carry the lead mode on the wire and client error; failed authentication carries none', async t => {
  const { createDispatchControl, connectDispatchControl, net } = registrationChannel();
  const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
  for (const leadMode of ['native', 'codex']) {
    const session = { agent: leadMode === 'codex' ? 'codex' : 'claude', nativeStructured: leadMode === 'native',
      sessionKey: 'synthetic-session-secret', controlCapability: 'synthetic-control-secret' };
    const project = { id: 'project', kind: 'local', path: os.tmpdir() }, worker = { id: 'worker', agent: 'claude', cwd: os.tmpdir(), allow: ['src/**'] };
    const channel = createDispatchControl({ resolveRun: registration => resolveRegistration({ sessions: new Map([['terminal', session]]),
      store: { findTerminal: () => ({ project }) }, locateTeam: async cwd => ({ status: cwd.endsWith('git-error') ? 'git_error' : 'found', common: cwd,
        team: { live: () => [worker] } }) }, registration) });
    const { address } = await channel.listen(); t.after(() => channel.close());
    const registration = { runId: worker.id, projectId: 'terminal', sessionKey: session.sessionKey, capability: session.controlCapability,
      cwd: worker.cwd, agent: worker.agent, allow: worker.allow, readOnly: false, leadMode: 'forged' };
    const client = await connectDispatchControl({ address, ...registration }); t.after(() => client.close());
    for (const [patch, code, authenticated] of [
      [{ sessionKey: 'stale' }, 'dispatch.session_mismatch', false],
      [{ capability: 'wrong' }, 'dispatch.control_unbound', false],
      [{ runId: 'missing-worker' }, 'dispatch.unknown_run', true],
      [{ cwd: path.join(project.path, 'other-repository') }, 'dispatch.project_mismatch', true],
      [{ cwd: path.join(project.path, 'git-error') }, 'dispatch.project_mismatch', true],
      [{ allow: ['../outside/**'] }, 'dispatch.control_unbound', true],
      [{}, 'dispatch.duplicate_run', true],
    ]) {
      await assert.rejects(connectDispatchControl({ address, ...registration, ...patch }), error => {
        assert.equal(error.category, code); assert.equal(error.leadMode, authenticated ? leadMode : undefined);
        assert.doesNotMatch(JSON.stringify(error), /synthetic-.*secret|forged/); return true;
      });
      const wire = await new Promise((resolve, reject) => {
        const socket = net.connect(address); let received = '';
        socket.on('data', data => { received += data; }); socket.once('error', reject); socket.once('close', () => resolve(received));
        socket.once('connect', () => socket.write(JSON.stringify({ v: 1, type: 'register', ...registration, ...patch }) + '\n'));
      });
      assert.deepEqual(JSON.parse(wire), { v: 1, type: 'refused', runId: patch.runId || worker.id, code, ...(authenticated ? { leadMode } : {}) });
      assert.doesNotMatch(wire, /synthetic-.*secret|forged/);
    }
  }
});

test('persistent channel authenticates a binding, streams events and deduplicates control receipts', async t => {
  const id = randomUUID(), controls = [];
  const run = { runId: id, projectId: 'p', cwd: os.tmpdir(), worktree: os.tmpdir(), allow: [], readOnly: false };
  const control = createDispatchControl({ resolveRun: input => input.sessionKey === 'synthetic-key' && input.runId === id ? run : null });
  const { address } = await control.listen(); t.after(() => control.close());
  await assert.rejects(connectDispatchControl({ address, runId: id, projectId: 'p', sessionKey: 'wrong' }));
  const events = [], client = await connectDispatchControl({ address, runId: id, projectId: 'p', sessionKey: 'synthetic-key',
    onEvent: event => events.push(event), onControl: messageId => {
      controls.push(messageId);
      return controls.length === 1 ? 'delivered' : { status: 'rejected', reason: '这个角色收不了图片。' };
    } });
  t.after(() => client.close());
  control.onRequest('synthetic.run', async (binding, payload, stream) => {
    assert.deepEqual(binding, run); assert.deepEqual(payload, { text: 'brief' }); stream.emit({ type: 'test-event' });
  });
  await client.request('synthetic.run', { text: 'brief' }); assert.equal(events.length, 1);
  const message = { messageId: randomUUID(), type: 'intervene', text: 'hello' };
  const [a, b] = await Promise.all([control.pushControl(id, message), control.pushControl(id, message)]);
  assert.deepEqual(a, b); assert.equal(a.status, 'delivered'); assert.equal(controls.length, 1);
  await assert.rejects(control.pushControl(id, { ...message, text: 'conflict' }), /conflict/);
  const refused = await control.pushControl(id, { ...message, messageId: randomUUID() });
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.reason, '这个角色收不了图片。');
});

test('broker forwards later controls to the registered provider handler without an SDK in the helper', async t => {
  const id = randomUUID(), run = { runId: id, projectId: 'p', cwd: os.tmpdir(), allow: [], agent: 'claude' };
  const control = createDispatchControl({ resolveRun: () => run });
  const { address } = await control.listen(); t.after(() => control.close());
  let ready, finish;
  t.after(() => finish?.());
  const waiting = new Promise(resolve => { ready = resolve; });
  control.onRequest('claude-sdk.run', async (_run, _payload, stream) => {
    stream.onControl(input => { assert.equal(input.text, 'change'); return { status: 'delivered' }; }); ready();
    await new Promise(resolve => { finish = resolve; });
  });
  const client = await connectDispatchControl({ address, runId: id, projectId: 'p' }); t.after(() => client.close());
  const result = client.request('claude-sdk.run', {}); await waiting;
  assert.deepEqual(await client.request('control.deliver', { messageId: randomUUID(), type: 'intervene', text: 'change' }), { status: 'delivered' });
  finish(); await result;
});

test('a registration main verifies within 2 s succeeds: neither the helper wait nor the channel idle limit cuts it short', async t => {
  const id = randomUUID(), control = createDispatchControl({ resolveRun: async () => {
    await new Promise(resolve => setTimeout(resolve, 1700));
    return { runId: id, projectId: 'p', cwd: os.tmpdir(), allow: [], agent: 'codex' };
  } });
  const { address } = await control.listen(); t.after(() => control.close());
  const client = await connectDispatchControl({ address, runId: id, projectId: 'p' }); t.after(() => client.close());
  assert.equal(client.connected, true);
});

test('a disconnected helper cannot interrupt worker cleanup when the runtime publishes its stopping state', async t => {
  const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
  const transport = registrationChannel(), ready = Promise.withResolvers(), closed = Promise.withResolvers();
  const run = { runId: randomUUID(), projectId: 'p', cwd: os.tmpdir(), agent: 'claude', allow: [] };
  const control = transport.createDispatchControl({ resolveRun: () => run });
  t.after(() => control.close());
  registerClaudeWorker({ control, env: () => ({}), claude: { apiState: () => ({ status: 'ready' }), route: () => ({ billing: 'subscription' }),
    create: (_, emit) => ({ start() {}, send() { ready.resolve(); return { status: 'queued' }; },
      close() {
        try { emit({ type: 'session.state', payload: { state: 'stopping' } }); closed.resolve(); }
        catch (error) { closed.reject(error); }
      } }) } });
  const { address } = await control.listen(), client = await transport.connectDispatchControl({ address, ...run });
  const result = assert.rejects(client.request('claude-sdk.run', { prompt: 'Work' }), /control_disconnected/);
  await ready.promise;
  client.close();
  await Promise.all([closed.promise, result]);
});

test('closing control propagates a disconnect failure even without a separate worker drain', async () => {
  const transport = registrationChannel(), failure = new Error('process_stop_timeout');
  const server = transport.createDispatchControl({ resolveRun: run => run });
  server.onRequest('watch', (_run, _payload, stream) => {
    stream.onControl(() => { throw failure; });
  });
  const { address } = await server.listen();
  const client = await transport.connectDispatchControl({ address, runId: 'watch', projectId: 'p', cwd: os.tmpdir(), allow: [] });
  await client.request('watch', {});
  await assert.rejects(server.close(), error => error === failure);
});

test('only room controls retain late receipts, bound to the original connection and control', async t => {
  const transport = registrationChannel(), runId = randomUUID(), projectId = 'project';
  const server = transport.createDispatchControl({ resolveRun: () => ({ runId, projectId, cwd: os.tmpdir(), allow: [] }) });
  const { address } = await server.listen();
  const ready = Promise.withResolvers(), finish = Promise.withResolvers();
  const client = await transport.connectDispatchControl({ address, runId, projectId, onControl(id) { ready.resolve(id); return finish.promise; } });
  t.after(() => { client.close(); server.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const control = { messageId: randomUUID(), type: 'intervene', room: true, text: '请看' };
  const pushed = server.pushControl(runId, control);
  await ready.promise;
  const normal = server.pushControl(runId, { type: 'stop', messageId: randomUUID() });
  t.mock.timers.tick(3000);
  const receipt = await pushed;
  finish.resolve({ status: 'rejected', reason: '已结束' });
  assert.deepEqual([receipt.status, (await normal).late], ['unknown', undefined]);
  assert.deepEqual(await receipt.late, { runId, messageId: control.messageId, status: 'rejected', reason: '已结束' });
});

test('a disconnected in-flight push reports unknown and never resends automatically', async t => {
  const id = randomUUID(), control = createDispatchControl({ resolveRun: () => ({ runId: id, projectId: 'p', cwd: os.tmpdir(), allow: [] }) });
  const { address } = await control.listen(); t.after(() => control.close());
  let client;
  client = await connectDispatchControl({ address, runId: id, projectId: 'p', onControl: () => { client.close(); return 'delivered'; } });
  const message = { messageId: randomUUID(), type: 'stop' };
  assert.equal((await control.pushControl(id, message)).status, 'unknown');
  assert.equal((await control.pushControl(id, message)).status, 'unknown');
});

test('registration may tighten plan mode but cannot loosen the main-owned read-only binding', async t => {
  const control = createDispatchControl({ resolveRun: auth => ({ runId: auth.runId, projectId: 'p', cwd: os.tmpdir(), allow: [], readOnly: auth.runId === 'trusted-read-only' }) });
  const { address } = await control.listen(); t.after(() => control.close());
  control.onRequest('mode', async (run, _payload, stream) => stream.emit({ readOnly: run.readOnly }));
  for (const [runId, readOnly] of [['client-plan', true], ['trusted-read-only', false]]) {
    const events = [], client = await connectDispatchControl({ address, runId, projectId: 'p', readOnly, onEvent: event => events.push(event) });
    try { await client.request('mode', {}); assert.equal(events[0].readOnly, true); }
    finally { client.close(); }
  }
});

test('M9: SDK execution is limited to one request on its verified Claude run binding', async t => {
  const control = createDispatchControl({ resolveRun: auth => ({ runId: auth.runId, projectId: 'p', cwd: os.tmpdir(), allow: [], agent: auth.runId === 'claude-run' ? 'claude' : 'codex' }) });
  const { address } = await control.listen(); t.after(() => control.close());
  let requests = 0;
  control.onRequest('claude-sdk.run', async () => { requests++; });
  for (const runId of ['claude-run', 'codex-run']) {
    const client = await connectDispatchControl({ address, runId, projectId: 'p', agent: 'claude' });
    try {
      if (runId === 'claude-run') await client.request('claude-sdk.run', {});
      await assert.rejects(client.request('claude-sdk.run', { runId: 'claude-run' }), /run_binding_rejected/);
    } finally { client.close(); }
  }
  assert.equal(requests, 1);
});

for (const action of ['intervene', 'stop', 'npm']) test(`helper delivers ${action} to a fake app-server before its turn ends`, {
  timeout: 15000, skip: action === 'npm' && process.platform !== 'win32',
}, async t => {
  const lifetime = resources(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-native-dispatch-'))), repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  initMemoryTestGit(repo);
  const team = projectTeam(repo, true), bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'answer.md');
  fs.writeFileSync(brief, 'Synthetic task');
  const bin = path.join(root, 'bin');
  if (action === 'npm') {
    // A global npm prefix as npm 10 and 11 lay it out (tests/fixtures/real-cli/codex-layouts.json): a shim that would
    // fail if it ran, and the nested platform package's codex.exe, an offline stand-in that serves the fake app-server.
    const vendor = path.join(bin, 'node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin');
    fs.mkdirSync(vendor, { recursive: true });
    fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 99');
    await (await import('../scripts/gui-codex-env.mjs')).windowsCodexStandIn(vendor);
  }
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-key' && team.live().some(x => x.id === auth.runId)
    ? { runId: auth.runId, projectId: 'p', cwd: repo, worktree: repo, allow: [], readOnly: false } : null,
  // A real helper answers here, however long a busy computer takes; the test's own limit ends a lost answer.
  pushMs: 2 ** 31 - 1 });
  const { address } = await control.listen();
  lifetime.defer('close control', () => control.close());
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: address + '-unused', controlAddress: address, controlCapability: 'synthetic-capability', projectId: 'p', sessionKey: 'synthetic-key' }));
  const started = Promise.withResolvers(), ready = Promise.withResolvers();
  let stdout = '', finished = false;
  const result = run(['codex', '--role', 'exec', '--title', 'Synthetic native', '--model', 'synthetic-model', '--effort', 'high', '--fast',
    '--cwd', repo, '--brief', brief, '--out', out, '--allow', 'src/**'], {
    env: codexReadDelayEnv({ PATH: action === 'npm' ? bin : '', CODEX_HOME: path.join(root, 'home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      AGENTRIX_BOOTSTRAP: bootstrap, ANTHROPIC_API_KEY: 'synthetic-injected',
      SYNTHETIC_CODEX_MODE: action === 'npm' ? 'normal' : 'worker',
      ...(action === 'npm' ? { AGENTRIX_FAKE_NODE: process.execPath, AGENTRIX_GUI_CODEX_RPC: path.join(__dirname, 'fixtures/codex-app-server.cjs') } : {}) }),
    stdout: { write: text => { stdout += text; } },
    onEvent: ({ type, id }) => { if (type === 'dispatch.started') started.resolve(id); },
    // The npm case searches the fake bin with the real locator, by name; the others inject their resolver.
    locate: locateCodex,
    ...(action === 'npm' ? {} : { resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }) }),
    launch(file, args, options) {
      if (action === 'npm') return lifetime.child(spawn(file, args, options));
      const peer = lifetime.child(spawn(file, args, { ...options, stdio: [...options.stdio, 'ipc'] }));
      peer.once('message', message => { if (message === 'turn-ready') ready.resolve(peer); });
      return peer;
    },
  }).finally(() => { finished = true; });
  lifetime.defer('finish Codex helper', async () => {
    if (!finished) for (const worker of team.live()) await team.queueControl(worker.id, { id: randomUUID(), type: 'stop', at: Date.now(), noResume: true }).catch(() => {});
    await result;
  });
  // The helper can announce the turn while the peer is still starting up. Keep that work outside the push deadline.
  const active = Promise.all([started.promise, action === 'npm' ? null : ready.promise]);
  const [id, peer] = await Promise.race([active, result.then(() => [])]);
  assert.ok(id && stdout.includes(`[dispatch] started ${id} `), stdout);
  if (action === 'npm') {
    assert.equal(await result, 0); assert.doesNotMatch(stdout, /fallback/);
    assert.equal(fs.readFileSync(out, 'utf8'), 'final answer'); return;
  }
  const project = { kind: 'local', path: repo };
  const memory = createMainMemory({ userData: path.join(root, 'profile') });
  lifetime.defer('flush project memory', () => memory.flush());
  const facts = createRunFacts({ memory, projectOf: () => project });
  const api = createInterventions({ resolve: () => ({ terminalId: 't', callId: `dispatch:${id}`, parentSessionId: 'planner', confirmed: true,
    route: 'dispatch', runId: id, title: 'Synthetic native', cwd: repo, projectPath: repo, local: true }),
    facts, pushControl: control.pushControl });
  const receipt = action === 'intervene' ? await api.interveneAgent('t', `dispatch:${id}`, 'Owner correction') : await api.stopAgent('t', `dispatch:${id}`);
  assert.ok((action === 'intervene' ? ['delivered', 'consumed'] : ['delivered']).includes(receipt.status), `receipt=${JSON.stringify(receipt)}\n${stdout}`);
  if (action === 'intervene') peer.send('complete-turn');
  assert.equal(await result, action === 'intervene' ? 0 : 1);
  if (action === 'intervene') assert.equal(fs.readFileSync(out, 'utf8'), 'Owner correction');
  assert.match(stdout, /intervention .* (?:delivered|consumed)/); assert.doesNotMatch(stdout, /fallback|resume failed/);
  const stored = await memory.openProjectMemory(project, 'run-facts', { runId: id });
  assert.equal(stored.available, true);
  const replies = stored.facts.filter(fact => fact.type === 'control-receipt' && fact.messageId === receipt.id);
  assert.ok(replies.some(fact => ['delivered', 'consumed'].includes(fact.status)));
  const controlType = action === 'intervene' ? 'intervention' : 'stop';
  assert.ok(stored.facts.some(fact => fact.type === controlType && fact.messageId === receipt.id));
  if (action === 'intervene') {
    const input = stored.facts.find(fact => fact.type === 'dispatch-input' && fact.inputId === receipt.id);
    assert.equal(input?.origin, 'owner');
    assert.deepEqual(input.ownerMessageIds, [receipt.id]);
    assert.ok(input.sessionId && !Object.hasOwn(input, 'text'));
  }
  assert.deepEqual(fs.readdirSync(team.directory).filter(name => /^(?:journal\.jsonl|memory\.(?:jsonl|md|legacy\.md))/.test(name)), []);
});

test('a lead control connection binds its conductor pane, makes one CI watch request and refuses SSH, native mode and foreign folders', async t => {
  const transport = registrationChannel();
  const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lead-control-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: path.join(root, 'project') }, cwd = path.join(project.path, 'src');
  fs.mkdirSync(cwd, { recursive: true });
  const session = { agent: 'claude', sessionKey: 'synthetic-session-secret', controlCapability: 'synthetic-control-secret', cliActive: true };
  let conductor = true;
  const deps = { sessions: new Map([['terminal', session]]), store: { findTerminal: () => ({ project }) }, routing: { seatsInfo: () => ({ conductor }) },
    locateTeam: async folder => ({ status: 'found', common: folder.startsWith(project.path) ? project.path : folder }) };
  const calls = [];
  const ciWatch = { watch: async request => { calls.push(request); return { available: true, watchId: 'watch-1' }; },
    cancel: request => { calls.push(request); return { available: true, count: 1 }; } };
  const channel = transport.createDispatchControl({ ciWatch: () => ciWatch, resolveRun: registration => resolveRegistration(deps, registration) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  const bootstrap = path.join(root, 'boot.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'terminal', sessionKey: session.sessionKey,
    controlCapability: session.controlCapability }));
  const lead = (method, payload, registration = {}) => transport.requestControl(bootstrap, { cwd, leadControl: true, ...registration }, method, payload);

  assert.deepEqual(await lead('ci.watch', { commitSha: 'a'.repeat(40), timeoutSeconds: 600 }), { available: true, watchId: 'watch-1' });
  assert.deepEqual(calls.pop(), { project, terminalId: 'terminal', cwd, commitSha: 'a'.repeat(40), timeoutSeconds: 600, limit: undefined });
  assert.deepEqual(await lead('ci.cancel', { watchId: 'watch-1' }), { available: true, count: 1 });
  assert.deepEqual(calls.pop(), { terminalId: 'terminal', watchId: 'watch-1', commitSha: undefined });
  for (const [method, payload] of [['role.answer', { wait: 'w', choice: 1 }], ['ci.watch', { limit: 'ten' }]]) {
    await assert.rejects(lead(method, payload), /unsupported_request/);
  }
  assert.equal(calls.length, 0);

  const refused = async (code, registration) => assert.rejects(lead('ci.watch', {}, registration), error => {
    assert.equal(error.category, code); assert.doesNotMatch(JSON.stringify(error), /synthetic-.*secret/); return true;
  });
  await refused('dispatch.project_mismatch', { cwd: root });
  await refused('dispatch.control_unbound', { cwd: 'relative' });
  conductor = false;
  await refused('dispatch.conductor_off');
  conductor = true;
  project.kind = 'ssh';
  await refused('dispatch.remote_project');
  project.kind = 'local';
  session.cliActive = false;
  await refused('dispatch.session_mismatch');
  session.cliActive = true;
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'terminal', sessionKey: session.sessionKey, controlCapability: 'wrong' }));
  await refused('dispatch.control_unbound');
  assert.equal(calls.length, 0, 'a refused connection reaches no watch');

  const bare = transport.createDispatchControl({ resolveRun: registration => resolveRegistration(deps, registration) });
  const other = await bare.listen(); t.after(() => bare.close());
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: other.address, projectId: 'terminal', sessionKey: session.sessionKey,
    controlCapability: session.controlCapability }));
  assert.deepEqual(await lead('ci.watch', {}), { available: false, reason: 'ci_watch_control_unavailable' });
  assert.deepEqual(await lead('team.edit', { action: 'enable', role: 'qa' }), { available: false, reason: 'team_edit_unavailable' });
  await assert.rejects(lead('team.edit', { action: 'enable', role: ['qa'] }), /unsupported_request/);
});

test('a failed role run tells the helper why in one redacted line, and a result without a reason reads as before', async t => {
  const transport = registrationChannel(), runId = 'control-reason', projectId = 'project', cwd = os.tmpdir();
  const server = transport.createDispatchControl({ resolveRun: () => ({ runId, projectId, cwd, allow: [], agent: 'claude' }) });
  t.after(() => server.close());
  const home = path.join(os.homedir(), 'synthetic-project'), secret = 'Authorization: Bearer synthetic-token-value-123';
  const failures = [new Error(`Invalid role start request: the task prompt is 370000 characters, over the 262144 limit. ${home} ${secret}`),
    new Error('control_unavailable'), new Error('')];
  server.onRequest('synthetic.fail', async () => { throw failures.shift(); });
  const { address } = await server.listen();
  const client = await transport.connectDispatchControl({ address, runId, projectId });
  t.after(() => client.close());
  const failed = () => client.request('synthetic.fail', {}).then(() => assert.fail('the run must fail'), error => error);
  const told = await failed();
  assert.equal(told.code, 'run_failed');
  assert.match(told.message, /^run_failed: Invalid role start request: the task prompt is 370000 characters, over the 262144 limit\./);
  assert.ok(told.message.length <= 'run_failed: '.length + 300);
  for (const leaked of [os.homedir(), 'synthetic-token-value-123']) assert.ok(!told.message.includes(leaked), leaked);
  const unavailable = await failed();
  assert.equal(unavailable.message, 'control_unavailable'); assert.equal(unavailable.reason, undefined);
  const bare = await failed();
  assert.equal(bare.message, 'run_failed'); assert.equal(bare.reason, undefined);

  // Image error codes are preserved across the control channel instead of collapsed into run_failed.
  for (const [code, message] of [
    ['image_expired', '图片附件已过期或不可用，请重新发送。'],
    ['image_rejected', '这个角色收不了图片：当前会话拒绝了附件。'],
    ['image_unsupported', '这个角色收不了图片：当前使用的工具没有图片输入。'],
  ]) {
    failures.push(Object.assign(new Error(message), { code }));
    const err = await failed();
    assert.equal(err.code, code);
    assert.equal(err.reason, message);
  }
});

test('disconnected client settles timed-out room receipts and evicts stale run receipts after retention', async t => {
  const transport = registrationChannel(), runId = randomUUID(), projectId = 'project';
  const server = transport.createDispatchControl({ resolveRun: () => ({ runId, projectId, cwd: os.tmpdir(), allow: [] }) });
  const { address } = await server.listen();
  const ready = Promise.withResolvers(), stall = Promise.withResolvers();
  const client = await transport.connectDispatchControl({ address, runId, projectId, onControl() { ready.resolve(); return stall.promise; } });
  t.after(() => { stall.resolve('unknown'); client.close(); server.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const control = { messageId: randomUUID(), type: 'intervene', room: true, text: '请确认' };
  const pushed = server.pushControl(runId, control);
  await ready.promise;
  t.mock.timers.tick(3000);
  const receipt = await pushed;
  assert.equal(receipt.status, 'unknown');
  client.close();
  assert.deepEqual(await receipt.late, { runId, messageId: control.messageId, status: 'unknown' });
  // Within retention, an immediate duplicate still reports the disconnected receipt.
  assert.equal((await server.pushControl(runId, control)).status, 'unknown');
  // A new queued receipt written after disconnect must not be evicted by the earlier disconnect timer.
  const queued = { messageId: randomUUID(), type: 'intervene', text: '断连后排队' };
  assert.equal((await server.pushControl(runId, queued)).status, 'queued');
  // After retention, disconnected run receipts are evicted while post-disconnect queued receipts remain deduplicated.
  t.mock.timers.tick(60_000);
  assert.equal((await server.pushControl(runId, control)).status, 'queued');
  assert.equal((await server.pushControl(runId, queued)).status, 'queued');
  await assert.rejects(server.pushControl(runId, { ...queued, text: '冲突内容' }), /message_id_conflict/);
});

test('delayed socket close after control.close() does not schedule a receipt cleanup timer', async t => {
  const { Duplex } = require('node:stream');
  const runId = randomUUID(), projectId = 'project';
  const server = createDispatchControl({ resolveRun: () => ({ runId, projectId, cwd: os.tmpdir(), allow: [] }) });
  const deferredClose = Promise.withResolvers();
  const socket = new Duplex({
    allowHalfOpen: false,
    read() {},
    write(_chunk, _encoding, done) { done(); },
    destroy(error, done) { void deferredClose.promise.then(() => done(error)); },
  });
  socket.setTimeout = () => {};
  const registered = Promise.withResolvers();
  const origWrite = socket._write.bind(socket);
  socket._write = (chunk, encoding, done) => {
    if (String(chunk).includes('"registered"')) registered.resolve();
    origWrite(chunk, encoding, done);
  };
  server.accept(socket, { v: 1, type: 'register', runId, projectId, cwd: os.tmpdir(), allow: [] });
  await registered.promise;
  void server.pushControl(runId, { messageId: randomUUID(), type: 'stop' });
  await server.close();
  const setTimeoutMock = t.mock.method(globalThis, 'setTimeout');
  const closed = new Promise(resolve => socket.once('close', resolve));
  deferredClose.resolve();
  await closed;
  assert.equal(setTimeoutMock.mock.callCount(), 0);
});

test('createDispatchControl reads the live persisted accountKey after configureAccountKey even if loaded beforehand', async t => {
  const codex = loadWithStubs(require.resolve('../electron/features/agents/codex-account-usage.cjs'), (name, load) => load(name));
  const controlMod = loadWithStubs(require.resolve('../electron/features/agents/dispatch-control.cjs'), (name, load) =>
    name === './codex-account-usage.cjs' ? codex : load(name));
  const updatedKey = 'a'.repeat(64);
  assert.notEqual(codex.accountKey, updatedKey);
  codex.setAccountKey(updatedKey);
  const { Duplex } = require('node:stream');
  const registerWith = async opts => {
    const server = controlMod.createDispatchControl({ resolveRun: () => ({ runId: 'r1', projectId: 'p', cwd: os.tmpdir(), allow: [], local: true }), ...opts });
    const received = Promise.withResolvers();
    const socket = new Duplex({
      allowHalfOpen: false, read() {},
      write(chunk, _encoding, done) { received.resolve(JSON.parse(String(chunk).trim())); done(); },
    });
    socket.setTimeout = () => {};
    server.accept(socket, { v: 1, type: 'register', runId: 'r1', projectId: 'p', cwd: os.tmpdir(), allow: [] });
    const frame = await received.promise;
    await server.close();
    return frame;
  };
  assert.equal((await registerWith({})).accountKey, updatedKey);
  assert.equal((await registerWith({ accountKey: null })).accountKey, undefined);
});
