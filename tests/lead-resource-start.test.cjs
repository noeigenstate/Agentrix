'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { modelProbe, native: agy } = require('../electron/features/agy-acp/adapter.cjs');
const { WIRE_FIELDS } = require('../electron/features/agents/dispatch-events.cjs');
const { createProcessBudget } = require('../electron/features/resources/process-budget.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const drain = async (rounds = 60) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); };
const interrupted = () => Object.assign(new Error('interrupted'), { code: 'interrupted' });

// The shared budget's contract: while short, an acquire tells its wait and stays until room is given or it is stopped.
function fakeBudget() {
  const budget = {
    short: false, asked: [], waiting: [], held: 0,
    setFreeIdle(fn) { budget.freeIdle = fn; },
    async acquire(kind, { owner, signal, onWait }) {
      budget.asked.push([kind, owner]);
      if (budget.short) {
        const room = Promise.withResolvers();
        signal.addEventListener('abort', () => room.reject(interrupted()), { once: true });
        budget.waiting.push(room);
        onWait({ reason: 'memory', freePercent: 6 });
        await room.promise;
      }
      let released = false;
      budget.held++;
      return () => { if (!released) { released = true; budget.held--; } };
    },
    give() { budget.short = false; for (const room of budget.waiting.splice(0)) room.resolve(); },
  };
  return budget;
}

function setup(t, { specOf = () => ({}), control = {}, budget = fakeBudget(), ...extra } = {}) {
  const events = [], opened = [], sent = [], runtimes = [], told = [];
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit), id = spec.terminalId;
    let state = 'stopped', parked = false;
    const open = how => {
      opened.push(`${how}:${id}`);
      const failure = control.fail?.shift();
      if (failure) throw failure;
      parked = false; state = 'idle';
    };
    const start = async how => {
      open(how);
      stream.provider(spec.providerSessionId || `thread-${id}`);
      stream.publish('session.state', { state, reason: null });
      return { providerSessionId: spec.providerSessionId || `thread-${id}` };
    };
    const runtime = {
      get parked() { return parked; }, snapshot: () => ({ state, events: [], requests: [] }),
      start: () => start('start'), resume: () => start('resume'),
      parkable: () => ({ ok: !parked && state === 'idle' }), async park() { parked = true; return true; },
      async wake() { open('wake'); }, async interrupt() {}, async close() { state = 'stopped'; },
      async send(input) {
        sent.push(input.text);
        stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status: 'delivered' });
        return { clientMessageId: input.clientMessageId, status: 'delivered' };
      },
      crash() { state = 'disconnected'; stream.publish('session.state', { state, reason: 'process_exited' }); },
    };
    runtimes.push(runtime);
    return runtime;
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, processBudget: budget,
    emit: event => events.push(event), changed: (id, event) => { if (!event) told.push([id, router.waitingFor(id)]); },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: '/repo', sessionId: `s-${id}`, ...specOf(id) }),
    ...extra });
  t.after(() => router.close());
  const message = text => ({ clientMessageId: `m-${text}`, text, images: [] });
  const states = id => events.filter(event => event.terminalId === id && event.type === 'session.state').map(event => event.payload.state);
  async function parkedPane(id) {
    const { runtimeSessionId } = await router.start(id, { agent: 'codex' });
    t.mock.timers.tick(61_000);
    assert.equal(await budget.freeIdle(), 1);
    return runtimeSessionId;
  }
  return { router, budget, events, opened, sent, runtimes, told, message, states, parkedPane };
}
const waitingFor = { kind: 'resources', reason: 'memory', freePercent: 6 };

test('a start takes its profile slot first and room second: a queued start asks for no room, and all start once there is room', async t => {
  const { router, budget, opened } = setup(t);
  budget.short = true;
  const starts = ['a', 'b', 'c'].map(id => router.start(id, { agent: 'codex' }));
  await drain();
  assert.deepEqual([budget.asked, opened], [[['codex', true], ['codex', true]], []]);
  await router.forget('a');
  await assert.rejects(starts[0], /session_closed/);
  await drain();
  assert.equal(budget.asked.length, 3, 'a start closed while it waits for room frees its slot');
  budget.give();
  await Promise.all(starts.slice(1));
  assert.deepEqual([opened.sort(), budget.held], [['start:b', 'start:c'], 2]);
});

test('a pane waiting for room says so, and a message sent meanwhile is delivered once after the start', async t => {
  const { router, budget, sent, told, message, states } = setup(t);
  budget.short = true;
  const start = router.start('a', { agent: 'codex' });
  await drain();
  const { runtimeSessionId, waitingFor: shown } = router.snapshot('a');
  assert.deepEqual([shown, states('a')], [waitingFor, ['starting']]);
  const send = router.send('a', runtimeSessionId, message('hello'), 'owner');
  budget.give();
  await start;
  assert.equal((await send).status, 'delivered');
  assert.deepEqual([sent, router.snapshot('a').waitingFor, states('a')], [['hello'], null, ['starting', 'idle']]);
  assert.deepEqual(told.filter(([id]) => id === 'a'), [['a', waitingFor], ['a', null]]);
});

for (const how of ['interrupt', 'stop']) {
  test(`${how} while a start waits for room opens no process and refuses the message that waited`, async t => {
    const { router, budget, opened, sent, message, states } = setup(t);
    budget.short = true;
    const start = assert.rejects(router.start('a', { agent: 'codex' }), /session_closed/);
    await drain();
    const { runtimeSessionId } = router.snapshot('a');
    const send = assert.rejects(router.send('a', runtimeSessionId, message('hello'), 'owner'));
    await router[how]('a', runtimeSessionId);
    await Promise.all([start, send]);
    budget.give();
    await drain();
    assert.deepEqual([opened, sent, budget.held, router.waitingFor('a')], [[], [], 0, null]);
    assert.equal(states('a').at(-1), 'stopped');
  });
}

test('a wake waits for room: its message is delivered once, and a stop gives the text back and leaves the session released', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { router, budget, events, opened, sent, message, parkedPane } = setup(t);
  const session = await parkedPane('a');
  assert.equal(budget.held, 0, 'a released conversation holds no room');
  budget.short = true;
  const stopped = router.send('a', session, message('one'), 'owner');
  await drain();
  assert.deepEqual(router.waitingFor('a'), waitingFor);
  await router.interrupt('a', session);
  assert.deepEqual(await stopped, { status: 'rejected', reason: 'interrupted' });
  assert.ok(events.some(({ type, payload }) => type === 'item.upsert' && payload.content.unsent && payload.content.text === 'one'));
  assert.deepEqual([router.isParked('a'), router.waitingFor('a'), opened], [true, null, ['start:a']]);
  const next = router.send('a', session, message('two'), 'owner');
  await drain();
  budget.give();
  assert.equal((await next).status, 'delivered');
  assert.deepEqual([sent, opened, budget.held], [['two'], ['start:a', 'wake:a'], 1]);
});

test('room is given back by an exit, a failed start, a failed wake and a close; SSH conversations never ask', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const control = { fail: [] }, specOf = id => id === 'remote' ? { kind: 'ssh' } : {};
  const { router, budget, runtimes, message, parkedPane } = setup(t, { control, specOf });
  await router.start('remote', { agent: 'codex' });
  assert.deepEqual(budget.asked, []);
  await router.start('exit', { agent: 'codex' });
  assert.equal(budget.held, 1);
  runtimes.at(-1).crash();
  assert.equal(budget.held, 0);
  control.fail.push(new Error('broken'));
  await assert.rejects(router.start('bad', { agent: 'codex' }));
  assert.equal(budget.held, 0);
  const session = await parkedPane('wake');
  control.fail.push(new Error('broken'));
  assert.equal((await router.send('wake', session, message('x'), 'owner')).status, 'rejected');
  assert.deepEqual([budget.held, router.isParked('wake')], [0, true]);
  await router.start('closed', { agent: 'codex' });
  assert.equal(budget.held, 1);
  await router.forget('closed');
  assert.equal(budget.held, 0);
});

test('a restored pane whose first try fails gives its room back and takes it again for the retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const control = { fail: [Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout' })] };
  const { router, budget, opened } = setup(t, { control, isStartupRestore: () => true });
  const start = router.start('a', { agent: 'codex' });
  await drain();
  assert.equal(budget.held, 0);
  t.mock.timers.tick(1000);
  await start;
  assert.deepEqual([opened, budget.held, budget.asked.length], [['start:a', 'start:a'], 1, 2]);
});

test('/new and a model change that reopens the process take room too, and waiting for it spends none of the start deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { router, budget, opened } = setup(t, { switchOptions: { nativeReadyTimeoutMs: 5000 } });
  const { runtimeSessionId } = await router.start('a', { agent: 'codex' });
  await router.newConversation('a', runtimeSessionId);
  assert.deepEqual([budget.asked.length, budget.held], [2, 1]);
  budget.short = true;
  const change = router.applyRouting('a', { model: 'other', effort: 'high' });
  await drain(200);
  assert.deepEqual(router.waitingFor('a'), waitingFor);
  t.mock.timers.tick(6000);
  budget.give();
  await change;
  assert.deepEqual([opened.at(-1), budget.held, router.waitingFor('a')], ['resume:a', 1, null]);
});

// Each wait for room that is not the pane's own start: how it begins, and how the owner goes on after a stop.
const target = { agent: 'agy', path: 'native', model: 'other' }, usable = { sends: true }, reconnects = { sends: false };
for (const [name, after, agent, begin] of [
  ['a new chat', usable, 'codex', ({ router }, session) => router.newConversation('a', session)],
  ['a lead change', usable, 'codex', ({ router, seat }) => { seat.target = target; return router.reconcileLead('p', new Set(['a'])); }],
  ['a model change that reopens the process', reconnects, 'codex', ({ router }) => router.applyRouting('a', { model: 'other', effort: 'high' })],
  ['a reconnect', reconnects, 'agy', ({ router, runtimes }) => { router.focusChanged('a'); runtimes[0].crash(); return router.settled(); }],
]) {
  test(`a stop while ${name} waits for room ends the wait and leaves the conversation usable`, async t => {
    const seat = {}, f = setup(t, { chooseSwitchTarget: () => seat.target ?? null, prepareHandoff: async () => ({}) }), { router, budget, opened, sent, message, states } = f;
    const { runtimeSessionId } = await router.start('a', { agent });
    budget.short = true;
    const waiting = Promise.resolve(begin({ ...f, seat }, runtimeSessionId)).catch(error => error);
    await drain(200);
    assert.deepEqual(router.waitingFor('a'), waitingFor);
    await router.interrupt('a', runtimeSessionId, { keepQueue: true });
    assert.deepEqual(router.waitingFor('a'), waitingFor, 'sending a queued message now ends only a reply');
    await router.interrupt('a', runtimeSessionId);
    await waiting;
    assert.equal(router.waitingFor('a'), null);
    budget.give();
    await drain(200);
    assert.deepEqual(opened, ['start:a'], 'nothing starts after the stop');
    let session = runtimeSessionId;
    if (!after.sends) {
      assert.equal(states('a').at(-1), 'disconnected');
      ({ runtimeSessionId: session } = await router.start('a', { agent, resume: true }));
    }
    assert.equal((await router.send('a', session, message('next'), 'owner')).status, 'delivered');
    assert.deepEqual([sent, budget.held], [['next'], 1]);
  });
}

// The real budget, whose own error is an internal English sentence.
for (const [name, agent, begin, shown] of [
  ['a new chat', 'codex', ({ router }, session) => router.newConversation('a', session),
    ({ error }) => assert.deepEqual([error.code, error.message], ['interrupted', '本轮已中断。'])],
  ['a lead change', 'codex', ({ router, seat }) => { seat.target = target; return router.reconcileLead('p', new Set(['a'])); }, ({ t, router }) => {
    stubGlobals(t, { document: { documentElement: {} } });
    const load = rendererLoader({}, /\/i18n$/);
    load('src/shared/i18n.ts').applyLanguage('zh');
    const { switchNote } = load('src/features/native-session/native-words.ts'), { switchState } = router.snapshot('a');
    assert.deepEqual([switchState.outcome, switchState.cause], ['failed', 'interrupted']);
    assert.match(switchNote(switchState), /^已停止切换到 Antigravity .*，继续使用 Codex 的原会话。$/);
  }],
  ['a reconnect', 'agy', ({ router, runtimes }) => { router.focusChanged('a'); runtimes[0].crash(); return router.settled(); }, ({ events }) => {
    const { payload } = events.findLast(event => event.type === 'session.state');
    assert.deepEqual(payload, { state: 'disconnected', reason: 'process_exited' }, 'why it closed, not that agy cannot start');
  }],
]) {
  test(`a stop while ${name} waits for room of the real budget is told as a stop`, async t => {
    const memory = { total: 100 * 1024 ** 3, free: 80 * 1024 ** 3 }, seat = {};
    const budget = createProcessBudget({ readMemory: () => memory, readCpu: () => ({ free: 0.9, cores: 100 }) });
    t.after(() => budget.close());
    const f = setup(t, { budget, chooseSwitchTarget: () => seat.target ?? null, prepareHandoff: async () => ({}) }), { router } = f;
    const { runtimeSessionId } = await router.start('a', { agent });
    memory.free = 6 * 1024 ** 3;
    const waiting = Promise.resolve(begin({ ...f, seat }, runtimeSessionId)).catch(error => error);
    await waitFor(() => router.waitingFor('a'), 'the start waits for room');
    await router.interrupt('a', runtimeSessionId);
    const error = await waiting;
    await waitFor(() => !router.waitingFor('a') && [undefined, 'stable'].includes(router.snapshot('a').switchState?.phase), 'the wait ends');
    shown({ ...f, t, error });
    assert.deepEqual(f.opened, ['start:a']);
  });
}

test('a !command on a freed Claude conversation waits for room: a stop starts nothing and tells once, and a wake under way is shared', async t => {
  let clock = 1_000_000, command = null;
  const fake = fakeSdk(), sdk = { query(spec) {
    const query = fake.sdk.query(spec);
    return { ...query, mcpServerStatus: async () => [], supportedModels: async () => [], supportedCommands: async () => [],
      async *[Symbol.asyncIterator]() { for await (const row of query) yield row.subtype === 'init' ? { ...row, mcp_servers: [] } : row; } };
  } };
  const claude = { facts: () => [], create: (spec, emit) => createClaudeSession(spec, emit, { loadSdk: async () => sdk,
    resolveExecutable: async () => process.execPath, credentials: { read: () => 'sk-ant-offline-room-not-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    runCommand: async () => { await command?.promise; return { exitCode: 0, stdout: 'hi', stderr: '', closed: Promise.resolve() }; } }) };
  const { router, budget, events, message } = setup(t, { claude, now: () => clock, specOf: () => ({ cwd: __dirname, env: {} }) });
  const { runtimeSessionId: session } = await router.start('a', { agent: 'claude' });
  await router.send('a', session, message('first'), 'owner');
  await waitFor(() => events.some(event => event.type === 'turn.completed'), 'the first turn ends');
  clock += 61_000;
  assert.equal(await budget.freeIdle(), 1);
  budget.short = true;
  const stopped = assert.rejects(router.shell('a', session, 'one', 'echo hi'), /本轮已中断/);
  await waitFor(() => router.waitingFor('a'), 'the output waits for room');
  await router.interrupt('a', session);
  await stopped;
  assert.deepEqual([fake.calls.length, router.isParked('a'), router.waitingFor('a'), events.filter(event => event.type === 'error').length], [1, true, null, 1]);
  command = Promise.withResolvers();
  const shared = router.shell('a', session, 'two', 'echo hi');
  const warmed = router.warm('a');
  await waitFor(() => router.waitingFor('a'), 'the wake waits for room');
  command.resolve();
  await waitFor(() => events.some(event => event.itemId && event.payload.status === 'completed' && event.payload.content?.command === 'echo hi'), 'the command ends');
  budget.give();
  assert.deepEqual([await shared, await warmed], [{ exitCode: 0 }, true]);
  await waitFor(() => fake.inputs.some(input => input.uuid === 'two'), 'the output reaches the CLI');
  assert.deepEqual([fake.calls.length, budget.held, fake.inputs.map(input => input.uuid)], [2, 1, ['m-first', 'two']]);
});

test('the agy catalog read takes room before its runtime exists and gives it back, also on failure', async t => {
  const budget = fakeBudget(), load = t.mock.method(agy, 'load', async () => () => ({ models: async () => { throw new Error('broken'); } }));
  budget.short = true;
  const read = modelProbe({ dataDir: 'unused', processBudget: { acquire: (kind, options) => budget.acquire(kind, { signal: new AbortController().signal, onWait() {}, ...options }) } }, '.', () => true);
  await drain();
  assert.deepEqual([budget.asked, load.mock.callCount()], [[['probe', true]], 0]);
  budget.give();
  await assert.rejects(read, /broken/);
  assert.deepEqual([load.mock.callCount(), budget.held], [1, 0]);
});

test('a waiting role’s event names its reason and what is free', () => {
  assert.deepEqual(WIRE_FIELDS.dispatch['dispatch.waiting'].optional, ['reason', 'freePercent']);
});

test('the host hands the one budget to the router', () => {
  const processBudget = fakeBudget();
  const options = createNativeHost({ processBudget, sessions: new Map(), diagnosticLog: {} }).nativeRouterOptions(null);
  assert.equal(options.processBudget, processBudget);
});
