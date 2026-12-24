const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

async function pane(t, busy = true) {
  const seats = { conductor: true, roles: [], effective: {}, leadAgent: 'agy', leads: { agy: { model: 'gemini-3-flash' } } };
  const { leadSwitchTarget } = createHostInputs({ routing: { seatsInfo: () => seats } });
  const events = [], models = [], starts = [], closed = [], retired = Promise.withResolvers(), replacement = Promise.withResolvers();
  const restored = [];
  const provider = { create(spec) {
    const index = starts.length;
    return {
      start() { starts.push(seats.conductor); if (index === 2) replacement.resolve(); },
      resume() { events.push(spec.providerSessionId); restored.push([spec.model, spec.effort, spec.fast]); this.start(); },
      snapshot: () => ({ state: !index && busy ? 'running' : 'idle' }),
      interrupt() { busy = false; },
      applyRouting({ model }) { models.push(model); },
      close() { closed.push(index); if (index === 1) return retired.promise; },
    };
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) },
    resolveSpec: () => ({ projectId: 'p', terminalId: 't', owner: 'gui', kind: 'local', providerSessionId: 'original' }), chooseSwitchTarget: leadSwitchTarget,
    prepareHandoff: () => ({ handoffFile: require.resolve('../resources/routing/model-routing.md') }), switchOptions: { maxRetries: 1 },
    checkSwitchTarget: () => events.push('check'), settleLeadSwitch: () => events.push('flush'),
    emit(event) { if (event.type === 'switch.updated') events.push(event.payload.phase); } });
  t.after(() => { retired.resolve(); return router.close(); });
  await router.start('t', { agent: 'codex' });
  return { router, seats, events, models, starts, closed, retired, replacement, restored, move: () => router.reconcileLead('p', new Set(['t'])) };
}

test('a busy lead announces a switch before preflight and a new team replaces the staged CLI without waiting for its exit', async t => {
  const f = await pane(t);
  f.seats.effective.qa = { model: 'opus' };
  await f.move();
  assert.equal(f.events[0], 'waiting-turn');
  f.seats.conductor = false;
  const change = f.move();
  await f.replacement.promise;
  f.retired.resolve();
  await change;
  f.seats.leadAgent = 'codex';
  await f.move();
  assert.deepEqual([f.starts, f.closed, f.router.switchState('t').phase], [[true, true, false], [1, 2], 'stable']);
});

test('closing during a switch reaps both processes without flushing held notices to the old lead', async t => {
  const f = await pane(t);
  await f.move();
  f.retired.resolve();
  await f.router.forget('t');
  assert.deepEqual(f.closed.sort(), [0, 1]);
  assert.ok(!f.events.includes('flush'));
});

for (const warmed of [false, true]) test(`a disconnect ${warmed ? 'after' : 'before'} warmup resumes the previous thread with the latest seat`, async t => {
  const f = await pane(t, false);
  f.retired.resolve();
  const transfer = async () => {
    const { runtimeSessionId, switchState: { changeId } } = f.router.snapshot('t');
    f.router.answer('t', runtimeSessionId, 'draft', { handoff: { changeId, draft: { version: 0, undelivered: [] } } });
    await f.router.settled();
  };
  await f.move();
  await transfer();
  f.seats.leadAgent = 'codex';
  f.seats.leads.codex = { model: 'gpt-5.4', effort: 'high', fast: true };
  if (warmed) await f.move();
  assert.equal(f.router.failed('t', f.router.snapshot('t').runtimeSessionId), true);
  await transfer();
  assert.deepEqual([f.router.switchState('t').outcome, f.events.includes('original'), f.closed.includes(2)], ['restored', true, warmed]);
  assert.deepEqual(f.restored, [['gpt-5.4', 'high', true]]);
});

test('only the last outstanding model update reaches the provider', async t => {
  const f = await pane(t);
  await Promise.all(['first', 'second', 'first'].map(model => f.router.applyRouting('t', { model })));
  assert.deepEqual(f.models, ['first']);
});

async function busyClaudeRouter(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lead-switch-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = fakeSdk({ auto: false, interruptResult: false });
  fake.sdk.getSessionMessages = async () => [{ type: 'user', uuid: 'held-1', session_id: fake.sessionId, message: { content: 'hold this turn' } }];
  const baseQuery = fake.sdk.query;
  const interrupted = Promise.withResolvers(), ready = Promise.withResolvers();
  const seats = { conductor: true, roles: [], effective: {}, leadAgent: 'claude', leads: { agy: { model: 'gemini-4-neon', effort: 'high' } } };
  fake.sdk.query = spec => {
    const query = baseQuery(spec);
    return {
      ...query,
      async interrupt() { await query.interrupt(); interrupted.resolve(); },
      async setModel() {},
      async applyFlagSettings() {},
    };
  };
  const claude = {
    facts: () => [], usage: { summary: () => ({}) },
    credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }) },
    create: (spec, emit) => createClaudeSession(spec, event => {
      if (event.type === 'routing.updated' && event.payload.observed?.model) ready.resolve();
      emit(event);
    }, {
      loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
      credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    }),
  };
  const agy = { create() { return { start() {}, snapshot: () => ({ state: 'idle' }), close() {} }; } };
  const { leadSwitchTarget } = createHostInputs({ routing: { seatsInfo: () => seats } });
  const router = createRouter({
    claude, agy, settings: { get: () => ({}) },
    resolveSpec: (_id, agent) => ({
      projectId: 'p', terminalId: 't', cwd: dir, agent, owner: 'gui', kind: 'local',
      model: 'claude-opus-5-5', effort: 'high', fast: false,
      env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude') },
    }),
    chooseSwitchTarget: leadSwitchTarget,
    prepareHandoff: () => ({ handoffFile: require.resolve('../resources/routing/model-routing.md') }),
    emit() {},
  });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  await router.send('t', runtimeSessionId, { clientMessageId: 'held-1', text: 'hold this turn' }, 'owner');
  await ready.promise;
  return { dir, fake, seats, router, interrupted: interrupted.promise };
}

test('a cross-CLI lead switch from a busy Claude turn that ignores interrupt retires within one stop grace without waiting for routeTimeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await busyClaudeRouter(t);
  f.seats.leadAgent = 'agy';
  const moving = f.router.reconcileLead('p', new Set(['t']));
  await f.interrupted;
  t.mock.timers.tick(750);
  await moving;
  assert.equal(f.fake.closes.length, 1, 'hung source query closed after one stop grace');
  const { runtimeSessionId, switchState } = f.router.snapshot('t');
  assert.equal(switchState?.phase, 'preparing', 'target warmed immediately after the single stop grace');
  f.router.answer('t', runtimeSessionId, 'draft', { handoff: { changeId: switchState.changeId, draft: { version: 0, undelivered: [] } } });
  await f.router.settled();
  assert.deepEqual([f.router.switchState('t').toAgent, f.router.switchState('t').outcome], ['agy', 'switched']);
});

test('a same-CLI Claude model switch whose turn ignores interrupt reconnects within one stop grace without double-waiting in close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await busyClaudeRouter(t);
  const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
  await f.interrupted;
  t.mock.timers.tick(750);
  await routing;
  assert.equal(f.fake.closes.length, 1, 'hung query closed without a second 750ms wait in close');
  assert.equal(f.router.snapshot('t').state, 'idle');
  assert.equal(f.router.switchState('t').outcome, 'switched');
});

test('Claude interrupt({ keepQueue: false }) bounds its wait for an unresponsive turn and close() does not wait a second grace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-stop-grace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = fakeSdk({ auto: false, interruptResult: false });
  const baseQuery = fake.sdk.query;
  const interrupted = Promise.withResolvers(), received = Promise.withResolvers();
  fake.sdk.query = spec => {
    const query = baseQuery(spec);
    return { ...query, async interrupt() { await query.interrupt(); interrupted.resolve(); } };
  };
  const session = createClaudeSession({
    cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rt',
    model: 'claude-opus-5-5', effort: 'high', fast: false, env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude') },
  }, event => {
    if (event.type === 'input.receipt' && event.payload.status === 'delivered') received.resolve();
  }, {
    loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'held-1', text: 'hold this turn' });
  await received.promise;

  const stopping = session.interrupt({ keepQueue: false });
  await interrupted.promise;
  t.mock.timers.tick(750);
  await stopping;
  assert.equal(session.snapshot().state, 'running', 'turn stayed running when no result arrived');
  await session.close();
  assert.equal(fake.closes.length, 1, 'close() retired immediately without needing another 750ms tick');
});
