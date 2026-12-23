const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

function createCodexHarness(t, { resetAtLimit, onRequest, timers } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-turn-once-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const child = new EventEmitter(), events = [], wire = [];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
  child.stdin = new Writable({ write(chunk, _enc, done) {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const msg = JSON.parse(line);
      wire.push(msg);
      const { id, method, params } = msg;
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.173.0', platformFamily: 'unix' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'missing threadId' } });
      } else if (method === 'thread/start') {
        send({ id, result: { thread: { id: 'thread-1', status: { type: 'idle' } }, cwd,
          sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
      } else if (onRequest && onRequest(msg, { send, wire, cwd }) !== false) {
        // Custom handler answered this message.
      } else if (id !== undefined) send({ id, result: {} });
    }
    done();
  } });
  const runtime = createCodexRuntime({
    resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {},
    resetAtLimit, ...(timers ? { timers } : {}), ...(onRequest?.now ? { now: onRequest.now } : {}),
  }).create({ owner: 'gui', cwd, env: { CODEX_HOME: cwd } }, event => events.push(event));
  t.after(() => runtime.close());
  return { runtime, events, wire, send, notify: (method, params) => send({ method, params }), cwd };
}

test('send arriving while resetLimit retry turn/start is in flight steers instead of starting a second turn', async t => {
  const started = [], steers = [];
  let retryGate = null;
  const retrySent = Promise.withResolvers(), resetGate = Promise.withResolvers();
  const h = createCodexHarness(t, {
    resetAtLimit: async () => {
      await resetGate.promise;
      return { status: 'redeemed', outcome: 'reset', remaining: 2, confirmed: true };
    },
    onRequest(msg, { send }) {
      const { id, method, params } = msg;
      if (method === 'turn/start') {
        started.push(params.clientUserMessageId);
        const tid = `turn-${started.length}`;
        if (started.length === 1) {
          send({ id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
          send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: tid, status: 'inProgress' } } });
          return true;
        }
        if (started.length === 2) {
          retryGate = () => {
            send({ id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
            send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: tid, status: 'inProgress' } } });
          };
          retrySent.resolve();
          return true;
        }
        send({ id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
        send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: tid, status: 'inProgress' } } });
        return true;
      }
      if (method === 'turn/steer') {
        steers.push({ clientId: params.clientUserMessageId, expectedTurnId: params.expectedTurnId });
        send({ id, result: { turnId: params.expectedTurnId } });
        return true;
      }
      return false;
    },
  });
  await h.runtime.start();
  await h.runtime.send({ clientMessageId: 'msg-1', text: 'first' });
  h.notify('turn/completed', {
    threadId: 'thread-1',
    turn: { id: 'turn-1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } },
  });
  resetGate.resolve();
  await retrySent.promise;
  // Owner sends msg-2 while resetLimit's retried turn/start for msg-1 is still awaiting its reply.
  const secondSend = h.runtime.send({ clientMessageId: 'msg-2', text: 'second' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(started, ['msg-1', 'msg-1'], 'must not issue a second concurrent turn/start');
  retryGate();
  const receipt = await secondSend;
  assert.equal(receipt.status, 'delivered');
  assert.deepEqual(started, ['msg-1', 'msg-1']);
  assert.deepEqual(steers, [{ clientId: 'msg-2', expectedTurnId: 'turn-2' }]);
  assert.deepEqual(h.events.filter(e => e.type === 'turn.started').map(e => e.payload.clientMessageId), ['msg-1', 'msg-1']);
});

test('resetAtLimit resolving while a queued send awaits skills/list never starts a second turn', async t => {
  const started = [];
  let releaseSkills = null;
  const skillsAsked = Promise.withResolvers(), resetGate = Promise.withResolvers(), resetDone = Promise.withResolvers();
  const h = createCodexHarness(t, {
    resetAtLimit: async () => {
      await resetGate.promise;
      queueMicrotask(() => resetDone.resolve());
      return { status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: true };
    },
    onRequest(msg, { send, cwd }) {
      const { id, method, params } = msg;
      if (method === 'skills/list' && params.forceReload !== undefined) {
        releaseSkills = () => send({ id, result: { data: [{ cwd, skills: [] }] } });
        skillsAsked.resolve();
        return true;
      }
      if (method === 'turn/start') {
        started.push(params.clientUserMessageId);
        const tid = `turn-${started.length}`;
        send({ id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
        send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: tid, status: 'inProgress' } } });
        return true;
      }
      return false;
    },
  });
  await h.runtime.start();
  await h.runtime.send({ clientMessageId: 'msg-1', text: 'first' });
  h.notify('turn/completed', {
    threadId: 'thread-1',
    turn: { id: 'turn-1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } },
  });
  // User sends a slash-prefixed prompt that awaits skills/list inside send() before sendTurn().
  const secondSend = h.runtime.send({ clientMessageId: 'msg-2', text: '/custom-skill run' });
  await skillsAsked.promise;
  resetGate.resolve();
  await resetDone.promise;
  await Promise.resolve();
  assert.deepEqual(started, ['msg-1'], 'resetLimit must wait behind in-flight send instead of firing turn/start');
  releaseSkills();
  assert.equal((await secondSend).status, 'delivered');
  assert.deepEqual(started, ['msg-1', 'msg-2']);
});

test('plain interrupt during quota reset cancels stale auto-retry, and reused turn IDs never reuse an old reset', async t => {
  const started = [];
  let resetCalls = 0, releaseReset = null;
  const resetAsked = Promise.withResolvers();
  const h = createCodexHarness(t, {
    resetAtLimit: async () => {
      resetCalls++;
      if (resetCalls === 1) {
        resetAsked.resolve();
        await new Promise(resolve => { releaseReset = resolve; });
      }
      return { status: 'redeemed', outcome: 'reset', remaining: 2, confirmed: true };
    },
    onRequest(msg, { send }) {
      if (msg.method !== 'turn/start') return false;
      started.push(msg.params.clientUserMessageId);
      // Reuse the same turn ID '0' for every turn.
      const tid = '0';
      send({ id: msg.id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
      send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: tid, status: 'inProgress' } } });
      return true;
    },
  });
  await h.runtime.start();
  await h.runtime.send({ clientMessageId: 'msg-1', text: 'first' });
  h.notify('turn/completed', {
    threadId: 'thread-1',
    turn: { id: '0', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } },
  });
  await resetAsked.promise;
  // Owner presses Stop while resetAtLimit is in flight.
  await h.runtime.interrupt();
  releaseReset();
  // Wait for reset notice to publish (proves resetLimit finished without retrying msg-1).
  for (let n = 0; n < 50 && !h.events.some(e => e.type === 'item.upsert' && e.payload.content?.resetCredit); n++) {
    await Promise.resolve();
  }
  assert.deepEqual(started, ['msg-1'], 'stopped message must not auto-replay after interrupt');
});

test('idle SSH auto-reconnect recovers when lead switches away and back to the same CLI mid-reconnect', async t => {
  let leadAgent = 'codex', starts = 0;
  const emits = [], closeCalls = [];
  let secondStartReady = Promise.withResolvers(), releaseSecondStart = null;
  const makeRuntime = (spec, emit) => {
    const num = ++starts;
    let state = 'starting', seq = 0, closed = false;
    const pub = (type, payload) => emit({
      schemaVersion: 1, eventId: `e-${num}-${++seq}`, connectionEpoch: `ep-${num}`,
      provider: 'codex', transport: 'codex-app-server', projectId: spec.projectId, terminalId: spec.terminalId,
      runtimeSessionId: spec.runtimeSessionId, providerSessionId: 'thread-ssh-1', runId: null, turnId: null,
      itemId: null, sequence: seq, receivedAtMs: 1000 + seq, occurredAtMs: null, replay: false, type, payload,
    });
    const open = async () => {
      if (num === 2) {
        secondStartReady.resolve();
        await new Promise(resolve => { releaseSecondStart = resolve; });
      }
      state = 'idle'; pub('session.state', { state: 'idle', reason: null });
      return { providerSessionId: 'thread-ssh-1' };
    };
    return {
      start: open,
      resume: open,
      async send(input) { return { clientMessageId: input.clientMessageId, status: 'delivered' }; },
      async close() { closed = true; closeCalls.push(num); state = 'stopped'; },
      snapshot: () => ({ state, events: [], requests: [] }),
      disconnect() { if (!closed) { state = 'disconnected'; pub('session.state', { state: 'disconnected', reason: 'lost' }); } },
    };
  };
  let firstRuntime = null;
  const codex = { create(spec, emit) { const rt = makeRuntime(spec, emit); firstRuntime ??= rt; return rt; } };
  const router = createRouter({
    codex, claude: { facts: () => [] }, settings: { get: () => ({}) },
    resolveSpec: () => ({ owner: 'gui', kind: 'ssh', agent: 'codex', projectId: 'p1', terminalId: 't1', cwd: '/remote', model: 'm1', effort: 'high', fast: false }),
    chooseSwitchTarget: session => leadAgent === session.spec.agent ? null : { agent: leadAgent, path: 'native', model: 'claude-m', effort: 'high', fast: false },
    emit: event => emits.push(event),
    reconnectOptions: { delays: [0] },
  });
  t.after(() => router.close());
  await router.start('t1', { agent: 'codex' });
  // Idle SSH disconnect triggers auto-reconnect (attempt #2).
  firstRuntime.disconnect();
  await secondStartReady.promise;
  // User moves lead to claude, then immediately back to codex before reconnect finishes.
  leadAgent = 'claude';
  const r1 = router.reconcileLead('p1', new Set(['t1']));
  leadAgent = 'codex';
  const r2 = router.reconcileLead('p1', new Set(['t1']));
  releaseSecondStart();
  await Promise.all([r1, r2, router.settled()]);
  const snap = router.snapshot('t1');
  assert.ok(snap, 'pane must still have a live session');
  assert.equal(snap.state, 'idle', 'session must recover to idle instead of staying stuck in disconnected/retiring');
  const sent = await router.send('t1', snap.runtimeSessionId, { clientMessageId: 'after-rec', text: 'hello' }, 'owner');
  assert.equal(sent.status, 'delivered', 'owner must be able to send after reconnect recovers');
});

test('automatic system notice rejected when API path becomes unavailable never publishes a visible unsent user bubble', async t => {
  let pathAllowed = true;
  const emits = [];
  const claude = {
    facts: () => [],
    create(spec, emit) {
      let state = 'idle', seq = 0;
      const pub = (type, payload) => emit({
        schemaVersion: 1, eventId: `c-${++seq}`, connectionEpoch: 'ep-c', provider: 'claude', transport: 'claude-sdk',
        projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
        providerSessionId: 'c-1', runId: null, turnId: null, itemId: null, sequence: seq, receivedAtMs: 1000 + seq,
        occurredAtMs: null, replay: false, type, payload,
      });
      return {
        async start() { pub('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'c-1' }; },
        async send(input) { return { clientMessageId: input.clientMessageId, status: 'delivered' }; },
        async close() { state = 'stopped'; },
        snapshot: () => ({ state, events: [], requests: [] }),
        facts: () => [],
      };
    },
    apiState: () => ({ status: pathAllowed ? 'ready' : 'unavailable', reason: pathAllowed ? null : 'api_unavailable' }),
    route: () => ({ billing: pathAllowed ? 'api' : null, refusal: null }),
  };
  const router = createRouter({
    claude, codex: {}, settings: { get: () => ({}) },
    resolveSpec: () => ({ owner: 'gui', kind: 'local', agent: 'claude', projectId: 'p1', terminalId: 't1', cwd: os.tmpdir(), model: 'claude-sonnet-4-5', effort: 'high', fast: false }),
    emit: event => emits.push(event),
  });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t1', { agent: 'claude' });
  pathAllowed = false;
  // Force selection() to return path: null (invalid key) when sending an automatic system notice.
  claude.facts = () => [{ name: 'key', reason: { code: 'claude.invalid_key' } }];
  const res = await router.send('t1', runtimeSessionId, { clientMessageId: 'sys-notice-1', text: '[Agentrix] Role run ended.' }, 'system');
  assert.equal(res.status, 'rejected');
  assert.equal(emits.some(e => e.type === 'item.upsert' && e.payload.content?.unsent === true), false,
    'system notice must never surface as an unsent owner chat bubble');
});

test('reused turn ID after applyMode reopen starts cleanly and calls resetAtLimit on a new failure', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-reopen-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let spawns = 0, resetCalls = 0, turnReq = 0, currentChild = null;
  const events = [], started = [];
  const makeChild = () => {
    const num = ++spawns, child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({ write(chunk, _enc, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.173.0', platformFamily: 'unix' } });
        else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
          send({ id, error: { code: -32602, message: 'missing threadId' } });
        } else if (method === 'thread/start' || method === 'thread/resume') {
          send({ id, result: { thread: { id: 'thread-r', status: { type: 'idle' } }, cwd,
            sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
        } else if (method === 'turn/start') {
          turnReq++; started.push([num, params.clientUserMessageId]);
          const tid = num === 1 && turnReq === 2 ? '1' : '0';
          send({ id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
          send({ method: 'turn/started', params: { threadId: 'thread-r', turn: { id: tid, status: 'inProgress' } } });
        } else if (id !== undefined) send({ id, result: {} });
      }
      done();
    } });
    child.notify = (method, params) => send({ method, params });
    currentChild = child;
    return child;
  };
  let mode = 'native';
  const runtime = createCodexRuntime({
    resolveExecutable: async () => 'fake-only', spawnProcess: makeChild, stopChild: async () => {},
    resetAtLimit: async () => { resetCalls++; return { status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: true }; },
  }).create({ owner: 'gui', cwd, env: { CODEX_HOME: cwd }, sessionMode: () => mode }, event => events.push(event));
  t.after(() => runtime.close());
  await runtime.start();
  await runtime.send({ clientMessageId: 'm1', text: 'first' });
  currentChild.notify('turn/completed', { threadId: 'thread-r', turn: { id: '0', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
  for (let i = 0; i < 60 && started.length < 2; i++) await Promise.resolve();
  assert.equal(resetCalls, 1);
  currentChild.notify('turn/completed', { threadId: 'thread-r', turn: { id: '1', status: 'completed', items: [] } });
  mode = 'conductor';
  await runtime.applyMode();
  assert.equal(spawns, 2);
  await runtime.send({ clientMessageId: 'm2', text: 'after reopen' });
  currentChild.notify('turn/completed', { threadId: 'thread-r', turn: { id: '0', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
  for (let i = 0; i < 60 && resetCalls < 2; i++) await Promise.resolve();
  assert.equal(resetCalls, 2, 'second failed turn reusing turn ID 0 must invoke resetAtLimit again');
  assert.deepEqual(started.slice(0, 3), [[1, 'm1'], [1, 'm1'], [2, 'm2']]);
});

test('codex throttles streaming usage bursts, flushes final tokens on turn completion, and preserves router delta coalescing', async t => {
  let clock = 1000;
  const scheduled = [];
  const fakeTimers = {
    setTimeout(fn, ms) {
      const entry = { fn, at: clock + ms, cleared: false, unref() {} };
      scheduled.push(entry);
      return entry;
    },
    clearTimeout(entry) { if (entry) entry.cleared = true; },
  };
  const onRequest = (msg, { send }) => {
    if (msg.method !== 'turn/start') return false;
    send({ id: msg.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } });
    send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 't1', status: 'inProgress' } } });
    return true;
  };
  onRequest.now = () => clock;
  const h = createCodexHarness(t, { onRequest, timers: fakeTimers });
  await h.runtime.start();
  await h.runtime.send({ clientMessageId: 'u1', text: 'stream' });
  // 25 usage updates within 100ms: only 1 leading update should publish immediately.
  for (let i = 1; i <= 25; i++) {
    clock += 4;
    h.notify('thread/tokenUsage/updated', {
      threadId: 'thread-1', turnId: 't1',
      tokenUsage: { total: { inputTokens: 100, outputTokens: i * 10 }, modelContextWindow: 128000, last: { totalTokens: 100 + i * 10 } },
    });
  }
  const usageBefore = h.events.filter(e => e.type === 'usage.updated');
  assert.equal(usageBefore.length, 1);
  assert.equal(usageBefore[0].payload.output, 10);
  // Advance past throttle window and fire trailing timer; duplicate payload after that must be skipped.
  clock += 800;
  for (const timer of scheduled.splice(0)) if (!timer.cleared) timer.fn();
  assert.equal(h.events.filter(e => e.type === 'usage.updated').length, 2);
  assert.equal(h.events.filter(e => e.type === 'usage.updated').at(-1).payload.output, 250);
  clock += 800;
  h.notify('thread/tokenUsage/updated', {
    threadId: 'thread-1', turnId: 't1',
    tokenUsage: { total: { inputTokens: 100, outputTokens: 250 }, modelContextWindow: 128000, last: { totalTokens: 350 } },
  });
  assert.equal(h.events.filter(e => e.type === 'usage.updated').length, 2, 'identical usage must not re-publish');
  // Another burst right before turn/completed must flush final tokens synchronously into turn.completed.
  clock += 50;
  h.notify('thread/tokenUsage/updated', {
    threadId: 'thread-1', turnId: 't1',
    tokenUsage: { total: { inputTokens: 100, outputTokens: 320 }, modelContextWindow: 128000, last: { totalTokens: 420 } },
  });
  h.notify('turn/completed', { threadId: 'thread-1', turn: { id: 't1', status: 'completed', items: [] } });
  const completed = h.events.find(e => e.type === 'turn.completed');
  assert.equal(completed.payload.tokens.output, 320, 'turn.completed must receive flushed final round usage');
});

test('router hotpath uses status() without snapshot(), coalesces deltas across usage.updated, and preserves managed command settle', async t => {
  const { createEvents } = require('../electron/features/codex-app-server/events.cjs');
  const managedEmits = [];
  const managedSpec = { owner: 'gui', projectId: 'p1', terminalId: 't1', runtimeSessionId: 'rt-1', [Symbol.for('agentrix.routerManagedStream')]: true };
  const ev = createEvents(managedSpec, event => managedEmits.push(event), () => 1000);
  ev.binding.turnId = 'turn-m';
  ev.notification('item/started', { turnId: 'turn-m', item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi', status: 'inProgress' } });
  assert.equal(ev.activity().count, 1);
  ev.notification('item/commandExecution/outputDelta', { turnId: 'turn-m', itemId: 'cmd-1', delta: 'hi\n' });
  ev.finishTurn('interrupted');
  assert.equal(ev.activity().count, 0);
  const settled = managedEmits.findLast(e => e.type === 'item.upsert' && e.itemId === 'cmd-1');
  assert.equal(settled.payload.status, 'interrupted');
  assert.equal(settled.payload.content.output, 'hi\n');

  let snapshotCalls = 0, statusCalls = 0;
  const emits = [];
  const codex = {
    create(spec, emit) {
      let seq = 0;
      const pub = (type, payload, extra = {}) => emit({
        schemaVersion: 1, eventId: `ev-${++seq}`, connectionEpoch: 'ep-r', provider: 'codex', transport: 'codex-app-server',
        projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
        providerSessionId: 'th-1', runId: null, turnId: 't1', itemId: null, sequence: seq, receivedAtMs: 1000 + seq,
        occurredAtMs: null, replay: false, type, payload, ...extra,
      });
      return {
        async start() { pub('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'th-1', reason: 'fallback_note' }; },
        async close() {},
        status() { statusCalls++; return { state: 'idle', reason: null, requests: [] }; },
        snapshot() { snapshotCalls++; return { state: 'idle', events: [], requests: [] }; },
        pub,
      };
    },
  };
  let rt = null;
  const router = createRouter({
    codex: { create(spec, emit) { rt = codex.create(spec, emit); return rt; } },
    claude: { usage: { summary: () => ({}) }, facts: () => [] },
    settings: { get: () => ({}) },
    resolveSpec: () => ({ owner: 'gui', kind: 'local', agent: 'codex', projectId: 'p1', terminalId: 't1', cwd: os.tmpdir(), model: 'm1', effort: 'high', fast: false }),
    emit: event => emits.push(event),
  });
  t.after(() => router.close());
  await router.start('t1', { agent: 'codex' });
  const beforeSnap = snapshotCalls;
  const usageSnap = router.usage({}, 'p1');
  await router.reconcile();
  assert.equal(usageSnap.agents.codex.reason, 'fallback_note');
  assert.equal(snapshotCalls, beforeSnap, 'router.usage and router.reconcile must use status() instead of runtime.snapshot()');
  assert.ok(statusCalls > 0);
  rt.pub('turn.started', { origin: 'user', clientMessageId: 'c1' });
  rt.pub('item.delta', { channel: 'text', text: 'hel' }, { itemId: 'a1' });
  rt.pub('usage.updated', { input: 1, cachedInput: 0, cacheWrite: 0, output: 1, reasoning: 0, contextWindow: 100, costUsdMicros: null, costEstimated: false, contextTokens: 2, round: null });
  rt.pub('item.delta', { channel: 'text', text: 'lo' }, { itemId: 'a1' });
  rt.pub('turn.completed', { status: 'completed', terminalReason: 'completed', message: 'ok', durationMs: 1, apiDurationMs: null, costUsdMicros: null, costEstimated: null, tokens: null });
  assert.deepEqual(emits.filter(e => e.type === 'item.delta').map(e => e.payload.text), ['hello'],
    'usage.updated mid-stream must not shatter coalesced item.delta chunks');
});

test('finishReset records lastReset and publishes notice when applyRouting rejects', async t => {
  const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
  let resetCalls = 0, releaseRouteError = null;
  const resetGate = Promise.withResolvers(), routeStarted = Promise.withResolvers();
  const h = createCodexHarness(t, {
    resetAtLimit: async () => {
      resetCalls++;
      await resetGate.promise;
      return { status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: true };
    },
    onRequest(msg, { send }) {
      if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } });
        send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 't1', status: 'inProgress' } } });
        return true;
      }
      if (msg.method === 'thread/settings/update') {
        routeStarted.resolve();
        releaseRouteError = () => send({ id: msg.id, error: { code: -32000, message: 'model_not_found' } });
        return true;
      }
      return false;
    },
  });
  await h.runtime.start();
  await h.runtime.send({ clientMessageId: 'm1', text: 'first' });
  h.notify('turn/completed', { threadId: 'thread-1', turn: { id: 't1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
  await flush(10);
  const routePromise = h.runtime.applyRouting({ model: 'bad-model', effort: 'high', fast: false });
  await routeStarted.promise;
  resetGate.resolve();
  await flush(20);
  releaseRouteError();
  await assert.rejects(routePromise);
  await flush(40);
  assert.equal(h.events.filter(e => e.type === 'item.upsert' && e.payload.content?.resetCredit).length, 1);
  h.notify('account/rateLimits/updated', {
    ordinaryUsageAllowed: false,
    rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 9999999999 } },
  });
  await flush(40);
  assert.equal(resetCalls, 1);
});

test('finishReset publishes notice without auto-retry when applyMode fails', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-reset-mode-fail-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let mode = 'native', spawns = 0, notifyMode = null;
  const modeEvents = [];
  const rt = createCodexRuntime({
    resolveExecutable: async () => 'fake-only',
    spawnProcess: () => {
      spawns++;
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
      child.stdin = new Writable({ write(chunk, _enc, done) {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const { id, method, params } = JSON.parse(line);
          if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.173.0', platformFamily: 'unix' } });
          else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
            send({ id, error: { code: -32602, message: 'missing threadId' } });
          } else if (method === 'thread/start') {
            send({ id, result: { thread: { id: 't-mode', status: { type: 'idle' } }, cwd, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
          } else if (method === 'turn/start') {
            send({ id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } });
            send({ method: 'turn/started', params: { threadId: 't-mode', turn: { id: 't1', status: 'inProgress' } } });
          } else if (id !== undefined) send({ id, result: {} });
        }
        done();
      } });
      notifyMode = (method, params) => send({ method, params });
      return child;
    },
    stopChild: async () => { if (spawns === 1) throw new Error('process_stop_timeout'); },
    resetAtLimit: async () => ({ status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: true }),
  }).create({ owner: 'gui', cwd, env: { CODEX_HOME: cwd }, sessionMode: () => mode }, ev => modeEvents.push(ev));
  t.after(() => rt.close());
  await rt.start();
  await rt.send({ clientMessageId: 'm1', text: 'first' });
  mode = 'conductor';
  notifyMode('turn/completed', { threadId: 't-mode', turn: { id: 't1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
  for (let i = 0; i < 50; i++) await Promise.resolve();
  assert.equal(modeEvents.filter(e => e.type === 'item.upsert' && e.payload.content?.resetCredit).length, 1);
});

test('command outputDelta without itemId never increments activity count or corrupts snapshot items', () => {
  const { createEvents } = require('../electron/features/codex-app-server/events.cjs');
  const ev = createEvents({ owner: 'gui', projectId: 'p1', terminalId: 't1', runtimeSessionId: 'rt-no-id' }, () => {}, () => 1000);
  ev.binding.turnId = 't1';
  ev.notification('item/commandExecution/outputDelta', { turnId: 't1', delta: 'stray output' });
  ev.notification('item/commandExecution/outputDelta', { turnId: 't1', itemId: '', delta: 'empty id' });
  assert.equal(ev.activity().count, 0);
  assert.equal(ev.snapshot().items.length, 0);
  ev.finishTurn('completed');
  assert.equal(ev.activity().count, 0);
});

test('account switch during an in-flight quota reset lets the new account reset, notify and retry', async t => {
  const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
  for (const staleFirst of [true, false]) {
    const gate1 = Promise.withResolvers(), gate2 = Promise.withResolvers();
    const started = [];
    let resetCalls = 0;
    const h = createCodexHarness(t, {
      resetAtLimit: async (_spec, ctx) => {
        const call = ++resetCalls;
        if (call === 1) {
          await gate1.promise;
          return { status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: ctx.current() };
        }
        await gate2.promise;
        return { status: 'redeemed', outcome: 'reset', remaining: 3, confirmed: ctx.current() };
      },
      onRequest(msg, { send }) {
        if (msg.method !== 'turn/start') return false;
        started.push(msg.params.clientUserMessageId);
        const tid = `t-${started.length}`;
        send({ id: msg.id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
        send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: tid, status: 'inProgress' } } });
        return true;
      },
    });
    await h.runtime.start();
    await h.runtime.send({ clientMessageId: 'a1-m1', text: 'acc1' });
    h.notify('turn/completed', { threadId: 'thread-1', turn: { id: 't-1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
    await flush(10);
    h.notify('account/updated', { authMode: 'chatgpt' });
    await flush(10);
    await h.runtime.send({ clientMessageId: 'a2-m1', text: 'acc2' });
    h.notify('turn/completed', { threadId: 'thread-1', turn: { id: 't-2', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
    await flush(10);
    if (staleFirst) {
      gate1.resolve();
      await flush(20);
      gate2.resolve();
    } else {
      gate2.resolve();
      await flush(20);
      gate1.resolve();
    }
    await flush(50);
    const notices = h.events.filter(e => e.type === 'item.upsert' && e.payload.content?.resetCredit);
    assert.equal(resetCalls, 2);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].payload.content.resetCredit.remaining, 3);
    assert.deepEqual(started, ['a1-m1', 'a2-m1', 'a2-m1']);
  }
});

test('closing a session during auto-retry rejection emits no input.receipt while unclosed rejection keeps receipt and error', async t => {
  const flush = async (n = 30) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
  for (const closeBeforeReject of [true, false]) {
    let turns = 0, rejectRetry = null;
    const retrySent = Promise.withResolvers();
    const h = createCodexHarness(t, {
      resetAtLimit: async () => ({ status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: true }),
      onRequest(msg, { send }) {
        if (msg.method !== 'turn/start') return false;
        turns++;
        if (turns === 1) {
          send({ id: msg.id, result: { turn: { id: 't-1', status: 'inProgress', items: [] } } });
          send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 't-1', status: 'inProgress' } } });
          return true;
        }
        rejectRetry = () => send({ id: msg.id, error: { code: -32000, message: 'retry rejected' } });
        retrySent.resolve();
        return true;
      },
    });
    await h.runtime.start();
    await h.runtime.send({ clientMessageId: 'msg-1', text: 'retry me' });
    h.notify('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 't-1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } },
    });
    await retrySent.promise;
    const receipts = () => h.events.filter(e => e.type === 'input.receipt').map(e => e.payload.status);
    assert.deepEqual(receipts(), ['queued', 'delivered']);
    if (closeBeforeReject) {
      await h.runtime.close();
      await flush();
      assert.deepEqual(receipts(), ['queued', 'delivered']);
      assert.equal(h.events.some(e => e.type === 'error' && e.payload.code === 'reset_continue_failed'), false);
    } else {
      rejectRetry();
      await flush();
      assert.deepEqual(receipts(), ['queued', 'delivered', 'rejected']);
      assert.equal(h.events.some(e => e.type === 'error' && e.payload.code === 'reset_continue_failed'), true);
    }
  }
});
