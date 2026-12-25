const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { registerNativeRequests } = require('../electron/app/application-ipc.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-init-'));
  const controls = [], loads = [], closed = [], opened = [], observers = new Set(), billing = [];
  const failures = new Map(), handlers = new Map(), settings = path.join(root, 'native-session', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, JSON.stringify({ codexAutoReset: true, claudeBilling: 'subscription' }));
  const fail = () => { throw new Error('private details'); };
  const deps = {
    app: { getPath: () => root }, path, createNativeSessions, generatedImages: {}, sessions: new Map(), nativeSpecs: new Map(),
    store: { projects: [], warnings: [], findTerminal: () => ({ record: {} }), setRestore() {} }, codexAccounts: { watch() {} },
    adapterOf,
    load(agent) {
      loads.push(agent);
      if (failures.get(agent) === 'load') return Promise.reject(new Error('private details'));
      return () => {
        if (failures.get(agent) === 'create') fail();
        return { facts: () => [], usage: { summary: () => ({}) }, setBilling: choice => billing.push(choice),
          onAvailabilityChange(fn) { observers.add(fn); return () => observers.delete(fn); },
          create(spec) {
            const open = async () => { opened.push(spec.terminalId); return {}; };
            return { start: open, resume: open, close() {}, snapshot: () => ({ state: 'idle' }) };
          }, close: () => closed.push(agent) };
      };
    },
    loadDispatchControl: () => ({ createDispatchControl() {
      const control = { listen: () => deps.listen(), close() { control.closed = true; deps.onClose?.('listener'); } };
      controls.push(control);
      return control;
    } }),
    listen: async () => ({ address: 'fixture' }), createControlTunnels: () => ({}),
    loadTeamLocator: () => ({}), loadDispatchRegistration: () => ({}), registerClaudeWorker() {},
    createSdkLoader() {}, netRequest() {}, checkClaude: async () => {}, structuredEvent() {}, send() {},
    nativeSpec: terminalId => ({ terminalId, projectId: 'p', owner: 'gui', providerSessionId: terminalId }),
  };
  for (const agent of ['claude', 'codex', 'agy']) t.mock.method(adapterOf(agent).native, 'load', () => deps.load(agent));
  Object.assign(deps, createNativeHost(deps));
  t.after(async () => {
    await deps.nativeSessions?.close?.();
    await deps.claudeRuntime?.close();
    deps.dispatchControl?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const register = () => registerNativeRequests(deps, (name, fn) => {
    assert.equal(handlers.has(name), false);
    handlers.set(name, fn);
  });
  return { deps, settings, failures, controls, loads, closed, opened, observers, billing, register, call: (name, ...args) => handlers.get('native:' + name)(...args) };
}

for (const agent of ['claude', 'codex', 'agy']) {
  test(`a failed ${agent} provider leaves the other panes running and can be loaded again alone`, async t => {
    const f = fixture(t);
    f.failures.set(agent, agent === 'claude' ? 'create' : 'load');
    await f.deps.initializeNativeSessions();
    const working = ['claude', 'codex', 'agy'].filter(id => id !== agent);
    for (const id of working) await f.deps.nativeSessions.start(id, { agent: id });
    await assert.rejects(f.deps.nativeSessions.start(agent, { agent }), /请重试/);
    assert.deepEqual(f.opened, working);
    f.register();
    assert.ok((await f.call('usage')).agents[working[0]].next.path);
    f.failures.clear();
    const before = f.loads.length;
    await Promise.all([f.call('start', 'one', { agent }), f.deps.nativeSessions.start('two', { agent })]);
    assert.deepEqual([f.loads.slice(before), f.controls.length, f.billing], [[agent], 1, ['subscription']]);
    assert.deepEqual(f.opened, [...working, 'one', 'two']);
  });
}

test('a failed listener is closed and simultaneous pane and IPC retries share the new listener and live handlers', async t => {
  const f = fixture(t), listening = Promise.withResolvers();
  f.deps.listen = async () => { throw new Error('private details'); };
  await assert.rejects(f.deps.initializeNativeSessions());
  assert.equal(f.controls[0].closed, true);
  f.register();
  assert.equal(f.call('settings-get').codexAutoReset, false);
  assert.throws(() => f.call('resume', 'pane', { agent: 'codex', env: {} }), /无效/);
  assert.throws(() => f.call('shell', 'pane', 'r', 'm', 'hello'), /暂不可用/);
  assert.equal(f.controls.length, 1);
  f.deps.listen = () => listening.promise;
  f.deps.store.warnings.push('unrelated', '原生会话暂不可用，请重试。');
  let restoring = true, restored;
  f.deps.isStartupRestore = () => restoring;
  f.deps.startRestored = (id, start, options) => { restored = id; return start(id, options); };
  const pane = f.deps.nativeSessions.start('pane', { agent: 'codex', resume: true });
  restoring = false;
  const other = f.call('resume', 'other', { agent: 'codex' });
  listening.resolve({ address: 'recovered' });
  const [opened] = await Promise.all([pane, other]);
  await f.deps.initializeNativeSessions();
  assert.deepEqual([f.controls.length, f.deps.controlAddress, f.call('settings-get').codexAutoReset], [2, 'recovered', true]);
  assert.deepEqual([restored, f.deps.store.warnings], ['pane', ['unrelated']]);
  assert.equal(f.call('snapshot', 'pane').runtimeSessionId, opened.runtimeSessionId);
  assert.throws(() => f.call('shell', 'pane', 'r', 'm', ''), /无效/);
});

test('an SSH login cancelled while native sessions are unavailable waits for owner retry across recovery', async t => {
  const { deps, opened } = fixture(t), { listen, nativeSpec } = deps;
  deps.listen = async () => { throw new Error('unavailable'); };
  await assert.rejects(deps.initializeNativeSessions());
  deps.nativeSessions.setStartupBlocked?.('cancelled', true);
  deps.nativeSpec = id => ({ ...nativeSpec(id), kind: 'ssh' });
  deps.isStartupRestore = () => true;
  deps.startRestored = (id, start, options) => start(id, { ...options, restoring: true });
  const resume = id => deps.nativeSessions.start(id, { agent: 'codex', resume: true });
  await resume('cancelled');
  deps.listen = listen;
  await resume('other');
  await resume('cancelled');
  assert.deepEqual(opened, ['other']);
  deps.isStartupRestore = () => false;
  await resume('cancelled');
  assert.deepEqual([opened, deps.nativeSessions.startupBlocked('cancelled')], [['other', 'cancelled'], false]);
});

for (const shared of [true, false]) test(`closing a pane during ${shared ? 'listener' : 'provider'} recovery cancels its starts alone`, async t => {
  const f = fixture(t), { deps } = f, ready = Promise.withResolvers(), entered = Promise.withResolvers();
  if (shared) {
    deps.listen = async () => { throw new Error('unavailable'); };
    await assert.rejects(deps.initializeNativeSessions());
    deps.listen = () => { entered.resolve(); return ready.promise; };
  } else {
    f.failures.set('codex', 'load');
    await deps.initializeNativeSessions();
    f.failures.clear();
    const load = deps.load;
    deps.load = agent => { entered.resolve(); return ready.promise.then(() => load(agent)); };
  }
  f.register();
  deps.isStartupRestore = () => true;
  const restore = deps.nativeSessions.start('pane', { agent: 'codex', resume: true });
  deps.isStartupRestore = () => false;
  const join = assert.rejects(f.call('resume', 'pane', { agent: 'codex' }), /session_closed/);
  const other = f.call('start', 'other', { agent: 'codex' });
  await entered.promise;
  await deps.nativeSessions.forget('pane');
  assert.deepEqual(await Promise.all([restore, join]), [undefined, undefined]);
  ready.resolve({ address: 'recovered' });
  await other;
  assert.deepEqual(f.opened, ['other']);
  await f.call('start', 'pane', { agent: 'codex' });
  assert.deepEqual(f.opened, ['other', 'pane']);
});

test('history passes confirmed refusals to the router and keeps provider text out of diagnostics', async t => {
  const { deps } = fixture(t), directory = path.join(deps.app.getPath(), 'native-session');
  Object.assign(deps, { randomUUID: () => 'id', findProject: () => ({ id: 'p', kind: 'local' }), t: text => text });
  const errors = [['unsupported_codex_version', 'unsupported'], ['ENOENT', undefined], [-32000, 'auth'], ['private_request', 'rpc_rejected']];
  for (const [code, category] of errors) {
    const fault = { code, category, stage: 'history', method: 'thread/list' };
    const provider = { async history() { throw Object.assign(new Error('private response'), fault, { detail: 'private settings' }); } };
    const options = deps.nativeRouterOptions(directory, provider, provider);
    await assert.rejects(options.readHistory('pane', { agent: 'codex' }), fault);
  }
  const log = fs.readFileSync(path.join(deps.app.getPath(), 'logs', 'native-session.log'), 'utf8');
  assert.deepEqual([log.includes('private'), log.trim().split('\n').map(line => JSON.parse(line).code)],
    [false, ['unsupported_codex_version', 'ENOENT', 'rpc_-32000', 'unknown']]);
});

test('translated history failures preserve the failed request and process details without implying a written turn', async t => {
  const { deps } = fixture(t);
  Object.assign(deps, { randomUUID: () => 'id', findProject: () => ({ id: 'p', kind: 'local' }), t: text => text });
  for (const fields of [
    { code: 'codex_cli_required', stage: 'resolve_executable', category: 'codex_cli_required', exitCode: null, signal: null },
    { code: 'process_exited', stage: 'initialize', method: 'initialize', category: 'process_exited', exitCode: 7, signal: null },
    { code: 'process_exited', stage: 'history', method: 'thread/list', category: 'process_exited', exitCode: null, signal: 'SIGTERM' },
  ]) {
    const provider = { async history() { throw Object.assign(new Error(fields.code), fields); } };
    const options = deps.nativeRouterOptions(null, provider, provider);
    await assert.rejects(options.readHistory('pane', { agent: 'codex' }), { ...fields, uncertain: false });
  }
});

test('an SSH catalog exit preserves read-only process details from initialization and model listing', async t => {
  const { deps } = fixture(t);
  Object.assign(deps, { randomUUID: () => 'id', findProject: () => ({ id: 'p', kind: 'ssh' }), t: text => text });
  for (const [stage, method] of [['initialize', 'initialize'], ['models', 'model/list']]) {
    const fields = { code: 'process_exited', stage, method, category: 'process_exited', exitCode: null, signal: 'SIGTERM' };
    const provider = { async models() { throw Object.assign(new Error('private response'), fields); } };
    await assert.rejects(deps.nativeRouterOptions(null, provider, provider).remoteModels('pane', 'codex'), { ...fields, uncertain: false });
  }
});

test('a failed check of a server’s Claude Code keeps the code that tells a missing program from a lost link', async t => {
  const { deps } = fixture(t);
  let failure, closed = 0;
  Object.assign(deps, { randomUUID: () => 'id', findProject: () => ({ id: 'p', kind: 'ssh', path: '/srv/app', ssh: { host: 'host' } }), t: text => text,
    prepareAskpass() {}, RemoteConnection: class {
      ready = Promise.resolve({ cwd: '/srv/app', nativeAgent: 'claude' });
      async request() { throw failure; }
      close() { closed++; }
    } });
  const { remoteCheck } = deps.nativeRouterOptions(null, null, null);
  for (const [code, message] of [['claude_cli_required', /远端未找到 Claude Code/], ['ssh_lost', /^link down$/]]) {
    failure = Object.assign(new Error('link down'), { code });
    await assert.rejects(remoteCheck('pane', 'claude'), { code, message });
  }
  assert.equal(closed, 2);
});

test('restore events reach the initialized host log with their stage and no conversation text', async t => {
  const { deps } = fixture(t), spec = { owner: 'gui', terminalId: 'pane', runtimeSessionId: 'runtime', agent: 'codex' };
  Object.assign(deps, createShellEvents(deps), { scheduleState() {}, applyActivity() {} });
  deps.store.findTerminal = () => ({ project: { id: 'p' } });
  deps.store.expectCompletion = () => {};
  deps.nativeSpecs.set('pane', spec);
  deps.sessions.set('pane', { ...spec, nativeStructured: true, nativeRuntimeSessionId: 'runtime', nativeMessages: new Map(),
    nativeUsage: { apply() {} }, completionWork: { begin() {} } });
  await deps.initializeNativeSessions();
  const emit = (type, payload) => deps.structuredEvent('pane', { type, runtimeSessionId: 'runtime', turnId: 'turn', payload: { ...payload, message: 'private details' } });
  emit('error', { code: 'history_unavailable' });
  emit('error', { stage: 'auto_continue_check', code: 'rpc_timeout' });
  for (const clientMessageId of ['rejected', 'unknown', 'accepted']) {
    deps.rememberNativeInput(spec, { clientMessageId, text: '继续' }, 'system');
    if (clientMessageId === 'accepted') emit('turn.started', { origin: 'automatic', clientMessageId });
    else emit('input.receipt', { clientMessageId, status: clientMessageId });
  }
  emit('turn.completed', { status: 'failed', terminalReason: 'httpConnectionFailed' });
  const log = fs.readFileSync(path.join(deps.app.getPath(), 'logs', 'native-session.log'), 'utf8');
  assert.deepEqual(log.trim().split('\n').map(line => { const { event, reason, code } = JSON.parse(line); return [event, reason, code]; }), [
    ['history_unavailable', 'history', 'history_unavailable'], ['auto_continue_failed', 'auto_continue_check', 'rpc_timeout'],
    ['auto_continue_failed', 'auto_continue_send', 'rejected'], ['auto_continue_failed', 'auto_continue_send', 'unknown'],
    ['auto_continue_failed', 'auto_continue_turn', 'httpConnectionFailed'],
  ]);
  assert.doesNotMatch(log, /private details|继续/);
});

for (const stage of ['listener', 'provider']) test(`close cancels both starts before the late ${stage} is available and disposes it`, async t => {
  const f = fixture(t), { deps } = f, ready = Promise.withResolvers(), entered = Promise.withResolvers(), disposed = Promise.withResolvers();
  if (stage === 'listener') {
    deps.listen = async () => { throw new Error('unavailable'); };
    await assert.rejects(deps.initializeNativeSessions());
    deps.listen = () => { entered.resolve(); return ready.promise; };
    deps.onClose = disposed.resolve;
  } else {
    f.failures.set('codex', 'load');
    await deps.initializeNativeSessions();
    deps.load = () => { entered.resolve(); return ready.promise.then(() => () => ({ create: assert.fail, close: () => disposed.resolve('provider') })); };
  }
  const starts = Array.from({ length: 2 }, () => assert.rejects(deps.nativeSessions.start('pane', { agent: 'codex', resume: true }), /暂不可用/));
  await entered.promise;
  await Promise.all([deps.nativeSessions.close(), ...starts]);
  ready.resolve({ address: 'late' });
  assert.deepEqual([await disposed.promise, f.observers.size, f.opened], [stage, 0, []]);
  if (stage === 'listener') assert.deepEqual([f.controls[1].closed, f.closed.length], [true, f.loads.length]);
});

test('a failed settings read leaves no control, provider or subscription behind, even across another refusal', async t => {
  const f = fixture(t), open = fs.openSync;
  const blocked = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === f.settings) throw Object.assign(new Error('private details'), { code: 'EACCES' });
    return open(file, ...args);
  });
  await assert.rejects(f.deps.initializeNativeSessions());
  assert.equal(f.controls[0].closed, true);
  f.register();
  await assert.rejects(f.call('start', 'pane', { agent: 'codex' }), /原生会话暂不可用，请重试/);
  assert.ok(f.controls.every(control => control.closed));
  assert.deepEqual([f.deps.controlAddress, f.deps.claudeRuntime, f.deps.controlTunnels, f.observers.size], [undefined, undefined, undefined, 0]);
  assert.equal(f.closed.length, f.loads.length);
  blocked.mock.restore();
  await f.call('start', 'pane', { agent: 'codex' });
  assert.deepEqual([f.opened, f.observers.size], [['pane'], 1]);
});
