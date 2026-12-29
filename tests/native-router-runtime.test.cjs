const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createSettings } = require('../electron/features/native-session/settings.cjs');
const { readJson, recoveryWarnings } = require('../electron/features/native-session/storage.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { createEvents: createCodexEvents } = require('../electron/features/codex-app-server/events.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
const { terminalPreparation, completeSwitch } = require('./fixtures/native-switch.cjs');

test('native storage retries temporary reads, propagates persistent errors and only isolates invalid content', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-json-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'settings.json'), fallback = { version: 0 }, valid = value => value?.version === 1;
  assert.deepEqual(readJson(file, fallback), fallback);
  fs.writeFileSync(file, '\uFEFF{"version":1}');
  const open = fs.openSync; let attempts = 0, failures = ['EBUSY', 'EPERM', 'EMFILE'];
  t.mock.method(fs, 'openSync', (filename, ...args) => {
    if (filename === file) {
      ++attempts;
      const code = failures.shift();
      if (code) throw Object.assign(new Error(code), { code });
    }
    return open(filename, ...args);
  });
  assert.deepEqual(readJson(file, fallback, { validate: valid }), { version: 1 });
  assert.equal(attempts, 4);
  for (const code of ['EBUSY', 'EPERM', 'EMFILE', 'EACCES']) {
    attempts = 0; failures = Array(4).fill(code);
    assert.throws(() => readJson(file, fallback), { code });
    assert.equal(attempts, code === 'EACCES' ? 1 : 4);
    assert.deepEqual(fs.readdirSync(root), ['settings.json']);
    assert.deepEqual(recoveryWarnings(root), []);
  }
  failures = [];
  assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFF{"version":1}');
  for (const content of ['{', '{"version":2}']) {
    fs.writeFileSync(file, content);
    assert.deepEqual(readJson(file, fallback, { validate: valid }), fallback);
    assert.equal(fs.existsSync(file), false);
  }
  assert.deepEqual(fs.readdirSync(root).map(name => fs.readFileSync(path.join(root, name), 'utf8')).sort(), ['{', '{"version":2}']);
  assert.ok(recoveryWarnings(root, true).length);
});

test('an explicit shell resume with no matching history refuses instead of starting a different thread', async t => {
  const f = fixture(); t.after(() => f.router.close());
  await assert.rejects(f.router.start('t', { agent: 'codex', resume: true, launch: { resume: true, latest: true } }), /没有找到可恢复的 Codex 会话/);
  assert.equal(f.created.length, 0); assert.equal(f.terminals.length, 0);
});
function fixture(config = {}, resolveSpec = (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent })) {
  const events = [], terminals = [], created = [], settings = { get: () => ({ claudePath: 'api-then-terminal', codexView: 'native', monthlyBudgetUsd: null, ...config }) };
  const claude = { facts: () => [], usage: { summary: () => ({ month: '2026-11', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { clear: () => ({ saved: false }) }, create(spec, emit) {
      let state = 'stopped';
      const stream = createEventStream(spec, emit, () => 100);
      const runtime = { async start() {
        if (claude.fail) throw Object.assign(new Error(), { code: claude.fail });
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: spec.providerSessionId ?? spec.runtimeSessionId };
      },
        resume() { return this.start(); }, send(input) { return input; }, interrupt() { return 'interrupted'; }, answer(id, answer) { return { id, answer }; },
        snapshot() { return { ...stream.snapshot(), state }; }, async close() { state = 'stopped'; } };
      created.push({ spec, runtime, stream }); return runtime;
    } };
  const router = createRouter({ claude, codex: claude, settings, resolveSpec,
    prepareTerminal: terminalPreparation(spec => terminals.push([spec])), terminal: async (...args) => terminals.push(args), emit: event => events.push(event) });
  return { router, claude, terminals, created, settings, events };
}
for (const action of ['stop', 'forget', 'replace']) test(`a failing runtime close releases the thread during ${action}`, async t => {
  const { router, created } = fixture({}, id => ({ projectId: 'p', terminalId: id, cwd: '/fake', providerSessionId: 'existing' }));
  t.after(() => router.close());
  const first = await router.start('t', { agent: 'codex', resume: true });
  const runtime = created[0].runtime, close = runtime.close;
  if (action === 'replace') await close();
  runtime.close = async () => { await close(); runtime.close = close; throw new Error('process_stop_timeout'); };
  const retiring = action === 'replace' ? router.start('t', { agent: 'codex', resume: true }) : router[action]('t', first.runtimeSessionId);
  await assert.rejects(retiring, { message: 'process_stop_timeout' });
  const next = await router.start('other', { agent: 'codex', resume: true });
  assert.equal(router.snapshot('other').runtimeSessionId, next.runtimeSessionId);
});

test('a runtime construction error leaves the restored thread free for another terminal', async t => {
  const { router, claude } = fixture({}, id => ({ projectId: 'p', terminalId: id, cwd: '/fake', providerSessionId: 'existing' }));
  t.after(() => router.close());
  const create = claude.create;
  claude.create = () => { throw new Error('synthetic_storage_failure'); };
  await assert.rejects(router.start('t', { agent: 'codex', resume: true }), { message: 'synthetic_storage_failure' });
  claude.create = create;
  assert.ok((await router.start('other', { agent: 'codex', resume: true })).runtimeSessionId);
});

for (const failure of ['refused', 'unsupported', 'timeout']) test('the router resumes the same conversation after a routing change is ' + failure, async t => {
  const { router, created } = fixture({}, id => ({ projectId: 'p', terminalId: id, providerSessionId: 'original' }));
  t.after(() => router.close());
  await router.start('t', { agent: 'codex', resume: true });
  const { runtime } = created[0], routing = { model: 'synthetic', effort: 'medium', fast: true };
  const started = Promise.withResolvers(), close = runtime.close;
  runtime.close = async () => { assert.equal(created.length, 1); await close(); };
  if (failure === 'timeout') {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    runtime.applyRouting = () => { started.resolve(); return new Promise(() => {}); };
  } else if (failure === 'refused') runtime.applyRouting = async () => { throw new Error('rpc_failed'); };
  const change = router.applyRouting('t', routing);
  if (failure === 'timeout') { await started.promise; t.mock.timers.tick(5000); }
  assert.deepEqual(await change, routing);
  assert.partialDeepStrictEqual(created[1].spec, { providerSessionId: 'original', ...routing });
  assert.equal(await router.applyRouting('t', routing), null);
  assert.equal(created.length, 2);
});

test('only the latest saved effort and speed become visible or allow another input', async t => {
  const { router, created } = fixture();
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'codex' });
  const { runtime, spec } = created[0], first = Promise.withResolvers(), started = Promise.withResolvers();
  const last = Promise.withResolvers(), applying = Promise.withResolvers();
  runtime.applyRouting = options => {
    if (options.effort === 'medium') { started.resolve(); return first.promise; }
    applying.resolve();
    return last.promise;
  };
  const earlier = router.applyRouting('t', { effort: 'medium' });
  await started.promise;
  const prior = router.switchState('t').changeId;
  const latest = router.applyRouting('t', { effort: 'high', fast: 'ultrafast' });
  first.resolve();
  await applying.promise;
  assert.equal(spec.effort, undefined);
  assert.ok(router.switchState('t').changeId > prior);
  assert.partialDeepStrictEqual(router.switchState('t'), { phase: 'switching', toEffort: 'high', toFast: 'ultrafast' });
  const input = { clientMessageId: 'hold', text: 'next' }, send = t.mock.method(runtime, 'send');
  const held = router.send('t', runtimeSessionId, input, 'owner');
  await Promise.resolve();
  assert.equal(send.mock.callCount(), 0, 'another input waits for the latest values');
  last.resolve();
  await Promise.all([earlier, latest]);
  assert.deepEqual([await held, send.mock.callCount()], [input, 1]);
  assert.deepEqual([spec.effort, spec.fast, router.switchState('t').outcome], ['high', 'ultrafast', 'switched']);
});

function holdNextOpen(claude, method = 'start') {
  const create = claude.create, started = Promise.withResolvers();
  claude.create = (...args) => {
    const runtime = create(...args);
    claude.create = create;
    runtime[method] = () => { started.resolve(runtime); return new Promise(() => {}); };
    return runtime;
  };
  return started.promise;
}

test('a third model waits for the cancelled resume to exit while another pane can still reconnect', async t => {
  const { router, claude, created } = fixture({}, id => ({ projectId: 'p', terminalId: id, providerSessionId: id }));
  const closing = Promise.withResolvers(), exit = Promise.withResolvers();
  t.after(() => { exit.resolve(); return router.close(); });
  const { runtimeSessionId } = await router.start('t', { agent: 'codex', resume: true });
  const started = holdNextOpen(claude, 'resume');
  const second = router.applyRouting('t', { model: 'B' });
  (await started).close = () => { closing.resolve(); return exit.promise; };
  const third = router.applyRouting('t', { model: 'C' });
  await closing.promise;
  await router.start('other', { agent: 'codex', resume: true });
  await router.applyRouting('other', { model: 'independent' });
  const models = () => created.filter(row => row.spec.providerSessionId === 't').map(row => row.spec.model);
  const input = { clientMessageId: 'hold', text: 'wait' }, taken = [];
  for (const { spec, runtime } of created) t.mock.method(runtime, 'send', () => { taken.push(spec.model); });
  const held = router.send('t', runtimeSessionId, input, 'owner');
  await Promise.resolve();
  assert.deepEqual(models(), [undefined, 'B']);
  exit.resolve();
  await Promise.all([second, third]);
  assert.deepEqual([await held, taken], [input, []], 'the message waits and goes to the third model alone');
  assert.deepEqual([models(), router.switchState('t').outcome], [[undefined, 'B', 'C'], 'switched']);
});

test('returning to the original seat during startup finishes that launch and allows the first input', async t => {
  const { router, claude, created } = fixture({}, terminalId => ({ projectId: 'p', terminalId, model: 'A' }));
  t.after(() => router.close());
  const started = holdNextOpen(claude);
  const opening = router.start('t', { agent: 'codex' });
  await started;
  const away = router.reconcileLead('p', new Set(['t']));
  await router.applyRouting('t', { model: 'A' });
  const { runtimeSessionId } = await opening;
  await away;
  const input = { clientMessageId: 'first', text: 'ready' };
  assert.deepEqual([router.snapshot('t').state, created.at(-1).spec.model], ['idle', 'A']);
  assert.deepEqual(await router.send('t', runtimeSessionId, input, 'owner'), input);
});

for (const fresh of [false, true]) test('a save cancels an unfinished ' + (fresh ? '/new' : 'start') + ' and takes the latest seat', async t => {
  const { router, claude, created } = fixture();
  t.after(() => router.close());
  const initial = fresh && await router.start('t', { agent: 'codex' });
  const started = holdNextOpen(claude);
  const opening = fresh ? router.newConversation('t', initial.runtimeSessionId) : router.start('t', { agent: 'codex' });
  const close = t.mock.method(await started, 'close');
  await router.applyRouting('t', { model: 'later', fast: true });
  const { runtimeSessionId } = await opening;
  assert.equal(close.mock.callCount(), 1);
  assert.partialDeepStrictEqual(created.at(-1).spec, { runtimeSessionId, model: 'later', fast: true });
});

for (const timing of ['before', 'after']) test(`an unknown receipt ${timing} the send reply settles delivery but cannot undo consumption`, async t => {
  const { router, created, events } = fixture();
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  const { runtime, stream } = created[0], input = { clientMessageId: 'message', text: 'continue' };
  const receipt = status => stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status });
  const send = () => router.send('t', runtimeSessionId, input, 'owner');
  runtime.send = () => { receipt('delivered'); return { status: 'delivered' }; };
  const sending = send();
  if (timing === 'after') await sending;
  receipt('unknown');
  await sending;
  assert.equal((await send()).status, 'unknown');
  receipt('consumed');
  receipt('unknown');
  assert.equal((await send()).status, 'consumed');
  assert.deepEqual(events.filter(event => event.type === 'input.receipt').map(event => event.payload.status), ['delivered', 'unknown', 'consumed']);
});

test('a rejected native input keeps its reason when the router records the unsent draft', async t => {
  const { router, created } = fixture();
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  const rejected = { status: 'rejected', reason: 'synthetic reason' };
  created[0].runtime.send = async () => rejected;
  const input = { clientMessageId: 'unsent', text: 'keep this' };
  assert.deepEqual(await router.send('t', runtimeSessionId, input), rejected);
  const item = router.snapshot('t').events.find(event => event.itemId === input.clientMessageId);
  assert.equal(item.payload.content.text, input.text);
  assert.equal(item.payload.content.unsent, true);
});
test('an owner Claude quota refusal under API-only cannot move a running Codex off app-server', async t => {
  const { router, claude } = fixture({ claudePath: 'api-only' }); t.after(() => router.close());
  claude.facts = () => [{ name: 'limit', reason: { code: 'claude.credits_exhausted' } }];
  await router.start('t', { agent: 'codex' }); router.reconcile();
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.equal(router.switchState('t'), null);
});
test('native router owns session identity and rejects old runtime answers', async () => {
  const { router, created } = fixture(); const first = await router.start('t', { agent: 'codex' });
  await router.stop('t', first.runtimeSessionId); const second = await router.start('t', { agent: 'codex' });
  assert.notEqual(first.runtimeSessionId, second.runtimeSessionId); assert.throws(() => router.answer('t', first.runtimeSessionId, 'r', {}));
  assert.equal(created.length, 2); assert.equal(router.snapshot('t').runtimeSessionId, second.runtimeSessionId);
});
test('api-only does not fall back when native Claude is missing', async () => {
  const { router, claude, terminals } = fixture({ claudePath: 'api-only' }); claude.fail = 'native_cli_required';
  await assert.rejects(router.start('t', { agent: 'claude' })); assert.equal(terminals.length, 0);
});
test('an active runtime cannot be replaced by a concurrent start', async () => {
  const { router } = fixture(); await router.start('t', { agent: 'claude' }); await assert.rejects(router.start('t', { agent: 'codex' }));
});

function sshCodex(t, { savedId = null, startGate, resumeError } = {}) {
  let stream;
  const saves = [], invalidated = [], calls = [], settled = [], sent = [], seen = [], binds = [];
  const codex = { create(spec, emit) {
    const events = createEventStream(spec, emit);
    stream = events;
    let state = 'starting';
    const open = async resume => {
      calls.push(resume ? 'resume' : 'start');
      events.publish('session.state', { state, reason: null });
      if (resume && resumeError) throw resumeError;
      if (startGate) await startGate;
      const providerSessionId = spec.providerSessionId || 'fresh';
      events.provider(providerSessionId);
      state = 'idle'; events.publish('session.state', { state, reason: null });
      return { providerSessionId };
    };
    return { start: () => open(false), resume: () => open(true), snapshot: () => ({ state }),
      bindHost: () => binds.push(seen.filter(event => event.runtimeSessionId === spec.runtimeSessionId).map(event => event.payload.state ?? event.type)),
      async close() { state = 'stopped'; }, async send(message) {
        assert.equal(state, 'idle', 'send reached the provider before its start settled');
        sent.push(message.clientMessageId); return { status: 'delivered' };
      } };
  } };
  const router = createRouter({ claude: {}, codex, emit: event => seen.push(event), settings: { get: () => ({}) },
    resolveSpec: (terminalId, _agent, resume) => ({ projectId: 'p', terminalId, kind: 'ssh', cwd: '/remote', providerSessionId: resume ? savedId : null }),
    saveSession: (_id, saved) => saves.push(saved.providerSessionId),
    invalidateSession: (_id, threadId) => invalidated.push(threadId), settleStart: (spec, reason) => settled.push([spec.terminalId, reason]) });
  t.after(() => router.close());
  return { router, saves, invalidated, calls, settled, sent, binds, startTurn(replay = false) {
    stream.turn('turn');
    stream.publish('turn.started', { origin: 'user', clientMessageId: null }, { replay });
  } };
}

// The pane's record is made from its runtime's first events (terminal-events/shell-events.cjs), so the runtime's SSH channel becomes
// the pane's only once they reached main: its role events, its seat saves and its role tools' binding all follow that record.
test('a started or resumed SSH session binds its channel to the pane after its start events reached main', async t => {
  for (const resume of [false, true]) {
    const f = sshCodex(t, { savedId: 'existing' });
    await f.router.start('t', { agent: 'codex', resume });
    assert.deepEqual(f.binds.map(states => states.slice(0, 1)), [['starting']], resume ? 'resume' : 'start');
  }
});

test('an SSH Codex thread is saved at confirmation, once even across replay and live turns', async t => {
  const f = sshCodex(t);
  await f.router.start('t', { agent: 'codex' });
  assert.deepEqual(f.saves, ['fresh']);
  f.startTurn(true);
  f.startTurn();
  f.startTurn();
  assert.deepEqual(f.saves, ['fresh']);
});

test('a confirmed SSH Codex resume retains history before another turn, and other failures leave the saved ID intact', async t => {
  const resumed = sshCodex(t, { savedId: 'existing' });
  await resumed.router.start('t', { agent: 'codex', resume: true });
  assert.deepEqual(resumed.saves, ['existing']);
  const failed = sshCodex(t, { savedId: 'existing', resumeError: Object.assign(new Error('timeout'), { stage: 'thread_resume' }) });
  await assert.rejects(failed.router.start('t', { agent: 'codex', resume: true }));
  assert.deepEqual(failed.invalidated, []);
  assert.deepEqual(failed.saves, []);
});

test('SSH Codex discards a missing rollout, leaves the pane without a session, and the next start opens a fresh conversation', async t => {
  const resumeError = Object.assign(new Error('rpc_rejected'), { code: -32600, stage: 'thread_resume', missingThread: true });
  const f = sshCodex(t, { savedId: 'stale', resumeError });
  await assert.rejects(f.router.start('t', { agent: 'codex', resume: true }));
  assert.deepEqual(f.invalidated, ['stale']);
  assert.deepEqual(f.saves, []);
  assert.equal(f.router.snapshot('t'), null);
  const next = await f.router.start('t', { agent: 'codex' });
  assert.equal(f.router.snapshot('t').runtimeSessionId, next.runtimeSessionId);
  assert.deepEqual(f.calls, ['resume', 'start']);
  assert.deepEqual(f.saves, ['fresh']);
});

// A resume that fails (Antigravity timed out after the app closed unexpectedly) once kept its failed session on the pane: the box shut and
// the only way on was a separate button. Now main holds no session there and gets the reason as one sentence for the pane.
test('a start that fails leaves no session on the pane and hands main one sentence, never the code', async t => {
  const gate = Promise.withResolvers(), f = sshCodex(t, { startGate: gate.promise });
  const startup = f.router.start('t', { agent: 'codex' });
  const failed = assert.rejects(startup, { message: 'Codex app-server 连接失败，请重试。' });
  const runtimeSessionId = f.router.snapshot('t').runtimeSessionId;
  const send = () => f.router.send('t', runtimeSessionId, { clientMessageId: 'm', text: 'keep this' });
  const starting = send().catch(error => error);
  gate.reject(Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout' }));
  await failed;
  assert.equal(f.router.snapshot('t'), null);
  assert.deepEqual(f.settled, [['t', 'Codex app-server 连接失败，请重试。']]);
  await assert.rejects(send(), { message: '会话已变化，请刷新后重试。' });
  // The send made while that start was in flight waited for it and is refused with that start's own sentence.
  assert.equal((await starting).message, 'Codex app-server 连接失败，请重试。');
  assert.deepEqual(f.sent, []);
  const next = sshCodex(t);
  await next.router.start('t', { agent: 'codex' });
  assert.deepEqual(next.settled, [['t', null]], 'a start that works clears an earlier sentence');
});
// The view of an SSH pane sees its session, and posts the held first message, before start() returns: that send waits for the start.
test('a send made while the pane\'s own start is in flight is delivered once, after that start settles', async t => {
  const gate = Promise.withResolvers(), f = sshCodex(t, { startGate: gate.promise });
  const startup = f.router.start('t', { agent: 'codex' });
  const { runtimeSessionId } = f.router.snapshot('t');
  const sending = f.router.send('t', runtimeSessionId, { clientMessageId: 'first', text: 'the first words' }, 'owner');
  // The provider stand-in fails a send that reaches it before its start settled.
  assert.deepEqual(f.sent, []);
  gate.resolve();
  assert.equal((await startup).runtimeSessionId, runtimeSessionId);
  assert.equal((await sending).status, 'delivered');
  assert.deepEqual(f.sent, ['first']);
});
test('settings validate exact fields and persist independently of workspace settings', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-native-settings-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json'), settings = createSettings(file);
  assert.deepEqual(settings.get(), { codexAutoReset: false });
  settings.set({ codexAutoReset: true }); assert.equal(createSettings(file).get().codexAutoReset, true);
  for (const patch of [{ env: {} }, { claudePath: 'api-only' }, { codexAutoReset: 'yes' }, { key: 'not-allowed' }]) assert.throws(() => settings.set(patch));
  fs.writeFileSync(file, JSON.stringify({ claudePath: 'terminal-only', codexAutoReset: true }));
  assert.deepEqual(createSettings(file).get(), { codexAutoReset: true }, 'a run-mode setting an older version saved is dropped');
});
test('native IPC denies extra options and accepts only bound structured answers', () => {
  const handles = new Map(), { router, settings, claude } = fixture();
  registerIpc({ handle: (name, fn) => handles.set(name, fn), router, settings, claude });
  assert.throws(() => handles.get('native:start')('t', { agent: 'claude', cwd: '/untrusted' }));
  assert.throws(() => handles.get('native:send')('t', 's', 'm', '', []));
  assert.throws(() => handles.get('native:send')('t', 's', 'm', 'text', ['/untrusted.png']));
  assert.throws(() => handles.get('native:answer')('t', 's', 'r', { decision: 'allow', env: {} }));
  assert.throws(() => handles.get('native:answer')('t', 's', 'r', { answers: { q: { secret: true } } }));
});
test('native:interrupt passes only a boolean keepQueue on to the router', () => {
  const handles = new Map(), calls = [], router = { interrupt: (...args) => calls.push(args) };
  registerIpc({ handle: (name, fn) => handles.set(name, fn), router });
  const interrupt = handles.get('native:interrupt');
  for (const options of [undefined, { keepQueue: true }, { keepQueue: false }]) interrupt('t', 's', options);
  assert.deepEqual(calls, [['t', 's', undefined], ['t', 's', { keepQueue: true }], ['t', 's', { keepQueue: false }]]);
  for (const options of [{ keepQueue: true, force: true }, { keepQueue: 'yes' }, null, 'keepQueue']) assert.throws(() => interrupt('t', 's', options));
  assert.equal(calls.length, 3);
});
test('native owner start and resume admit agy through the provider registry', () => {
  const handles = new Map(), router = { start: (id, options) => ({ id, ...options }) };
  registerIpc({ handle: (name, fn) => handles.set(name, fn), router });
  assert.deepEqual(handles.get('native:start')('t', { agent: 'agy' }), { id: 't', agent: 'agy' });
  const sessionId = '670f1895-da18-4940-b596-4e80e0c3c387';
  assert.deepEqual(handles.get('native:resume')('t', { agent: 'agy', sessionId }), { id: 't', agent: 'agy', sessionId, resume: true });
  assert.throws(() => handles.get('native:resume')('t', { agent: 'codex', sessionId }));
  for (const name of ['native:start', 'native:resume']) assert.throws(() => handles.get(name)('t', { agent: 'unknown' }));
});
test('native IPC uses the existing main-frame and origin checks', async () => {
  const handles = new Map(), mainFrame = { url: 'agentrix://app/index.html' }, webContents = { mainFrame };
  const { handle } = createIpcAdapter({ ipcMain: { handle: (name, fn) => handles.set(name, fn) }, getWindow: () => ({ webContents }), t: value => value, report() {} });
  handle('native:test', () => true);
  await assert.rejects(handles.get('native:test')({ sender: {}, senderFrame: mainFrame }));
  await assert.rejects(handles.get('native:test')({ sender: webContents, senderFrame: { url: mainFrame.url } }));
  assert.deepEqual(await handles.get('native:test')({ sender: webContents, senderFrame: mainFrame }), { ok: true, value: true });
});
test('event snapshots replace deltas and replay without advancing sequence', () => {
  const live = [], stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => live.push(event), () => 1);
  stream.publish('item.delta', { channel: 'text', text: 'par' }, { itemId: 'i' });
  stream.publish('item.delta', { channel: 'text', text: 'tial' }, { itemId: 'i' });
  stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'final' } }, { itemId: 'i' });
  const snapshot = stream.snapshot(); assert.equal(snapshot.events.length, 1); assert.equal(snapshot.events[0].payload.content.text, 'final');
  assert.equal(snapshot.lastSequence, 3); assert.equal(snapshot.events[0].replay, true); assert.equal(live.length, 3);
  assert.ok(live.every(validEvent)); assert.equal(validEvent({ ...live[0], schemaVersion: 2 }), false);
});
test('unknown usage fields must be null rather than fabricated zeroes', () => {
  const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1);
  const event = stream.publish('usage.updated', { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null, contextWindow: null, costUsdMicros: null, costEstimated: true });
  assert.ok(validEvent(event)); assert.equal(validEvent({ ...event, payload: { ...event.payload, input: undefined } }), false);
});

test('restarted router marks replayed Agentrix wake-up envelopes internal and keeps real owner messages visible', async t => {
  const ci = '[Agentrix] CI watch 2a8b84f completed: passed 1, failed 0, skipped 0. Check it with sync_ci and report to the owner.';
  const roleEnded = '[Agentrix] Role run 670f1895-da18-4940-b596-4e80e0c3c387 has ended (exit, exit 0). Read it with role_result and report to the owner.';
  const roleLost = '[Agentrix] Role run 670f1895-da18-4940-b596-4e80e0c3c387 has lost its receipt. Check it with role_result and report to the owner.';
  const roleWait = '[Agentrix] Role run 670f1895-da18-4940-b596-4e80e0c3c387 is waiting for an answer. Check roles_status and answer its menu with answer_role if available.';
  const mode = "Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before. Agentrix runs this session in conductor mode: follow the guide.";
  const ownerQuote = '请修一下重启回放时 [Agentrix] CI watch 冒出来的问题';
  const ownerContinue = '继续';
  const emitted = [];
  const agy = { create(spec, emit) {
    const stream = createEventStream(spec, emit, () => 200);
    let state = 'stopped';
    return {
      async resume() {
        stream.provider('agy-restarted');
        stream.turn('replay-turn');
        // Multi-chunk replay like agy-acp turnItems(replay=true) with no clientMessageId.
        stream.publish('item.upsert', { kind: 'user-message', status: 'in-progress', content: { text: '' } }, { itemId: 'r:1', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: ci.slice(0, 28) } }, { itemId: 'r:1', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: ci } }, { itemId: 'r:1', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: roleEnded } }, { itemId: 'r:2', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: roleLost } }, { itemId: 'r:3', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: roleWait } }, { itemId: 'r:4', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: mode } }, { itemId: 'r:5', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: ownerQuote } }, { itemId: 'r:6', replay: true });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: ownerContinue } }, { itemId: 'r:7', replay: true });
        stream.turn(null);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: 'agy-restarted' };
      },
      snapshot: () => ({ ...stream.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const router = createRouter({ agy, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) },
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', projectId: 'p', terminalId, cwd: '/fake', agent, providerSessionId: 'agy-restarted' }),
    emit: event => emitted.push(event) });
  t.after(() => router.close());
  await router.start('t', { agent: 'agy', resume: true });
  const snapshotUsers = router.snapshot('t').events.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
  assert.deepEqual(snapshotUsers.map(event => [event.itemId, event.payload.content.internal === true]), [
    ['r:1', true], ['r:2', true], ['r:3', true], ['r:4', true], ['r:5', true], ['r:6', false], ['r:7', false],
  ]);
  assert.equal(emitted.some(event => event.replay), false, 'replayed items are archived silently without per-item IPC');
  assert.equal(emitted.some(event => event.type === 'session.state' && event.payload.state === 'idle' && !event.replay), true);
});

test('continueInterrupted marks only its own automatic input internal while Codex events backfill missing clientId', async t => {
  const emitted = [];
  let codexEvents, turnSeq = 0;
  const codex = { create(spec, emit) {
    codexEvents = createCodexEvents(spec, emit, () => 300);
    let state = 'stopped';
    return {
      async resume() { codexEvents.binding.providerSessionId = 'thread-1'; state = 'idle'; codexEvents.publish('session.state', { state, reason: null }); return { providerSessionId: 'thread-1' }; },
      async canContinueInterrupted() { return true; },
      async send(input) {
        const turnId = `turn-${++turnSeq}`;
        codexEvents.binding.turnId = turnId;
        codexEvents.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId });
        // Codex omits item.clientId on userMessage; events.cjs backfills it from turn.started.
        codexEvents.notification('item/started', { turnId, item: { id: `u-${turnSeq}`, type: 'userMessage', content: [{ type: 'text', text: input.text }] } });
        codexEvents.notification('item/completed', { turnId, item: { id: `u-${turnSeq}`, type: 'userMessage', content: [{ type: 'text', text: input.text }] } });
        codexEvents.publish('turn.completed', { status: 'completed', terminalReason: 'completed', error: null });
        return { clientMessageId: input.clientMessageId, status: 'delivered' };
      },
      snapshot: () => ({ ...codexEvents.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const router = createRouter({ codex, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) },
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', projectId: 'p', terminalId, cwd: '/fake', agent, providerSessionId: 'thread-1' }),
    emit: event => emitted.push(event) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'codex', resume: true });
  await router.continueInterrupted('t', runtimeSessionId, () => {});
  await router.send('t', runtimeSessionId, { clientMessageId: 'owner-continue', text: '继续' }, 'owner');
  const users = router.snapshot('t').events.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
  assert.equal(users.length, 2);
  assert.equal(users[0].payload.content.internal, true);
  assert.ok(users[0].payload.content.clientMessageId);
  assert.equal(users[1].payload.content.internal, undefined);
  assert.equal(users[1].payload.content.clientMessageId, 'owner-continue');
  assert.deepEqual(emitted.filter(event => event.type === 'turn.started').map(event => event.payload.origin), ['automatic', 'user']);
});

test('router preserves replay occurredAtMs, passes historyAt on resume and keeps replayed events silent', async t => {
  const sessionId = '670f1895-da18-4940-b596-4e80e0c3c387', historyAt = 1700000000000;
  const emitted = [];
  let seenSpec = null;
  const agy = { create(spec, emit) {
    seenSpec = spec;
    const stream = createEventStream(spec, emit, () => 1700000500000);
    let state = 'starting';
    return {
      async resume() {
        stream.provider(sessionId);
        stream.publish('session.state', { state, reason: null });
        stream.turn('replay-turn');
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'Earlier ask' } }, { itemId: 'r:1', replay: true, occurredAtMs: 1699999990000 });
        stream.publish('item.dropped', { reason: 'too_large', bytes: 2048 }, { replay: true, occurredAtMs: 1699999992000 });
        stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Earlier reply' } }, { itemId: 'r:2', replay: true, occurredAtMs: 1699999995000 });
        stream.publish('usage.updated', { input: 1, cachedInput: 0, cacheWrite: 0, output: 1, reasoning: 0, contextWindow: 1000, costUsdMicros: null, costEstimated: null }, { replay: true });
        stream.turn(null);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: sessionId };
      },
      snapshot: () => ({ ...stream.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const router = createRouter({ agy, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) }, now: () => 1700000500000,
    readHistory: async () => ({ agy: { id: sessionId, title: 'Earlier', at: historyAt } }),
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', projectId: 'p', terminalId, cwd: '/fake', agent, providerSessionId: null }),
    emit: event => emitted.push(event) });
  t.after(() => router.close());
  await router.start('t', { agent: 'agy', resume: true });
  assert.equal(seenSpec.historyAt, historyAt);
  assert.deepEqual(emitted.map(event => [event.type, event.payload.state ?? null, event.replay]), [
    ['session.state', 'starting', false],
    ['session.state', 'idle', false],
    ['path.changed', null, false],
  ]);
  const archived = router.snapshot('t').events.filter(event => event.type === 'item.upsert' || event.type === 'item.dropped');
  assert.deepEqual(archived.map(event => [event.type, event.occurredAtMs, event.replay]), [
    ['item.upsert', 1699999990000, true],
    ['item.dropped', 1699999992000, true],
    ['item.upsert', 1699999995000, true],
  ]);
});

test('a second forget and a following start both wait for an in-flight close to release the session lock', async t => {
  const gate = Promise.withResolvers(), events = [];
  const { router, created } = fixture({}, id => ({ projectId: 'p', terminalId: id, cwd: '/fake', providerSessionId: 'same-conv' }));
  t.after(() => router.close());
  await router.start('t', { agent: 'codex', resume: true });
  assert.equal(router.providerSessionId('t'), 'same-conv');
  const firstClose = created[0].runtime.close;
  created[0].runtime.close = async () => {
    events.push('close-begin');
    await gate.promise;
    await firstClose();
    events.push('close-end');
  };
  const firstForget = router.forget('t');
  const secondForget = router.forget('t').then(() => events.push('second-forget-done'));
  const restart = router.start('t', { agent: 'codex', resume: true }).then(() => events.push('restarted'));
  for (let i = 0; i < 10 && !events.includes('close-begin'); i++) await Promise.resolve();
  assert.deepEqual(events, ['close-begin'], 'neither the second forget nor the restart finishes before close resolves');
  gate.resolve();
  await Promise.all([firstForget, secondForget, restart]);
  assert.ok(events.indexOf('close-end') < events.indexOf('second-forget-done'));
  assert.ok(events.indexOf('close-end') < events.indexOf('restarted'));
  assert.equal(created.length, 2);
});
