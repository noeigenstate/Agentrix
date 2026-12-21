const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createTerminalLifecycle, createStartupRestores, restoreTerminals } = require('../electron/app/terminal-lifecycle.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createSshView } = require('../electron/features/ssh/view.cjs');

// Fakes the clock and resolves when the router arms a timer of the asked length: the backoff has begun, so the clock may move.
function clock(t, apis) {
  t.mock.timers.enable({ apis });
  const mocked = globalThis.setTimeout, waiting = [];
  globalThis.setTimeout = (run, ms, ...rest) => {
    const timer = mocked(run, ms, ...rest);
    for (const wait of waiting.splice(0)) wait.ms === ms ? wait.resolve() : waiting.push(wait);
    return timer;
  };
  return ms => new Promise(resolve => waiting.push({ ms, resolve }));
}

function fixture(t, failures, { agent = 'codex', providerSessionId = 'saved', canContinueInterrupted, onOpen, ...extra } = {}) {
  const attempts = [], sent = [], settled = [], states = [], closed = [];
  const router = createRouter({ settings: { get: () => ({}) }, claude: {},
    resolveSpec: terminalId => ({ terminalId, owner: 'gui', projectId: 'p', providerSessionId }), ...extra,
    settleStart: (_, reason) => settled.push(reason), emit: event => states.push(event.payload.state || event.type),
    [agent]: { create(spec, receive) {
      const stream = createEventStream(spec, receive);
      const state = state => stream.publish('session.state', { state, reason: null });
      return { snapshot: stream.snapshot, canContinueInterrupted, close() { closed.push(spec.providerSessionId); state('stopped'); },
        send(message) { sent.push(message.text); return { status: 'delivered' }; },
        start() { return this.resume(false); },
        async resume(resuming = true) {
          attempts.push(Date.now());
          state('starting');
          if (onOpen) await onOpen(stream, resuming && spec.providerSessionId, spec);
          const failure = failures.shift();
          if (failure) {
            const code = failure.code ?? failure;
            stream.publish('error', { code, message: code, retryable: true, willRetry: false, stage: 'startup' });
            state('failed');
            throw Object.assign(new Error(code), typeof failure === 'string' ? { code } : failure);
          }
          state('idle');
          return { providerSessionId: spec.providerSessionId };
        } };
    } } });
  t.after(() => router.close());
  const start = options => router.start('t', { agent, resume: true, ...options });
  return { router, start, attempts, sent, settled, states, closed };
}

function scheduledPane(t, failures, options = {}, ahead = 0) {
  const { providerSessionId: threadId = 'saved' } = options;
  const project = { id: 't', restore: { agent: 'codex', codex: true, terminal: true, threadId, interrupted: !!threadId } };
  const earlier = Array.from({ length: ahead }, () => ({ id: randomUUID(), restore: { terminal: true } }));
  const store = { projects: [...earlier, project], settings: { restoreSessions: true }, findTerminal: id => id === project.id && { project, record: project },
    setRestore: (_, patch) => Object.assign(project.restore, patch) };
  let automatic = false;
  // Main's own wiring: the restores are counted before the window loads, and the router asks for the pane's.
  const startupRestores = createStartupRestores(store);
  const f = fixture(t, failures, { pendingStartupRestore: id => startupRestores.pending(id), ...options, isStartupRestore: () => automatic, saveInterrupted: (id, interrupted) => store.setRestore(id, { interrupted }) });
  const deps = { store, adapterOf, nativeSessions: f.router, restorePlans: new Map(), startupErrors: new Map(), broadcast() {}, report: assert.fail };
  const { restoreTerminal } = createTerminalLifecycle(deps);
  restoreTerminals({ ...deps, startupRestores, isQuitting: () => options.quitting === true, startTerminal(id) {
    automatic = true;
    f.scheduled = restoreTerminal(id);
    automatic = false;
  } });
  return Object.assign(f, { errors: deps.startupErrors, saved: project.restore, startupRestores });
}

test('a new launch withdraws its pane error before history and ignores late settlements even after failure', () => {
  const project = { id: 't', restore: { threadId: 'saved' } }, startupErrors = new Map([['t', 'timeout']]), sessions = new Map();
  const old = { terminalId: 't', sessionId: 'old' }, current = { terminalId: 't', sessionId: 'current', runtimeSessionId: 'run' };
  const nativeSpecs = new Map([['t', current]]);
  const deps = { store: { projects: [project], settings: {}, findTerminal: () => ({ project }) }, startupErrors, nativeSpecs, sessions, nativeSpec: () => current,
    disposeTerminal(id) { sessions.delete(id); nativeSpecs.delete(id); }, broadcast() {}, dispatchedOnly() {}, getBranch() {},
    app: { getVersion: () => 'test' }, t: text => text, localShell: () => ({ kind: 'shell' }) };
  const { resolveSpec, settleStart } = createNativeHost(deps).nativeRouterOptions();
  const { publicState } = createPublicState(deps), view = () => publicState().projects[0];
  resolveSpec('t', 'codex', false, true);
  assert.equal(view().error, 'timeout');
  resolveSpec('t', 'codex', true);
  settleStart(old, 'late');
  assert.deepEqual([startupErrors.has('t'), nativeSpecs.get('t')?.sessionId], [false, current.sessionId]);
  sessions.set('t', { nativeStructured: true, nativeRuntimeSessionId: current.runtimeSessionId });
  startupErrors.set('t', 'stale');
  assert.deepEqual([view().error, view().terminals[0].error], [null, null]);
  settleStart(current, 'current');
  settleStart(old, null); settleStart(old, 'late');
  assert.deepEqual([view().error, sessions.size, project.restore.threadId], ['current', 0, 'saved']);
});

test('a written thread start or resume with an uncertain outcome is never repeated automatically', async t => {
  for (const method of ['thread/start', 'thread/resume']) for (const code of ['rpc_timeout', 'write_failed']) {
    const resume = method === 'thread/resume';
    const f = fixture(t, [{ code, method, uncertain: true, cause: 'ECONNRESET' }], { providerSessionId: resume ? 'saved' : null });
    await assert.rejects(f.start({ resume, restoring: true }), { code });
    assert.deepEqual([f.attempts.length, f.sent, f.states], [1, [], ['starting', 'error', 'failed']]);
  }
  const history = fixture(t, [{ code: 'process_exited', stage: 'history', method: 'thread/turns/list' }]);
  await assert.rejects(history.start({ restoring: true }), { code: 'process_exited' });
  assert.equal(history.attempts.length, 1);
});

test('a delayed startup timer respects a definitive window failure and leaves manual retry available', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const failure of ['unsupported_codex_version', 'codex_auth_required', 'unsupported_codex_capabilities',
    { code: 'thread_not_found', missingThread: true }, { code: 'rpc_timeout', method: 'thread/resume', uncertain: true }]) {
    const f = scheduledPane(t, [failure]);
    await assert.rejects(f.start({ join: true }), { code: failure.code ?? failure });
    t.mock.timers.tick(0);
    assert.deepEqual([await f.scheduled, f.attempts.length, f.saved.threadId, f.saved.interrupted], [undefined, 1, 'saved', true]);
    await f.start({ join: true });
    assert.equal(f.attempts.length, 2);
  }
});

test('the restore timer checks an already resumed window once, unless the owner has acted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['idle', 'send', 'stop']) {
    let checks = 0;
    const f = scheduledPane(t, [], { canContinueInterrupted() { checks++; return true; } });
    const { runtimeSessionId } = await f.start({ join: true });
    if (action === 'send') await f.router.send('t', runtimeSessionId, { clientMessageId: 'm', text: 'owner' }, 'owner');
    if (action === 'stop') await f.router.stop('t', runtimeSessionId);
    t.mock.timers.tick(0);
    await f.scheduled;
    assert.deepEqual([checks, f.sent, f.attempts.length], [action === 'idle' ? 1 : 0, { idle: ['继续'], send: ['owner'], stop: [] }[action], 1]);
  }
});

test('stopping a window resume consumes the crash marker even if the owner reopens before the timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = scheduledPane(t, [], { canContinueInterrupted: () => true });
  const open = () => f.start({ join: true });
  const first = assert.rejects(open(), /session_closed/);
  await f.router.stop('t', f.router.snapshot('t').runtimeSessionId);
  await first;
  const reopened = await open();
  t.mock.timers.tick(0);
  assert.deepEqual([await f.scheduled, f.saved.interrupted, f.sent], [reopened, false, []]);
});

test('a refused history lookup bars the timer but leaves the next manual resume available', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const error of [{ code: 'ENOENT' }, { code: -32000, category: 'auth' }, { code: 'unsupported_codex_version', category: 'unsupported' }]) {
    let reads = 0;
    const f = scheduledPane(t, [], { providerSessionId: null, readHistory() {
      if (!reads++) throw Object.assign(new Error('Unavailable'), error);
      return { codex: { id: 'saved' } };
    } });
    await assert.rejects(f.start({ join: true }), error);
    t.mock.timers.tick(0);
    assert.deepEqual([await f.scheduled, f.attempts.length, reads], [undefined, 0, 1]);
    await f.start({ join: true });
    assert.deepEqual([f.attempts.length, reads], [1, 2]);
  }
});

test('a late restore retries the lookup and opens only the thread it found, sharing both backoffs with startup', async t => {
  const armed = clock(t, ['setTimeout', 'Date']);
  for (const mode of ['found', 'lookup fails', 'startup fails']) {
    const first = armed(1000), second = armed(2000), looked = [], opened = [];
    const f = scheduledPane(t, mode === 'startup fails' ? ['rpc_timeout', 'process_exited'] : [], {
      providerSessionId: null, onOpen: (_, id) => opened.push(id),
      readHistory() {
        looked.push(Date.now());
        if (looked.length > 1 && mode !== 'lookup fails') return { codex: { id: 'original' } };
        throw Object.assign(new Error('Disconnected'), { stage: 'history', method: 'thread/list', code: 'process_exited' });
      },
    }, 4);
    const start = f.start({ join: true });
    await first;
    t.mock.timers.tick(1200);
    if (mode === 'found') {
      assert.deepEqual([await start, opened, f.settled], [await f.scheduled, ['original'], [null]]);
    } else {
      await second;
      t.mock.timers.tick(2000);
      await assert.rejects(start, { code: 'process_exited' });
      await f.scheduled;
      assert.deepEqual([looked.length, opened, f.errors.size], mode === 'lookup fails' ? [3, [], 1] : [2, ['original', 'original'], 1]);
    }
  }
});

test('closing both panes as proxy refresh resolves skips their history retries and leaves both start slots free', async t => {
  const armed = clock(t, ['setTimeout']), backoff = armed(1000);
  const proxy = Promise.withResolvers(), refreshing = Promise.withResolvers(), reads = [], opened = [];
  let refreshes = 0;
  const { router } = fixture(t, [], {
    providerSessionId: null, onOpen: (_, __, spec) => opened.push(spec.terminalId),
    readHistory(id) {
      reads.push(id);
      if (reads.length <= 2) throw Object.assign(new Error('Disconnected'), { code: 'process_exited' });
      return { codex: null };
    },
    refreshProxy() {
      if (++refreshes === 2) refreshing.resolve();
      return proxy.promise;
    },
  });
  const panes = ['a', 'b'], restoring = panes.map(id => router.start(id, { agent: 'codex', resume: true, restoring: true }));
  await backoff;
  t.mock.timers.tick(1000);
  await refreshing.promise;
  proxy.resolve();
  await proxy.promise;
  await Promise.all([...panes.map(id => router.forget(id)), ...restoring]);
  const next = Promise.allSettled(['c', 'd'].map(id => router.start(id, { agent: 'codex' })));
  assert.deepEqual([reads, opened], [['a', 'b'], ['c', 'd']]);
  assert.ok((await next).every(result => result.status === 'fulfilled'));
});

test('only an explicit empty history lets a resume start a new conversation', async t => {
  for (const result of [{}, { codex: { id: '' } }, { codex: null }]) {
    const f = fixture(t, [], { providerSessionId: null, readHistory: () => result });
    if (result.codex === null) await f.start({ restoring: true });
    else await assert.rejects(f.start({ restoring: true }), { code: 'invalid_history' });
    assert.equal(f.attempts.length, result.codex === null ? 1 : 0);
  }
});

test('an SSH login cancellation or refusal blocks both automatic starts until the owner retries', async t => {
  for (const error of [{ code: 'ssh_auth_cancelled' }, { code: -32000, category: 'auth' }, { code: -32601, category: 'unsupported' }]) {
    const f = fixture(t, [error], { resolveSpec: terminalId => ({ terminalId, kind: 'ssh', owner: 'gui', projectId: 'p', providerSessionId: 'saved' }) });
    await assert.rejects(f.start({ join: true }), error);
    const terminal = { ready: Promise.resolve(), request: assert.fail }, shell = { terminal };
    const view = createSshView({ sessions: new Map([['t', shell]]), nativeSessions: f.router, report: assert.fail });
    view.enterSshView('t', shell);
    assert.deepEqual([await f.start({ restoring: true }), f.attempts.length, f.sent], [undefined, 1, []]);
    await f.start({ join: true });
    assert.deepEqual([f.attempts.length, f.router.startupBlocked('t')], [2, false]);
  }
});

test('a window failure before the scheduled restore joins stays quiet through the first backoff', async t => {
  const armed = clock(t, ['setTimeout']), backoff = armed(1000);
  const f = scheduledPane(t, ['process_exited']);
  const window = f.start({ join: true });
  await backoff;
  t.mock.timers.tick(1000);
  assert.deepEqual([await window, f.states, f.settled], [await f.scheduled, ['starting', 'idle', 'path.changed'], [null]]);
});

test('a fifth pane joins a late scheduled restore without losing the owner message or starting a second retry budget', async t => {
  const armed = clock(t, ['setTimeout']);
  for (const exhaust of [false, true]) {
    const first = armed(1000), waiting = Promise.withResolvers(), timer = Promise.withResolvers();
    const f = scheduledPane(t, Array(exhaust ? 4 : 1).fill('process_exited'), {
      pendingStartupRestore(id) { waiting.resolve(id); return timer.promise; }, canContinueInterrupted: () => true,
    }, 4);
    const window = f.start({ join: true }), id = f.router.snapshot('t').runtimeSessionId;
    const calls = Promise.allSettled([window, f.router.send('t', id, { clientMessageId: 'm', text: 'once' }, 'owner')]);
    await first;
    t.mock.timers.tick(1000);
    assert.deepEqual([await waiting.promise, f.states, f.settled], ['t', ['starting'], []]);
    const second = exhaust && armed(2000);
    t.mock.timers.tick(200);
    timer.resolve();
    if (exhaust) { await second; t.mock.timers.tick(2000); }
    const [opened, sent] = await calls;
    const scheduled = await f.scheduled;
    if (exhaust) {
      assert.deepEqual([opened.status, sent.status, f.attempts.length, f.states, f.settled.length, f.errors.size, f.sent],
        ['rejected', 'rejected', 3, ['starting', 'error', 'failed'], 1, 1, []]);
    } else {
      assert.deepEqual([opened.value, scheduled, sent.value.status, f.attempts.length, f.sent, f.settled], [{ runtimeSessionId: id }, opened.value, 'delivered', 2, ['once'], [null]]);
    }
  }
});

test('main\'s count of startup restores holds a fifth pane\'s failed window start until its own restore comes', async t => {
  const armed = clock(t, ['setTimeout']), first = armed(1000), asked = Promise.withResolvers();
  const f = scheduledPane(t, ['process_exited'], { pendingStartupRestore(id) { asked.resolve(); return f.startupRestores.pending(id); } }, 4);
  const window = f.start({ join: true });
  await first;
  t.mock.timers.tick(1000);
  await asked.promise;
  assert.deepEqual([f.states, f.settled, f.attempts.length, f.scheduled], [['starting'], [], 1, undefined]);
  t.mock.timers.tick(200);
  assert.deepEqual([await window, f.attempts.length, f.settled, f.errors.size, f.startupRestores.pending('t')], [await f.scheduled, 2, [null], 0, undefined]);
});

test('a startup restore that will not come stops holding the window start', async t => {
  const armed = clock(t, ['setTimeout']), first = armed(1000);
  const f = scheduledPane(t, ['process_exited'], { quitting: true }, 4);
  const failed = assert.rejects(f.start({ join: true }), { code: 'process_exited' });
  await first;
  t.mock.timers.tick(1200);
  await failed;
  assert.deepEqual([f.attempts.length, f.scheduled, f.startupRestores.pending('t')], [1, undefined, undefined]);
  const store = { projects: [{ id: 'a', restore: { terminal: true } }, { id: 'b', restore: { terminal: true } }], settings: { restoreSessions: true }, findTerminal: () => null };
  const restores = createStartupRestores(store);
  store.projects.pop();
  restoreTerminals({ store, startupRestores: restores, restorePlans: new Map(), startupErrors: new Map(), broadcast() {}, isQuitting: () => false, startTerminal: assert.fail });
  assert.deepEqual([restores.pending('b'), typeof restores.pending('a')?.then], [undefined, 'function']);
  t.mock.timers.tick(0);
  assert.equal(restores.pending('a'), undefined);
});

test('the wait for a scheduled restore ends on cancellation or when the timer is withdrawn', async t => {
  const armed = clock(t, ['setTimeout']);
  for (const action of ['stop', 'withdraw']) {
    const first = armed(1000), waiting = Promise.withResolvers(), timer = Promise.withResolvers();
    const f = fixture(t, ['process_exited'], { isStartupRestore: () => false, pendingStartupRestore() { waiting.resolve(); return timer.promise; } });
    const failed = assert.rejects(f.start({ join: true }), action === 'stop' ? /session_closed/ : { code: 'process_exited' });
    await first;
    t.mock.timers.tick(1000);
    await waiting.promise;
    if (action === 'stop') await f.router.stop('t', f.router.snapshot('t').runtimeSessionId);
    else timer.resolve();
    await failed;
    assert.deepEqual([f.attempts.length, f.settled.length], [1, action === 'stop' ? 0 : 1]);
  }
});

test('a thread announced before its start reply is saved immediately and survives closing the router', async t => {
  const announced = Promise.withResolvers(), reply = Promise.withResolvers(), saved = [];
  const f = fixture(t, [], { providerSessionId: null, saveSession: (_, value) => saved.push(value.providerSessionId),
    onOpen(stream) {
      stream.provider('confirmed');
      stream.publish('context.compacting', { active: false });
      announced.resolve();
      return reply.promise;
    } });
  const opening = f.start({ resume: false, restoring: true });
  await announced.promise;
  assert.deepEqual([f.router.providerSessionId('t'), saved], ['confirmed', ['confirmed']]);
  const closed = assert.rejects(opening, /session_closed/);
  await f.router.close();
  await closed;
  reply.resolve();
  assert.deepEqual([saved, f.states], [['confirmed'], ['starting']]);
});

test('a released read-only thread is forgotten immediately and buffered events cannot save it again', async t => {
  for (const restoring of [false, true]) {
    const saved = [], active = [];
    const f = fixture(t, [], { providerSessionId: null, saveSession: (_, value) => saved.push(value.providerSessionId),
      onOpen(stream) {
        for (const id of ['read-only', null, 'writable']) {
          stream.provider(id);
          stream.publish('context.compacting', { active: false });
          active.push(f.router.providerSessionId('t'));
        }
      } });
    await f.start({ resume: false, restoring });
    assert.deepEqual(active, ['read-only', null, 'writable']);
    assert.deepEqual(saved, active);
  }
});

test('an empty SSH Codex pane starts fresh on each stable disconnect and resumes the same thread after a message', async t => {
  let now = 0, active, persisted;
  const opens = [];
  const f = fixture(t, [], {
    now: () => now, reconnectOptions: { delays: [0] },
    resolveSpec: terminalId => ({ terminalId, kind: 'ssh', owner: 'gui', projectId: 'p' }),
    onOpen(stream, id) {
      active = stream;
      opens.push(id);
      if (id && id !== persisted) throw Object.assign(new Error('missing'), { code: -32600, stage: 'thread_resume', missingThread: true });
      stream.provider(id || `thread-${opens.length}`);
    },
  });
  async function disconnect() {
    active.publish('session.state', { state: 'disconnected', reason: 'disconnected' });
    await f.router.settled();
  }
  await f.start({ resume: false });
  await disconnect();
  now += 60_001;
  await disconnect();
  assert.deepEqual([opens, f.router.snapshot('t').state], [[false, false, false], 'idle']);
  await f.router.send('t', f.router.snapshot('t').runtimeSessionId, { clientMessageId: 'm', text: 'hello' }, 'owner');
  persisted = f.router.providerSessionId('t');
  active.turn('turn');
  active.publish('turn.started', { origin: 'user', clientMessageId: 'm' });
  active.publish('turn.completed', { status: 'completed' });
  await disconnect();
  now += 60_001;
  await disconnect();
  assert.deepEqual([opens.slice(3), f.router.snapshot('t').state, f.sent], [['thread-3', 'thread-3'], 'idle', ['hello']]);
});

test('an uncertain SSH thread start or resume stops the reconnect attempts', async t => {
  for (const method of ['thread/start', 'thread/resume']) {
    let active;
    const resume = method === 'thread/resume';
    const f = fixture(t, [null, { code: 'rpc_timeout', method, uncertain: true }], {
      reconnectOptions: { delays: [0, 0, 0] },
      resolveSpec: terminalId => ({ terminalId, kind: 'ssh', owner: 'gui', projectId: 'p', providerSessionId: resume ? 'saved' : null }),
      onOpen(stream, id) { active = stream; stream.provider(id || 'new'); },
    });
    await f.start({ resume });
    active.publish('session.state', { state: 'disconnected', reason: 'disconnected' });
    await f.router.settled();
    assert.deepEqual([f.attempts.length, f.router.snapshot('t').state], [2, 'disconnected']);
  }
});

test('a fresh SSH reconnect saves its thread for manual resume even if the one automatic resume fails', async t => {
  for (const failed of [null, 'process_exited', { code: -32600, stage: 'thread_resume', missingThread: true }]) {
    const opens = [], saved = [];
    let original;
    const f = fixture(t, [null, 'disconnected', failed], {
      reconnectOptions: { delays: [0, 0, 0, 0] },
      resolveSpec: terminalId => ({ terminalId, kind: 'ssh', owner: 'gui', projectId: 'p', providerSessionId: saved.at(-1) ?? null }),
      saveSession: (_, value) => saved.push(value.providerSessionId), invalidateSession: assert.fail,
      onOpen(stream, id) {
        opens.push(id);
        stream.provider(id || (original ? 'replacement' : 'original'));
        original ||= stream;
      },
    });
    await f.start({ resume: false });
    original.publish('session.state', { state: 'disconnected', reason: 'disconnected' });
    await f.router.settled();
    assert.deepEqual([opens, f.router.snapshot('t').state, saved], [[false, false, 'replacement'], failed ? 'disconnected' : 'idle', ['original', 'replacement']]);
    if (failed) {
      await f.start({ join: true });
      assert.equal(opens[3], 'replacement');
    }
  }
});

test('an id confirmed just before exit is saved and the next attempt resumes that thread', async t => {
  const armed = clock(t, ['setTimeout']), backoff = armed(1000), opens = [], saved = [];
  const f = fixture(t, ['disconnected'], { providerSessionId: null, saveSession: (_, value) => saved.push(value.providerSessionId),
    onOpen(stream, id) { opens.push(id); if (!id) stream.provider('confirmed'); } });
  const opening = f.start({ resume: false, restoring: true });
  await backoff;
  t.mock.timers.tick(1000);
  await opening;
  assert.deepEqual([opens, saved], [[false, 'confirmed'], ['confirmed']]);
});

test('a definitive startup category prevails over a transient code and keeps the actual method', async t => {
  for (const category of ['auth', 'unsupported']) {
    const failure = { code: 'process_exited', category, stage: 'initialize', method: 'initialize', exitCode: 2, uncertain: false };
    const f = fixture(t, [failure]);
    await assert.rejects(f.start({ restoring: true }), failure);
    assert.equal(f.attempts.length, 1);
  }
});

test('cancelling a Claude resume releases the timer, window and send before transcript reading finishes', async t => {
  for (const action of ['stop', 'interrupt', 'forget', 'close']) {
    const entered = Promise.withResolvers(), history = Promise.withResolvers(), events = [];
    const sdk = { getSessionMessages() { entered.resolve(); return history.promise; } };
    const claude = { facts: () => [], create: (spec, emit) => createClaudeSession(spec, emit, {
      loadSdk: async () => sdk, resolveExecutable: async () => 'fixture', executableVersion: () => ({ release: false }),
      usage: {}, credentials: { read: () => null },
    }) };
    const providerSessionId = randomUUID(), cwd = require('node:os').tmpdir();
    let automatic = true;
    const router = createRouter({ settings: { get: () => ({}) }, claude, isStartupRestore: () => automatic,
      resolveSpec: terminalId => ({ terminalId, owner: 'gui', projectId: 'p', cwd, providerSessionId, env: { CLAUDE_CONFIG_DIR: cwd } }),
      emit: event => events.push(event.payload.state || event.type) });
    t.after(() => router.close());
    const open = () => router.start('t', { agent: 'claude', resume: true, join: !automatic });
    const timer = open();
    automatic = false;
    await entered.promise;
    const id = router.snapshot('t').runtimeSessionId;
    const callers = Promise.allSettled([timer, open(), router.send('t', id, { clientMessageId: 'm', text: 'hello' }, 'owner')]);
    await router[action]('t', id);
    const [started, joined, sent] = await callers;
    assert.deepEqual([started, joined.status, sent.status], [{ status: 'fulfilled', value: undefined }, 'rejected', 'rejected']);
    history.resolve([]);
    assert.deepEqual(events, ['stop', 'interrupt'].includes(action) ? ['starting', 'stopped'] : ['starting']);
  }
});

test('cancelling a window-first restore releases both callers and the send while proxy refresh is still pending', async t => {
  const armed = clock(t, ['setTimeout']);
  for (const action of ['stop', 'interrupt', 'forget', 'close']) {
    const backoff = armed(1000), entered = Promise.withResolvers(), proxy = Promise.withResolvers();
    const f = scheduledPane(t, ['rpc_timeout'], { refreshProxy() { entered.resolve(); return proxy.promise; } });
    const window = f.start({ join: true }), id = f.router.snapshot('t').runtimeSessionId;
    t.mock.timers.tick(0);
    const pending = Promise.allSettled([window, f.scheduled, f.router.send('t', id, { clientMessageId: 'm', text: 'once' }, 'owner')]);
    await backoff;
    t.mock.timers.tick(1000);
    await entered.promise;
    await f.router[action]('t', id);
    const [opened, timer, sent] = await pending;
    assert.deepEqual([opened.status, timer, sent.status], ['rejected', { status: 'fulfilled', value: undefined }, 'rejected']);
    proxy.resolve();
    assert.deepEqual([f.attempts.length, f.sent, f.errors.size], [1, [], 0]);
  }
});

test('startup retries keep one pane and one pending owner send through both delays', async t => {
  const armed = clock(t, ['setTimeout', 'Date']), first = armed(1000);
  const refreshed = [];
  let restoring = true;
  const f = fixture(t, ['rpc_timeout', 'process_exited'], { isStartupRestore: () => restoring, refreshProxy: () => refreshed.push(Date.now()) });
  const opening = f.start();
  restoring = false;
  const joined = f.start({ join: true }), clicked = f.start({ resume: false });
  const id = f.router.snapshot('t').runtimeSessionId;
  const send = f.router.send('t', id, { clientMessageId: 'm', text: 'once' }, 'owner');
  const all = Promise.all([opening, joined, clicked, send]);
  all.catch(() => {});
  await first;
  assert.deepEqual([f.states, f.settled, f.sent], [['starting'], [], []]);
  const second = armed(2000);
  t.mock.timers.tick(1000); await second;
  assert.deepEqual([f.closed, f.router.snapshot('t').state, f.sent], [['saved', 'saved'], 'starting', []]);
  t.mock.timers.tick(2000);
  const results = await all;
  assert.deepEqual([f.attempts, refreshed, f.settled, f.sent], [[0, 1000, 3000], [1000, 3000], [null], ['once']]);
  assert.deepEqual(results.slice(0, 3).map(r => r.runtimeSessionId), [id, id, id]);
});

test('exhaustion exposes only the final startup error, and a manual retry refreshes the proxy once', async t => {
  const armed = clock(t, ['setTimeout', 'Date']), first = armed(1000), second = armed(2000);
  let refreshes = 0;
  const f = fixture(t, ['probe_timeout', 'ECONNRESET', 'rpc_timeout'], { refreshProxy: () => refreshes++ });
  const failed = assert.rejects(f.start({ restoring: true }), { code: 'rpc_timeout' });
  failed.catch(() => {});
  await first; t.mock.timers.tick(1000); await second; t.mock.timers.tick(2000);
  await failed;
  assert.deepEqual([f.router.snapshot('t'), f.settled, f.sent], [null, ['Codex app-server 连接失败，请重试。'], []]);
  await f.start({ join: true });
  assert.deepEqual([refreshes, f.attempts.length], [3, 4]);
});

test('an owner stop or closing the pane during backoff cancels the pending restore', async t => {
  const armed = clock(t, ['setTimeout']);
  for (const action of ['stop', 'interrupt', 'forget', 'close']) {
    const f = fixture(t, ['rpc_timeout']), backoff = armed(1000);
    const opening = f.start({ restoring: true }), id = f.router.snapshot('t').runtimeSessionId;
    const pending = Promise.allSettled([opening, f.start({ join: true }), f.router.send('t', id, { clientMessageId: 'm', text: 'once' }, 'owner')]);
    await backoff;
    await f.router[action]('t', id);
    t.mock.timers.tick(3000);
    const [launch, joined, sent] = await pending;
    assert.deepEqual([launch, joined.status, sent.status], [action === 'close' ? { status: 'rejected', reason: new Error('session_closed') }
      : { status: 'fulfilled', value: undefined }, 'rejected', 'rejected']);
    assert.deepEqual([f.attempts.length, f.settled, f.sent], [1, [], []]);
  }
});

test('a resume with the saved conversation id joins the retry and a different id is refused', async t => {
  const armed = clock(t, ['setTimeout']), backoff = armed(1000);
  const agent = 'agy', sessionId = randomUUID(), handlers = new Map();
  const f = fixture(t, ['rpc_timeout'], { agent, providerSessionId: sessionId });
  registerIpc({ router: f.router, handle: (name, fn) => handlers.set(name, fn) });
  const resume = sessionId => handlers.get('native:resume')('t', { agent, sessionId });
  const opening = f.start({ restoring: true });
  await backoff;
  assert.throws(() => resume('invalid'));
  await assert.rejects(resume(randomUUID()), /正在启动/);
  const same = resume(sessionId);
  t.mock.timers.tick(1000);
  assert.deepEqual(await same, await opening);
  assert.deepEqual(await resume(sessionId), await opening);
  await assert.rejects(resume(randomUUID()), /请先停止/);
});

test('only an explicit change of history switches the host and runtime scope before SSH resume', async t => {
  const saved = randomUUID(), other = randomUUID();
  for (const sessionId of [undefined, saved, other]) {
    const host = { terminalId: 't', kind: 'ssh', owner: 'gui', projectId: 'p', providerSessionId: saved, leadScope: 'original' };
    const calls = [], handlers = {};
    const f = fixture(t, [], { agent: 'agy', resolveSpec: () => host,
      conversationChanged(id, { thread }) { calls.push([id, thread]); host.providerSessionId = thread; host.leadScope = 'other'; },
      onOpen(_, id, spec) { calls.push([host.providerSessionId, id, spec.leadScope]); } });
    registerIpc({ router: f.router, handle: (name, fn) => { handlers[name] = fn; } });
    const resume = sessionId => handlers['native:resume']('t', { agent: 'agy', sessionId });
    await resume(sessionId);
    await assert.rejects(resume(randomUUID()), /请先停止/);
    assert.deepEqual(calls, sessionId === other ? [['t', other], [other, other, 'other']] : [[saved, saved, 'original']]);
  }
});

test('identical explicit window resumes coalesce before spec resolution and the timer takes over a transient failure', async t => {
  const armed = clock(t, ['setTimeout', 'Date']), backoff = armed(1000), proxy = Promise.withResolvers();
  const agent = 'agy', sessionId = randomUUID(), handlers = {};
  const f = fixture(t, ['agy_auth_required', 'rpc_timeout'], { agent, providerSessionId: sessionId, refreshProxy: () => proxy.promise });
  registerIpc({ router: f.router, handle: (name, fn) => { handlers[name] = fn; } });
  const resume = id => handlers['native:resume']('t', { agent, sessionId: id });
  await assert.rejects(resume(sessionId), { code: 'agy_auth_required' });
  const first = resume(sessionId), same = resume(sessionId), timer = f.start({ restoring: true });
  await assert.rejects(resume(randomUUID()), /正在启动/);
  proxy.resolve();
  await backoff;
  t.mock.timers.tick(1000);
  assert.deepEqual(await Promise.all([same, timer]), [await first, await first]);
  assert.deepEqual([f.attempts, f.states.filter(state => state === 'failed').length], [[0, 0, 1000], 1]);
});

test('an implicit manual retry binds the saved id before it waits for the proxy', async t => {
  const sessionId = randomUUID(), proxy = Promise.withResolvers();
  const f = fixture(t, ['agy_auth_required'], { agent: 'agy', providerSessionId: sessionId, refreshProxy: () => proxy.promise });
  await assert.rejects(f.start({ restoring: true }), { code: 'agy_auth_required' });
  const opening = f.start({ join: true }), same = f.start({ sessionId });
  await assert.rejects(f.start({ sessionId: randomUUID() }), /正在启动/);
  proxy.resolve();
  assert.deepEqual(await same, await opening);
});

test('a scheduled restore joining the window retries a timed out probe quietly and logs only its identity', async t => {
  const armed = clock(t, ['setTimeout', 'Date']), backoff = armed(1000), log = [];
  const failure = { code: 'rpc_timeout', stage: 'capability_probe', method: 'turn/steer', category: 'rpc_timeout', stderr: 'private configuration', exitCode: 7, signal: 'SIGTERM' };
  const f = fixture(t, [failure], { diagnosticLog: { record: entry => log.push(entry) } });
  const first = f.start({ join: true }), scheduled = f.start({ restoring: true });
  await backoff;
  t.mock.timers.tick(1000);
  assert.deepEqual(await first, await scheduled);
  assert.deepEqual([f.attempts, f.states, log.map(e => [e.code, e.stderr])],
    [[0, 1000], ['starting', 'idle', 'path.changed'], [['rpc_timeout', 'capability_probe: turn/steer rpc_timeout']]]);
  assert.deepEqual([log[0].exitCode, log[0].signal], [7, 'SIGTERM']);
});

test('startup retries a broken pipe, a connection reset or a process exit, but no other write failure', async t => {
  const armed = clock(t, ['setTimeout', 'Date']);
  for (const [code, cause] of [['write_failed', 'EPIPE'], ['write_failed', 'ECONNRESET'], ['process_exited', 'exit']]) {
    const backoff = armed(1000), f = fixture(t, [{ code, cause }]);
    const opening = f.start({ restoring: true });
    await backoff;
    t.mock.timers.tick(1000);
    await opening;
    assert.equal(f.attempts.length, 2);
  }
  const refused = fixture(t, [{ code: 'write_failed', cause: 'EACCES' }]);
  await assert.rejects(refused.start({ restoring: true }), { code: 'write_failed' });
});

test('a manual probe failure announced by the runtime reaches the pane once', async t => {
  const f = fixture(t, ['capability_probe_failed']);
  await assert.rejects(f.start(), { code: 'capability_probe_failed' });
  assert.equal(f.states.filter(state => state === 'failed').length, 1);
});

test('definitive errors and manual opens never retry', async t => {
  for (const code of ['codex_cli_required', 'unsupported_codex_version', 'codex_auth_required', 'thread_not_found', 'session_closed', 'rpc_timeout']) {
    const f = fixture(t, [code]);
    await assert.rejects(f.start({ restoring: code !== 'rpc_timeout' }), { code });
    assert.deepEqual([f.attempts.length, f.router.has('t')], [1, false]);
  }
});

test('the scheduled restore cannot start over an earlier window request or a stopped pane', async t => {
  const f = fixture(t, []);
  const first = f.start({ join: true }), scheduled = f.start({ restoring: true });
  const { runtimeSessionId } = await first;
  assert.deepEqual(await scheduled, { runtimeSessionId });
  await f.start({ restoring: true });
  await f.router.stop('t', runtimeSessionId);
  await f.start({ restoring: true });
  assert.equal(f.attempts.length, 1);
});

test("the window's terminal start goes to the owner's entry, which keeps the start's availability check", () => {
  const { registerAppTerminal } = require('../electron/app/application-ipc.cjs');
  const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
  const handlers = new Map(), asked = [], checks = [];
  const startTerminal = Object.assign(id => asked.push(['restore', id]), { assertAvailable: () => checks.push('available') });
  const host = { registerTerminalIpc, sessions: new Map(), nativeSpecs: new Map(), startTerminal, broadcast() {},
    ownerStartsTerminal: id => asked.push(['owner', id]) };
  registerAppTerminal(host, { handle: (name, handler) => handlers.set(name, handler), listen() {} });
  handlers.get('terminal:start')('pane');
  assert.deepEqual(asked, [['owner', 'pane']]);

  const plain = new Map();
  registerAppTerminal({ ...host, ownerStartsTerminal: undefined }, { handle: (name, handler) => plain.set(name, handler), listen() {} });
  plain.get('terminal:start')('pane');
  assert.deepEqual(asked, [['owner', 'pane'], ['restore', 'pane']]);
});
