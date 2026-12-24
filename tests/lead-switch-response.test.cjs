const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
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

async function flushMicrotasks() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

function fakeAgyProvider(agySends) {
  return {
    create(spec, emit) {
      let seq = 0;
      return {
        start() {},
        snapshot: () => ({ state: 'idle', events: [], requests: [] }),
        send(input) {
          agySends.push(input);
          emit({ schemaVersion: 1, eventId: `agy-${++seq}`, connectionEpoch: 'ep-agy', provider: 'agy', transport: 'agy-acp',
            projectId: 'p', terminalId: 't', runtimeSessionId: spec.runtimeSessionId, providerSessionId: 'agy-1',
            runId: null, turnId: null, itemId: null, sequence: seq, receivedAtMs: Date.now(), occurredAtMs: null, replay: false,
            type: 'input.receipt', payload: { clientMessageId: input.clientMessageId, status: 'consumed' } });
          return { clientMessageId: input.clientMessageId, status: 'consumed' };
        },
        close() {},
      };
    },
  };
}

async function queuedClaudeSwitch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lead-switch-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = fakeSdk({ auto: false, interruptResult: false });
  fake.sdk.getSessionMessages = async () => [{ type: 'user', uuid: 'm1', session_id: fake.sessionId, message: { content: 'working' } }];
  const baseQuery = fake.sdk.query;
  const interrupted = Promise.withResolvers(), ready = Promise.withResolvers(), events = [], agySends = [], notices = new Set(), delivered = new Map();
  const seats = { conductor: true, roles: [], effective: {}, leadAgent: 'claude', leads: { agy: { model: 'gemini-4-neon', effort: 'high' } } };
  const waitDelivered = id => delivered.get(id) ?? (delivered.set(id, Promise.withResolvers()), delivered.get(id));
  fake.sdk.query = spec => {
    const query = baseQuery(spec);
    return { ...query, async interrupt() { await query.interrupt(); interrupted.resolve(); }, async setModel() {}, async applyFlagSettings() {} };
  };
  const project = { id: 'p', kind: 'local', path: dir };
  const pane = {
    terminalId: 't', projectId: 'p', nativeStructured: true, nativeRuntimeSessionId: null,
    sessionKey: 'sk-1', sessionId: 'sess-1', roleDeliveryId: 'conv-1',
    nativeSpec: { projectId: 'p', terminalId: 't', leadScope: 'scope-1', sessionKey: 'sk-1', kind: 'local' }, status: 'codex', cliActive: true,
  };
  let router;
  const host = createNativeHost({
    sessions: new Map([['t', pane]]), store: { findTerminal: () => ({ project, record: {} }) },
    routing: { seatsInfo: () => seats }, randomUUID, report: assert.ifError,
    hasRoleNotice: (_id, key) => notices.has(`${key.kind}:${key.id}`),
    markRoleNotice: (_id, key) => { notices.add(`${key.kind}:${key.id}`); return true; },
    readLeadHandback: async () => ({ seat: 'backend', title: 'Task', answer: 'done', source: 'finish-role' }),
    get nativeSessions() { return router; }, roleBatchCoalesceMs: 0, everyRoleBatch: () => () => {},
  });
  const claude = {
    facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }) },
    create: (spec, emit) => createClaudeSession(spec, emit, {
      loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
      credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    }),
  };
  const { leadSwitchTarget } = createHostInputs({ routing: { seatsInfo: () => seats } });
  router = createRouter({
    claude, agy: fakeAgyProvider(agySends), settings: { get: () => ({}) },
    resolveSpec: (_id, agent) => ({
      projectId: 'p', terminalId: 't', cwd: dir, agent, owner: 'gui', kind: 'local', model: 'claude-opus-5-5', effort: 'high', fast: false,
      env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude') },
    }),
    chooseSwitchTarget: leadSwitchTarget,
    prepareHandoff: () => ({ handoffFile: require.resolve('../resources/routing/model-routing.md') }),
    settleLeadSwitch: id => host.flushRoleEnds(id),
    emit: e => {
      events.push(e);
      if (e.type === 'routing.updated' && e.payload.observed?.model) ready.resolve();
      if (e.type === 'session.state' && e.payload.state === 'idle') pane.nativeRuntimeSessionId = e.runtimeSessionId;
      if (e.type === 'input.receipt' && e.payload.status === 'delivered') waitDelivered(e.payload.clientMessageId).resolve();
      host.roleInputEvent(pane, e);
    },
  });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  pane.nativeRuntimeSessionId = runtimeSessionId;
  await router.send('t', runtimeSessionId, { clientMessageId: 'm1', text: 'working' }, 'owner');
  await ready.promise;
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'busy' }] } });
  await flushMicrotasks();
  await router.send('t', runtimeSessionId, { clientMessageId: 'q1', text: 'owner follow-up' }, 'owner');
  await waitDelivered('q1').promise;
  const roleId = randomUUID();
  await host.roleEnded(pane, project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  await waitDelivered(roleId).promise;
  const receiptsOf = id => events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === id).map(e => e.payload.status);
  return { fake, seats, router, host, pane, project, roleId, agySends, notices, receiptsOf, interrupted: interrupted.promise };
}

for (const [mode, delayMs] of [['applyRouting', 1500], ['reconcileLead', 3000]]) {
  test(`delayed Claude stop result (${delayMs}ms) with pending role notice and queued owner message preserves both on ${mode}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await queuedClaudeSwitch(t);
    const switching = mode === 'applyRouting'
      ? f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false })
      : (f.seats.leadAgent = 'agy', f.router.reconcileLead('p', new Set(['t'])));
    await f.interrupted;
    await flushMicrotasks();
    t.mock.timers.tick(delayMs);
    await flushMicrotasks();
    assert.equal(f.fake.closes.length, 0, 'interrupt waits past 750ms while other pending inputs exist');
    f.fake.emit({
      type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
      is_error: true, subtype: 'error_during_execution', queued_turn_count: 2, total_cost_usd: 0, modelUsage: {},
    });
    await switching;
    await f.router.settled();
    assert.deepEqual(f.receiptsOf('q1'), ['queued', 'delivered', 'rejected'], 'queued owner message is rejected instead of lost');
    assert.deepEqual(f.receiptsOf(f.roleId), ['queued', 'delivered', 'rejected'], 'unread role notice is rejected instead of lost');
    if (mode === 'applyRouting') {
      await flushMicrotasks();
      assert.equal(f.fake.inputs.length, 4, 'role notice resent once on the new model');
      const retryId = f.fake.inputs[3].uuid;
      assert.notEqual(retryId, f.roleId);
      assert.equal(f.fake.calls.at(-1).options.model, 'claude-sonnet-5-5');
      f.fake.emit({
        type: 'result', uuid: 'res-2', user_message_uuid: retryId, user_message_uuids: [retryId],
        subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
      });
      await flushMicrotasks();
      await f.host.flushRoleEnds('t');
      assert.equal(f.notices.has(`finished:${f.roleId}`), true);
      assert.equal(f.fake.inputs.length, 4);
    } else {
      const { runtimeSessionId, switchState } = f.router.snapshot('t');
      assert.equal(switchState?.phase, 'preparing');
      f.router.answer('t', runtimeSessionId, 'draft', {
        handoff: { changeId: switchState.changeId, draft: { version: 0, undelivered: [{ clientMessageId: 'q1', text: 'owner follow-up' }] } },
      });
      await f.router.settled();
      assert.deepEqual(f.router.snapshot('t').handoff?.draft?.undelivered.map(item => item.clientMessageId), ['q1'], 'owner follow-up survives handoff filter');
      const nextRt = f.router.snapshot('t').runtimeSessionId;
      f.pane.nativeRuntimeSessionId = nextRt;
      await f.router.send('t', nextRt, { clientMessageId: 'owner-next', text: 'continue' }, 'owner');
      await f.host.flushRoleEnds('t');
      await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleId, reason: 'exit', exitCode: 0 });
      assert.equal(f.agySends.filter(item => item.text.includes(f.roleId)).length, 1, 'role notice delivered once to new AGY lead');
    }
  });
}

test('a switch with pending inputs falls back to routeTimeout when result never arrives and close() does not wait again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await queuedClaudeSwitch(t);
  f.seats.leadAgent = 'agy';
  const moving = f.router.reconcileLead('p', new Set(['t']));
  await f.interrupted;
  await flushMicrotasks();
  t.mock.timers.tick(750);
  await flushMicrotasks();
  assert.equal(f.fake.closes.length, 0, 'still waiting past 750ms while other pending inputs exist');
  t.mock.timers.tick(4250);
  await moving;
  assert.equal(f.fake.closes.length, 1, 'router routeTimeout retired the query without a second 750ms wait in close()');
});
