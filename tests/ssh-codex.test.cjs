const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { createRemoteCodexProcess } = require('../electron/features/ssh/codex-process.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

function transport(t, root, mode = 'normal') {
  const events = new EventEmitter(), calls = [], processes = new Map();
  const connection = { events, link: { key: 'same-ssh-host' }, closed: false, close() { this.closed = true; events.emit('exit'); }, async request(op, params) {
    calls.push([op, params]);
    if (op === 'codex-open') {
      const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], {
        cwd: root, env: { ...process.env, GIT_CEILING_DIRECTORIES: root, SYNTHETIC_CODEX_MODE: mode }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      processes.set(params.processId, child);
      for (const stream of ['stdout', 'stderr']) child[stream].on('data', bytes => events.emit('codex-process', {
        type: 'codex-data', processId: params.processId, stream, data: bytes.toString('base64'),
      }));
      child.once('close', code => events.emit('codex-process', { type: 'codex-exit', processId: params.processId, code }));
    } else if (op === 'codex-input') processes.get(params.processId).stdin.write(Buffer.from(params.data, 'base64'));
    else if (op === 'codex-eof') processes.get(params.processId).stdin.end();
    else if (op === 'codex-close') {
      const child = processes.get(params.processId);
      if (child.exitCode === null && child.signalCode === null) { const ended = once(child, 'close'); child.kill(); await ended; }
    }
    return {};
  } };
  t.after(async () => { for (const child of processes.values()) if (child.exitCode === null && child.signalCode === null) { const ended = once(child, 'close'); child.kill(); await ended; } });
  return { connection, calls };
}

test('cancelling SSH sign-in after an idle Codex disconnect stops even a reconnect that would succeed next', async t => {
  const cwd = os.tmpdir(), { connection } = transport(t, cwd);
  let attempts = 0;
  const codex = createCodexRuntime({ launchRemote: async () => {
    if (++attempts === 2) throw Object.assign(new Error('已取消 SSH 连接。'), { code: 'ssh_auth_cancelled' });
    return { cwd, child: createRemoteCodexProcess(connection) };
  } });
  const router = createRouter({ codex, claude: {}, settings: { get: () => ({}) }, emit() {}, reconnectOptions: { delays: [0, 0] },
    resolveSpec: terminalId => ({ terminalId, owner: 'gui', kind: 'ssh', projectId: 'p', agent: 'codex', cwd, providerSessionId: 'saved' }) });
  t.after(() => router.close());
  await router.start('pane', { agent: 'codex', resume: true });
  connection.close();
  await router.settled();
  assert.equal(attempts, 2);
  assert.match(router.snapshot('pane').events.findLast(e => e.type === 'session.state').payload.reason, /已取消 SSH 连接/);
});

test('SSH Codex starts, sends, resumes and reads accounts solely through its remote byte channel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-ssh-')), seen = [];
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const f = transport(t, root), forbidden = () => assert.fail('SSH accessed local executable/account/process');
  const roleServer = { command: '/remote/nvm/bin/node', args: ['/remote/state/dispatch.cjs', 'mcp', 'codex'],
    env: { PATH: '/remote/nvm/bin:/usr/bin', AGENTRIX_BOOTSTRAP: '/tmp/remote-channel/dispatch.json' } };
  const factory = createCodexRuntime({ resolveExecutable: forbidden, spawnProcess: forbidden,
    launchRemote: async () => ({ cwd: root, context: 'Remote instructions "quoted"\nsecond line', roleServer, child: createRemoteCodexProcess(f.connection) }) });
  const runtime = factory.create({ kind: 'ssh', owner: 'gui', projectId: 'remote', cwd: '/srv/project' }, event => seen.push(event));
  t.after(() => runtime.close());
  const opened = await runtime.start(); assert.equal(runtime.pid, undefined);
  assert.equal((await runtime.send({ clientMessageId: 'owner', text: '你好' })).status, 'delivered');
  for (let at = 0; at < 100 && runtime.snapshot().state !== 'idle'; at++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(seen.some(event => event.type === 'turn.completed'));
  assert.equal((await runtime.readAccount()).kind, 'unknown');
  const concurrent = transport(t, root);
  const duplicate = createCodexRuntime({ resolveExecutable: forbidden, spawnProcess: forbidden,
    launchRemote: async () => ({ cwd: root, child: createRemoteCodexProcess(concurrent.connection) }) }).create({
    kind: 'ssh', owner: 'gui', projectId: 'another-project-on-same-host', providerSessionId: opened.providerSessionId, cwd: '/srv/project',
  }, () => {});
  t.after(() => duplicate.close());
  await assert.rejects(duplicate.resume(), /thread_in_use/);
  assert.equal(runtime.snapshot().state, 'idle', 'refusing another channel must keep the original session usable');
  await runtime.close(); assert.ok(f.connection.closed);
  const second = transport(t, root), resumed = createCodexRuntime({ resolveExecutable: forbidden, spawnProcess: forbidden,
    launchRemote: async () => ({ cwd: root, child: createRemoteCodexProcess(second.connection) }) }).create({
    kind: 'ssh', owner: 'gui', projectId: 'remote', providerSessionId: opened.providerSessionId, cwd: '/srv/project', roleServer: { command: process.execPath },
  }, () => {});
  t.after(() => resumed.close());
  assert.equal((await resumed.resume()).providerSessionId, opened.providerSessionId);
  await resumed.close();
  const inputs = f.calls.filter(([op]) => op === 'codex-input').map(([, params]) => Buffer.from(params.data, 'base64').toString()).join('');
  const start = inputs.trim().split('\n').map(JSON.parse).find(row => row.method === 'thread/start');
  assert.match(start.params.config.developer_instructions, /quoted/);
  assert.deepEqual(start.params.config.mcp_servers, { agentrix: roleServer });
  const resume = second.calls.filter(([op]) => op === 'codex-input').map(([, p]) => Buffer.from(p.data, 'base64').toString())
    .join('').trim().split('\n').map(JSON.parse).find(row => row.method === 'thread/resume' && row.params.threadId === opened.providerSessionId);
  assert.equal(resume.params.config.mcp_servers, undefined);
});

test('SSH Codex reads the remote catalog without a conversation and reports the tier accepted by the remote process', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-remote-tiers-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = { id: 'project', kind: 'ssh', path: '/srv/project' };
  const messages = f => f.calls.filter(([op]) => op === 'codex-input').flatMap(([, params]) =>
    Buffer.from(params.data, 'base64').toString().trim().split('\n').map(JSON.parse));
  const factory = f => createCodexRuntime({ resolveExecutable: assert.fail, spawnProcess: assert.fail,
    launchRemote: async () => ({ cwd: root, child: createRemoteCodexProcess(f.connection) }) });
  const lookup = transport(t, root, 'ultrafast');
  const host = createNativeHost({ findProject: () => project, ...require('../electron/features/cli-adapters/registry.cjs'),
    randomUUID: require('node:crypto').randomUUID, t: value => value });
  const [row] = await host.nativeRouterOptions(null, null, factory(lookup)).remoteModels(project.id, 'codex');
  assert.deepEqual([row.model, row.fast, row.ultrafast], ['synthetic-model', true, true]);
  assert.deepEqual([row.efforts, row.defaultEffort], [['high'], 'high']);
  assert.deepEqual(messages(lookup).map(msg => msg.method), ['initialize', 'initialized', 'model/list']);
  assert.equal(lookup.connection.closed, true);
  for (const [mode, tiers, actual] of [['ultrafast', ['ultrafast'], 'ultrafast'], ['fast-only', ['ultrafast', 'fast'], true],
    ['standard-only', ['ultrafast', 'fast', 'default'], false]]) {
    const f = transport(t, root, mode), updates = [];
    const runtime = factory(f).create({ kind: 'ssh', projectId: project.id, cwd: project.path, owner: 'gui',
      model: row.model, effort: 'high', fast: 'ultrafast' }, event => {
      if (event.type === 'routing.updated') updates.push(event.payload);
    });
    try {
      await runtime.start();
      await runtime.send({ clientMessageId: 'owner', text: 'Hello' });
      assert.deepEqual(messages(f).filter(msg => msg.method === 'thread/start').map(msg => msg.params.serviceTier), tiers);
      // Every turn asks for the chosen speed first; only the remote's refusal lowers that one request.
      assert.deepEqual(messages(f).filter(msg => msg.method === 'turn/start' && msg.params.threadId).map(msg => msg.params.serviceTier), tiers);
      // A refused speed is told at the start, by the turn's settings notice and by the turn itself.
      assert.equal(updates.length, actual === 'ultrafast' ? 1 : 3);
      for (const update of updates) {
        assert.equal(update.declared.fast, 'ultrafast');
        assert.equal(update.effective.fast, actual);
        assert.equal(update.reason, actual === 'ultrafast' ? null : 'fast_unsupported');
      }
    } finally { await runtime.close(); }
  }
});

test('a missing rollout refusal keeps its typed resume evidence across the remote byte channel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-empty-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const { connection } = transport(t, root, 'empty-thread'), forbidden = () => assert.fail('SSH used a local executable');
  const runtime = createCodexRuntime({ resolveExecutable: forbidden, spawnProcess: forbidden,
    launchRemote: async () => ({ cwd: root, child: createRemoteCodexProcess(connection) }),
  }).create({ kind: 'ssh', owner: 'gui', cwd: '/remote', providerSessionId: '00000000-0000-4000-8000-000000000001' }, () => {});
  t.after(() => runtime.close());
  await assert.rejects(runtime.resume(), { code: -32600, stage: 'thread_resume', missingThread: true });
  assert.equal(connection.closed, true);
});

test('remote process IDs isolate output; a lost SSH channel fails once without local kill', async () => {
  const events = new EventEmitter(), calls = [], connection = { events, request: async (...args) => calls.push(args), close() {} };
  const child = createRemoteCodexProcess(connection), output = [];
  child.stdout.on('data', bytes => output.push(bytes.toString()));
  const id = calls[0][1].processId;
  assert.deepEqual(calls[0][2], { timeout: 30000, timeoutMessage: '远端启动 Codex 超时，请重试。' }, 'a slow remote start is not told as a file read');
  events.emit('codex-process', { type: 'codex-data', processId: 'other', data: Buffer.from('foreign').toString('base64') });
  events.emit('codex-process', { type: 'codex-data', processId: id, data: Buffer.from('bound').toString('base64') });
  const closed = once(child, 'close'); events.emit('exit'); events.emit('exit');
  assert.equal((await closed)[0], 255); assert.deepEqual(output, ['bound']);
  assert.equal(events.listenerCount('codex-process'), 0);
});

test('main SSH specification preserves the remote resume folder without local files, credentials or terminal input', () => {
  const specs = new Map(), forbidden = () => assert.fail('SSH used local session setup');
  const { nativeSpec } = createHostInputs({ findProject: () => ({ id: 'remote', kind: 'ssh', path: '/srv/project' }), sessions: new Map(), nativeSpecs: specs,
    store: { settings: { codexPermissions: 'full' }, findTerminal: () => ({ record: { restore: { agent: 'codex', threadId: 'remote-thread', cwd: '/srv/project/subfolder' } } }) },
    randomUUID: require('node:crypto').randomUUID, writeBootstrap: forbidden, nativeEnvironment: forbidden, createTerminalEnvironment: forbidden, disposeTerminal: forbidden });
  const spec = nativeSpec('terminal', 'codex', true);
  assert.equal(spec.kind, 'ssh'); assert.equal(spec.cwd, '/srv/project/subfolder'); assert.equal(spec.providerSessionId, 'remote-thread');
  // The one variable is Settings' background-task switch for a Claude Code process; no local file or credential reaches the server.
  assert.deepEqual(spec.env, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' }); assert.throws(() => nativeSpec('terminal', 'no-such-cli', false), /SSH/);
});

test('SSH usage holds remote native limits without consulting local usage inputs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-ssh-usage-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const facade = require('../electron/features/native-session/index.cjs').createNativeSessions({ directory: root,
    claude: { usage: { summary: () => ({}) }, facts: () => [{ name: 'key', reason: { code: 'claude.no_key' } }] }, codex: {}, emit() {},
    validateProject: () => ({ kind: 'ssh' }), usageInputs: () => assert.fail('SSH read local accounts/CLI'),
    connections: () => ({ codex: { kind: 'subscription', active: true, source: 'remote app-server', observedAt: 1 } }),
  });
  t.after(() => facade.close());
  const usage = await facade.usage('remote'); assert.equal(usage.agents.claude.path, null);
  assert.equal(usage.agents.codex.next.path, 'native'); assert.equal(usage.agents.codex.connection.source, 'remote app-server');
});

test('missing remote Codex preserves a typed actionable startup failure', async () => {
  const connection = { events: new (require('node:events').EventEmitter)(), close() {}, request: async () => {
    throw Object.assign(new Error('远端未找到 Codex 程序。'), { code: 'codex_cli_required' });
  } };
  const runtime = createCodexRuntime({ launchRemote: async () => ({ cwd: process.cwd(), child: createRemoteCodexProcess(connection) }) })
    .create({ kind: 'ssh', owner: 'gui', cwd: '/remote' }, () => {});
  await assert.rejects(runtime.start(), { code: 'codex_cli_required' }); await runtime.close();
});

test('SSH startup reports the worker exit after its input request fails', async t => {
  const events = new EventEmitter(), armed = Promise.withResolvers();
  let processId;
  const connection = { events, close() { events.emit('exit'); }, async request(op, params) {
    if (op === 'codex-open') processId = params.processId;
    if (op === 'codex-input') throw new Error('Broken pipe');
    if (op === 'codex-close') events.emit('codex-process', { type: 'codex-exit', processId, code: 255 });
  } };
  const timers = { setTimeout(_fn, delay) { armed.resolve(delay); }, clearTimeout() {} };
  const runtime = createCodexRuntime({ timers, launchRemote: async () => ({ cwd: process.cwd(), child: createRemoteCodexProcess(connection) }) })
    .create({ kind: 'ssh', cwd: '/remote' }, () => {});
  t.after(() => runtime.close());
  const failure = runtime.start().then(() => assert.fail('the start must fail'), error => error);
  assert.equal(await Promise.race([armed.promise, failure.then(error => assert.fail(error.detail))]), 250);
  events.emit('codex-process', { type: 'codex-data', processId, stream: 'stderr', data: Buffer.from('codex: invalid config\n').toString('base64') });
  events.emit('codex-process', { type: 'codex-exit', processId, code: 3 });
  assert.equal((await failure).detail, 'initialize: process_exited (exit 3) · stderr: codex: invalid config');
});


test('N10 SSH thread history uses its remote byte channel and closes the lookup without account or model requests', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-history-'));
  t.after(async () => await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const f = transport(t, root), forbidden = () => assert.fail('remote history consulted local executables'); let options;
  const factory = createCodexRuntime({ resolveExecutable: forbidden, spawnProcess: forbidden, launchRemote: async (_spec, config) => {
    options = config; return { cwd: root, child: createRemoteCodexProcess(f.connection) };
  } });
  const found = await factory.history({ kind: 'ssh', cwd: '/srv/project', projectId: 'remote' });
  assert.equal(found.id, 'synthetic-thread'); assert.equal(options.readOnly, true); assert.equal(f.connection.closed, true);
  const messages = f.calls.filter(([op]) => op === 'codex-input').flatMap(([, p]) => Buffer.from(p.data, 'base64').toString().trim().split('\n').map(JSON.parse));
  assert.ok(messages.some(message => message.method === 'thread/list'));
  assert.ok(!messages.some(message => /account|turn\/start/.test(message.method)));
});


test('N10 history lookup preserves the actionable missing-remote-Codex reason', async () => {
  const project = { kind: 'ssh', id: 'remote', path: '/srv' };
  const deps = { findProject: () => project, nativeSpecs: new Map(),
    ...require('../electron/features/cli-adapters/registry.cjs'),
    store: { findTerminal: () => ({ record: { restore: {} } }) }, randomUUID: () => 'fixture', t: value => value,
    codexFactory: { history: async () => { throw Object.assign(new Error('codex_cli_required'), { code: 'codex_cli_required' }); } } };
  const { readHistory: lookup } = createNativeHost(deps).nativeRouterOptions(null, null, deps.codexFactory);
  await assert.rejects(lookup('terminal'), error => error.code === 'codex_cli_required' && /远端未找到 Codex/.test(error.message));
});

for (const kind of ['local', 'ssh']) test(`${kind} shell native history uses the mapped cwd and runtime environment through app-server`, async () => {
  const project = { kind, id: 'p', path: '/project' }, env = { CODEX_HOME: '/private/codex' }, signal = new AbortController().signal;
  let observed;
  const deps = { findProject: () => project,
    ...require('../electron/features/cli-adapters/registry.cjs'),
    nativeSpecs: new Map([['t', { agent: 'codex', cwd: '/project/sub', env }]]),
    store: { findTerminal: () => ({ record: { restore: { threadId: 'stale', cwd: '/previous' } } }) }, randomUUID: () => 'fixture', t: value => value,
    codexFactory: { history: async (spec, options) => { observed = { spec, options }; return { id: 'latest' }; } } };
  const { readHistory: lookup } = createNativeHost(deps).nativeRouterOptions(null, null, deps.codexFactory);
  assert.equal((await lookup('t', { signal })).codex.id, 'latest');
  assert.equal(observed.spec.cwd, '/project/sub'); assert.equal(observed.spec.env, env); assert.equal(observed.spec.kind, kind);
  assert.equal(observed.spec.providerSessionId, null); assert.equal(observed.options.signal, signal);
});


test('N10 aborting a history lookup before SSH connects reaps the late channel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-history-abort-'));
  t.after(async () => await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const f = transport(t, root), abort = new AbortController(); let release, linked;
  const factory = createCodexRuntime({ launchRemote: async (_spec, options) => { linked = options.signal; return new Promise(resolve => { release = resolve; }); } });
  const pending = factory.history({ kind: 'ssh', cwd: '/srv/project' }, { signal: abort.signal }).then(value => ({ value }), error => ({ error }));
  abort.abort(); const canceledBeforeReady = linked.aborted;
  release({ cwd: root, child: createRemoteCodexProcess(f.connection) }); const result = await pending;
  assert.equal(canceledBeforeReady, true); assert.ok(result.error); assert.equal(f.connection.closed, true);
  assert.ok(!f.calls.some(([op]) => op === 'codex-input'), 'canceled lookup sends no initialize or thread/list');
});
