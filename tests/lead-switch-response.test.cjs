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

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
function withinReal(promise, label, ms = 3000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => realClearTimeout(timer));
}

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
  let router;
  const fake = fakeSdk({ auto: false, interruptResult: false });
  t.after(async () => {
    t.mock.timers.reset();
    fake.end();
    try { if (router) await withinReal(router.close(), 'router.close()'); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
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
  router = createRouter({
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
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  await router.send('t', runtimeSessionId, { clientMessageId: 'held-1', text: 'hold this turn' }, 'owner');
  await withinReal(ready.promise, 'busyClaudeRouter ready');
  return { dir, fake, seats, router, interrupted: interrupted.promise };
}

test('a cross-CLI lead switch from a busy Claude turn that ignores interrupt retires within one stop grace without waiting for routeTimeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await busyClaudeRouter(t);
  f.seats.leadAgent = 'agy';
  const moving = f.router.reconcileLead('p', new Set(['t']));
  await withinReal(f.interrupted, 'interrupt');
  t.mock.timers.tick(750);
  await withinReal(moving, 'reconcileLead');
  assert.equal(f.fake.closes.length, 1, 'hung source query closed after one stop grace');
  const { runtimeSessionId, switchState } = f.router.snapshot('t');
  assert.equal(switchState?.phase, 'preparing', 'target warmed immediately after the single stop grace');
  f.router.answer('t', runtimeSessionId, 'draft', { handoff: { changeId: switchState.changeId, draft: { version: 0, undelivered: [] } } });
  await withinReal(f.router.settled(), 'router.settled');
  assert.deepEqual([f.router.switchState('t').toAgent, f.router.switchState('t').outcome], ['agy', 'switched']);
});

test('a same-CLI Claude model switch whose turn ignores interrupt reconnects within one stop grace without double-waiting in close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await busyClaudeRouter(t);
  const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
  await withinReal(f.interrupted, 'interrupt');
  t.mock.timers.tick(750);
  await withinReal(routing, 'applyRouting');
  assert.equal(f.fake.closes.length, 1, 'hung query closed without a second 750ms wait in close');
  assert.equal(f.router.snapshot('t').state, 'idle');
  assert.equal(f.router.switchState('t').outcome, 'switched');
});

test('Claude interrupt({ keepQueue: false }) bounds its wait for an unresponsive turn and close() does not wait a second grace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-stop-grace-'));
  const fake = fakeSdk({ auto: false, interruptResult: false });
  let session;
  t.after(async () => {
    t.mock.timers.reset();
    fake.end();
    try { if (session) await withinReal(session.close(), 'session.close()'); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const baseQuery = fake.sdk.query;
  const interrupted = Promise.withResolvers(), received = Promise.withResolvers();
  fake.sdk.query = spec => {
    const query = baseQuery(spec);
    return { ...query, async interrupt() { await query.interrupt(); interrupted.resolve(); } };
  };
  session = createClaudeSession({
    cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rt',
    model: 'claude-opus-5-5', effort: 'high', fast: false, env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude') },
  }, event => {
    if (event.type === 'input.receipt' && event.payload.status === 'delivered') received.resolve();
  }, {
    loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  await session.start();
  await session.send({ clientMessageId: 'held-1', text: 'hold this turn' });
  await withinReal(received.promise, 'held-1 delivered');

  const stopping = session.interrupt({ keepQueue: false });
  await withinReal(interrupted.promise, 'interrupt');
  t.mock.timers.tick(750);
  await withinReal(stopping, 'stopping');
  assert.equal(session.snapshot().state, 'running', 'turn stayed running when no result arrived');
  await withinReal(session.close(), 'session.close');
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

function claudeRoleSwitchEnv(t, { prefix, historyText, wrapPrompt, onCleanup }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const fake = fakeSdk({ auto: false, interruptResult: false });
  let router;
  t.after(async () => {
    t.mock.timers.reset();
    onCleanup?.();
    fake.end();
    try { if (router) await withinReal(router.close(), 'router.close()'); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  fake.sdk.getSessionMessages = async () => [{ type: 'user', uuid: 'm1', session_id: fake.sessionId, message: { content: historyText } }];
  const baseQuery = fake.sdk.query;
  const interrupted = Promise.withResolvers(), ready = Promise.withResolvers(), events = [], agySends = [], notices = new Set(), delivered = new Map();
  const seats = { conductor: true, roles: [], effective: {}, leadAgent: 'claude', leads: { agy: { model: 'gemini-4-neon', effort: 'high' } } };
  const waitDelivered = id => delivered.get(id) ?? (delivered.set(id, Promise.withResolvers()), delivered.get(id));
  let queryNum = 0;
  fake.sdk.query = spec => {
    const prompt = wrapPrompt ? wrapPrompt(spec.prompt, ++queryNum) : spec.prompt;
    const query = baseQuery({ ...spec, prompt });
    return { ...query, async interrupt() { await query.interrupt(); interrupted.resolve(); }, async setModel() {}, async applyFlagSettings() {} };
  };
  const project = { id: 'p', kind: 'local', path: dir };
  const pane = {
    terminalId: 't', projectId: 'p', nativeStructured: true, nativeRuntimeSessionId: null,
    sessionKey: 'sk-1', sessionId: 'sess-1', roleDeliveryId: 'conv-1',
    nativeSpec: { projectId: 'p', terminalId: 't', leadScope: 'scope-1', sessionKey: 'sk-1', kind: 'local' }, status: 'codex', cliActive: true,
  };
  const host = createNativeHost({
    sessions: new Map([['t', pane]]), store: { findTerminal: () => ({ project, record: {} }) },
    routing: { seatsInfo: () => seats }, randomUUID, report: assert.ifError,
    hasRoleNotice: (_id, key) => notices.has(`${key.kind}:${key.id}`),
    markRoleNotice: (_id, key) => { notices.add(`${key.kind}:${key.id}`); return true; },
    readLeadHandback: async (_s, _p, id) => ({ seat: 'backend', title: `Task ${id}`, answer: `done ${id}`, source: 'finish-role' }),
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
  const receiptsOf = id => events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === id).map(e => e.payload.status);
  // A held message goes out some turns of the event loop after its change.
  const waitInputs = count => new Promise(resolve => {
    if (fake.inputs.length >= count) return resolve();
    const push = fake.inputs.push;
    fake.inputs.push = function (...items) { const length = push.apply(this, items); if (length >= count) resolve(); return length; };
  });
  return { fake, seats, router, host, pane, project, agySends, notices, receiptsOf, waitInputs, waitDelivered, ready: ready.promise, interrupted: interrupted.promise };
}

async function queuedClaudeSwitch(t) {
  const f = claudeRoleSwitchEnv(t, { prefix: 'agx-lead-switch-queue-', historyText: 'working' });
  const { runtimeSessionId } = await f.router.start('t', { agent: 'claude' });
  f.pane.nativeRuntimeSessionId = runtimeSessionId;
  await f.router.send('t', runtimeSessionId, { clientMessageId: 'm1', text: 'working' }, 'owner');
  await withinReal(f.ready, 'm1 ready');
  f.fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'busy' }] } });
  await flushMicrotasks();
  await f.router.send('t', runtimeSessionId, { clientMessageId: 'q1', text: 'owner follow-up' }, 'owner');
  await withinReal(f.waitDelivered('q1').promise, 'q1 delivered');
  const roleId = randomUUID();
  await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  await withinReal(f.waitDelivered(roleId).promise, 'roleId delivered');
  return { ...f, roleId };
}

for (const [mode, delayMs] of [['applyRouting', 1500], ['reconcileLead', 3000]]) {
  test(`delayed Claude stop result (${delayMs}ms) with pending role notice and queued owner message preserves both on ${mode}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await queuedClaudeSwitch(t);
    const switching = mode === 'applyRouting'
      ? f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false })
      : (f.seats.leadAgent = 'agy', f.router.reconcileLead('p', new Set(['t'])));
    await withinReal(f.interrupted, 'interrupt');
    await flushMicrotasks();
    t.mock.timers.tick(delayMs);
    await flushMicrotasks();
    assert.equal(f.fake.closes.length, 0, 'interrupt waits past 750ms while other pending inputs exist');
    f.fake.emit({
      type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
      is_error: true, subtype: 'error_during_execution', queued_turn_count: 2, total_cost_usd: 0, modelUsage: {},
    });
    await withinReal(switching, 'switching');
    await withinReal(f.router.settled(), 'router.settled');
    assert.deepEqual(f.receiptsOf(f.roleId), ['queued', 'delivered', 'rejected'], 'unread role notice is rejected instead of lost');
    if (mode === 'applyRouting') {
      await withinReal(f.waitInputs(5), 'both messages on the new model');
      const [owner, notice] = f.fake.inputs.slice(3), retryId = notice.uuid;
      assert.deepEqual([owner.message.content, String(notice.message.content).includes(f.roleId)], ['owner follow-up', true], 'each is resent once, the owner message first');
      assert.deepEqual([f.receiptsOf('q1').includes('rejected'), new Set(f.fake.inputs.map(({ uuid }) => uuid)).size], [false, 5]);
      assert.notEqual(retryId, f.roleId);
      assert.equal(f.fake.calls.at(-1).options.model, 'claude-sonnet-5-5');
      f.fake.emit({
        type: 'result', uuid: 'res-2', user_message_uuid: retryId, user_message_uuids: [retryId],
        subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
      });
      await flushMicrotasks();
      await f.host.flushRoleEnds('t');
      assert.equal(f.notices.has(`finished:${f.roleId}`), true);
      assert.equal(f.fake.inputs.length, 5);
    } else {
      assert.deepEqual(f.receiptsOf('q1'), ['queued', 'delivered', 'rejected'], 'queued owner message is rejected instead of lost');
      const { runtimeSessionId, switchState } = f.router.snapshot('t');
      assert.equal(switchState?.phase, 'preparing');
      f.router.answer('t', runtimeSessionId, 'draft', {
        handoff: { changeId: switchState.changeId, draft: { version: 0, undelivered: [{ clientMessageId: 'q1', text: 'owner follow-up' }] } },
      });
      await withinReal(f.router.settled(), 'handoff settled');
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
  await withinReal(f.interrupted, 'interrupt');
  await flushMicrotasks();
  t.mock.timers.tick(750);
  await flushMicrotasks();
  assert.equal(f.fake.closes.length, 0, 'still waiting past 750ms while other pending inputs exist');
  t.mock.timers.tick(4250);
  await withinReal(moving, 'reconcileLead routeTimeout');
  assert.equal(f.fake.closes.length, 1, 'router routeTimeout retired the query without a second 750ms wait in close()');
});

async function idleLoneNoticeSwitch(t, delivery) {
  const promptGate = Promise.withResolvers();
  const f = claudeRoleSwitchEnv(t, {
    prefix: 'agx-lead-idle-notice-', historyText: 'done', onCleanup: () => promptGate.resolve(),
    wrapPrompt: (prompt, num) => num === 1 && delivery === 'queued' ? {
      async *[Symbol.asyncIterator]() {
        const iter = prompt[Symbol.asyncIterator]();
        for (let pulled = 0; ; pulled++) {
          if (pulled === 1) await promptGate.promise;
          const step = await iter.next();
          if (step.done) break;
          yield step.value;
        }
      },
    } : prompt,
  });
  const { runtimeSessionId } = await f.router.start('t', { agent: 'claude' });
  f.pane.nativeRuntimeSessionId = runtimeSessionId;
  await f.router.send('t', runtimeSessionId, { clientMessageId: 'm1', text: 'first' }, 'owner');
  await withinReal(f.ready, 'm1 ready');
  f.fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'ok' }] } });
  f.fake.emit({
    type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
  });
  await flushMicrotasks();
  assert.equal(f.router.snapshot('t').state, 'idle');
  const roleA = randomUUID(), roleB = randomUUID();
  await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: roleA, reason: 'exit', exitCode: 0 });
  if (delivery === 'delivered') await withinReal(f.waitDelivered(roleA).promise, 'roleA delivered');
  else await flushMicrotasks();
  return { ...f, roleA, roleB };
}

for (const mode of ['applyRouting', 'reconcileLead']) {
  for (const delivery of ['queued', 'delivered']) {
    for (const delayMs of [200, 1500]) {
      test(`lone idle role notice (${delivery}, ${delayMs}ms) is resent once in order on ${mode}`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        const f = await idleLoneNoticeSwitch(t, delivery);
        const switching = mode === 'applyRouting'
          ? f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false })
          : (f.seats.leadAgent = 'agy', f.router.reconcileLead('p', new Set(['t'])));
        await withinReal(f.interrupted, 'interrupt');
        await flushMicrotasks();
        await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleB, reason: 'exit', exitCode: 0 });
        t.mock.timers.tick(delayMs);
        await flushMicrotasks();
        assert.equal(f.fake.closes.length, 0, 'switch waits for stop result while lone role notice is unread');
        f.fake.emit({
          type: 'result', uuid: 'res-2',
          ...(delivery === 'delivered' ? { user_message_uuid: 'm1', user_message_uuids: ['m1'] } : {}),
          is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
        });
        await withinReal(switching, 'switching');
        await withinReal(f.router.settled(), 'router.settled');
        assert.deepEqual(f.receiptsOf(f.roleA), delivery === 'queued' ? ['queued', 'rejected'] : ['queued', 'delivered', 'rejected']);
        assert.equal(f.notices.has(`finished:${f.roleA}`), false, 'unread lone notice stays unsettled until redelivered');
        if (mode === 'applyRouting') {
          await flushMicrotasks();
          const postInputs = f.fake.inputs.slice(delivery === 'queued' ? 1 : 2);
          assert.equal(postInputs.length, 2, 'roleA and roleB both delivered on new model');
          assert.ok(postInputs[0].message.content.includes(f.roleA), 'roleA stays ahead of roleB');
          assert.ok(postInputs[1].message.content.includes(f.roleB), 'roleB follows roleA');
          assert.notEqual(postInputs[0].uuid, f.roleA, 'retry uses fresh clientMessageId');
          assert.equal(f.fake.calls.at(-1).options.model, 'claude-sonnet-5-5');
          f.fake.emit({
            type: 'result', uuid: 'res-3', user_message_uuid: postInputs[1].uuid,
            user_message_uuids: [postInputs[0].uuid, postInputs[1].uuid],
            subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
          });
          await flushMicrotasks();
          await f.host.flushRoleEnds('t');
          await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleA, reason: 'exit', exitCode: 0 });
          await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleB, reason: 'exit', exitCode: 0 });
          assert.deepEqual([f.notices.has(`finished:${f.roleA}`), f.notices.has(`finished:${f.roleB}`)], [true, true]);
          assert.equal(f.fake.inputs.length, (delivery === 'queued' ? 1 : 2) + 2, 'neither notice is duplicated');
        } else {
          const { runtimeSessionId, switchState } = f.router.snapshot('t');
          assert.equal(switchState?.phase, 'preparing');
          f.router.answer('t', runtimeSessionId, 'draft', { handoff: { changeId: switchState.changeId, draft: { version: 0, undelivered: [] } } });
          await withinReal(f.router.settled(), 'handoff settled');
          const nextRt = f.router.snapshot('t').runtimeSessionId;
          f.pane.nativeRuntimeSessionId = nextRt;
          await f.router.send('t', nextRt, { clientMessageId: 'owner-next', text: 'continue' }, 'owner');
          await f.host.flushRoleEnds('t');
          await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleA, reason: 'exit', exitCode: 0 });
          await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleB, reason: 'exit', exitCode: 0 });
          const roleTexts = f.agySends.filter(item => item.text.includes(f.roleA) || item.text.includes(f.roleB)).map(item => item.text);
          assert.equal(roleTexts.length, 2, 'roleA and roleB each delivered once to AGY');
          assert.ok(roleTexts[0].includes(f.roleA) && roleTexts[1].includes(f.roleB), 'AGY receives roleA before roleB');
        }
      });
    }
  }
}

test('a lone idle role notice that was already consumed still switches within one 750ms stop grace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await idleLoneNoticeSwitch(t, 'delivered');
  f.fake.emit({ type: 'assistant', uuid: 'a2', user_message_uuid: f.roleA, message: { id: 'asst-2', content: [{ type: 'text', text: 'reading' }] } });
  await flushMicrotasks();
  assert.equal(f.notices.has(`finished:${f.roleA}`), true);
  const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
  await withinReal(f.interrupted, 'interrupt');
  t.mock.timers.tick(750);
  await withinReal(routing, 'applyRouting');
  assert.equal(f.fake.closes.length, 1, 'already-consumed notice keeps the 750ms busy-switch bound');
});

for (const delivery of ['queued', 'delivered']) {
  test(`lone idle role notice (${delivery}) that never gets a stop result falls back to routeTimeout cleanly on applyRouting`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await idleLoneNoticeSwitch(t, delivery);
    const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
    await withinReal(f.interrupted, 'interrupt');
    await flushMicrotasks();
    await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleB, reason: 'exit', exitCode: 0 });
    t.mock.timers.tick(750);
    await flushMicrotasks();
    assert.equal(f.fake.closes.length, 0, 'waits past 750ms while lone role notice is unread');
    t.mock.timers.tick(4250);
    await withinReal(routing, 'applyRouting routeTimeout');
    await flushMicrotasks();
    assert.equal(f.fake.closes.length, 1, 'retired at routeTimeout without a second 750ms wait');
    const postInputs = f.fake.inputs.slice(delivery === 'queued' ? 1 : 2);
    if (delivery === 'queued') {
      assert.equal(postInputs.length, 2, 'queued notice and later notice both delivered on replacement');
      assert.ok(postInputs[0].message.content.includes(f.roleA) && postInputs[1].message.content.includes(f.roleB));
    } else {
      assert.equal(postInputs.length, 1, 'uncertain delivered notice never duplicated on replacement');
      assert.ok(postInputs[0].message.content.includes(f.roleB));
      assert.equal(f.notices.has(`finished:${f.roleA}`), true, 'uncertain notice settled on replacement idle');
    }
  });
}

for (const [kind, emitTurnReply] of [
  ['assistant text', fake => fake.emit({ type: 'assistant', uuid: 'a2', message: { id: 'asst-2', content: [{ type: 'text', text: 'partial reply' }] } })],
  ['assistant tool_use', fake => fake.emit({ type: 'assistant', uuid: 'a2', message: { id: 'asst-2', content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.js' } }] } })],
  ['streamed text', fake => {
    fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'asst-2', content: [] } } });
    fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } } });
  }],
  ['streamed tool_use', fake => {
    fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'asst-2', content: [] } } });
    fake.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-1', name: 'Read' } } });
  }],
]) {
  test(`lone role notice with ${kind} without user_message_uuid counts as read: switches in 750ms and never resends`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await idleLoneNoticeSwitch(t, 'delivered');
    emitTurnReply(f.fake);
    await flushMicrotasks();
    assert.equal(f.notices.has(`finished:${f.roleA}`), true, `${kind} marks the turn-starting internal notice consumed`);

    const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
    await withinReal(f.interrupted, 'interrupt');
    t.mock.timers.tick(750);
    await withinReal(routing, 'applyRouting within 750ms');
    await flushMicrotasks();
    assert.equal(f.fake.closes.length, 1, 'stops within 750ms without waiting for routeTimeout');
    assert.equal(f.fake.inputs.length, 2, 'never resends the already-read notice on the new model');
  });
}

test('partial output without user_message_uuid on cross-CLI reconcileLead switches in 750ms and never resends to AGY', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await idleLoneNoticeSwitch(t, 'delivered');
  f.fake.emit({ type: 'assistant', uuid: 'a2', message: { id: 'asst-2', content: [{ type: 'text', text: 'partial reply' }] } });
  await flushMicrotasks();
  assert.equal(f.notices.has(`finished:${f.roleA}`), true);

  f.seats.leadAgent = 'agy';
  const moving = f.router.reconcileLead('p', new Set(['t']));
  await withinReal(f.interrupted, 'interrupt');
  t.mock.timers.tick(750);
  await withinReal(moving, 'reconcileLead within 750ms');
  assert.equal(f.fake.closes.length, 1, 'retires within 750ms');
  const { runtimeSessionId, switchState } = f.router.snapshot('t');
  f.router.answer('t', runtimeSessionId, 'draft', { handoff: { changeId: switchState.changeId, draft: { version: 0, undelivered: [] } } });
  await withinReal(f.router.settled(), 'handoff settled');
  const nextRt = f.router.snapshot('t').runtimeSessionId;
  f.pane.nativeRuntimeSessionId = nextRt;
  await f.router.send('t', nextRt, { clientMessageId: 'owner-next', text: 'continue' }, 'owner');
  await f.host.flushRoleEnds('t');
  assert.equal(f.agySends.filter(item => item.text.includes(f.roleA)).length, 0, 'already-read notice is never resent to AGY');
});

test('partial output without user_message_uuid is not rejected when stop result only acknowledges the previous turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await idleLoneNoticeSwitch(t, 'delivered');
  f.fake.emit({ type: 'assistant', uuid: 'a2', message: { id: 'asst-2', content: [{ type: 'text', text: 'working on roleA' }] } });
  await flushMicrotasks();
  await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: f.roleB, reason: 'exit', exitCode: 0 });
  await withinReal(f.waitDelivered(f.roleB).promise, 'roleB delivered');

  const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
  await withinReal(f.interrupted, 'interrupt');
  await flushMicrotasks();
  f.fake.emit({
    type: 'result', uuid: 'res-2', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await withinReal(routing, 'applyRouting');
  await withinReal(f.router.settled(), 'router.settled');
  await flushMicrotasks();
  assert.deepEqual(f.receiptsOf(f.roleA), ['queued', 'delivered', 'consumed'], 'roleA stays consumed instead of rejected');
  assert.deepEqual(f.receiptsOf(f.roleB), ['queued', 'delivered', 'rejected'], 'unread roleB behind roleA is still rejected and resent');
  const postInputs = f.fake.inputs.slice(3);
  assert.equal(postInputs.length, 1, 'only unread roleB is resent on the new model');
  assert.ok(postInputs[0].message.content.includes(f.roleB));
});

for (const [label, emitLate] of [
  ['previous turn user_message_uuid', fake => fake.emit({
    type: 'assistant', uuid: 'a1-late', user_message_uuid: 'm1',
    message: { id: 'asst-1-late', content: [{ type: 'text', text: 'late m1' }] },
  })],
  ['previous turn message id without uuid', fake => fake.emit({ type: 'assistant', uuid: 'a1-dup', message: { id: 'asst-1', content: [{ type: 'text', text: 'late m1' }] } })],
  ['dangling stream delta without turn message_start', fake => fake.emit({
    type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late chunk' } },
  })],
  ['previous turn stream message_start followed by uuid-less delta', fake => {
    fake.emit({ type: 'stream_event', user_message_uuid: 'm1', event: { type: 'message_start', message: { id: 'asst-1-stream', content: [] } } });
    fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late stream' } } });
  }],
  ['synthetic assistant reply', fake => fake.emit({ type: 'assistant', uuid: 'a-syn', message: { id: 'asst-syn', model: '<synthetic>', content: [{ type: 'text', text: 'err' }] } })],
  ['subagent child reply', fake => fake.emit({ type: 'assistant', uuid: 'a-child', parent_tool_use_id: 'sub-1', message: { id: 'asst-child', content: [{ type: 'text', text: 'child' }] } })],
]) {
  test(`late or non-turn output (${label}) does not mark delivered role notice as read`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = await idleLoneNoticeSwitch(t, 'delivered');
    emitLate(f.fake);
    await flushMicrotasks();
    assert.equal(f.notices.has(`finished:${f.roleA}`), false, `${label} must not mark roleA consumed`);

    const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
    await withinReal(f.interrupted, 'interrupt');
    await flushMicrotasks();
    t.mock.timers.tick(1500);
    await flushMicrotasks();
    assert.equal(f.fake.closes.length, 0, 'still waits past 750ms because roleA is unread');
    f.fake.emit({
      type: 'result', uuid: 'res-2', user_message_uuid: 'm1', user_message_uuids: ['m1'],
      is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
    });
    await withinReal(routing, 'applyRouting');
    await withinReal(f.router.settled(), 'router.settled');
    await flushMicrotasks();
    assert.deepEqual(f.receiptsOf(f.roleA), ['queued', 'delivered', 'rejected']);
    assert.equal(f.fake.inputs.length, 3, 'unread roleA is resent once on the new model');
    assert.ok(f.fake.inputs[2].message.content.includes(f.roleA));
  });
}

test('output arriving before a queued role notice is delivered does not mark it read even after delivery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const promptGate = Promise.withResolvers();
  const f = claudeRoleSwitchEnv(t, {
    prefix: 'agx-lead-pre-deliver-', historyText: 'done', onCleanup: () => promptGate.resolve(),
    wrapPrompt: (prompt, num) => num === 1 ? {
      async *[Symbol.asyncIterator]() {
        const iter = prompt[Symbol.asyncIterator]();
        for (let pulled = 0; ; pulled++) {
          if (pulled === 1) await promptGate.promise;
          const step = await iter.next();
          if (step.done) break;
          yield step.value;
        }
      },
    } : prompt,
  });
  const { runtimeSessionId } = await f.router.start('t', { agent: 'claude' });
  f.pane.nativeRuntimeSessionId = runtimeSessionId;
  await f.router.send('t', runtimeSessionId, { clientMessageId: 'm1', text: 'first' }, 'owner');
  await withinReal(f.ready, 'm1 ready');
  f.fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'ok' }] } });
  f.fake.emit({
    type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
  });
  await flushMicrotasks();
  const roleA = randomUUID();
  await f.host.roleEnded(f.pane, f.project, { type: 'dispatch-end', id: roleA, reason: 'exit', exitCode: 0 });
  await flushMicrotasks();
  // Still queued (not yet delivered): late stream/message begins before delivery.
  f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'asst-pre', content: [] } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'before delivery' } } });
  await flushMicrotasks();
  assert.equal(f.notices.has(`finished:${roleA}`), false);

  promptGate.resolve();
  await withinReal(f.waitDelivered(roleA).promise, 'roleA delivered');
  // Continuation of the pre-delivery stream/message after delivery still must not count.
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'continued' } } });
  f.fake.emit({ type: 'assistant', uuid: 'a-pre', message: { id: 'asst-pre', content: [{ type: 'text', text: 'before delivery continued' }] } });
  await flushMicrotasks();
  assert.equal(f.notices.has(`finished:${roleA}`), false, 'pre-delivery message must not mark roleA read after delivery');

  const routing = f.router.applyRouting('t', { model: 'claude-sonnet-5-5', effort: 'low', fast: false });
  await withinReal(f.interrupted, 'interrupt');
  await flushMicrotasks();
  f.fake.emit({
    type: 'result', uuid: 'res-2', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await withinReal(routing, 'applyRouting');
  await withinReal(f.router.settled(), 'router.settled');
  await flushMicrotasks();
  assert.deepEqual(f.receiptsOf(roleA), ['queued', 'delivered', 'rejected']);
  assert.equal(f.fake.inputs.length, 3, 'roleA resent once on new model');
});
