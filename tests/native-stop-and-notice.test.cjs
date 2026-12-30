'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createSwitches } = require('../electron/features/native-session/switches.cjs');

const TRANSPORTS = { claude: 'claude-sdk', codex: 'codex-app-server', agy: 'agy-acp' };

function makeEvent(spec, seq, providerSessionId, type, payload) {
  return {
    schemaVersion: 1, eventId: `${spec.runtimeSessionId}-${seq}`, connectionEpoch: `ep-${spec.runtimeSessionId}`,
    provider: spec.agent, transport: TRANSPORTS[spec.agent],
    projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId,
    providerSessionId, runId: null, turnId: null, itemId: null, sequence: seq, receivedAtMs: 1000 + seq,
    occurredAtMs: null, replay: false, type, payload,
  };
}

function makeNoticeHarness(t, { kind = 'local', startHook, switchTarget, onReadHandback, beforeSend, queues = false } = {}) {
  let pathAllowed = true, seq = 0, runtimeCount = 0;
  const emits = [], delivered = [], receipts = [], marked = new Set(), created = [];
  const sessions = new Map(), project = { id: 'p1', kind, path: os.tmpdir() };
  const s = { terminalId: 't1', projectId: 'p1', nativeStructured: true, nativeRuntimeSessionId: null, roleDeliveryId: 'rd-1' };
  sessions.set('t1', s);
  let router;

  const makeProvider = providerAgent => ({
    facts: () => pathAllowed ? [] : [{ name: 'key', reason: { code: 'claude.invalid_key' } }],
    apiState: () => ({ status: pathAllowed ? 'ready' : 'unavailable', reason: pathAllowed ? null : 'api_unavailable' }),
    route: () => ({ billing: pathAllowed ? 'api' : null, refusal: null }),
    usage: { summary: () => ({}) },
    create(spec, emit) {
      let state = 'starting', closes = 0;
      const queue = [];
      const num = ++runtimeCount, pid = `${providerAgent}-1`;
      const pub = (type, payload) => emit(makeEvent(spec, ++seq, pid, type, payload));
      const open = async () => {
        if (startHook) await startHook(num, spec, rt);
        state = 'idle';
        pub('session.state', { state: 'idle', reason: null });
        return { providerSessionId: pid };
      };
      const rt = {
        spec, get closes() { return closes; },
        start: open, resume: open, ...(queues && { prepareResume: open }),
        async send(input) {
          delivered.push({ runtime: spec.runtimeSessionId, id: input.clientMessageId, text: input.text });
          if (queues) { queue.push(input.clientMessageId); return { clientMessageId: input.clientMessageId, status: 'queued' }; }
          pub('input.receipt', { clientMessageId: input.clientMessageId, status: 'consumed' });
          return { clientMessageId: input.clientMessageId, status: 'consumed' };
        },
        // A plain stop gives back what waits; one that keeps the queue does not.
        async interrupt({ keepQueue }) {
          if (!keepQueue) for (const id of queue.splice(0)) pub('input.receipt', { clientMessageId: id, status: 'rejected' });
          state = 'idle';
          pub('session.state', { state, reason: null });
        },
        async close() { closes++; state = 'stopped'; },
        status: () => ({ state, reason: null, requests: [] }),
        snapshot: () => ({ state, events: [], requests: [] }),
        disconnect() { state = 'disconnected'; pub('session.state', { state: 'disconnected', reason: 'lost' }); },
        setState(value) { state = value; },
      };
      created.push(rt);
      return rt;
    },
  });

  const host = createNativeHost({
    sessions, store: { findTerminal: id => id === 't1' ? { project } : null },
    routing: { seatsInfo: () => ({ conductor: true }) }, randomUUID, now: () => 1000, report: assert.ifError,
    hasRoleNotice: (_id, key) => marked.has(`${key.kind}:${key.id}`),
    markRoleNotice: (_id, key) => { marked.add(`${key.kind}:${key.id}`); return true; },
    readLeadHandback: async (...args) => onReadHandback ? onReadHandback(...args) : ({ seat: 'backend', title: 'Task', answer: 'done', source: 'finish-role' }),
    get nativeSessions() {
      return {
        ...router,
        async send(...args) {
          if (beforeSend) await beforeSend(...args);
          const receipt = await router.send(...args);
          receipts.push(receipt);
          return receipt;
        },
      };
    },
  });
  router = createRouter({
    claude: makeProvider('claude'), codex: makeProvider('codex'), agy: makeProvider('agy'), settings: { get: () => ({}) },
    resolveSpec: (_id, a) => ({ owner: 'gui', kind, agent: a, projectId: 'p1', terminalId: 't1', cwd: os.tmpdir(), model: 'm1', effort: 'high', fast: false }),
    chooseSwitchTarget: switchTarget, reconnectOptions: { delays: [0] },
    settleLeadSwitch: id => host.flushRoleEnds(id),
    emit: ev => {
      emits.push(ev);
      if (ev.type === 'session.state' && ev.payload.state === 'idle') s.nativeRuntimeSessionId = ev.runtimeSessionId;
      host.roleInputEvent(s, ev);
    },
  });
  t.after(() => router.close());
  return {
    s, project, host, router, emits, delivered, receipts, created,
    setPathAllowed(v) { pathAllowed = v; },
    hasUnsentBubble: () => emits.some(e => e.type === 'item.upsert' && e.payload.content?.unsent === true),
    endRole: (id, release) => host.roleEnded(s, project, { id, seat: 'backend', title: 'Task', reason: 'exit', exitCode: 0, endedAt: 1000 }, release),
  };
}

const REFUSAL_MODES = [
  ['api_unavailable_busy', 'claude', 'invalid_key'],
  ['api_unavailable_idle', 'claude', 'invalid_key'],
  ['reconnecting', 'agy', 'reconnecting'],
  ['left_down', 'agy', 'reconnecting'],
  ['session_closed', 'codex', 'session_closed'],
  ['disconnected', 'codex', 'disconnected'],
  ['switch_in_progress', 'codex', 'switch_in_progress'],
];

for (const [mode, agent, expectedReason] of REFUSAL_MODES) {
  test(`automatic notice rejected before admission (${mode}) is retained without unsent bubble and delivered once`, async t => {
    const readGate = Promise.withResolvers(), readEntered = Promise.withResolvers();
    const waitReady = Promise.withResolvers(), waitGate = Promise.withResolvers();
    const reopens = mode === 'reconnecting' || mode === 'left_down';
    let holdHandback = reopens, triggerSwitch = mode === 'switch_in_progress';
    const h = makeNoticeHarness(t, {
      onReadHandback: async () => {
        if (holdHandback) { holdHandback = false; readEntered.resolve(); await readGate.promise; }
        return { seat: 'backend', title: 'Task', answer: 'done', source: 'finish-role' };
      },
      beforeSend: async () => {
        if (!triggerSwitch) return;
        triggerSwitch = false;
        void h.router.applyRouting('t1', { model: 'm2' });
        await waitReady.promise;
      },
      startHook: async num => {
        if ((reopens || mode === 'switch_in_progress') && num === 2) {
          waitReady.resolve();
          await waitGate.promise;
        }
      },
    });
    const first = await h.router.start('t1', { agent });
    h.s.nativeRuntimeSessionId = first.runtimeSessionId;

    const roleId = randomUUID(), releases = [];
    if (mode === 'api_unavailable_busy' || mode === 'api_unavailable_idle') {
      if (mode === 'api_unavailable_busy') h.created[0].setState('running');
      h.setPathAllowed(false);
      await h.endRole(roleId, replay => releases.push(replay));
      await h.host.deliverSystemNotice(h.s, h.project, { key: 'ci:1', text: 'CI ok' });
    } else if (mode === 'session_closed') {
      await h.router.stop('t1', first.runtimeSessionId);
      await h.endRole(roleId, replay => releases.push(replay));
    } else if (mode === 'disconnected') {
      h.created[0].setState('disconnected');
      await h.endRole(roleId, replay => releases.push(replay));
    } else if (reopens) {
      // A pane in use reconnects at once; one nobody needs stays down until this notice asks for it.
      if (mode === 'reconnecting') h.router.focusChanged('t1');
      const sending = h.endRole(roleId, replay => releases.push(replay));
      await readEntered.promise;
      h.created[0].disconnect();
      if (mode === 'reconnecting') await waitReady.promise;
      else {
        await h.router.settled();
        assert.equal(h.created.length, 1, 'an idle pane nobody needs is not reopened by its own disconnect');
      }
      readGate.resolve();
      await sending;
      await waitReady.promise;
    } else {
      await h.endRole(roleId, replay => releases.push(replay));
    }

    assert.equal(h.receipts[0]?.status, 'rejected', `${mode}: must hit router pre-admission refusal`);
    assert.equal(h.receipts[0]?.reason, expectedReason, `${mode}: refusal reason matches router guard`);
    assert.equal(h.hasUnsentBubble(), false, `${mode}: must never emit an unsent owner bubble`);
    assert.equal(h.delivered.length, 0, `${mode}: must not deliver while refused`);
    assert.deepEqual(releases, [true], `${mode}: completion release fires once on refusal`);

    if (mode === 'api_unavailable_busy') {
      h.setPathAllowed(true);
      h.created[0].setState('idle');
      await h.router.reconcile();
    } else if (mode === 'api_unavailable_idle' || mode === 'session_closed' || mode === 'disconnected') {
      if (mode === 'api_unavailable_idle') { await h.router.settled(); h.setPathAllowed(true); }
      if (mode === 'disconnected') await h.router.stop('t1', first.runtimeSessionId);
      const resumed = await h.router.start('t1', { agent });
      h.s.nativeRuntimeSessionId = resumed.runtimeSessionId;
      await h.host.flushRoleEnds('t1');
    } else {
      waitGate.resolve();
      await h.router.settled();
      await h.host.flushRoleEnds('t1');
    }

    await h.host.flushRoleEnds('t1');
    await h.endRole(roleId);
    assert.equal(h.delivered.filter(item => item.text.includes(roleId)).length, 1, `${mode}: role notice delivered once`);
    if (mode.startsWith('api_unavailable')) {
      assert.equal(h.delivered.filter(item => item.text === 'CI ok').length, 1, `${mode}: system notice delivered once`);
    }
    assert.deepEqual(releases, [true], `${mode}: recovery must not re-trigger completion release`);
  });
}

test('a result queued behind a turn the owner stops waits for the next message of the owner; a change of the model by the app sends it again', async t => {
  for (const by of ['owner', 'app']) {
    const h = makeNoticeHarness(t, { queues: true }), id = randomUUID(), later = randomUUID();
    const { runtimeSessionId } = await h.router.start('t1', { agent: 'claude' }), [rt] = h.created, told = role => h.delivered.filter(item => item.text.includes(role)).length;
    rt.setState('running');
    await h.endRole(id);
    if (by === 'app') {
      await h.router.applyRouting('t1', { model: 'm2' });
      await h.router.settled(); await h.host.flushRoleEnds('t1');
      assert.equal(told(id), 2, by);
      continue;
    }
    await h.router.interrupt('t1', runtimeSessionId, {});
    await h.host.flushRoleEnds('t1');
    assert.equal(told(id), 1, by);
    await h.endRole(later); await h.host.flushRoleEnds('t1');
    assert.deepEqual([told(id), told(later)], [1, 1], 'a result that ended after the stop goes');
    await h.router.send('t1', runtimeSessionId, { clientMessageId: randomUUID(), text: 'go on' }, 'owner');
    await h.host.flushRoleEnds('t1');
    assert.deepEqual([told(id), told(later)], [2, 1], 'the owner goes on');
  }
});

test('a notice reopens a pane left down once: a failed reopening or a lead moved to another CLI keeps it for the owner', async t => {
  let fail = true, target = null;
  const h = makeNoticeHarness(t, {
    switchTarget: () => target,
    startHook: async num => { if (num === 2 && fail) throw Object.assign(new Error('agy_auth_required'), { code: 'agy_auth_required' }); },
  });
  const notice = n => h.host.deliverSystemNotice(h.s, h.project, { key: `ci:${n}`, text: `CI ${n}` });
  const first = await h.router.start('t1', { agent: 'agy' });
  h.s.nativeRuntimeSessionId = first.runtimeSessionId;
  h.created[0].disconnect();
  target = { agent: 'codex', path: 'native', model: 'm2' };
  await notice(0);
  await h.router.settled();
  assert.deepEqual([h.receipts.at(-1).reason, h.created.length], ['disconnected', 1], 'the seat moved: the old CLI is not reopened');
  target = null;
  for (const n of [1, 2]) { await notice(n); await h.router.settled(); }
  assert.deepEqual(h.receipts.slice(-2).map(receipt => receipt.reason), ['reconnecting', 'disconnected']);
  assert.equal(h.created.length, 2, 'a reopening that failed is not tried again by a notice');
  assert.equal(h.delivered.length, 0);
  fail = false;
  const resumed = await h.router.start('t1', { agent: 'agy', resume: true });
  h.s.nativeRuntimeSessionId = resumed.runtimeSessionId;
  await h.host.flushRoleEnds('t1');
  assert.deepEqual(h.delivered.map(item => item.text).sort(), ['CI 0', 'CI 1', 'CI 2'], 'every held notice goes once the owner reconnects');
});

test('two concurrent stop() calls during model-switch restart share one cleanup and leave no session running', async t => {
  const resumeStarted = Promise.withResolvers(), closeEntered = Promise.withResolvers();
  const resumeGate = Promise.withResolvers(), closeGate = Promise.withResolvers();
  const created = [];
  const provider = {
    create(spec, emit) {
      let state = 'starting', seq = 0, closes = 0;
      const num = created.length + 1;
      const pub = (type, payload) => emit(makeEvent(spec, ++seq, 'thread-1', type, payload));
      const rt = {
        spec, get closes() { return closes; },
        async start() { state = 'idle'; pub('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'thread-1' }; },
        async resume() {
          if (num === 2) { resumeStarted.resolve(); await resumeGate.promise; }
          state = 'idle'; pub('session.state', { state: 'idle', reason: null });
          return { providerSessionId: 'thread-1' };
        },
        async send(input) { return { clientMessageId: input.clientMessageId, status: 'delivered' }; },
        async close() {
          closes++;
          if (num === 2) { closeEntered.resolve(); await closeGate.promise; }
          state = 'stopped';
        },
        status: () => ({ state, reason: null, requests: [] }),
        snapshot: () => ({ state, events: [], requests: [] }),
      };
      created.push(rt);
      return rt;
    },
  };
  const router = createRouter({
    codex: provider, claude: { usage: { summary: () => ({}) }, facts: () => [] }, settings: { get: () => ({}) },
    resolveSpec: id => ({ owner: 'gui', kind: 'local', agent: 'codex', projectId: 'p1', terminalId: id, cwd: os.tmpdir(), model: 'A', effort: 'high', fast: false }),
    emit() {},
  });
  t.after(() => { resumeGate.resolve(); closeGate.resolve(); return router.close(); });

  const { runtimeSessionId: rs0 } = await router.start('pane', { agent: 'codex' });
  const routing = router.applyRouting('pane', { model: 'B' });
  await resumeStarted.promise;

  let firstDone = false, secondDone = false;
  const stop1 = router.stop('pane', rs0).then(() => { firstDone = true; });
  const stop2 = router.stop('pane', rs0).then(() => { secondDone = true; });
  await closeEntered.promise;
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual([firstDone, secondDone], [false, false], 'neither stop() may return while replacement runtime is still closing');

  closeGate.resolve();
  resumeGate.resolve();
  await Promise.all([stop1, stop2, routing]);

  assert.equal(created.length, 2, 'must not spawn a third runtime after double stop');
  assert.deepEqual(created.map(rt => rt.closes), [1, 1], 'both old and replacement runtimes must be closed once');
  assert.equal(router.usage({}, 'p1').agents.codex.path, null, 'no session may remain reported as live');
  assert.equal(await router.applyRouting('pane', { model: 'C' }), null);
  await assert.rejects(router.send('pane', rs0, { clientMessageId: 'm1', text: 'no' }, 'owner'), /session_closed/);
});

test('switches.forget() still removes, aborts and drops warmup when update() throws before reporting the error', async t => {
  let saveFails = false, cancelled = 0, discarded = 0, warmAborted = false, handoffCurrent = true;
  const prepareGate = Promise.withResolvers(), prepareEntered = Promise.withResolvers();
  const handoffGate = Promise.withResolvers(), handoffEntered = Promise.withResolvers();
  const session = {
    identity: {}, record: {}, path: 'native',
    spec: { terminalId: 'pane', agent: 'codex', owner: 'gui', model: 'm1', effort: 'high', fast: false },
  };
  const target = { agent: 'claude', path: 'api', model: 'opus', effort: 'high', fast: false };
  const switches = createSwitches({
    list: () => [session],
    choose: () => target,
    observe: () => ({ state: 'idle', background: { known: true, count: 0 }, pending: false }),
    checkTarget: async (_s, _t, signal) => { signal.addEventListener('abort', () => { warmAborted = true; }); },
    reserveLeadHandoff: () => ({ file: '/tmp/h', discard: () => { discarded++; } }),
    prepareHandoff: async (_s, _t, { current }) => {
      handoffEntered.resolve();
      await handoffGate.promise;
      handoffCurrent = current();
      return { handoffFile: '/tmp/h' };
    },
    prepare: async (_s, _t, _h, _c, _r, transition) => {
      transition.signal.addEventListener('abort', () => { warmAborted = true; });
      prepareEntered.resolve();
      await prepareGate.promise;
      return { session: { identity: {}, record: {}, path: 'api', spec: { ...session.spec, agent: 'claude' } }, cancel: async () => { cancelled++; }, commit: async () => {} };
    },
    publish: () => {},
    savePendingLeadSwitch: () => { if (saveFails) throw new Error('disk_full'); },
    handoffTimeoutMs: 60000,
    prepareHandoffTimeoutMs: 60000,
  });
  t.after(() => { prepareGate.resolve(); handoffGate.resolve(); return switches.close(); });

  switches.reconcile();
  await Promise.all([prepareEntered.promise, handoffEntered.promise]);
  saveFails = true;
  assert.throws(() => switches.forget('pane'), /disk_full/);
  assert.equal(switches.state('pane'), null, 'entry must be removed even when update() throws');
  assert.equal(warmAborted, true, 'warmup signal must be aborted even when update() throws');

  prepareGate.resolve();
  handoffGate.resolve();
  await switches.settled();
  assert.equal(handoffCurrent, false, 'attempt signal must be aborted so switch preparation stops');
  assert.equal(cancelled, 1, 'prepared warmup must be cancelled');
  assert.equal(discarded, 1, 'handoff reservation must be discarded');
});

test('router.stop() after forget() update() failure cancels warm target and second stop() waits for its cleanup', async t => {
  let switchTarget = null, saveFails = false, created = [];
  const warmStarted = Promise.withResolvers(), warmCloseEntered = Promise.withResolvers(), warmCloseGate = Promise.withResolvers();
  const makeProv = () => ({
    facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }),
    usage: { summary: () => ({}) },
    create(spec, emit) {
      let state = 'starting', seq = 0, closes = 0;
      const num = created.length + 1;
      const pub = (type, payload) => emit(makeEvent(spec, ++seq, `p-${num}`, type, payload));
      const rt = {
        spec, get closes() { return closes; },
        async start() {
          if (num === 2) { warmStarted.resolve(); return new Promise(() => {}); }
          state = 'idle'; pub('session.state', { state: 'idle', reason: null });
          return { providerSessionId: `p-${num}` };
        },
        async close() {
          closes++;
          if (num === 2) { warmCloseEntered.resolve(); await warmCloseGate.promise; }
          state = 'stopped';
        },
        status: () => ({ state, reason: null, requests: [] }),
        snapshot: () => ({ state, events: [], requests: [] }),
      };
      created.push(rt);
      return rt;
    },
  });
  const router = createRouter({
    codex: makeProv(), claude: makeProv(), settings: { get: () => ({}) },
    resolveSpec: (id, a) => ({ owner: 'gui', kind: 'local', agent: a, projectId: 'p1', terminalId: id, cwd: os.tmpdir(), model: 'm1', effort: 'high', fast: false }),
    chooseSwitchTarget: () => switchTarget,
    savePendingLeadSwitch: () => { if (saveFails) throw new Error('disk_full'); },
    emit() {},
  });
  t.after(() => { saveFails = false; warmCloseGate.resolve(); return router.close(); });

  const { runtimeSessionId } = await router.start('pane', { agent: 'codex' });
  switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
  void router.reconcileLead('p1', new Set(['pane']));
  await warmStarted.promise;

  saveFails = true;
  await assert.rejects(router.stop('pane', runtimeSessionId), /disk_full/);
  await warmCloseEntered.promise;
  assert.equal(router.switchState('pane'), null, 'switch entry must already be cleared on failed stop');

  saveFails = false;
  let retryDone = false;
  const retryStop = router.stop('pane', runtimeSessionId).then(() => { retryDone = true; });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(retryDone, false, 'retry stop() must still wait for the warm target cleanup');

  warmCloseGate.resolve();
  await retryStop;
  assert.deepEqual(created.map(rt => rt.closes), [1, 1], 'both source and cancelled warm target closed once');
  assert.equal(router.usage({}, 'p1').agents.codex.path, null);
});

function makeStopFixture(t, { openHook, closeHook, routingHook, chooseSwitchTarget, savePendingLeadSwitch, switchOptions } = {}) {
  const created = [], emits = [];
  const makeProv = () => ({
    facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }),
    usage: { summary: () => ({}) },
    create(spec, emit) {
      let state = 'starting', seq = 0, closes = 0;
      const num = created.length + 1;
      const pub = (type, payload) => emit(makeEvent(spec, ++seq, `p-${num}`, type, payload));
      const open = async () => {
        if (openHook) await openHook(num, spec, rt);
        state = 'idle'; pub('session.state', { state: 'idle', reason: null });
        return { providerSessionId: `p-${num}` };
      };
      const rt = {
        spec, get closes() { return closes; }, start: open, resume: open, exit() { state = 'stopped'; },
        async close() { closes++; if (closeHook) await closeHook(num, rt); state = 'stopped'; },
        ...(routingHook && { applyRouting: routingHook, async interrupt() { state = 'idle'; } }),
        status: () => ({ state, reason: null, requests: [] }),
        snapshot: () => ({ state, events: [], requests: [] }),
      };
      created.push(rt);
      return rt;
    },
  });
  const router = createRouter({
    codex: makeProv(), claude: makeProv(), settings: { get: () => ({}) },
    resolveSpec: (id, a) => ({ owner: 'gui', kind: 'local', agent: a, projectId: 'p1', terminalId: id, cwd: os.tmpdir(), model: 'm1', effort: 'high', fast: false }),
    chooseSwitchTarget, savePendingLeadSwitch, switchOptions, emit: ev => emits.push(ev),
  });
  t.after(() => router.close());
  return { router, created, emits };
}

test('stop() aborts and closes in-flight newConversation before waiting for switch cleanup and rejects new ones', async t => {
  const warmCloseEntered = Promise.withResolvers(), warmCloseGate = Promise.withResolvers();
  const ncEntered = Promise.withResolvers(), ncGate = Promise.withResolvers();
  let switchTarget = null;
  const f = makeStopFixture(t, {
    chooseSwitchTarget: () => switchTarget,
    openHook: async num => {
      if (num === 2) throw Object.assign(new Error('auth_failed'), { code: 'codex_auth_required', category: 'auth' });
      if (num === 3) { ncEntered.resolve(); await ncGate.promise; }
    },
    closeHook: async num => {
      if (num === 2) { warmCloseEntered.resolve(); await warmCloseGate.promise; }
    },
  });
  t.after(() => { ncGate.resolve(); warmCloseGate.resolve(); });

  const { runtimeSessionId: rs0 } = await f.router.start('pane', { agent: 'claude' });
  switchTarget = { agent: 'codex', path: 'native', model: 'm2' };
  void f.router.reconcileLead('p1', new Set(['pane']));
  await warmCloseEntered.promise;
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(f.router.switchState('pane')?.phase, 'stable');

  const ncP = f.router.newConversation('pane', rs0);
  await ncEntered.promise;
  const stopP = f.router.stop('pane', rs0);
  await assert.rejects(f.router.newConversation('pane', rs0), /session_closed/);
  ncGate.resolve();
  await assert.rejects(ncP, /session_closed/);
  assert.equal(f.created[2].closes, 1, 'in-flight newConversation must close before switch cleanup finishes');

  warmCloseGate.resolve();
  await stopP;
  assert.deepEqual(f.created.map(rt => rt.closes), [1, 1, 1], 'source, warm target and aborted newConversation all close once');
  assert.equal(f.router.usage({}, 'p1').agents.claude.path, null);
});

test('stop() clears stopTask on close failure so retry succeeds while concurrent stops share one cleanup', async t => {
  const firstCloseEntered = Promise.withResolvers(), firstCloseGate = Promise.withResolvers();
  let failClose = true;
  const f = makeStopFixture(t, {
    closeHook: async () => {
      if (!failClose) return;
      firstCloseEntered.resolve();
      await firstCloseGate.promise;
      throw new Error('close_failed');
    },
  });
  t.after(() => { failClose = false; firstCloseGate.resolve(); });

  const { runtimeSessionId } = await f.router.start('pane', { agent: 'codex' });
  const stop1 = f.router.stop('pane', runtimeSessionId);
  const stop2 = f.router.stop('pane', runtimeSessionId);
  await firstCloseEntered.promise;
  assert.equal(f.created[0].closes, 1, 'concurrent stops share one close()');

  firstCloseGate.resolve();
  await Promise.all([assert.rejects(stop1, /close_failed/), assert.rejects(stop2, /close_failed/)]);

  failClose = false;
  await f.router.stop('pane', runtimeSessionId);
  assert.equal(f.created[0].closes, 2, 'retry stop() runs close() again after failure');
  await f.router.stop('pane', runtimeSessionId);
  assert.equal(f.created[0].closes, 2, 'settled stop() reuses resolved stopTask');
  assert.equal(f.router.usage({}, 'p1').agents.codex.path, null);
});

test('router.forget() still closes session and awaits switch cleanup when switches.forget() throws', async t => {
  const warmStarted = Promise.withResolvers(), warmCloseEntered = Promise.withResolvers(), warmCloseGate = Promise.withResolvers();
  let switchTarget = null, saveFails = false;
  const f = makeStopFixture(t, {
    chooseSwitchTarget: () => switchTarget,
    savePendingLeadSwitch: () => { if (saveFails) throw new Error('disk_full'); },
    openHook: async num => { if (num === 2) { warmStarted.resolve(); return new Promise(() => {}); } },
    closeHook: async num => { if (num === 2) { warmCloseEntered.resolve(); await warmCloseGate.promise; } },
  });
  t.after(() => { saveFails = false; warmCloseGate.resolve(); });

  await f.router.start('pane', { agent: 'codex' });
  switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
  void f.router.reconcileLead('p1', new Set(['pane']));
  await warmStarted.promise;

  saveFails = true;
  let settled = false;
  const forgetting = f.router.forget('pane').finally(() => { settled = true; });
  await warmCloseEntered.promise;
  assert.equal(f.router.has('pane'), false, 'session slot cleared despite switch persistence failure');
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(settled, false, 'forget() still waits for cancelled switch warmup cleanup');

  warmCloseGate.resolve();
  await assert.rejects(forgetting, /disk_full/);
  assert.deepEqual(f.created.map(rt => rt.closes), [1, 1], 'both active session and warm target close once');
});

test('switches.update() still publishes stable switchState to UI when savePendingLeadSwitch throws', async t => {
  const warmStarted = Promise.withResolvers();
  let switchTarget = null, saveFails = false;
  const f = makeStopFixture(t, {
    chooseSwitchTarget: () => switchTarget,
    savePendingLeadSwitch: () => { if (saveFails) throw new Error('disk_full'); },
    openHook: async num => { if (num === 2) { warmStarted.resolve(); return new Promise(() => {}); } },
  });
  t.after(() => { saveFails = false; });

  const { runtimeSessionId } = await f.router.start('pane', { agent: 'codex' });
  switchTarget = { agent: 'claude', path: 'api', model: 'opus' };
  void f.router.reconcileLead('p1', new Set(['pane']));
  await warmStarted.promise;
  const lastBefore = f.emits.filter(e => e.type === 'switch.updated').at(-1)?.payload;
  assert.notEqual(lastBefore?.phase, 'stable');

  saveFails = true;
  await assert.rejects(f.router.stop('pane', runtimeSessionId), /disk_full/);
  assert.equal(f.router.switchState('pane'), null);
  const lastAfter = f.emits.filter(e => e.type === 'switch.updated').at(-1)?.payload;
  assert.equal(lastAfter?.phase, 'stable', 'UI must receive stable switchState even when saving throws');
});

test('a process that outlived its stop deadline blocks a new start only until it is gone and the pane was stopped', async t => {
  const closeGate = Promise.withResolvers();
  const f = makeStopFixture(t, {
    switchOptions: { routingTimeoutMs: 30 },
    routingHook: async () => { throw new Error('force_reconnect'); },
    closeHook: async num => { if (num === 1) await closeGate.promise; },
  });
  t.after(() => closeGate.resolve());
  const { runtimeSessionId } = await f.router.start('pane', { agent: 'codex' });
  await assert.rejects(f.router.applyRouting('pane', { model: 'B' }), /process_stop_timeout/);
  await assert.rejects(f.router.start('pane', { agent: 'codex' }), /process_stop_timeout/, 'the old process still runs');
  closeGate.resolve();
  const snapshot = f.router.snapshot('pane');
  assert.ok(snapshot, 'the pane keeps its session until the owner stops it');
  await f.router.stop('pane', runtimeSessionId);
  const next = await f.router.start('pane', { agent: 'codex' });
  assert.ok(next.runtimeSessionId && next.runtimeSessionId !== runtimeSessionId);
});

test('stop() ends a restart at once although an older switch target is still closing', async t => {
  const warmCloseEntered = Promise.withResolvers(), warmCloseGate = Promise.withResolvers();
  const startEntered = Promise.withResolvers(), startGate = Promise.withResolvers();
  let switchTarget = null;
  const f = makeStopFixture(t, {
    chooseSwitchTarget: () => switchTarget,
    openHook: async num => {
      if (num === 2) throw Object.assign(new Error('auth_failed'), { code: 'codex_auth_required', category: 'auth' });
      if (num === 3) { startEntered.resolve(); await startGate.promise; }
    },
    closeHook: async num => { if (num === 2) { warmCloseEntered.resolve(); await warmCloseGate.promise; } },
  });
  t.after(() => { startGate.resolve(); warmCloseGate.resolve(); });
  await f.router.start('pane', { agent: 'claude' });
  switchTarget = { agent: 'codex', path: 'native', model: 'm2' };
  void f.router.reconcileLead('p1', new Set(['pane']));
  await warmCloseEntered.promise;
  for (let i = 0; i < 10; i++) await Promise.resolve();
  switchTarget = null;
  f.created[0].exit();
  const restarted = assert.rejects(f.router.start('pane', { agent: 'claude', join: true }), /session_closed/);
  await startEntered.promise;
  await f.router.stop('pane', f.created[2].spec.runtimeSessionId);
  assert.equal(f.created[2].closes, 1, 'the opening session closes once, before the older target is gone');
  warmCloseGate.resolve();
  startGate.resolve();
  await restarted;
  assert.equal(f.router.usage({}, 'p1').agents.claude.path, null, 'no session stays reported as live');
});
