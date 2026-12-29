'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRouter, IDLE_PARK_MS } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { CodexAccountUsage } = require('../electron/features/agents/codex-account-usage.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomPending } = require('../electron/app/room-pending.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

const drain = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); };

function trackTimers(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const timeouts = new Set(), intervals = new Set();
  let maxActive = 0;
  const origSetTimeout = globalThis.setTimeout, origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval, origClearInterval = globalThis.clearInterval;
  const record = () => { maxActive = Math.max(maxActive, timeouts.size + intervals.size); };
  globalThis.setTimeout = (fn, ms, ...args) => {
    let handle;
    handle = origSetTimeout((...cb) => { timeouts.delete(handle); return fn(...cb); }, ms, ...args);
    timeouts.add(handle); record();
    return handle;
  };
  globalThis.clearTimeout = handle => { timeouts.delete(handle); return origClearTimeout(handle); };
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = origSetInterval(fn, ms, ...args);
    intervals.add(handle); record();
    return handle;
  };
  globalThis.clearInterval = handle => { intervals.delete(handle); return origClearInterval(handle); };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout; globalThis.clearTimeout = origClearTimeout;
    globalThis.setInterval = origSetInterval; globalThis.clearInterval = origClearInterval;
  });
  return {
    active: () => timeouts.size + intervals.size,
    maxActive: () => maxActive,
    tick: async ms => { t.mock.timers.tick(ms); await drain(); },
  };
}

const wakeStopped = () => Object.assign(new Error('本轮已中断。'), { code: 'interrupted' });
// A failed or stopped wake leaves the session parked (`ctl.failWake`); one that cannot go on says it is disconnected (`ctl.wakeEnds`).
function standInParkLifecycle(stateRef, ctl, emit) {
  let parked = false, parkInFlight = null, wakeInFlight = null, stop = null, parks = 0, wakes = 0;
  const parkable = runtime => {
    if (ctl.parkable) return ctl.parkable(runtime);
    if (stateRef.closed || parked || stateRef.state !== 'idle' || stateRef.requests.length) return { ok: false, reason: 'busy' };
    return { ok: true };
  };
  const park = async runtime => {
    if (parkInFlight) return parkInFlight;
    if (runtime.parkable()?.ok !== true) return false;
    parks++;
    parkInFlight = (async () => {
      if (ctl.parkGate) await ctl.parkGate.promise;
      if (stateRef.closed || stateRef.state !== 'idle') return false;
      parked = true; stateRef.setCli(false);
      return true;
    })().finally(() => { parkInFlight = null; });
    return parkInFlight;
  };
  const wake = async onWakeApplied => {
    if (stateRef.closed || !parked) return;
    if (wakeInFlight) return wakeInFlight;
    wakes++;
    stop = Promise.withResolvers();
    wakeInFlight = (async () => {
      await Promise.race([ctl.wakeGate?.promise, stop.promise]);
      if (stateRef.closed) return;
      if (ctl.failWake) {
        if (ctl.tellsFailure) emit('error', { code: ctl.failWake.code, message: 'told by the runtime', retryable: true, willRetry: false, stage: 'startup' });
        if (ctl.wakeEnds) {
          parked = false; stateRef.state = 'disconnected';
          emit('session.state', { state: 'disconnected', reason: ctl.failWake.message });
        }
        throw ctl.failWake;
      }
      parked = false; stateRef.setCli(true);
      onWakeApplied();
    })().finally(() => { wakeInFlight = null; });
    return wakeInFlight;
  };
  return {
    get parked() { return parked; }, set parked(v) { parked = v; },
    get waking() { return !!wakeInFlight; }, get parks() { return parks; }, get wakes() { return wakes; },
    parkable, park, wake,
    interrupt() { if (wakeInFlight && !ctl.wakeOutlivesStop) stop.reject(wakeStopped()); },
  };
}

function createStandInRuntime(spec, emit, ctl = {}, onCliDelta = null) {
  let liveCli = false, closes = 0, appliedMode = 0, pendingMode = false;
  let route = { model: spec.model ?? 'default', effort: spec.effort ?? null, fast: spec.fast ?? false };
  let permissions = spec.permissions ?? 'config';
  const requests = [], sent = [], appliedAtWake = [];
  const providerId = spec.providerSessionId || `thread-${spec.terminalId}`;
  const stream = createEventStream(spec, emit, () => Date.now());
  const setCli = next => { if (liveCli !== next) { liveCli = next; onCliDelta?.(next ? 1 : -1); } };
  const s = { state: 'stopped', closed: false, requests, setCli };
  const life = standInParkLifecycle(s, ctl, (type, payload) => stream.publish(type, payload));
  const runtime = {
    spec, stream, sent, appliedAtWake,
    get parked() { return life.parked; }, get liveCli() { return liveCli; },
    get parks() { return life.parks; }, get wakes() { return life.wakes; }, get closes() { return closes; },
    get route() { return route; }, get permissions() { return permissions; }, get appliedMode() { return appliedMode; },
    status: () => ({ state: s.state, requests: [...requests], reason: null }),
    snapshot: () => ({ ...stream.snapshot(), state: s.state, requests: [...requests] }),
    activity: () => ctl.activity?.() ?? { known: true, count: 0 },
    async start() {
      if (s.closed) throw new Error('session_closed');
      s.state = 'idle'; setCli(true); stream.provider(providerId);
      stream.publish('session.state', { state: 'idle', reason: null });
      return { providerSessionId: providerId };
    },
    resume() { return this.start(); },
    parkable: () => life.parkable(runtime),
    park: () => life.park(runtime),
    wake: () => life.wake(() => { appliedAtWake.push({ ...route, permissions, modeApplied: pendingMode }); if (pendingMode) { appliedMode++; pendingMode = false; } }),
    async send(input) {
      if (life.parked || life.waking) await runtime.wake();
      if (s.closed || s.state !== 'idle') return { clientMessageId: input.clientMessageId, status: 'rejected', reason: 'not_idle' };
      if (ctl.rejectSend) return { clientMessageId: input.clientMessageId, status: 'rejected', reason: ctl.rejectSend };
      sent.push(input);
      stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status: 'delivered' });
      return { clientMessageId: input.clientMessageId, status: 'delivered' };
    },
    async applyRouting(next) { if (ctl.routingGate) await ctl.routingGate.promise; route = { model: next.model ?? null, effort: next.effort ?? null, fast: next.fast ?? false }; return route; },
    async runOptions(patch) { if (patch.permissions !== undefined) permissions = patch.permissions; return { permissions }; },
    async applyMode() { if (life.parked) { pendingMode = true; return; } appliedMode++; },
    commands: async () => ctl.commands ?? [{ name: 'help', description: 'Help' }],
    models: async () => ctl.models ?? [{ id: 'sonnet', family: spec.agent }],
    readAccount: async () => ctl.account ?? { kind: 'subscription', active: true, scopeId: 'acct-1', observedAt: Date.now() },
    async readLimits() {
      ctl.onReadLimits?.();
      return ctl.limits ?? { observedAtMs: Date.now(), limitsById: { codex: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAtMs: Date.now() + 60_000 } } } };
    },
    interrupts: [],
    async interrupt(options) { runtime.interrupts.push(options); life.interrupt(); },
    async shell(clientMessageId, command) {
      sent.push({ clientMessageId, command });
      await ctl.shellGate?.promise;
      return { exitCode: 0 };
    },
    async answer(requestId, answer) {
      const idx = requests.findIndex(item => item.requestId === requestId);
      if (idx >= 0) requests.splice(idx, 1);
      stream.publish('request.resolved', { requestId, resolution: 'answered', reason: null });
      return { accepted: true, answer };
    },
    async close() { closes++; s.closed = true; life.parked = false; s.state = 'stopped'; setCli(false); },
    openRequest(requestId) { requests.push({ requestId }); stream.publish('request.opened', { requestId, kind: 'approval', title: 'Approve', detail: 'ok' }); },
    crash(reason = 'process_exited') { life.parked = false; s.state = 'disconnected'; setCli(false); stream.publish('session.state', { state: 'disconnected', reason }); },
  };
  if (ctl.omitParkable) delete runtime.parkable;
  return runtime;
}

function makeHarness(t, opts = {}) {
  const events = [], saved = new Map(), runtimes = new Map(), byAgent = [];
  let liveClis = 0;
  const hooks = {
    focused: null, drafts: new Set(), openDispatch: new Set(), waitingMail: new Set(), pendingMode: new Set(),
    claimRoomNote: opts.claimRoomNote ?? (() => null),
    ...opts.hooks,
  };
  const makeProvider = agent => ({
    facts: () => opts.facts?.(agent) ?? [],
    usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { save: () => ({ saved: true }), clear: () => ({ saved: false }), status: () => ({ saved: false }) },
    onAvailabilityChange: () => () => {},
    create(spec, emit) {
      const ctl = typeof opts.runtimeControl === 'function' ? opts.runtimeControl(spec) : (opts.runtimeControl?.[spec.terminalId] || {});
      const rt = createStandInRuntime(spec, emit, ctl, d => { liveClis += d; });
      runtimes.set(spec.terminalId, rt);
      byAgent.push({ agent, spec, rt });
      return rt;
    },
  });
  const router = createRouter({
    claude: makeProvider('claude'), codex: makeProvider('codex'), agy: makeProvider('agy'),
    settings: { get: () => opts.settings ?? { claudePath: 'api-then-terminal', codexView: 'native' } },
    now: () => Date.now(),
    emit: event => events.push(event),
    changed: (id, event) => opts.changed?.(id, event),
    saveSession: (id, info) => saved.set(id, { ...(saved.get(id) || {}), ...info }),
    resolveSpec: opts.resolveSpec ?? ((id, agent) => ({
      owner: 'gui', kind: 'local', projectId: opts.projectId ?? 'p1', terminalId: id, agent,
      cwd: `/repo/${id}`, sessionId: `s-${id}`, sessionKey: `k-${id}`,
    })),
    isStartupRestore: opts.isStartupRestore,
    isFocused: id => hooks.focused === id,
    hasDraft: id => hooks.drafts.has(id),
    hasOpenDispatch: id => hooks.openDispatch.has(id),
    hasWaitingRoomMail: id => hooks.waitingMail.has(id),
    hasPendingMode: id => hooks.pendingMode.has(id),
    claimRoomNote: (...args) => hooks.claimRoomNote(...args),
    ...(opts.routerExtra || {}),
  });
  t.after(() => router.close());
  return { router, events, saved, runtimes, byAgent, hooks, liveClis: () => liveClis };
}

test('IDLE_PARK_MS holds both grace times; untouched startup restore parks at 2 min and touched/ordinary cards at 15 min', async t => {
  assert.equal(IDLE_PARK_MS.idle, 15 * 60 * 1000);
  assert.equal(IDLE_PARK_MS.startupRestored, 2 * 60 * 1000);
  const timers = trackTimers(t);
  const h = makeHarness(t, { isStartupRestore: id => id !== 'ordinary' });
  await h.router.start('restored', { agent: 'claude' });
  await h.router.start('touched', { agent: 'claude' });
  await h.router.start('ordinary', { agent: 'claude' });
  h.router.focusChanged('touched');
  h.router.focusChanged(null);
  assert.equal(h.liveClis(), 3);
  assert.equal(timers.active(), 1, 'one shared sweep timer covers all three cards');
  await timers.tick(IDLE_PARK_MS.startupRestored - 1000);
  assert.deepEqual([h.router.isParked('restored'), h.router.isParked('touched'), h.router.isParked('ordinary')], [false, false, false]);
  await timers.tick(1000);
  assert.deepEqual([h.router.isParked('restored'), h.router.isParked('touched'), h.router.isParked('ordinary')], [true, false, false]);
  assert.equal(h.liveClis(), 2);
  await timers.tick(IDLE_PARK_MS.idle - IDLE_PARK_MS.startupRestored - 1000);
  assert.deepEqual([h.router.isParked('touched'), h.router.isParked('ordinary')], [false, false]);
  await timers.tick(1000);
  assert.deepEqual([h.router.isParked('touched'), h.router.isParked('ordinary')], [true, true]);
  assert.equal(h.liveClis(), 0);
  assert.equal(timers.active(), 0, 'timer stops completely once all cards park');
});

test('non-parkable candidates arm zero timers and runtime parkable refusals keep a session awake', async t => {
  const timers = trackTimers(t);
  const modes = { worker: { owner: 'dispatch', kind: 'local' }, ssh: { owner: 'gui', kind: 'ssh' }, plain: { owner: 'gui', kind: 'local' } };
  const h = makeHarness(t, {
    resolveSpec: (id, agent) => ({
      ...(modes[id] || { owner: 'gui', kind: 'local' }), projectId: 'p1', terminalId: id, agent,
      cwd: `/repo/${id}`, sessionId: `s-${id}`, sessionKey: `k-${id}`,
    }),
    runtimeControl: spec => spec.terminalId === 'plain' ? { omitParkable: true } : {},
  });
  await h.router.start('worker', { agent: 'claude' });
  await h.router.start('ssh', { agent: 'claude' });
  await h.router.start('plain', { agent: 'claude' });
  assert.equal(timers.maxActive(), 0, 'dispatch, SSH and runtimes without parkable arm no sweep timer');
  await timers.tick(30 * 60 * 1000);
  assert.equal(h.liveClis(), 3);
  let verdict = { ok: false, reason: 'external_mcp' };
  const h2 = makeHarness(t, {
    runtimeControl: { guard: { parkable: () => { if (verdict === 'throw') throw new Error('bad'); return verdict; } } },
  });
  await h2.router.start('guard', { agent: 'claude' });
  for (const next of [{ ok: false, reason: 'external_mcp' }, null, undefined, {}, 'throw']) {
    verdict = next;
    await timers.tick(IDLE_PARK_MS.idle + IDLE_PARK_MS.sweep);
    assert.equal(h2.router.isParked('guard'), false, `verdict ${String(next)} keeps session awake`);
  }
  verdict = { ok: true };
  await timers.tick(IDLE_PARK_MS.sweep);
  assert.equal(h2.router.isParked('guard'), true);
});

test('every policy condition keeps a session awake: dispatch, queue, room mail, questions, mode/seat change, focus, draft and turn', async t => {
  const timers = trackTimers(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-park-mail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pending = createRoomPending({
    directory: dir, scope: async () => ({ project: { id: 'p1' }, terminalId: 'mail', segmentId: 'seg', segmentIds: ['seg'] }),
    retry: async () => ({ status: 'waiting' }), publish: async () => {}, validate: () => {}, recipientOf: (_r, target) => target.seat,
    now: () => Date.now(), scheduleTimer: () => ({ unref() {} }), cancelTimer: () => {},
  });
  t.after(() => pending.dispose());
  await pending.add({ project: { id: 'p1' }, terminalId: 'mail', segmentId: 'seg', segmentIds: ['seg'] },
    { id: randomUUID(), roomId: 'mail', segmentId: 'seg', at: Date.now(), speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: 'hi' }], targets: [{ seat: 'b' }] },
    [{ target: { seat: 'b' }, runId: null, status: 'waiting', expiresAt: Date.now() + 86_400_000 }], [], ['seat:b']);
  assert.equal(pending.hasWaiting('mail'), true);
  assert.equal(pending.hasWaiting('other'), false);
  const memory = { openProjectMemory: async () => ({ available: true, rows: [], entries: [], runs: [] }) };
  const rooms = createRoomHistory({ userData: dir, memory, findTerminal: () => null, getSession: () => null, report: assert.ifError, publish() {} });
  const roomHost = createRoomHost({ history: rooms, memory, routing: () => ({ seatsInfo: () => ({ roles: [] }) }), send() {}, report: assert.ifError, translate: x => x });
  t.after(async () => { await roomHost.dispose(); await rooms.flush(); });
  assert.equal(roomHost.hasWaitingMail('mail'), false);

  const routingGate = Promise.withResolvers();
  let bg = { known: true, count: 0 };
  const h = makeHarness(t, {
    runtimeControl: spec => ({
      ...(spec.terminalId === 'seat' && { routingGate }),
      ...(spec.terminalId === 'modeq' && { activity: () => bg }),
    }),
    hooks: { waitingMail: new Set(['mail']) },
  });
  const ids = ['disp', 'queue', 'mail', 'req', 'modeq', 'modep', 'seat', 'focus', 'draft', 'turn'];
  const started = {};
  for (const id of ids) started[id] = (await h.router.start(id, { agent: 'claude' })).runtimeSessionId;
  h.hooks.openDispatch.add('disp');
  h.runtimes.get('queue').stream.publish('input.receipt', { clientMessageId: 'q1', status: 'queued' });
  h.runtimes.get('req').openRequest('r1');
  bg = { known: true, count: 1 };
  const modeAsk = h.router.applyMode('modeq');
  h.hooks.pendingMode.add('modep');
  const routingPending = h.router.applyRouting('seat', { model: 'opus', effort: 'high', fast: false });
  h.router.focusChanged('focus');
  h.router.draftChanged('draft', true);
  h.runtimes.get('turn').stream.publish('turn.started', { clientMessageId: 't1', origin: 'user' }, { turnId: 'turn-1' });
  await timers.tick(IDLE_PARK_MS.idle + IDLE_PARK_MS.sweep);
  for (const id of ids) assert.equal(h.router.isParked(id), false, `${id} must stay awake`);

  h.hooks.openDispatch.delete('disp');
  h.runtimes.get('queue').stream.publish('input.receipt', { clientMessageId: 'q1', status: 'consumed' });
  h.hooks.waitingMail.delete('mail');
  await h.router.answer('req', started.req, 'r1', { decision: 'allow' });
  bg = { known: true, count: 0 };
  await h.router.applyMode('modeq');
  await modeAsk;
  h.hooks.pendingMode.delete('modep');
  routingGate.resolve();
  await routingPending;
  h.router.focusChanged(null);
  h.router.draftChanged('draft', false);
  h.runtimes.get('turn').stream.publish('turn.completed', { status: 'completed' }, { turnId: 'turn-1' });
  await timers.tick(IDLE_PARK_MS.idle + IDLE_PARK_MS.sweep);
  for (const id of ids) assert.equal(h.router.isParked(id), true, `${id} parks once its blocker clears`);
  assert.equal(timers.active(), 0);
});

test('messages sent during park, while parked, during wake and after failed wake arrive once or come back unsent', async t => {
  const timers = trackTimers(t);
  const ctl = { t1: {}, t2: {} };
  const h = makeHarness(t, { runtimeControl: spec => ctl[spec.terminalId] });
  const { runtimeSessionId: sid1 } = await h.router.start('t1', { agent: 'claude' });
  const rt1 = h.runtimes.get('t1');
  ctl.t1.parkGate = Promise.withResolvers();
  await timers.tick(IDLE_PARK_MS.idle);
  assert.equal(rt1.parks, 1);
  const duringPark = h.router.send('t1', sid1, { clientMessageId: 'm-park', text: 'during park' }, 'owner');
  ctl.t1.parkGate.resolve();
  assert.equal((await duringPark).status, 'delivered');
  assert.deepEqual(rt1.sent.map(m => m.clientMessageId), ['m-park']);
  assert.equal(rt1.wakes, 1);
  ctl.t1.parkGate = null;
  await timers.tick(IDLE_PARK_MS.idle);
  assert.equal(h.router.isParked('t1'), true);
  ctl.t1.wakeGate = Promise.withResolvers();
  const m1 = h.router.send('t1', sid1, { clientMessageId: 'm1', text: 'first' }, 'owner');
  const m2 = h.router.send('t1', sid1, { clientMessageId: 'm2', text: 'second' }, 'owner');
  await drain();
  const m3 = h.router.send('t1', sid1, { clientMessageId: 'm3', text: 'during wake' }, 'owner');
  ctl.t1.wakeGate.resolve();
  assert.deepEqual((await Promise.all([m1, m2, m3])).map(r => r.status), ['delivered', 'delivered', 'delivered']);
  assert.equal(rt1.wakes, 2, 'concurrent sends while parked and during wake share one wake');
  assert.deepEqual(rt1.sent.map(m => m.clientMessageId), ['m-park', 'm1', 'm2', 'm3']);
  assert.equal((await h.router.send('t1', sid1, { clientMessageId: 'm1', text: 'first' }, 'owner')).status, 'delivered');
  assert.equal(rt1.sent.length, 4, 'duplicate clientMessageId is never sent twice');
});

test('a failed wake tells its reason once, gives the text back unsent and is tried again by the next message, never by a notice', async t => {
  const timers = trackTimers(t), flushed = [];
  const ctl = { silent: {}, telling: { tellsFailure: true }, gone: { wakeEnds: true } };
  const h = makeHarness(t, { runtimeControl: spec => ctl[spec.terminalId], routerExtra: { settleLeadSwitch: id => { flushed.push(id); } } });
  const of = (id, type, match) => h.events.filter(e => e.terminalId === id && e.type === type && match(e.payload)).map(e => e.payload);
  const disconnected = id => of(id, 'session.state', p => p.state === 'disconnected').length;
  const sids = {};
  for (const id of Object.keys(ctl)) sids[id] = (await h.router.start(id, { agent: 'claude' })).runtimeSessionId;
  await timers.tick(IDLE_PARK_MS.idle);
  const send = (id, clientMessageId, source = 'owner') => h.router.send(id, sids[id], { clientMessageId, text: clientMessageId }, source);
  for (const id of ['silent', 'telling']) {
    const rt = h.runtimes.get(id), refused = { status: 'rejected', reason: 'spawn_failed' }, told = { ...refused, reason: '找不到程序。' };
    ctl[id].failWake = Object.assign(new Error('找不到程序。'), { code: 'spawn_failed' });
    assert.deepEqual(await Promise.all([send(id, 'f1'), send(id, 'f2')]), [told, told]);
    assert.equal(rt.wakes, 1, 'messages that waited for one wake share its failure');
    assert.deepEqual([await send(id, 'n1', 'system'), await send(id, 'n2', 'system'), rt.wakes], [refused, refused, 1]);
    await timers.tick(IDLE_PARK_MS.idle);
    assert.deepEqual([rt.wakes, timers.active()], [1, 0], 'the sweep does not try again');
    assert.deepEqual([await send(id, 'f3'), rt.wakes], [told, 2]);
    assert.deepEqual(of(id, 'error', () => true).map(p => p.message), Array(2).fill(id === 'telling' ? 'told by the runtime' : '找不到程序。'));
    assert.deepEqual(of(id, 'item.upsert', p => p.content?.unsent).map(p => p.content.text), ['f1', 'f2', 'f3']);
    assert.deepEqual([disconnected(id), rt.sent.length, h.router.isParked(id), flushed.length], [0, 0, true, 0]);
    ctl[id].failWake = null;
    assert.deepEqual([(await send(id, 'f4')).status, rt.wakes], ['delivered', 3]);
    await drain();
    assert.deepEqual(flushed.splice(0), [id], 'the notices held meanwhile are looked at again');
    await timers.tick(IDLE_PARK_MS.idle);
    assert.equal((await send(id, 'n3', 'system')).status, 'delivered', 'a wake that worked lets notices wake it again');
  }
  ctl.gone.failWake = Object.assign(new Error('process_exited'), { code: 'process_exited' });
  assert.equal((await send('gone', 'g1')).reason, 'process_exited');
  assert.equal((await send('gone', 'g2')).reason, 'process_exited');
  assert.deepEqual([h.runtimes.get('gone').wakes, disconnected('gone'), h.router.isParked('gone')], [1, 1, false], 'what cannot go on waits for Reconnect');
});

test('a failed start whose code is a number is told by the words or the code of the start failure', async t => {
  const timers = trackTimers(t), failWake = () => Object.assign(new Error('rpc_rejected'), { code: -32600 });
  for (const [agent, reason, words] of [['codex', 'codex_start_failed', 'Codex app-server 连接失败，请重试。'], ['claude', 'wake_failed', 'wake_failed']]) {
    const h = makeHarness(t, { runtimeControl: { t1: { failWake: failWake() } } }), { runtimeSessionId: sid } = await h.router.start('t1', { agent });
    await timers.tick(IDLE_PARK_MS.idle);
    for (const [source, told] of [['owner', words], ['system', reason]]) {
      assert.deepEqual(await h.router.send('t1', sid, { clientMessageId: source, text: 'x' }, source), { status: 'rejected', reason: told }, source);
    }
    assert.deepEqual(h.events.filter(e => e.type === 'error').map(e => e.payload.code), [reason]);
  }
});

test('messages sent before or during a model or depth change that ends a resume wait for it and go once, in order; a notice comes back', async t => {
  const timers = trackTimers(t);
  for (const disconnects of [false, true]) {
    const closeGate = Promise.withResolvers(), closing = Promise.withResolvers();
    t.after(() => closeGate.resolve());
    const ctl = { t1: {} }, h = makeHarness(t, { runtimeControl: ctl }), { runtimeSessionId: sid } = await h.router.start('t1', { agent: 'codex' });
    const rt = h.runtimes.get('t1'), { close } = rt;
    const send = (id, source = 'owner') => h.router.send('t1', sid, { clientMessageId: id, text: id }, source);
    await timers.tick(IDLE_PARK_MS.idle);
    ctl.t1.wakeGate = Promise.withResolvers();
    rt.close = async () => {
      if (disconnects) rt.crash();
      ctl.t1.wakeGate.reject(Object.assign(new Error('session_closed'), { code: 'closed' }));
      closing.resolve();
      await closeGate.promise;
      return close();
    };
    const held = [send('m1'), send('m2')], notice = send('n1', 'system');
    await drain();
    const changed = h.router.applyRouting('t1', { model: 'gpt-6.2-sol', effort: 'low', fast: false });
    await closing.promise;
    assert.deepEqual(await notice, { status: 'rejected', reason: 'switch_in_progress' });
    held.push(send('m3'));
    await drain();
    assert.deepEqual([rt.sent, h.runtimes.get('t1') === rt], [[], true], 'nothing goes out before the change is done');
    closeGate.resolve();
    await changed;
    assert.deepEqual((await Promise.all(held)).map(({ status }) => status), Array(3).fill('delivered'));
    assert.deepEqual([rt.sent, h.runtimes.get('t1').sent.map(m => m.text)], [[], ['m1', 'm2', 'm3']]);
    assert.deepEqual(h.events.filter(e => e.payload.content?.unsent), []);
    const next = h.events.findLast(e => e.runtimeSessionId).runtimeSessionId;
    assert.equal((await h.router.send('t1', next, { clientMessageId: 'm4', text: 'm4' }, 'owner')).status, 'delivered');
  }
});

test('a stop takes back every order the router holds for a wake, whether the wake ends with it or not', async t => {
  const timers = trackTimers(t);
  for (const wakeOutlivesStop of [false, true]) {
    const ctl = { t1: { wakeOutlivesStop } }, h = makeHarness(t, { runtimeControl: ctl });
    const { runtimeSessionId: sid } = await h.router.start('t1', { agent: 'codex' }), rt = h.runtimes.get('t1');
    const send = (id, source = 'owner') => h.router.send('t1', sid, { clientMessageId: id, text: id }, source);
    await timers.tick(IDLE_PARK_MS.idle);
    const before = h.events.length;
    ctl.t1.wakeGate = Promise.withResolvers();
    const held = [send('m1'), h.router.shell('t1', sid, 'c1', 'echo hi').catch(error => ({ status: 'rejected', reason: error.code })), send('m2'), send('n1', 'system')];
    await drain();
    await h.router.interrupt('t1', sid);
    const after = [send('m3'), h.router.shell('t1', sid, 'c2', 'echo later')];
    ctl.t1.wakeGate.resolve();
    assert.deepEqual(await Promise.all(held), Array(4).fill({ status: 'rejected', reason: 'interrupted' }));
    assert.deepEqual([(await after[0]).status, await after[1]], ['delivered', { exitCode: 0 }]);
    assert.deepEqual(rt.sent.map(m => m.clientMessageId), ['m3', 'c2'], 'only what came after the stop reaches the session');
    const told = h.events.slice(before);
    assert.deepEqual(told.filter(e => e.type === 'item.upsert' && e.payload.content?.unsent).map(e => e.itemId), ['m1', 'm2']);
    assert.equal(told.some(e => e.type === 'error' || e.type === 'session.state'), false, 'a stopped wake is no failure');

    await timers.tick(IDLE_PARK_MS.idle);
    const wakes = rt.wakes;
    await h.router.interrupt('t1', sid);
    assert.deepEqual([h.router.isParked('t1'), rt.wakes], [true, wakes], 'a stop with nothing running wakes nothing');
    ctl.t1.wakeGate = Promise.withResolvers();
    const queued = send('m4');
    await drain();
    await h.router.interrupt('t1', sid, { keepQueue: true });
    ctl.t1.wakeGate.resolve();
    assert.equal((await queued).status, 'delivered', 'a stop of the reply alone lets the waiting message go on');

    ctl.t1.parkGate = Promise.withResolvers();
    await timers.tick(IDLE_PARK_MS.idle);
    const started = rt.wakes, early = send('m5');
    await h.router.interrupt('t1', sid);
    ctl.t1.parkGate.resolve();
    assert.deepEqual([(await early).reason, rt.wakes], ['interrupted', started], 'a stop while the session is still being released starts nothing');
  }
});

test('a !command keeps its place among messages during a wake and holds the session until its output is handed over', async t => {
  const timers = trackTimers(t);
  for (const agent of ['claude', 'codex']) {
    const ctl = { t1: {} }, h = makeHarness(t, { runtimeControl: ctl });
    const { runtimeSessionId: sid } = await h.router.start('t1', { agent }), rt = h.runtimes.get('t1');
    const send = id => h.router.send('t1', sid, { clientMessageId: id, text: id }, 'owner');
    await timers.tick(IDLE_PARK_MS.idle);
    ctl.t1.wakeGate = Promise.withResolvers();
    ctl.t1.shellGate = Promise.withResolvers();
    const m1 = send('m1'), command = h.router.shell('t1', sid, 'c1', 'npm test'), m2 = send('m2');
    await drain();
    assert.equal(rt.sent.length, 0);
    ctl.t1.wakeGate.resolve();
    await Promise.all([m1, m2]);
    assert.deepEqual([rt.sent.map(m => m.clientMessageId), rt.wakes], [['m1', 'c1', 'm2'], 1]);
    const { parks } = rt;
    await timers.tick(2 * IDLE_PARK_MS.idle);
    assert.equal(rt.parks, parks, 'no release while the command runs');
    ctl.t1.shellGate.resolve();
    assert.deepEqual(await command, { exitCode: 0 });
    await timers.tick(IDLE_PARK_MS.idle - 1000);
    assert.equal(rt.parks, parks, 'the idle time starts when the command is over');
    await timers.tick(1000);
    assert.equal(h.router.isParked('t1'), true);
  }
});

test('Stop ends a !command that a released Claude session runs, and its output never reaches the model', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-park-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = fakeSdk({ init: false }), running = Promise.withResolvers(), idle = Promise.withResolvers();
  const sdk = { query(spec) {
    const query = Object.assign(fake.sdk.query(spec), { mcpServerStatus: async () => [], supportedModels: async () => [], supportedCommands: async () => [] });
    fake.emit({ type: 'system', subtype: 'init', session_id: fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake-model', mcp_servers: [] });
    return query;
  } };
  const deps = {
    loadSdk: async () => sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => 'sk-ant-offline-park-fixture-only' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    runCommand: ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ exitCode: null, stdout: 'half', stderr: '', closed: Promise.resolve() }), { once: true });
      running.resolve();
    }),
  };
  let session, turns = 0;
  const router = createRouter({
    claude: { facts: () => [], create: (spec, emit) => (session = createClaudeSession(spec, emit, deps)) }, codex: {}, agy: {},
    settings: { get: () => ({}) }, now: Date.now,
    emit: ({ type, payload }) => {
      if (type === 'turn.completed') turns++;
      if (type === 'session.state' && payload.state === 'idle' && turns) idle.resolve();
    },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p1', terminalId: id, agent, cwd: dir, env: { PATH: '' }, sessionId: 's', sessionKey: 'k' }),
  });
  t.after(() => router.close());
  const { runtimeSessionId: sid } = await router.start('t1', { agent: 'claude' });
  await router.send('t1', sid, { clientMessageId: randomUUID(), text: 'hello' }, 'owner');
  await idle.promise;
  assert.equal(await session.park(), true);
  const command = router.shell('t1', sid, randomUUID(), 'npm test');
  await running.promise;
  await router.interrupt('t1', sid);
  assert.deepEqual(await command, { exitCode: null });
  assert.deepEqual([fake.inputs.length, fake.calls.length, router.isParked('t1')], [1, 1, true]);
});

test('automatic sends, native:warm and focus wake parked sessions; claimNote counts as delivered only after wake', async t => {
  const timers = trackTimers(t);
  let claims = 0, restored = 0, delivered = 0;
  const ctl = { t1: {}, t2: {} };
  const h = makeHarness(t, {
    runtimeControl: spec => ctl[spec.terminalId],
    claimRoomNote: () => {
      claims++;
      return { text: '[Room] update', restore: () => { restored++; }, delivered: () => { delivered++; } };
    },
  });
  const { runtimeSessionId: sid1 } = await h.router.start('t1', { agent: 'claude' });
  await timers.tick(IDLE_PARK_MS.idle);
  ctl.t1.failWake = Object.assign(new Error('wake_boom'), { code: 'wake_boom' });
  assert.equal((await h.router.send('t1', sid1, { clientMessageId: 'rm-1', text: 'owner msg' }, 'owner')).status, 'rejected');
  assert.deepEqual([claims, restored, delivered], [0, 0, 0], 'failed wake never consumes roomHost.claimNote');
  const { runtimeSessionId: sid2 } = await h.router.start('t2', { agent: 'claude' });
  const rt2 = h.runtimes.get('t2');
  await timers.tick(IDLE_PARK_MS.idle);
  ctl.t2.rejectSend = 'busy';
  assert.equal((await h.router.send('t2', sid2, { clientMessageId: 'rm-2', text: 'owner msg' }, 'owner')).status, 'rejected');
  assert.deepEqual([claims, restored, delivered], [1, 1, 0], 'rejected send after wake restores claimNote');
  ctl.t2.rejectSend = null;
  await timers.tick(IDLE_PARK_MS.idle);
  assert.equal((await h.router.send('t2', sid2, { clientMessageId: 'rm-3', text: 'owner msg' }, 'owner')).status, 'delivered');
  assert.deepEqual([claims, restored, delivered], [2, 1, 1], 'successful wake + send delivers claimNote once');
  assert.equal(rt2.sent.at(-1).roomNote, '[Room] update');
  const listeners = new Map();
  registerIpc({ handle() {}, listen: (ch, fn) => listeners.set(ch, fn), router: h.router, settings: { get: () => ({}) }, claude: { credentials: { status: () => ({}) } } });
  await timers.tick(IDLE_PARK_MS.idle);
  const beforeWarm = rt2.wakes;
  listeners.get('native:warm')('t2');
  await drain();
  assert.equal(h.router.isParked('t2'), false);
  assert.equal(rt2.wakes, beforeWarm + 1);
  for (const arg of ['t2', 'missing', null]) listeners.get('native:warm')(arg);
  await drain();
  assert.equal(rt2.wakes, beforeWarm + 1, 'native:warm does nothing when already awake or unknown');
  await timers.tick(IDLE_PARK_MS.idle);
  h.router.focusChanged('t2');
  await drain();
  assert.equal(h.router.isParked('t2'), false, 'focusing a parked card wakes it early');
  h.router.focusChanged(null);
  const sessions = new Map([['t2', { terminalId: 't2', projectId: 'p1', agent: 'claude', nativeStructured: true, nativeRuntimeSessionId: sid2, sessionKey: 'k-t2', cliActive: true }]]);
  const host = createNativeHost({
    sessions, nativeSpecs: new Map(), nativeSessions: h.router, randomUUID, report: error => { throw error; },
    routing: { seatsInfo: () => ({ conductor: true, roles: [] }), noticeState: () => ({ conductor: true }), modeNote: () => 'Mode switched' },
    adapterOf: () => ({ notes: { message: text => ({ send: text }) } }),
  });
  const project = { id: 'p1', kind: 'local', path: '/repo/t2' };
  for (const trigger of [
    () => host.roleEnded(sessions.get('t2'), project, { id: randomUUID(), reason: 'exit', exitCode: 0 }),
    () => host.deliverSystemNotice(sessions.get('t2'), project, { key: 'ci:1', text: 'CI passed' }),
    () => host.tellMode(sessions.get('t2'), project),
  ]) {
    await timers.tick(IDLE_PARK_MS.idle);
    assert.equal(h.router.isParked('t2'), true);
    await trigger();
    assert.equal(h.router.isParked('t2'), false, 'automatic send wakes parked session');
  }
  const mainTree = syntax('electron/main.cjs');
  assert.ok(nodes(mainTree, n => ts.isStringLiteral(n) && n.text === 'native:warm').length > 0, 'main.cjs listens for native:warm');
  assert.ok(nodes(mainTree, n => ts.isIdentifier(n) && n.text === 'focusChanged').length > 0, 'main.cjs forwards focusChanged');
});

test('parked sessions keep events silent, store options without waking, and read as idle connected for restore, usage, account and completion', async t => {
  const timers = trackTimers(t);
  let notifications = 0;
  const project = { id: 'p1', name: 'P1', kind: 'local', path: '/repo/t1', unread: false, lastCompletedAt: null };
  const session = {
    terminalId: 't1', projectId: 'p1', agent: 'codex', cliActive: true, status: 'codex', nativeStructured: true,
    codexActivity: 'unknown', nativeMessages: new Map(),
    promptQueue: { list: () => [], finish() {}, cancel() {} },
    completionWork: { begin() {}, end() {}, state: s => s.state, mainTurn: () => null, notifications: new Set() },
  };
  const sessions = new Map([['t1', session]]), nativeSpecs = new Map();
  const deps = {
    sessions, nativeSpecs, Date,
    store: {
      settings: { notifyOnComplete: true }, projects: [project],
      findTerminal: () => ({ project, record: { id: 't1' } }),
      expectCompletion() {}, setRestore() {}, complete(_id, _key, at) { project.lastCompletedAt = at; return true; },
    },
    summarizeTask: text => text || '',
    notifyCompletion: () => { notifications++; },
    createNativeUsage: () => ({ apply() {}, snapshot: () => ({}) }),
    broadcast() {}, scheduleState() {}, scrubProjectSkills: async () => {},
    nativeSessions: { tokenRate: () => null },
  };
  Object.assign(deps, createTurnActivity(deps));
  const shellEvents = createShellEvents(deps);
  const h = makeHarness(t, {
    resolveSpec: (id, agent) => {
      const spec = { owner: 'gui', kind: 'local', projectId: 'p1', terminalId: id, agent, cwd: '/repo/t1', sessionId: 's-1', sessionKey: 'k-1' };
      nativeSpecs.set(id, spec);
      return spec;
    },
    changed: (id, event) => { if (event) shellEvents.structuredEvent(id, event); },
  });
  const { runtimeSessionId: sid } = await h.router.start('t1', { agent: 'codex' });
  session.nativeRuntimeSessionId = sid;
  const rt = h.runtimes.get('t1');
  rt.stream.turn('turn-1');
  rt.stream.publish('turn.started', { clientMessageId: 'c1', origin: 'user' });
  rt.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'done' } }, { itemId: 'a1' });
  rt.stream.publish('turn.completed', { status: 'completed' });
  rt.stream.turn(null);
  assert.equal(session.codexActivity, 'complete');
  assert.equal(notifications, 1);
  const completedAt = session.lastCompletedAt;
  const eventsBeforePark = h.events.length;

  await timers.tick(IDLE_PARK_MS.idle);
  assert.equal(h.router.isParked('t1'), true);
  assert.equal(h.events.slice(eventsBeforePark).filter(e => e.type === 'session.state').length, 0, 'park emits no state/disconnect event');
  assert.equal(h.router.snapshot('t1').runtimeSessionId, sid);
  assert.deepEqual(await h.router.commands('t1', sid), [{ name: 'help', description: 'Help' }]);
  assert.deepEqual(await rt.models(), [{ id: 'sonnet', family: 'codex' }]);
  await h.router.applyRouting('t1', { model: 'gpt-5', effort: 'high', fast: true });
  await h.router.runOptions('t1', sid, { permissions: 'full' });
  await h.router.applyMode('t1');
  assert.equal(h.router.isParked('t1'), true, 'options and mode changes do not wake parked session');
  assert.equal(rt.wakes, 0);
  assert.equal(h.saved.get('t1').providerSessionId, 'thread-t1');
  assert.equal(h.router.usage({}, 'p1').agents.codex.path, 'native');
  assert.equal((await rt.readAccount()).kind, 'subscription');
  assert.equal(session.codexActivity, 'complete');
  assert.equal(session.lastCompletedAt, completedAt);
  assert.equal(notifications, 1);

  await h.router.warm('t1');
  assert.equal(h.router.isParked('t1'), false);
  assert.equal(rt.wakes, 1);
  assert.deepEqual(rt.appliedAtWake, [{ model: 'gpt-5', effort: 'high', fast: true, permissions: 'full', modeApplied: true }]);
  assert.equal(h.events.slice(eventsBeforePark).filter(e => e.type === 'session.state').length, 0, 'wake emits no state/disconnect event');
  assert.equal(h.router.snapshot('t1').events.filter(e => e.itemId === 'a1').length, 1, 'history is not replayed twice');
  assert.equal(notifications, 1, 'park and wake never raise completion notice again');
});

test('8 idle cards (Claude + Codex) share one sweep timer and end with 0 live CLIs and 0 timers', async t => {
  const timers = trackTimers(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-park-8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let liveClis = 0, fallbackReads = 0;
  const codexAccounts = new CodexAccountUsage({
    interval: 60_000, scope: async () => null,
    read: async () => { fallbackReads++; return { resets: null, resetQuery: { state: 'ready' } }; },
  });
  t.after(() => codexAccounts.dispose());
  const fakeProvider = () => () => ({
    facts: () => [], usage: { summary: () => ({}) }, onAvailabilityChange: () => () => {},
    create: (spec, emit) => createStandInRuntime(spec, emit, {}, d => { liveClis += d; }),
  });
  let wired;
  const deps = {
    adapterOf: () => ({ native: { load: () => fakeProvider() }, nativePolicy: {} }),
    loadDispatchControl: async () => ({ createDispatchControl: () => ({ onRequest() {}, listen: async () => ({ address: 'fake' }) }) }),
    loadTeamLocator: () => ({ locateTeam: async () => null }), loadDispatchRegistration: () => ({ resolveRegistration: async () => ({}) }),
    createControlTunnels: () => ({}), store: { findTerminal: () => null, settings: {} }, roomHost: {},
    app: { getPath: () => dir, isPackaged: false, getVersion: () => '0.0.0' }, path, safeStorage: {},
    createSdkLoader: () => async () => ({}), netRequest: () => () => {}, electronNet: null,
    inspectClaude: async () => ({}), resolveClaudeExecutable: async () => null, checkClaude: async () => {},
    generatedImages: { render: () => {}, settle: () => {} }, t: text => text, codexExecutable: async () => null,
    codexAccounts, scheduleState() {}, createNativeSessions: opts => (wired = opts), registerClaudeWorker() {},
    claudeBackgroundEnvironment: env => env, withoutAppImage: env => env, roleResultServer: () => null,
    sessions: new Map(), nativeSpecs: new Map(), seatModelRuntimes: { codex: new Set(), claude: new Set() }, report: e => { throw e; },
  };
  await createNativeHost(deps).initializeNativeSessions();
  const router = createRouter({
    claude: wired.claude, codex: wired.codex, settings: { get: () => ({}) }, now: () => Date.now(), emit() {},
    resolveSpec: (id, agent) => ({
      owner: 'gui', kind: 'local', projectId: id, terminalId: id, agent,
      cwd: path.join(dir, id), env: {}, sessionId: `s-${id}`, sessionKey: `k-${id}`,
    }),
  });
  t.after(() => router.close());
  for (let i = 0; i < 8; i++) await router.start(`c-${i}`, { agent: i < 4 ? 'claude' : 'codex' });
  await drain();
  assert.equal(liveClis, 8);
  assert.equal(fallbackReads, 0);
  await timers.tick(IDLE_PARK_MS.idle);
  assert.equal(liveClis, 0, 'all 8 idle cards give back their CLI processes');
  assert.equal(timers.active(), 0, '0 active timers remain after all 8 cards park');
  for (let i = 0; i < 8; i++) assert.equal(router.isParked(`c-${i}`), true);
});

test('closing, quitting, switching agent, commit/takeover, /new and crash while parked or waking leave nothing behind', async t => {
  const timers = trackTimers(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-park-life-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handoffFile = path.join(dir, 'handoff.md');
  fs.writeFileSync(handoffFile, '# Lead handoff\n');
  let targetAgent = null;
  const ctl = { sw1: {}, sw2: {}, fgt: {}, cr: {}, q1: {}, q2: {} };
  const h = makeHarness(t, {
    runtimeControl: spec => ctl[spec.terminalId] || {},
    changed: (id, event) => {
      if (event?.type === 'switch.updated' && event.payload.phase === 'preparing') {
        void h.router.answer(id, event.runtimeSessionId, `handoff-${event.payload.changeId}`,
          { handoff: { changeId: event.payload.changeId, draft: { version: 1, text: '', images: [], undelivered: [], rooms: [] } } });
      }
    },
    routerExtra: {
      chooseSwitchTarget: session => targetAgent && session.spec.agent !== targetAgent ? { agent: targetAgent, path: 'native', model: 'gpt-5' } : null,
      checkSwitchTarget: async () => {},
      reserveLeadHandoff: () => ({ file: handoffFile, keep() {}, discard() {} }),
      prepareHandoff: async (_s, _t, opts) => ({ handoffFile: opts.handoffFile, write: () => true, isCurrent: () => true, roomRunIds: () => [], mergeRoleEnds() {} }),
    },
  });
  const st = await h.router.start('stop1', { agent: 'claude' });
  const nw = await h.router.start('new1', { agent: 'claude' });
  for (const id of ['fgt', 'cr', 'sw1', 'sw2']) await h.router.start(id, { agent: 'claude' });
  await timers.tick(IDLE_PARK_MS.idle);
  await h.router.stop('stop1', st.runtimeSessionId);
  assert.deepEqual([h.runtimes.get('stop1').closes, h.runtimes.get('stop1').wakes], [1, 0]);
  const oldNew = h.runtimes.get('new1');
  await h.router.newConversation('new1', nw.runtimeSessionId);
  assert.deepEqual([oldNew.closes, oldNew.wakes], [1, 0]);
  ctl.fgt.wakeGate = Promise.withResolvers();
  const warming = h.router.warm('fgt');
  await drain();
  await h.router.forget('fgt');
  ctl.fgt.wakeGate.resolve();
  await warming;
  assert.equal(h.runtimes.get('fgt').closes, 1);
  h.runtimes.get('cr').crash('boom');
  assert.equal(h.router.isParked('cr'), false);
  const oldSw1 = h.runtimes.get('sw1'), oldSw2 = h.runtimes.get('sw2');
  ctl.sw2.wakeGate = Promise.withResolvers();
  void h.router.warm('sw2');
  await drain();
  targetAgent = 'codex';
  const switching = h.router.reconcileLead('p1', new Set(['sw1', 'sw2']));
  await drain();
  ctl.sw2.wakeGate.resolve();
  await switching;
  await h.router.settled();
  assert.deepEqual([oldSw1.closes, oldSw1.wakes], [1, 0], 'parked source closes on cross-CLI commit without waking');
  assert.equal(oldSw2.closes, 1, 'waking source retires cleanly on cross-CLI switch');
  assert.equal(h.runtimes.get('sw1').spec.agent, 'codex');
  assert.equal(h.runtimes.get('sw1').spec.takeover.fromAgent, 'claude');
  assert.equal(h.runtimes.get('sw2').spec.agent, 'codex');
  await h.router.start('q1', { agent: 'claude' });
  await h.router.start('q2', { agent: 'claude' });
  await timers.tick(IDLE_PARK_MS.idle);
  ctl.q2.wakeGate = Promise.withResolvers();
  const qWake = h.router.warm('q2');
  await drain();
  await h.router.close();
  ctl.q2.wakeGate.resolve();
  await qWake;
  assert.equal(h.liveClis(), 0, 'router.close leaves zero CLI processes');
  assert.equal(timers.active(), 0, 'router.close leaves zero timers');
});

test('audit fixes: trackedCodex accountLaunch avoids fallback spawns, dispatch skips seatModelRuntimes.claude, and idle local agy stays down until needed', async t => {
  const timers = trackTimers(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-park-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let fallbackReads = 0, liveLimitReads = 0;
  const codexAccounts = new CodexAccountUsage({
    interval: 60_000, scope: async () => null,
    read: async () => { fallbackReads++; return { resets: null, resetQuery: { state: 'ready' } }; },
  });
  t.after(() => codexAccounts.dispose());
  const trackedModels = [];
  const fakeCodex = () => ({
    usage: { summary: () => ({}) },
    create: (spec, emit) => createStandInRuntime(spec, emit, {
      onReadLimits: () => { liveLimitReads++; },
      account: { kind: 'subscription', active: true, scopeId: 'acct-codex', observedAt: Date.now() },
    }),
  });
  let wired;
  const sessions = new Map([['cx', { terminalId: 'cx', nativeRuntimeSessionId: 'rt-cx' }]]);
  const deps = {
    adapterOf: () => ({ native: { load: () => fakeCodex }, nativePolicy: {} }),
    loadDispatchControl: async () => ({ createDispatchControl: () => ({ onRequest() {}, listen: async () => ({ address: 'fake' }) }) }),
    loadTeamLocator: () => ({ locateTeam: async () => null }), loadDispatchRegistration: () => ({ resolveRegistration: async () => ({}) }),
    createControlTunnels: () => ({}), store: { findTerminal: () => null, settings: {} }, roomHost: {},
    app: { getPath: () => dir, isPackaged: false, getVersion: () => '0.0.0' }, path, safeStorage: {},
    createSdkLoader: () => async () => ({}), netRequest: () => () => {}, electronNet: null,
    inspectClaude: async () => ({}), resolveClaudeExecutable: async () => null, checkClaude: async () => {},
    generatedImages: { render: () => {}, settle: () => {} }, t: text => text, codexExecutable: async () => null,
    codexAccounts, scheduleState() {}, createNativeSessions: opts => (wired = opts), registerClaudeWorker() {},
    claudeBackgroundEnvironment: env => env, withoutAppImage: env => env, roleResultServer: () => null,
    sessions, nativeSpecs: new Map(), seatModelRuntimes: { codex: new Set(), claude: new Set() }, report: e => { throw e; },
    routing: { trackModelRuntime(rt, meta) { trackedModels.push({ owner: rt.spec?.owner, family: meta.family }); return rt; } },
  };
  const host = createNativeHost(deps);
  await host.initializeNativeSessions();
  const cxRt = wired.codex.create({ terminalId: 'cx', projectId: 'p1', cwd: dir, env: {}, runtimeSessionId: 'rt-cx' }, () => {});
  await cxRt.start();
  await drain();
  assert.equal(liveLimitReads, 1, 'trackedCodex attaches live runtime with accountLaunch=project-open-v1');
  assert.equal(fallbackReads, 0, 'no fallback codex app-server spawn');
  await timers.tick(60_000);
  assert.equal(liveLimitReads, 2);
  assert.equal(fallbackReads, 0);
  assert.equal((await sessions.get('cx').nativeReadConnection()).kind, 'subscription');
  assert.equal(await cxRt.park(), true);
  assert.equal(timers.active(), 0, 'parking Codex unbinds account watch timer');
  assert.equal((await sessions.get('cx').nativeReadConnection()).kind, 'subscription', 'parked Codex keeps cached account');
  await cxRt.wake();
  await timers.tick(60_000);
  assert.equal(liveLimitReads >= 3, true);
  assert.equal(fallbackReads, 0);
  await cxRt.close();

  const claudeProvider = host.createClaudeProvider(dir, () => ({ create: spec => ({ spec }) }));
  claudeProvider.create({ owner: 'dispatch', kind: 'local', terminalId: 'd1' }, () => {});
  claudeProvider.create({ owner: 'gui', kind: 'local', terminalId: 'g1' }, () => {});
  assert.deepEqual(trackedModels.filter(m => m.family === 'claude'), [{ owner: 'gui', family: 'claude' }], 'dispatch sessions excluded from seatModelRuntimes.claude');

  const agyHarness = makeHarness(t);
  await agyHarness.router.start('agy-idle', { agent: 'agy' });
  await agyHarness.router.start('agy-need', { agent: 'agy' });
  agyHarness.router.focusChanged('agy-need');
  agyHarness.runtimes.get('agy-idle').crash('idle_exit');
  agyHarness.runtimes.get('agy-need').crash('idle_exit');
  await agyHarness.router.settled();
  assert.equal(agyHarness.byAgent.filter(x => x.spec.terminalId === 'agy-idle').length, 1, 'idle unfocused local agy does not respawn immediately');
  assert.equal(agyHarness.byAgent.filter(x => x.spec.terminalId === 'agy-need').length, 2, 'focused local agy still auto-reconnects when needed');
  await agyHarness.router.start('agy-idle', { agent: 'agy', resume: true });
  assert.equal(agyHarness.byAgent.filter(x => x.spec.terminalId === 'agy-idle').length, 2, 'disconnected local agy resumes on demand');
});
