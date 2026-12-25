// Cross-session main-process event batching, preload decoding and budgeted store updates:
// keeps per-session order, immediate urgent delivery without overtaking earlier session events, clean flush on close,
// hidden-window delivery, reload deduplication, single completion observation and short budgeted frames.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEventBatcher, EVENT_BATCH_MS, EVENT_QUIET_MS } = require('../electron/features/native-session/event-batcher.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const makeEvent = (terminalId, sequence, type, payload, itemId = 'a1') => ({
  schemaVersion: 1, eventId: `${terminalId}-${sequence}`, sequence, connectionEpoch: 'e',
  provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId, runtimeSessionId: `rs-${terminalId}`,
  providerSessionId: null, runId: null, turnId: 'turn', itemId,
  receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload,
});
const delta = (terminalId, sequence, text) => makeEvent(terminalId, sequence, 'item.delta', { channel: 'text', text });

function preloadBridge() {
  const listeners = new Map(), sent = [];
  let api;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: {
      on: (channel, fn) => listeners.set(channel, [...listeners.get(channel) ?? [], fn]),
      removeListener: (channel, fn) => {
        const left = (listeners.get(channel) ?? []).filter(each => each !== fn);
        if (left.length) listeners.set(channel, left); else listeners.delete(channel);
      },
    },
  });
  const send = (channel, payload) => {
    sent.push([channel, payload]);
    for (const fn of [...listeners.get(channel) ?? []]) fn({}, payload);
  };
  return { api, listeners, sent, send };
}

test('cross-session events gather over ~16 ms, keep mixed-session order, send immediately after quiet, and cap IPC rate', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { api, listeners, sent, send } = preloadBridge();
  const emit = createEventBatcher({ send });
  const received = [];
  const stop = api.nativeSession.onEvent(event => received.push(`${event.terminalId}:${event.sequence}`));
  t.after(() => { stop(); emit.close(); });

  // First event after quiet goes out immediately on native:event.
  emit(delta('t1', 1, 'a'));
  assert.deepEqual(sent.map(([ch]) => ch), ['native:event']);
  assert.deepEqual(received, ['t1:1']);

  // Mixed sessions within the 16 ms window gather into one native:events batch in exact order.
  t.mock.timers.tick(2);
  emit(delta('t2', 1, 'b'));
  emit(delta('t1', 2, 'c'));
  emit(delta('t3', 1, 'd'));
  emit(delta('t2', 2, 'e'));
  assert.equal(sent.length, 1, 'queued until the 16 ms window closes');
  t.mock.timers.tick(EVENT_BATCH_MS);
  assert.deepEqual(sent.map(([ch]) => ch), ['native:event', 'native:events']);
  assert.deepEqual(received, ['t1:1', 't2:1', 't1:2', 't3:1', 't2:2']);

  // Quiet spell restores immediate single-event delivery.
  t.mock.timers.tick(EVENT_QUIET_MS);
  emit(delta('t4', 1, 'f'));
  assert.equal(sent.at(-1)[0], 'native:event');
  assert.equal(received.at(-1), 't4:1');

  // Six projects streaming every 20 ms for 1 second produce <= 60 IPC messages and lose nothing.
  sent.length = 0; received.length = 0;
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  const seq = Object.fromEntries(ids.map(id => [id, 10]));
  for (let ms = 0; ms < 1000; ms += 5) {
    for (let i = 0; i < ids.length; i++) {
      if ((ms + i * 3) % 20 === 0) emit(delta(ids[i], ++seq[ids[i]], 'x'));
    }
    t.mock.timers.tick(5);
  }
  t.mock.timers.tick(EVENT_BATCH_MS);
  assert.ok(sent.length <= 60, `expected <= 60 IPC messages/sec, got ${sent.length}`);
  for (const id of ids) {
    const mine = received.filter(item => item.startsWith(`${id}:`)).map(item => Number(item.split(':')[1]));
    assert.deepEqual(mine, Array.from({ length: seq[id] - 10 }, (_, k) => k + 11), `strict order for ${id}`);
  }

  // Unsubscribing mid-batch stops further events in that batch and tears down both channels on last leave.
  const mid = [];
  let stopMid;
  stopMid = api.nativeSession.onEvent(event => { mid.push(event.sequence); stopMid(); });
  send('native:events', [delta('t1', 99, '1'), delta('t1', 100, '2')]);
  assert.deepEqual(mid, [99]);
  stop();
  assert.deepEqual([listeners.has('native:event'), listeners.has('native:events')], [false, false]);
});

test('a view that fails on one event of a batch costs no other event, and its error is still reported', () => {
  const { api, send } = preloadBridge(), seen = [], failures = [], report = globalThis.queueMicrotask;
  globalThis.queueMicrotask = task => { try { task(); } catch (error) { failures.push(error.message); } };
  try {
    api.nativeSession.onEvent(event => { if (event.sequence === 2) throw new Error('broken view'); seen.push(event.sequence); });
    api.nativeSession.onEvent(event => seen.push(`second ${event.sequence}`));
    send('native:events', [delta('t1', 1, 'a'), delta('t1', 2, 'b'), delta('t2', 3, 'c')]);
  } finally { globalThis.queueMicrotask = report; }
  assert.deepEqual(seen, [1, 'second 1', 'second 2', 3, 'second 3']);
  assert.deepEqual(failures, ['broken view']);
});

test('urgent events flush earlier queued events first and never overtake their own session', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { api, sent, send } = preloadBridge();
  const emit = createEventBatcher({ send });
  const received = [];
  const stop = api.nativeSession.onEvent(event => received.push(`${event.terminalId}:${event.sequence}:${event.type}`));
  t.after(() => { stop(); emit.close(); });

  emit(delta('t1', 1, 'quiet-first'));
  const urgentCases = [
    ['request.opened', { requestId: 'r1', kind: 'question', blocking: true, title: 'Q', preview: null, actions: [], providerData: null }],
    ['request.resolved', { requestId: 'r1', resolution: 'answered', reason: null }],
    ['turn.completed', { status: 'completed', error: null }],
    ['error', { code: 'e', message: 'boom', retryable: false, willRetry: false, stage: 'turn' }],
  ];
  let seq1 = 1, seq2 = 0;
  for (const [type, payload] of urgentCases) {
    sent.length = 0; received.length = 0;
    const a = ++seq1, b = ++seq2, c = ++seq1, u = ++seq1;
    emit(delta('t1', a, 'one'));
    emit(delta('t2', b, 'other'));
    emit(delta('t1', c, 'two'));
    assert.equal(sent.length, 0);
    emit(makeEvent('t1', u, type, payload, null));
    assert.deepEqual(sent.map(([ch]) => ch), ['native:events', 'native:event'], `${type} flushes batch then sends single urgent`);
    assert.deepEqual(received, [
      `t1:${a}:item.delta`, `t2:${b}:item.delta`, `t1:${c}:item.delta`, `t1:${u}:${type}`,
    ], `${type} never overtakes earlier t1 events`);
    t.mock.timers.tick(EVENT_BATCH_MS);
    assert.equal(sent.length, 2, `${type} leaves no duplicate timer flush`);
  }
});

test('close with waiting events flushes them without loss, stops timers, and router completion fires once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { api, sent, send } = preloadBridge();
  const decoded = [];
  const stop = api.nativeSession.onEvent(event => decoded.push(event));
  t.after(stop);

  // Direct batcher close flushes waiting events and ignores later emits.
  const emit = createEventBatcher({ send });
  emit(delta('t1', 1, 'first'));
  emit(delta('t1', 2, 'waiting-a'));
  emit(delta('t2', 1, 'waiting-b'));
  assert.equal(decoded.length, 1);
  emit.close();
  assert.deepEqual(decoded.map(e => `${e.terminalId}:${e.sequence}`), ['t1:1', 't1:2', 't2:1']);
  emit(delta('t1', 3, 'after-close'));
  t.mock.timers.tick(100);
  assert.equal(decoded.length, 3, 'no timer fires and no post-close events leak');

  // End-to-end router stop/forget and close flush pending deltas and observe turn completion once.
  sent.length = 0; decoded.length = 0;
  let streamRef;
  const structured = [];
  const project = { id: 'p1', kind: 'local', path: '/repo' };
  const runtime = {
    facts: () => [], usage: { summary: () => ({}) },
    create(spec, onEvent) {
      streamRef = createEventStream(spec, onEvent);
      let state = 'idle';
      return {
        async start() { state = 'idle'; streamRef.publish('session.state', { state, reason: null }); return { providerSessionId: 'ps-1' }; },
        snapshot: () => ({ ...streamRef.snapshot(), state }),
        async close() { state = 'stopped'; },
      };
    },
  };
  const deps = {
    sessions: new Map(), nativeSpecs: new Map(), store: { findTerminal: () => ({ project, record: project }), setRestore() {} },
    send, scheduleState() {}, broadcast() {}, report: err => { throw err; },
    structuredEvent: (_id, event) => structured.push(event),
    nativeSpec: id => ({ owner: 'gui', projectId: 'p1', terminalId: id, agent: 'codex', runtimeSessionId: `rt-${id}`, cwd: '/repo', kind: 'local' }),
    adapterOf: () => ({ nativePolicy: { transport: 'codex-app-server', path: 'native', observationCommands: [] } }),
    routing: { seatsInfo: () => ({ conductor: false }), leadOptions: () => null, launch: () => ({}), endSession() {} },
    randomUUID: () => 'u1', writeSeatMap: () => '', startupNote: () => '', READING_NOTE: '', handoffFile: () => '', path: require('node:path'),
    findProject: () => project,
  };
  const router = createRouter({
    ...createNativeHost(deps).nativeRouterOptions(null, runtime, runtime, {}),
    settings: { get: () => ({}) }, claude: runtime, codex: runtime, resolveSpec: deps.nativeSpec, prepareConversation: () => () => {},
  });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t1', { agent: 'codex' });
  streamRef.publish('item.delta', { channel: 'text', text: 'tail-' }, { itemId: 'm1' });
  streamRef.publish('item.delta', { channel: 'text', text: 'chunk' }, { itemId: 'm1' });
  streamRef.publish('turn.completed', { status: 'completed', error: null });
  assert.equal(structured.filter(e => e.type === 'turn.completed').length, 1, 'completion observed once');
  assert.equal(decoded.filter(e => e.type === 'item.delta').map(e => e.payload.text).join(''), 'tail-chunk');
  // Delta still waiting when session stops/closes is drained and flushed immediately.
  streamRef.publish('item.delta', { channel: 'text', text: 'final-before-close' }, { itemId: 'm2' });
  await router.stop('t1', runtimeSessionId);
  assert.ok(decoded.some(e => e.itemId === 'm2' && e.payload.text === 'final-before-close'), 'waiting delta flushed on stop');
  await router.close();
});

test('a window that is gone as the app closes keeps nothing of the closing from being done', () => {
  let gone = false; const sent = [];
  const emit = createEventBatcher({ send: (channel, payload) => { if (gone) throw new Error('Object has been destroyed'); sent.push([channel, payload]); }, now: () => 1000 });
  emit(delta('t1', 1, 'a')); emit(delta('t1', 2, 'b'));
  gone = true;
  assert.doesNotThrow(() => emit.close());
  gone = false; emit(delta('t1', 3, 'c'));
  assert.equal(sent.length, 1, 'nothing is sent once it is closed');
});

test('hidden window takes every batched and urgent event without animation frames, and reload drops duplicates', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { api, send } = preloadBridge();
  const emit = createEventBatcher({ send });
  const frames = new Map();
  let asked = 0, reader = null;
  const heard = {};
  const snapshots = { t1: [makeEvent('t1', 1, 'session.state', { state: 'running', reason: null }, null)],
    t2: [makeEvent('t2', 1, 'session.state', { state: 'running', reason: null }, null)] };
  stubGlobals(t, {
    document: { hidden: true },
    requestAnimationFrame: fn => { frames.set(++asked, fn); return asked; },
    cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: {
      onEvent: api.nativeSession.onEvent,
      snapshot: async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: snapshots[id].at(-1).sequence, events: snapshots[id] } }),
    } } },
  });
  const react = { useSyncExternalStore: (sub, read) => { const name = reader; if (name) { heard[name] = 0; sub(() => { heard[name]++; }); } return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  t.after(() => { store.disposeNativeStore(); emit.close(); });

  for (const id of ['t1', 't2']) store.ensureNativeSession(id);
  await settle();
  for (reader of ['t1', 't2']) store.useNativeEntry(reader);
  reader = null;

  emit(delta('t1', 2, 'hi '));
  emit(delta('t2', 2, 'yo '));
  emit(delta('t1', 3, 'there'));
  t.mock.timers.tick(EVENT_BATCH_MS); // main batcher flushes
  t.mock.timers.tick(16);             // hidden store folds and announces
  assert.equal(frames.size, 0, 'no animation frame needed while hidden');
  assert.equal(store.useNativeEntry('t1').model.items.a1.deltas.text, 'hi there');
  assert.equal(store.useNativeEntry('t2').model.items.a1.deltas.text, 'yo ');

  // Urgent event while hidden applies immediately without waiting for timers.
  emit(makeEvent('t1', 4, 'error', { code: 'e', message: 'fail', retryable: false, willRetry: false, stage: 'turn' }, null));
  assert.equal(store.useNativeEntry('t1').model.error?.message, 'fail');

  // Reload with an earlier batched event still in flight never duplicates already-snapshotted sequences.
  snapshots.t1 = [makeEvent('t1', 1, 'session.state', { state: 'running', reason: null }, null),
    makeEvent('t1', 5, 'item.upsert', { kind: 'agent-message', status: 'in-progress', content: { text: 'snap' } }, 'a1')];
  emit(delta('t1', 5, 'dup'));
  store.disposeNativeStore();
  store.ensureNativeSession('t1');
  await settle();
  t.mock.timers.tick(EVENT_BATCH_MS);
  t.mock.timers.tick(16);
  assert.equal(store.useNativeEntry('t1').model.items.a1.content.text, 'snap');
  assert.equal(store.useNativeEntry('t1').model.items.a1.deltas.text, '', 'duplicate sequence dropped after reload');
});

test('frame budget packs fitting sessions from one batch into one commit and defers overflow to lead next frame', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let now = 0, step = 12, odd = false;
  t.mock.method(performance, 'now', () => (odd = !odd) ? now : (now += step));
  const { api, send } = preloadBridge();
  const emit = createEventBatcher({ send });
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  const frames = new Map();
  let asked = 0, reader = null;
  const heard = {};
  stubGlobals(t, {
    document: { hidden: false },
    requestAnimationFrame: fn => { frames.set(++asked, fn); return asked; },
    cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: {
      onEvent: api.nativeSession.onEvent,
      snapshot: async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: 1,
        events: [makeEvent(id, 1, 'session.state', { state: 'running', reason: null }, null)] } }),
    } } },
  });
  const react = { useSyncExternalStore: (sub, read) => { const name = reader; if (name) { heard[name] = 0; sub(() => { heard[name]++; }); } return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  t.after(() => { store.disposeNativeStore(); emit.close(); });

  for (const id of ids) store.ensureNativeSession(id);
  await settle();
  for (reader of ids) store.useNativeEntry(reader);
  reader = 'all'; store.useNativeValue(all => all.size); reader = null;
  const draw = async () => { const due = [...frames.values()]; frames.clear(); for (const fn of due) fn(0); await settle(); };

  // Wave 1: all 6 unmeasured sessions arrive and commit together once -> 12 / 6 = 2 ms each.
  for (const id of ids) emit(delta(id, 2, 'a'));
  t.mock.timers.tick(EVENT_BATCH_MS);
  await draw();
  assert.deepEqual([ids.map(id => heard[id]), heard.all], [[1, 1, 1, 1, 1, 1], 1]);

  // Wave 2: at 2 ms each, 2 sessions fit the 4.2 ms budget per frame (1 commit per frame, 3 frames total).
  step = 4;
  for (const id of ids) emit(delta(id, 3, 'b'));
  t.mock.timers.tick(EVENT_BATCH_MS);
  await draw();
  assert.deepEqual([ids.map(id => heard[id]), heard.all], [[2, 2, 1, 1, 1, 1], 2]);
  await draw();
  assert.deepEqual([ids.map(id => heard[id]), heard.all], [[2, 2, 2, 2, 1, 1], 3]);
  await draw();
  assert.deepEqual([ids.map(id => heard[id]), heard.all, frames.size], [[2, 2, 2, 2, 2, 2], 4, 0]);
});
