const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

function makeFixture({ chooseSwitchTarget, resolveSpec, rooms, observeNativeMemory, refreshHandoff, savePendingLeadSwitch, now = () => 100 } = {}) {
  const emitted = [], changedEvents = [], created = [];
  const provider = {
    facts: () => [],
    usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }) },
    create(spec, emit) {
      let state = 'stopped';
      const stream = createEventStream(spec, emit, now);
      const runtime = {
        closes: 0,
        async start() {
          state = 'idle';
          stream.provider(spec.providerSessionId ?? 'prov-' + created.length);
          stream.publish('session.state', { state, reason: null });
          return { providerSessionId: spec.providerSessionId ?? 'prov-' + created.length };
        },
        resume() { return this.start(); },
        send(input) { return { clientMessageId: input.clientMessageId, status: 'delivered' }; },
        interrupt() { return 'interrupted'; },
        answer(id, answer) { return { id, answer }; },
        snapshot() { return { ...stream.snapshot(), state }; },
        async close() { runtime.closes++; state = 'stopped'; },
      };
      created.push({ spec, runtime, stream });
      return runtime;
    },
  };
  const router = createRouter({
    claude: provider, codex: provider,
    settings: { get: () => ({}) },
    resolveSpec: resolveSpec || ((id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, owner: 'gui' })),
    emit: event => emitted.push(event),
    changed: (id, event) => { if (event) changedEvents.push(event); },
    chooseSwitchTarget, rooms, observeNativeMemory, refreshHandoff, savePendingLeadSwitch,
    now,
  });
  return { router, provider, emitted, changedEvents, created };
}

test('router coalesces item.delta per (terminalId, itemId, channel) over ~20ms and flushes synchronously before ordering boundaries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, emitted, changedEvents, created } = makeFixture();
  t.after(() => router.close());
  await router.start('t1', { agent: 'claude' });
  await router.start('t2', { agent: 'claude' });
  const s1 = created[0].stream, s2 = created[1].stream;
  emitted.length = 0; changedEvents.length = 0;

  // Same key burst coalesces into a single egress event after the timer tick.
  s1.turn('turn-1');
  s1.publish('item.delta', { channel: 'text', text: 'Hel' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'text', text: 'lo ' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'text', text: 'world' }, { itemId: 'm1' });
  s2.turn('turn-2');
  s2.publish('item.delta', { channel: 'text', text: 'other-' }, { itemId: 'm1' });
  s2.publish('item.delta', { channel: 'text', text: 'pane' }, { itemId: 'm1' });
  assert.equal(emitted.length, 0, 'deltas stay buffered until coalesce window or boundary');

  t.mock.timers.tick(20);
  assert.deepEqual(
    emitted.map(e => [e.terminalId, e.itemId, e.payload.channel, e.payload.text]),
    [['t1', 'm1', 'text', 'Hello world'], ['t2', 'm1', 'text', 'other-pane']],
  );
  assert.equal(changedEvents.length, 2);

  // Ordering boundaries: different channel, different itemId, upsert, control, turn.completed each flush synchronously before emitting.
  emitted.length = 0;
  s1.publish('item.delta', { channel: 'text', text: 'A' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'text', text: 'B' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'output', text: 'out1' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'output', text: 'out2' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'text', text: 'next' }, { itemId: 'm2' });
  s1.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'final' } }, { itemId: 'm2' });
  s1.publish('item.delta', { channel: 'text', text: 'tail' }, { itemId: 'm3' });
  s1.publish('turn.completed', { status: 'completed' });
  assert.deepEqual(
    emitted.map(e => [e.type, e.itemId, e.payload.channel ?? e.payload.status ?? null, e.payload.text ?? e.payload.content?.text ?? null]),
    [
      ['item.delta', 'm1', 'text', 'AB'],
      ['item.delta', 'm1', 'output', 'out1out2'],
      ['item.delta', 'm2', 'text', 'next'],
      ['item.upsert', 'm2', 'completed', 'final'],
      ['item.delta', 'm3', 'text', 'tail'],
      ['turn.completed', null, 'completed', null],
    ],
  );
  // Sequences remain strictly increasing after coalesced flushes.
  for (let i = 1; i < emitted.length; i++) assert.ok(emitted[i].sequence > emitted[i - 1].sequence);
});

test('router splits coalesced deltas at 262144 chars, flushes on snapshot(), and drops pending timers on close()', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, emitted, created } = makeFixture();
  await router.start('t1', { agent: 'claude' });
  const s1 = created[0].stream;
  emitted.length = 0;

  s1.publish('item.delta', { channel: 'text', text: 'a'.repeat(200000) }, { itemId: 'big' });
  s1.publish('item.delta', { channel: 'text', text: 'b'.repeat(200000) }, { itemId: 'big' });
  assert.equal(emitted.length, 1, 'overflow flushes first batch synchronously before buffering second');
  assert.equal(emitted[0].payload.text.length, 200000);

  // snapshot() flushes pending delta so snapshot content and lastSequence stay exact.
  const snap = router.snapshot('t1');
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].payload.text.length, 200000);
  const item = snap.events.find(e => e.itemId === 'big');
  assert.equal(item.payload.content.text.length, 262144);
  assert.ok(item.payload.content.text.startsWith('a'.repeat(200000) + 'b'.repeat(62144)));

  // Closing discards pending timers with no late emission after close().
  emitted.length = 0;
  s1.publish('item.delta', { channel: 'text', text: 'after-close' }, { itemId: 'drop' });
  await router.close();
  t.mock.timers.tick(50);
  assert.equal(emitted.length, 0);
});

test('router eliminates double snapshotEntry encoding with underlying runtime and keeps reasoning-summary out of 4 MiB cache', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, emitted, created } = makeFixture();
  t.after(() => router.close());
  await router.start('t1', { agent: 'claude' });
  const s1 = created[0].stream;
  s1.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'important reply' } }, { itemId: 'keep' });
  emitted.length = 0;

  const stringify = JSON.stringify;
  let encodeCalls = 0;
  try {
    JSON.stringify = (...args) => { encodeCalls++; return stringify(...args); };
    for (let i = 0; i < 80; i++) s1.publish('item.delta', { channel: 'text', text: 'tok ' }, { itemId: 'ans' });
    // Before timer fires, neither runtime stream nor router stream encoded snapshotEntry for these 80 live deltas.
    assert.equal(encodeCalls, 0);
    t.mock.timers.tick(20);
  } finally { JSON.stringify = stringify; }

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].payload.text, 'tok '.repeat(80));
  assert.ok(encodeCalls <= 3, 'expected single-layer snapshotEntry on the coalesced batch, got ' + encodeCalls);

  // Flooding reasoning-summary must not evict real history from router.snapshot().
  const thought = '想'.repeat(30000);
  for (let i = 0; i < 100; i++) s1.publish('item.delta', { channel: 'reasoning-summary', text: thought, index: 0 }, { itemId: `th-${i % 15}` });
  t.mock.timers.tick(20);
  const items = router.snapshot('t1').events.filter(e => e.type === 'item.upsert');
  assert.deepEqual(items.map(e => e.itemId), ['keep', 'ans']);
});

test('redirectOpening clears retiring when lead returns to original agent (null or same-agent target) and accepts messages', async t => {
  let switchTarget = null;
  const { router, provider, created } = makeFixture({
    chooseSwitchTarget: () => switchTarget,
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
  });
  t.after(() => router.close());

  for (const returnTarget of [null, { agent: 'codex', path: 'native', model: 'A' }]) {
    // Hold openRuntime while switching lead away to claude, then back to codex.
    const create = provider.create, started = Promise.withResolvers();
    provider.create = (...args) => {
      const runtime = create(...args);
      provider.create = create;
      runtime.start = () => { started.resolve(runtime); return new Promise(() => {}); };
      return runtime;
    };
    const opening = router.start('pane', { agent: 'codex' });
    await started.promise;
    switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
    const away = router.reconcileLead('p', new Set(['pane']));
    switchTarget = returnTarget;
    const back = router.reconcileLead('p', new Set(['pane']));
    const { runtimeSessionId } = await opening;
    await Promise.all([away, back]);

    const receipt = await router.send('pane', runtimeSessionId, { clientMessageId: 'msg-' + (returnTarget ? 'same' : 'null'), text: 'hello' }, 'owner');
    assert.equal(receipt.status, 'delivered', 'messages must not be permanently rejected with switch_in_progress');
    assert.equal(created.at(-1).spec.agent, 'codex');
    await router.stop('pane', runtimeSessionId);
  }
});

test('redirectOpening after openRuntime completed clears retiring when lead returns to same agent without tearing down', async t => {
  let switchTarget = null, triggered = false;
  // Trigger reconcileLead re-entrantly during bindHost (hits router.cjs line 1140 after opened() set roomReady).
  const f = makeFixture({
    chooseSwitchTarget: () => switchTarget,
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
  });
  t.after(() => f.router.close());
  const origCreate = f.provider.create;
  f.provider.create = (...args) => {
    const runtime = origCreate(...args);
    runtime.bindHost = () => {
      if (triggered) return;
      triggered = true;
      switchTarget = { agent: 'codex', path: 'native', model: 'A' };
      void f.router.reconcileLead('p', new Set(['pane']));
    };
    return runtime;
  };
  const { runtimeSessionId } = await f.router.start('pane', { agent: 'codex' });
  const receipt = await f.router.send('pane', runtimeSessionId, { clientMessageId: 'after-open', text: 'works' }, 'owner');
  assert.equal(receipt.status, 'delivered');
});

test('redirectOpening re-reads target after await applyRouting and recovers when switch away and back aborts it', async t => {
  for (const returnTarget of [null, { agent: 'codex', path: 'native', model: 'A' }]) {
    let switchTarget = null;
    const f = makeFixture({
      chooseSwitchTarget: () => switchTarget,
      resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
    });
    t.after(() => f.router.close());

    const origCreate = f.provider.create;
    const firstOpened = Promise.withResolvers(), reconnectStarted = Promise.withResolvers(), reconnectGate = Promise.withResolvers();
    let count = 0;
    f.provider.create = (...args) => {
      const runtime = origCreate(...args);
      const index = count++;
      if (index === 0) {
        runtime.start = () => { firstOpened.resolve(); return new Promise(() => {}); };
      } else if (index === 1) {
        const start = runtime.start.bind(runtime);
        runtime.start = async () => { reconnectStarted.resolve(); await reconnectGate.promise; return start(); };
      }
      return runtime;
    };

    const opening = f.router.start('pane', { agent: 'codex' });
    await firstOpened.promise;

    // Non-null target while opening enters redirectOpening -> retireForSwitch -> await applyRouting(model: 'B').
    await f.router.applyRouting('pane', { model: 'B' });
    await reconnectStarted.promise;

    // While redirectOpening is awaiting applyRouting, switch lead away to claude and back to codex.
    switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
    const away = f.router.reconcileLead('p', new Set(['pane']));
    switchTarget = returnTarget;
    const back = f.router.reconcileLead('p', new Set(['pane']));
    reconnectGate.resolve();

    const { runtimeSessionId } = await opening;
    await Promise.all([away, back]);

    const receipt = await f.router.send('pane', runtimeSessionId, { clientMessageId: 'msg-recover', text: 'hello' }, 'owner');
    assert.equal(receipt.status, 'delivered', 'aborted redirectOpening must recover usable session instead of permanent switch_in_progress');
    assert.equal(f.created.at(-1).spec.agent, 'codex');
  }
});

test('redirectOpening after openRuntime keeps live record when aborted back to same route', async t => {
  let switchTarget = null, triggered = false;
  const applyGate = Promise.withResolvers(), applyEntered = Promise.withResolvers();
  const f = makeFixture({
    chooseSwitchTarget: () => switchTarget,
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
  });
  t.after(() => f.router.close());
  const origCreate = f.provider.create;
  f.provider.create = (...args) => {
    const runtime = origCreate(...args);
    runtime.applyRouting = async () => { applyEntered.resolve(); await applyGate.promise; return { ok: true }; };
    runtime.bindHost = () => {
      if (triggered) return;
      triggered = true;
      void f.router.applyRouting('pane', { model: 'B' });
    };
    return runtime;
  };

  const opening = f.router.start('pane', { agent: 'codex' });
  const entered = await Promise.race([applyEntered.promise.then(() => true), opening.then(() => false)]);
  assert.equal(entered, true, 'live record must attempt in-place applyRouting instead of forcing retiring=true');
  switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
  const away = f.router.reconcileLead('p', new Set(['pane']));
  switchTarget = null;
  const back = f.router.reconcileLead('p', new Set(['pane']));
  applyGate.resolve();

  const { runtimeSessionId } = await opening;
  await Promise.all([away, back]);
  assert.equal(f.created.length, 1, 'live record should clear retiring without tearing down when route returns unchanged');
  const receipt = await f.router.send('pane', runtimeSessionId, { clientMessageId: 'live-ok', text: 'ok' }, 'owner');
  assert.equal(receipt.status, 'delivered');
});

test('newConversation with reroute flushes buffered deltas before closing and preserves them in room snapshot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const memory = [], commits = [];
  const handoffGate = Promise.withResolvers(), handoffEntered = Promise.withResolvers();
  let handoffCalls = 0;
  const rooms = {
    observe() {},
    commit(source, target, at, meta) { commits.push({ source, target, meta }); },
  };
  const f = makeFixture({
    rooms,
    observeNativeMemory: (_spec, event) => { if (event.type === 'item.delta') memory.push(event.payload.text); },
    refreshHandoff: async () => {
      handoffCalls++;
      if (handoffCalls === 2) { handoffEntered.resolve(); await handoffGate.promise; }
    },
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
  });
  t.after(() => f.router.close());

  const { runtimeSessionId } = await f.router.start('t1', { agent: 'codex' });
  const s1 = f.created[0].stream;
  f.emitted.length = 0;

  // Emit a live delta right after switches.route announces phase='switching' and right before rerouted newConversation calls retireForSwitch(previous).
  let injected = false;
  const origEmit = f.emitted.push.bind(f.emitted);
  f.emitted.push = (...items) => {
    const res = origEmit(...items);
    if (!injected && items.some(e => e.type === 'switch.updated' && e.payload.phase === 'switching')) {
      injected = true;
      s1.turn('turn-1');
      s1.publish('item.delta', { channel: 'text', text: 'keep-' }, { itemId: 'm1' });
      s1.publish('item.delta', { channel: 'text', text: 'me' }, { itemId: 'm1' });
    }
    return res;
  };

  const startingNew = f.router.newConversation('t1', runtimeSessionId);
  await handoffEntered.promise;
  // Route change during /new forces retry with reroute -> retireForSwitch(previous) -> closeRecord(previous, true).
  await f.router.applyRouting('t1', { model: 'B' });
  handoffGate.resolve();
  await startingNew;

  assert.equal(injected, true);
  assert.deepEqual(memory, ['keep-', 'me'], 'deltas were accepted into memory before retireForSwitch');
  const deltas = f.emitted.filter(e => e.runtimeSessionId === runtimeSessionId && e.type === 'item.delta');
  assert.deepEqual(deltas.map(e => e.payload.text), ['keep-me'], 'buffered text must flush once before rerouted close');
  assert.ok(
    commits.at(-1)?.meta.snapshot?.entries?.some(entry => entry.blocks?.some(b => b.text === 'keep-me')),
    'room snapshot must retain flushed delta text',
  );

  const countBeforeTick = f.emitted.length;
  t.mock.timers.tick(50);
  assert.equal(f.emitted.length, countBeforeTick, 'no late emission or leaked timer after rerouted newConversation');
});

test('buffered delta flushes consistently on timer without silent drop when record starts reconnecting, and empty deltas are omitted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closeGate = Promise.withResolvers();
  const f = makeFixture({
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, owner: 'gui' }),
  });
  t.after(() => { closeGate.resolve(); return f.router.close(); });
  await f.router.start('t1', { agent: 'codex' });
  const s1 = f.created[0].stream;
  const origClose = f.created[0].runtime.close.bind(f.created[0].runtime);
  f.created[0].runtime.close = async () => { await closeGate.promise; return origClose(); };
  f.emitted.length = 0;

  // Empty delta is never emitted.
  s1.publish('item.delta', { channel: 'text', text: '' }, { itemId: 'empty' });
  t.mock.timers.tick(25);
  assert.equal(f.emitted.length, 0, 'empty delta must not emit');

  // Buffer a live delta, then disconnect into auto-reconnect (sets record.reconnecting = true without publishing session.state).
  s1.turn('turn-1');
  s1.publish('item.delta', { channel: 'text', text: 'before-drop' }, { itemId: 'm1' });
  assert.equal(f.emitted.length, 0);
  s1.publish('session.state', { state: 'disconnected', reason: 'lost' });

  // Timer tick must not silently discard already-accepted text; text must be emitted exactly once.
  t.mock.timers.tick(25);
  const deltas = f.emitted.filter(e => e.type === 'item.delta');
  assert.deepEqual(deltas.map(e => e.payload.text), ['before-drop']);

  // Calling snapshot() afterwards must not duplicate it.
  const snap = f.router.snapshot('t1');
  assert.equal(snap.events.find(e => e.itemId === 'm1')?.payload.content.text, 'before-drop');
  assert.equal(f.emitted.filter(e => e.type === 'item.delta').length, 1);

  closeGate.resolve();
});

test('stop() flushes buffered and close-time tail deltas in order before returning and emits nothing afterward', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = makeFixture();
  t.after(() => f.router.close());
  const { runtimeSessionId } = await f.router.start('t1', { agent: 'claude' });
  const { runtime, stream: s1 } = f.created[0];
  const closeGate = Promise.withResolvers();
  runtime.close = async () => {
    s1.publish('item.delta', { channel: 'text', text: 'tail-1' }, { itemId: 'm1' });
    await closeGate.promise;
    s1.publish('item.delta', { channel: 'text', text: 'tail-2' }, { itemId: 'm1' });
  };
  f.emitted.length = 0;

  s1.turn('turn-1');
  s1.publish('item.delta', { channel: 'text', text: 'head-' }, { itemId: 'm1' });
  s1.publish('item.delta', { channel: 'text', text: 'part' }, { itemId: 'm1' });

  const stopping = f.router.stop('t1', runtimeSessionId);
  closeGate.resolve();
  await stopping;

  // All accepted text (before and during close) must already be emitted in order before stop() returns.
  const beforeTick = f.emitted.filter(e => e.type === 'item.delta');
  assert.equal(beforeTick.map(e => e.payload.text).join(''), 'head-parttail-1tail-2');
  for (let i = 1; i < f.emitted.length; i++) assert.ok(f.emitted[i].sequence > f.emitted[i - 1].sequence);

  // After stop() returns, neither timer ticks nor late runtime callbacks may emit anything.
  const countAtStop = f.emitted.length;
  s1.publish('item.delta', { channel: 'text', text: 'late-after-stop' }, { itemId: 'm1' });
  t.mock.timers.tick(50);
  assert.equal(f.emitted.length, countAtStop, 'stop() must leave no pending timer or post-stop emission');
});

test('stop() during redirectOpening (entry 1226) does not resurrect a new runtime and keeps session stopped', async t => {
  const f = makeFixture({
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
  });
  t.after(() => f.router.close());
  const origCreate = f.provider.create;
  const firstOpened = Promise.withResolvers(), reconnectStarted = Promise.withResolvers(), reconnectGate = Promise.withResolvers();
  let count = 0;
  f.provider.create = (...args) => {
    const runtime = origCreate(...args);
    const index = count++;
    if (index === 0) {
      runtime.start = () => { firstOpened.resolve(); return new Promise(() => {}); };
    } else if (index === 1) {
      const start = runtime.start.bind(runtime);
      runtime.start = async () => { reconnectStarted.resolve(); await reconnectGate.promise; return start(); };
    }
    return runtime;
  };

  const opening = f.router.start('pane', { agent: 'codex' });
  await firstOpened.promise;
  await f.router.applyRouting('pane', { model: 'B' });
  await reconnectStarted.promise;

  const rs0 = f.router.snapshot('pane').runtimeSessionId;
  const stopping = f.router.stop('pane', rs0);
  reconnectGate.resolve();
  await stopping;
  await assert.rejects(opening, /session_closed/);

  assert.equal(f.created.length, 2, 'stop must not spawn a third runtime to resurrect the stopped session');
  assert.deepEqual(f.created.map(c => c.runtime.closes), [1, 1]);
  assert.equal(await f.router.applyRouting('pane', { model: 'C' }), null);
  assert.equal(f.created.length, 2, 'subsequent applyRouting must not resurrect a stopped session');
  await assert.rejects(f.router.send('pane', rs0, { clientMessageId: 'after-stop', text: 'no' }, 'owner'), /session_closed/);
  assert.deepEqual(
    await f.router.send('pane', rs0, { clientMessageId: 'sys-stop', text: 'no' }, 'system'),
    { status: 'rejected', reason: 'session_closed' },
  );

  const reopened = await f.router.start('pane', { agent: 'codex' });
  assert.equal((await f.router.send('pane', reopened.runtimeSessionId, { clientMessageId: 'ok', text: 'hi' }, 'owner')).status, 'delivered');
});

test('a stop() that fails before anything closes leaves the session usable and can be tried again', async t => {
  let switchTarget = null, saveFails = false;
  const f = makeFixture({
    chooseSwitchTarget: () => switchTarget,
    savePendingLeadSwitch: () => { if (saveFails) throw new Error('disk_full'); },
  });
  t.after(() => { saveFails = false; return f.router.close(); });
  const { runtimeSessionId } = await f.router.start('pane', { agent: 'codex' });
  const origCreate = f.provider.create, targetStarted = Promise.withResolvers();
  f.provider.create = (...args) => {
    const runtime = origCreate(...args);
    runtime.start = () => { targetStarted.resolve(); return new Promise(() => {}); };
    return runtime;
  };
  switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
  void f.router.reconcileLead('p', new Set(['pane']));
  await targetStarted.promise;

  saveFails = true;
  await assert.rejects(f.router.stop('pane', runtimeSessionId), /disk_full/);
  const refused = await f.router.send('pane', runtimeSessionId, { clientMessageId: 'm1', text: 'hi' }, 'system');
  assert.notEqual(refused.reason, 'session_closed', 'a session that did not stop is not told as closed');
  saveFails = false;
  await f.router.stop('pane', runtimeSessionId);
  assert.equal(f.created[0].runtime.closes, 1, 'the second stop closes the session');
  const after = await f.router.send('pane', runtimeSessionId, { clientMessageId: 'm2', text: 'hi' }, 'system');
  assert.deepEqual(after, { status: 'rejected', reason: 'session_closed' });
});

test('stop() during redirectOpening after openRuntime (entry 1239) does not resurrect a new runtime', async t => {
  let triggered = false;
  const applyGate = Promise.withResolvers(), applyEntered = Promise.withResolvers();
  const f = makeFixture({
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
  });
  t.after(() => f.router.close());
  const origCreate = f.provider.create;
  f.provider.create = (...args) => {
    const runtime = origCreate(...args);
    runtime.applyRouting = async () => { applyEntered.resolve(); await applyGate.promise; return { ok: true }; };
    runtime.bindHost = () => {
      if (triggered) return;
      triggered = true;
      void f.router.applyRouting('pane', { model: 'B' });
    };
    return runtime;
  };

  const opening = f.router.start('pane', { agent: 'codex' });
  await applyEntered.promise;

  const rs0 = f.router.snapshot('pane').runtimeSessionId;
  const stopping = f.router.stop('pane', rs0);
  applyGate.resolve();
  await stopping;
  await assert.rejects(opening, /session_closed/);

  assert.equal(f.created.length, 1, 'stop during in-place redirectOpening must not spawn a replacement runtime');
  assert.deepEqual(f.created.map(c => c.runtime.closes), [1]);
  assert.equal(await f.router.applyRouting('pane', { model: 'C' }), null);
  assert.equal(f.created.length, 1);
  await assert.rejects(f.router.send('pane', rs0, { clientMessageId: 'after-stop', text: 'no' }, 'owner'), /session_closed/);
});

test('router.close() during redirectOpening rejects start() with session_closed instead of returning a closed session id', async () => {
  for (const afterOpen of [false, true]) {
    let triggered = false, count = 0;
    const entered = Promise.withResolvers(), gate = Promise.withResolvers(), firstOpened = Promise.withResolvers();
    const f = makeFixture({
      resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, model: 'A', owner: 'gui' }),
    });
    const origCreate = f.provider.create;
    f.provider.create = (...args) => {
      const runtime = origCreate(...args);
      const index = count++;
      if (!afterOpen) {
        if (index === 0) runtime.start = () => { firstOpened.resolve(); return new Promise(() => {}); };
        else if (index === 1) {
          const start = runtime.start.bind(runtime);
          runtime.start = async () => { entered.resolve(); await gate.promise; return start(); };
        }
      } else {
        runtime.applyRouting = async () => { entered.resolve(); await gate.promise; return { ok: true }; };
        runtime.bindHost = () => {
          if (triggered) return;
          triggered = true;
          void f.router.applyRouting('pane', { model: 'B' });
        };
      }
      return runtime;
    };

    const opening = f.router.start('pane', { agent: 'codex' });
    if (!afterOpen) {
      await firstOpened.promise;
      await f.router.applyRouting('pane', { model: 'B' });
    }
    await entered.promise;
    const closing = f.router.close();
    gate.resolve();
    await closing;
    await assert.rejects(opening, /session_closed/);
    assert.equal(f.router.has('pane'), false);
    assert.ok(f.created.every(c => c.runtime.closes === 1));
  }
});

test('router historyPage refreshes LRU on registerExternalCursor hits, recovers missing ext: UUID cursors and propagates connection errors', async t => {
  const loads = [];
  let startCursor = 'raw-0', nextToReturn = 'raw-1', failLoad = null;
  const f = makeFixture({
    resolveSpec: (id, agent) => ({ projectId: 'p', terminalId: id, cwd: '/fake', agent, owner: 'gui' }),
  });
  t.after(() => f.router.close());
  const origCreate = f.provider.create;
  f.provider.create = (...args) => {
    const runtime = origCreate(...args);
    runtime.historyCursor = () => startCursor;
    runtime.loadOlderHistory = async ({ cursor, limit }) => {
      loads.push({ cursor, limit });
      if (failLoad) throw failLoad;
      return {
        events: [{ type: 'item.upsert', itemId: `ev-${cursor}`, turnId: 't1', payload: { kind: 'agent-message', status: 'completed', content: { text: cursor } } }],
        nextCursor: nextToReturn,
      };
    };
    return runtime;
  };
  const { runtimeSessionId } = await f.router.start('t1', { agent: 'codex' });
  const snap0 = f.router.snapshot('t1');
  assert.match(snap0.historyCursor, /^ext:/);
  const firstToken = snap0.historyCursor;

  // Register 255 more distinct cursors (raw-1 .. raw-255), filling the 256-entry table.
  const tokens = [firstToken];
  let cur = firstToken;
  for (let i = 1; i <= 255; i++) {
    nextToReturn = `raw-${i}`;
    const page = await f.router.historyPage('t1', runtimeSessionId, { cursor: cur, limit: 20 });
    assert.match(page.historyCursor, /^ext:/);
    tokens.push(page.historyCursor);
    cur = page.historyCursor;
  }
  // Re-registering 'raw-0' via snapshot() hits byValue cache and must refresh its LRU position!
  assert.equal(f.router.snapshot('t1').historyCursor, firstToken);
  // Adding raw-256 must now evict tokens[1] (raw-1), NOT firstToken (raw-0).
  nextToReturn = 'raw-256';
  await f.router.historyPage('t1', runtimeSessionId, { cursor: cur, limit: 20 });

  // firstToken still maps directly to raw-0 (and tokens[2] still maps to raw-2).
  startCursor = 'provider-start';
  nextToReturn = 'raw-next';
  loads.length = 0;
  const hitFirst = await f.router.historyPage('t1', runtimeSessionId, { cursor: firstToken, limit: 20 });
  assert.deepEqual(loads, [{ cursor: 'raw-0', limit: 20 }], 'LRU-refreshed token must not be evicted');
  assert.equal(hitFirst.events[0].itemId, 'ev-raw-0');

  // Evicted tokens[1] (UUID ext: token) recovers from the session's current provider start cursor!
  loads.length = 0;
  const recovered = await f.router.historyPage('t1', runtimeSessionId, { cursor: tokens[1], limit: 20 });
  assert.deepEqual(loads, [{ cursor: 'provider-start', limit: 20 }]);
  assert.equal(recovered.events[0].itemId, 'ev-provider-start');
  assert.equal(recovered.hasEarlier, true);
  assert.match(recovered.historyCursor, /^ext:/);

  // Unknown ext:<uuid> recovers the same way; when provider start cursor is null, returns empty without error.
  loads.length = 0;
  const unknownUuid = 'ext:00000000-0000-4000-8000-000000000001';
  const recoveredUnknown = await f.router.historyPage('t1', runtimeSessionId, { cursor: unknownUuid, limit: 20 });
  assert.deepEqual(loads, [{ cursor: 'provider-start', limit: 20 }]);
  assert.equal(recoveredUnknown.events[0].itemId, 'ev-provider-start');

  // Real connection error still propagates during recovery.
  failLoad = Object.assign(new Error('disconnected'), { code: 'disconnected' });
  await assert.rejects(f.router.historyPage('t1', runtimeSessionId, { cursor: unknownUuid, limit: 20 }), /disconnected/);
  failLoad = null;

  // When provider has no start cursor left, missing ext:<uuid> resolves cleanly as exhausted.
  startCursor = null;
  const empty = await f.router.historyPage('t1', runtimeSessionId, { cursor: unknownUuid, limit: 20 });
  assert.deepEqual(empty, { runtimeSessionId, events: [], historyCursor: null, hasEarlier: false });

  // Forged malformed ext: cursor is still rejected.
  await assert.rejects(f.router.historyPage('t1', runtimeSessionId, { cursor: 'ext:forged-cursor', limit: 20 }), /无效的历史游标/);
});
