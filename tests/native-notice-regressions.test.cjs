'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SOON = 4000;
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

function makeTempDir(t, prefix = 'agx-notice-reg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClaudeHarness(t, opts = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-reg-'));
  const events = [];
  const fake = opts.fake || fakeSdk(opts.sdkOpts);
  const spec = {
    cwd, owner: 'gui', agent: 'claude', projectId: 'p1', terminalId: 't1',
    runtimeSessionId: 'rt-1', providerSessionId: null,
    model: opts.model || 'model-a', effort: 'high', fast: false,
    env: { PATH: '', HOME: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, 'claude') },
    ...(opts.spec || {}),
  };
  const session = createClaudeSession(spec, e => { events.push(e); opts.onEvent?.(e); }, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => null },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    ...(opts.deps || {}),
  });
  t.after(async () => {
    t.mock.timers.reset();
    opts.onCleanup?.();
    fake.end?.();
    try { await withinReal(session.close(), 'session.close()'); }
    finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });
  return { cwd, events, fake, spec, session };
}

function makeHostFixture(opts = {}) {
  const sessions = new Map(), sent = [], notices = new Set(), reports = [];
  let ownerStopped = false;
  const project = { id: 'p1', kind: opts.kind || 'local', path: opts.cwd || '/fake' };
  const pane = {
    terminalId: 't1', projectId: 'p1', nativeStructured: true, nativeRuntimeSessionId: 'rt-1',
    sessionKey: 'sk-1', sessionId: 'sess-1', roleDeliveryId: opts.kind === 'ssh' ? undefined : 'conv-1',
    nativeSpec: { projectId: 'p1', terminalId: 't1', leadScope: 'scope-1', sessionKey: 'sk-1', kind: opts.kind || 'local' },
    status: 'codex', cliActive: true,
  };
  sessions.set('t1', pane);
  const host = createNativeHost({
    sessions, directory: opts.directory,
    store: { findTerminal: id => id === 't1' ? { project, record: {} } : null },
    routing: { seatsInfo: () => ({ conductor: true }) },
    randomUUID, report: err => reports.push(err),
    hasRoleNotice: (_id, key) => notices.has(`${key.kind}:${key.id}`),
    markRoleNotice: (_id, key) => { notices.add(`${key.kind}:${key.id}`); return true; },
    readLeadHandback: async () => ({ seat: 'backend', title: 'Task', answer: 'done', source: 'finish-role' }),
    nativeSessions: {
      isOwnerStopped: () => ownerStopped,
      send: async (_id, _rt, msg, source) => {
        sent.push({ id: msg.clientMessageId, text: msg.text, source });
        return opts.onSend ? opts.onSend(msg, source, sent.length) : { clientMessageId: msg.clientMessageId, status: 'delivered' };
      },
    },
    roleBatchCoalesceMs: 0, everyRoleBatch: () => () => {},
  });
  return { host, pane, project, sent, notices, reports, setOwnerStopped: v => { ownerStopped = v; } };
}

function makeRouterHarness(t, opts = {}) {
  const created = [], settled = [], flushes = [];
  let router;
  const provider = {
    facts: () => [],
    usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }) },
    create(spec, emit) {
      let state = 'stopped';
      const stream = createEventStream(spec, emit, () => Date.now());
      const rt = {
        spec, stream, sends: [], closes: 0, emitRaw: emit,
        setState(next) { state = next; stream.publish('session.state', { state: next, reason: null }); },
        async start() {
          if (opts.onStart) return opts.onStart(rt, spec, stream);
          state = 'idle'; stream.provider('prov-1'); stream.publish('session.state', { state: 'idle', reason: null });
          return { providerSessionId: 'prov-1' };
        },
        async resume() {
          if (opts.onResume) return opts.onResume(rt, spec, stream);
          return rt.start();
        },
        async prepareResume() { return { providerSessionId: 'prov-1' }; },
        async send(input) {
          rt.sends.push(input);
          if (opts.onSend) return opts.onSend(rt, input, stream);
          return { clientMessageId: input.clientMessageId, status: 'delivered' };
        },
        async shell(id, command) {
          if (opts.onShell) return opts.onShell(rt, id, command, stream);
          return { exitCode: 0 };
        },
        async interrupt() { return 'interrupted'; },
        ...(opts.inPlaceRouting && { applyRouting: target => opts.onApplyRouting(rt, target) }),
        status: () => ({ state, requests: [] }),
        snapshot: () => ({ ...stream.snapshot(), state }),
        async close() { if (opts.onClose) await opts.onClose(rt, stream); rt.closes++; state = 'stopped'; },
      };
      created.push(rt);
      return rt;
    },
  };
  router = createRouter({
    claude: provider, codex: provider, settings: { get: () => ({}) },
    resolveSpec: (id, agent) => ({
      projectId: 'p1', terminalId: id, cwd: '/fake', agent, owner: 'gui',
      kind: opts.kind || 'local', model: 'model-a', effort: 'high', fast: false, providerSessionId: 'prov-1',
    }),
    emit: opts.emit || (() => {}),
    observeNativeMemory: opts.observeNativeMemory,
    rememberNativeInput: opts.rememberNativeInput,
    chooseSwitchTarget: opts.chooseSwitchTarget,
    savePendingLeadSwitch: opts.savePendingLeadSwitch,
    settleLeadSwitch: (id, st) => flushes.push({ id, phase: st?.phase, outcome: st?.outcome }),
    settleStart: (spec, reason) => settled.push({
      rtId: spec.runtimeSessionId, model: spec.model, reason,
      phase: router.switchState(spec.terminalId)?.phase ?? null,
      toModel: router.switchState(spec.terminalId)?.toModel ?? null,
    }),
    reconnectOptions: opts.reconnectOptions || { delays: [0, 5, 5], stableMs: 0 },
    switchOptions: { routingTimeoutMs: 500, nativeReadyTimeoutMs: 2000 },
  });
  t.after(() => router.close());
  return { router, created, settled, flushes };
}

for (const mode of ['dropQueue', 'applyRouting']) {
  test(`unread delivered role notice is rejected and resent once after ${mode} during Claude output`, async t => {
    const fake = fakeSdk({ auto: false, interruptResult: false });
    const origQuery = fake.sdk.query;
    fake.sdk.query = spec => ({ ...origQuery(spec), setModel: async () => {}, applyFlagSettings: async () => {} });
    let session;
    const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
    const claude = makeClaudeHarness(t, { fake, onEvent: e => h.host.roleInputEvent(h.pane, e) });
    session = claude.session;
    await session.start();
    await session.send({ clientMessageId: 'm1', text: 'working' });
    await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
    fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'busy' }] } });

    const roleId = randomUUID();
    await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
    await waitFor(() => fake.inputs.length === 2, 'role notice delivered to CLI queue', SOON);

    const op = mode === 'dropQueue'
      ? session.interrupt({ keepQueue: false })
      : session.applyRouting({ model: 'model-b', effort: 'low', fast: false });
    await waitFor(() => fake.interrupts.length === 1, 'SDK interrupt sent', SOON);
    fake.emit({
      type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
      is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
    });
    await op;

    // Unread notice must be resent once automatically (not stuck as unknown).
    await waitFor(() => fake.inputs.length === 3, 'role notice resent once on fresh query', SOON);
    const firstReceipts = claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === roleId).map(e => e.payload.status);
    assert.deepEqual(firstReceipts, ['queued', 'delivered', 'rejected']);
    const retryId = fake.inputs[2].uuid;
    assert.notEqual(retryId, roleId, 'retry uses fresh clientMessageId');
    if (mode === 'applyRouting') assert.equal(fake.calls.at(-1).options.model, 'model-b', 'retry runs on new model');

    // Extra flushes or replays must not duplicate; consumption marks the notice done.
    await h.host.flushRoleEnds('t1');
    await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
    assert.equal(fake.inputs.length, 3, 'in-flight retry is not sent a second time');
    fake.emit({
      type: 'result', uuid: 'res-2', user_message_uuid: retryId, user_message_uuids: [retryId],
      subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
    });
    await waitFor(() => h.notices.has(`finished:${roleId}`), 'retried notice marked consumed', SOON);
    assert.equal(h.sent.length, 2, 'exactly one initial send and one retry');
  });
}

test('uncertain delivered role notice settles without duplicate resend when session returns idle', async t => {
  const fake = fakeSdk({ auto: false, interruptResult: false });
  let session;
  const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
  const claude = makeClaudeHarness(t, { fake, onEvent: e => h.host.roleInputEvent(h.pane, e) });
  session = claude.session;
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'working' });
  await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'busy' }] } });

  const roleId = randomUUID();
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  await waitFor(() => fake.inputs.length === 2, 'role notice delivered', SOON);

  const op = session.interrupt({ keepQueue: false });
  await waitFor(() => fake.interrupts.length === 1, 'interrupt sent', SOON);
  // Result omits user_message_uuid/user_message_uuids: cannot prove whether model read roleId.
  fake.emit({
    type: 'result', uuid: 'res-1', is_error: true, subtype: 'error_during_execution',
    queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await op;

  await waitFor(() => session.snapshot().state === 'idle', 'session idle', SOON);
  await h.host.flushRoleEnds('t1');
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  assert.equal(h.sent.length, 1, 'uncertain delivered notice must never be resent');
  assert.equal(h.notices.has(`finished:${roleId}`), true, 'uncertain delivered notice settles on idle instead of leaking');
});

for (const withPreQueue of [false, true]) {
  test(`owner message sent after interrupt({ keepQueue: false }) before result is preserved (${withPreQueue ? 'with' : 'without'} pre-stop queue)`, async t => {
    const fake = fakeSdk({ auto: false, interruptResult: false });
    const claude = makeClaudeHarness(t, { fake });
    await claude.session.start();
    await claude.session.send({ clientMessageId: 'm1', text: 'turn 1' });
    await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
    fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'working' }] } });
    if (withPreQueue) {
      await claude.session.send({ clientMessageId: 'q1', text: 'pre-stop queued' });
      await waitFor(() => fake.inputs.length === 2, 'q1 delivered', SOON);
    }

    const intP = claude.session.interrupt({ keepQueue: false });
    await waitFor(() => fake.interrupts.length === 1, 'interrupt sent', SOON);
    const r2 = await claude.session.send({ clientMessageId: 'm2', text: 'owner after stop' });
    assert.equal(r2.status, 'queued');

    fake.emit({
      type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
      is_error: true, subtype: 'error_during_execution', queued_turn_count: withPreQueue ? 1 : 0, total_cost_usd: 0, modelUsage: {},
    });
    await intP;

    await waitFor(() => fake.inputs.some(i => i.uuid === 'm2'), 'post-stop owner message delivered to CLI', SOON);
    const m2Receipts = claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === 'm2').map(e => e.payload.status);
    assert.deepEqual(m2Receipts, ['queued', 'delivered'], 'post-stop message must not be marked unknown or rejected');
    assert.equal(fake.closes.length, withPreQueue ? 1 : 0, 'only retires query when pre-stop queue existed');
    if (withPreQueue) {
      const q1Receipts = claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === 'q1').map(e => e.payload.status);
      assert.deepEqual(q1Receipts, ['queued', 'delivered', 'rejected'], 'pre-stop unread item is rejected');
    }
    fake.emit({
      type: 'result', uuid: 'res-2', user_message_uuid: 'm2', user_message_uuids: ['m2'],
      subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
    });
    await waitFor(() => claude.session.snapshot().state === 'idle', 'm2 completes cleanly', SOON);
  });
}

test('drainRoleEnds preserves order when first held notice is rejected and merges SSH disk restores chronologically', async t => {
  // Part A: when A is rejected and returned to held, B must not jump ahead.
  let calls = 0;
  const local = makeHostFixture({
    onSend: async msg => ++calls === 1 ? { status: 'rejected', reason: 'starting' } : { clientMessageId: msg.clientMessageId, status: 'consumed' },
  });
  local.setOwnerStopped(true);
  const idA = randomUUID(), idB = randomUUID();
  await local.host.roleEnded(local.pane, local.project, { type: 'dispatch-end', id: idA, reason: 'exit', exitCode: 0 });
  await local.host.roleEnded(local.pane, local.project, { type: 'dispatch-end', id: idB, reason: 'exit', exitCode: 0 });
  local.setOwnerStopped(false);
  await local.host.flushRoleEnds('t1');
  assert.deepEqual(local.sent.map(x => x.id), [idA], 'B must not jump ahead when A is rejected back into held');
  await local.host.flushRoleEnds('t1');
  assert.deepEqual(local.sent.slice(1).map(x => x.id), [idA, idB], 'next flush delivers A before B');

  // Part B: SSH disk restore merges chronologically with in-memory held notices instead of always running first.
  const dir = makeTempDir(t, 'agx-ssh-order-');
  const ssh = makeHostFixture({ kind: 'ssh', directory: dir });
  ssh.setOwnerStopped(true);
  const firstId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const laterDiskId = '00000000-0000-4000-8000-000000000001';
  const earlierDiskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await ssh.host.roleEnded(ssh.pane, ssh.project, { type: 'dispatch-end', id: firstId, reason: 'exit', exitCode: 0 });
  const roleDir = path.join(dir, 'native-session', 'role-inputs', createHash('sha256').update('t1').digest('hex'));
  const scope = createHash('sha256').update(JSON.stringify(['p1', 't1', 'scope-1'])).digest('hex');
  const firstFile = path.join(roleDir, `${firstId}.json`);
  const baseTime = fs.statSync(firstFile).mtimeMs / 1000;
  const writeDisk = (id, deltaSec) => {
    const file = path.join(roleDir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ projectId: 'p1', scope, answered: false, event: { id, reason: 'exit', exitCode: 0 } }), { mode: 0o600 });
    fs.utimesSync(file, baseTime + deltaSec, baseTime + deltaSec);
  };
  writeDisk(laterDiskId, 10);
  writeDisk(earlierDiskId, -10);
  ssh.setOwnerStopped(false);
  await ssh.host.flushRoleEnds('t1');
  assert.deepEqual(ssh.sent.map(x => x.id), [earlierDiskId, firstId, laterDiskId], 'disk and held notices drain in chronological order');
});

test('startup double model switch (A->B->C) waits for C before settling start and returns C instead of retiring A', async t => {
  const startGate = Promise.withResolvers(), bEntered = Promise.withResolvers(), bGate = Promise.withResolvers(), cGate = Promise.withResolvers();
  const h = makeRouterHarness(t, {
    onStart: async (rt, spec, stream) => {
      if (spec.model === 'model-a') await startGate.promise;
      rt.setState('idle'); stream.provider('prov-1');
      return { providerSessionId: 'prov-1' };
    },
    onResume: async (rt, spec, stream) => {
      if (spec.model === 'model-b') { bEntered.resolve(); await bGate.promise; }
      if (spec.model === 'model-c') await cGate.promise;
      rt.setState('idle'); stream.provider('prov-1');
      return { providerSessionId: 'prov-1' };
    },
  });
  t.after(() => { startGate.resolve(); bGate.resolve(); cGate.resolve(); });

  const opening = h.router.start('t1', { agent: 'claude' });
  await waitFor(() => h.created.length === 1, 'A created', SOON);
  await h.router.applyRouting('t1', { model: 'model-b', effort: 'high', fast: false });
  startGate.resolve();
  await bEntered.promise;

  let startDone = false;
  opening.then(() => { startDone = true; }, () => {});
  const swC = h.router.applyRouting('t1', { model: 'model-c', effort: 'low', fast: false });
  bGate.resolve();
  await waitFor(() => h.created.some(rt => rt.spec.model === 'model-c'), 'C staging', SOON);
  assert.equal(startDone, false, 'start() must not resolve while C is still switching');
  assert.equal(h.settled.length, 0, 'settleStart must not fire while C is still switching');

  cGate.resolve();
  const result = await opening;
  await swC;
  await h.router.settled();
  const rtA = h.created[0].spec.runtimeSessionId;
  const rtC = h.created.find(rt => rt.spec.model === 'model-c').spec.runtimeSessionId;
  assert.notEqual(result.runtimeSessionId, rtA, 'must not return retiring A');
  assert.equal(result.runtimeSessionId, rtC, 'must return final model C session');
  assert.equal(h.settled.length, 1);
  assert.deepEqual({ rtId: h.settled[0].rtId, model: h.settled[0].model, phase: h.settled[0].phase }, { rtId: rtC, model: 'model-c', phase: 'stable' });
});

test('owner interrupt during startup stays armed if next owner send is rejected or throws, and stop() restores flags on failure', async t => {
  // Part A: rejected or throwing owner send must not disarm ownerInterrupted.
  const gate = Promise.withResolvers();
  const h = makeRouterHarness(t, {
    kind: 'ssh',
    onStart: async (rt, _spec, stream) => {
      stream.publish('session.state', { state: 'starting', reason: null });
      await gate.promise;
      rt.setState('idle'); stream.provider('prov-1');
      return { providerSessionId: 'prov-1' };
    },
    onSend: async (_rt, input) => {
      if (input.clientMessageId === 'u-reject') return { clientMessageId: input.clientMessageId, status: 'rejected', reason: 'interrupted' };
      if (input.clientMessageId === 'u-throw') throw new Error('send failed');
      return { clientMessageId: input.clientMessageId, status: 'delivered' };
    },
  });
  t.after(() => gate.resolve());

  const opening = h.router.start('t1', { agent: 'claude' });
  await waitFor(() => h.created.length === 1, 'runtime created', SOON);
  await h.router.interrupt('t1', h.created[0].spec.runtimeSessionId);
  gate.resolve();
  const { runtimeSessionId } = await opening;
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), true);

  const rejected = await h.router.send('t1', runtimeSessionId, { clientMessageId: 'u-reject', text: 'first' }, 'owner');
  assert.equal(rejected.status, 'rejected');
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), true, 'rejected owner send must keep pause guard armed');
  assert.equal(h.router.awaitingLeadInput('t1', runtimeSessionId), true);

  await assert.rejects(h.router.send('t1', runtimeSessionId, { clientMessageId: 'u-throw', text: 'second' }, 'owner'), /send failed/);
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), true, 'throwing owner send must keep pause guard armed');

  const ok = await h.router.send('t1', runtimeSessionId, { clientMessageId: 'u-ok', text: 'third' }, 'owner');
  assert.equal(ok.status, 'delivered');
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), false, 'accepted owner send disarms pause guard');

  // Part B: stop() failing in switches.forget() must restore ownerInterrupted and ownerStopped.
  let armedThrow = false;
  const h2 = makeRouterHarness(t, {
    savePendingLeadSwitch: () => { if (armedThrow) { armedThrow = false; throw new Error('disk full'); } },
    chooseSwitchTarget: () => ({ agent: 'codex', path: 'native', model: 'gpt-5', effort: 'high', fast: false }),
  });
  const s2 = await h2.router.start('t1', { agent: 'claude' });
  void h2.router.reconcileLead('p1', new Set(['t1']));
  await waitFor(() => h2.router.switchState('t1')?.phase && h2.router.switchState('t1').phase !== 'stable', 'switch active', SOON);
  armedThrow = true;
  await assert.rejects(h2.router.stop('t1', s2.runtimeSessionId), /disk full/);
  assert.equal(h2.router.isOwnerStopped('t1', s2.runtimeSessionId), false, 'failed stop() must restore ownerInterrupted');
  assert.equal(h2.router.awaitingLeadInput('t1', s2.runtimeSessionId), false, 'failed stop() must not leave awaitingLeadInput stuck');
});

test('cold-start interrupt rejects the stopped send without rejecting a follow-up owner send', async t => {
  const initGate = Promise.withResolvers(), initEntered = Promise.withResolvers();
  const fake = fakeSdk({ auto: false });
  const origQuery = fake.sdk.query;
  let qn = 0;
  fake.sdk.query = spec => {
    const q = origQuery(spec);
    if (++qn === 1) q.initializationResult = async () => { initEntered.resolve(); return initGate.promise; };
    return q;
  };
  const claude = makeClaudeHarness(t, { fake });
  t.after(() => initGate.resolve({ account: { apiKeySource: 'none', tokenSource: 'none' } }));

  await claude.session.start();
  const s1 = claude.session.send({ clientMessageId: 'u1', text: 'first' });
  await initEntered.promise;
  const intP = claude.session.interrupt();
  const s2 = claude.session.send({ clientMessageId: 'u2', text: 'after stop' });

  await waitFor(() => fake.inputs.some(i => i.uuid === 'u2'), 'second message delivered on fresh query', SOON);
  initGate.resolve({ account: { apiKeySource: 'none', tokenSource: 'none' } });
  await intP;
  assert.deepEqual(await s1, { status: 'rejected', reason: 'interrupted' });
  assert.deepEqual(await s2, { status: 'queued' });
});

test('router.applyRouting mid-output rejects unread Claude role notice and resends once on the new model', async t => {
  const cwd = makeTempDir(t, 'agx-e2e-route-');
  const fake = fakeSdk({ auto: false, interruptResult: false });
  const origQuery = fake.sdk.query;
  fake.sdk.query = spec => ({ ...origQuery(spec), setModel: async () => {}, applyFlagSettings: async () => {} });
  const sessions = new Map(), notices = new Set(), reports = [];
  const project = { id: 'p1', kind: 'local', path: cwd };
  const pane = {
    terminalId: 't1', projectId: 'p1', nativeStructured: true, nativeRuntimeSessionId: null,
    sessionKey: 'sk-1', sessionId: 'sess-1', roleDeliveryId: 'conv-1',
    nativeSpec: { projectId: 'p1', terminalId: 't1', leadScope: 'scope-1', sessionKey: 'sk-1', kind: 'local' },
    status: 'codex', cliActive: true,
  };
  sessions.set('t1', pane);
  let router;
  const host = createNativeHost({
    sessions, store: { findTerminal: () => ({ project, record: {} }) },
    routing: { seatsInfo: () => ({ conductor: true }) }, randomUUID, report: err => reports.push(err),
    hasRoleNotice: (_id, key) => notices.has(`${key.kind}:${key.id}`),
    markRoleNotice: (_id, key) => { notices.add(`${key.kind}:${key.id}`); return true; },
    readLeadHandback: async () => ({ seat: 'backend', title: 'Task', answer: 'done', source: 'finish-role' }),
    get nativeSessions() { return router; },
    roleBatchCoalesceMs: 0, everyRoleBatch: () => () => {},
  });
  const claude = {
    facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }) },
    create: (spec, emit) => createClaudeSession(spec, emit, {
      loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
      credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    }),
  };
  router = createRouter({
    claude, settings: { get: () => ({}) },
    resolveSpec: id => ({
      projectId: 'p1', terminalId: id, cwd, agent: 'claude', owner: 'gui', kind: 'local',
      model: 'model-a', effort: 'high', fast: false, env: { PATH: '', HOME: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, 'claude') },
    }),
    emit: e => { if (e.type === 'session.state' && e.payload.state === 'idle') pane.nativeRuntimeSessionId = e.runtimeSessionId; host.roleInputEvent(pane, e); },
    settleLeadSwitch: id => host.flushRoleEnds(id),
    switchOptions: { routingTimeoutMs: 1000, nativeReadyTimeoutMs: 2000 },
  });
  t.after(() => router.close());

  const { runtimeSessionId } = await router.start('t1', { agent: 'claude' });
  pane.nativeRuntimeSessionId = runtimeSessionId;
  await router.send('t1', runtimeSessionId, { clientMessageId: 'm1', text: 'working' }, 'owner');
  await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'busy' }] } });

  const roleId = randomUUID();
  await host.roleEnded(pane, project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  await waitFor(() => fake.inputs.length === 2, 'role notice delivered to queue', SOON);

  const switching = router.applyRouting('t1', { model: 'model-b', effort: 'low', fast: false });
  await waitFor(() => fake.interrupts.length === 1, 'stopSource interrupted turn', SOON);
  fake.emit({
    type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await switching;
  await router.settled();

  await waitFor(() => fake.inputs.length === 3, 'role notice resent on model-b after switch settles', SOON);
  const retryId = fake.inputs[2].uuid;
  assert.equal(fake.calls.at(-1).options.model, 'model-b');
  assert.notEqual(retryId, roleId);
  fake.emit({
    type: 'result', uuid: 'res-2', user_message_uuid: retryId, user_message_uuids: [retryId],
    subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
  });
  await waitFor(() => notices.has(`finished:${roleId}`), 'retried role notice consumed', SOON);
  assert.deepEqual(reports, []);
});

for (const readable of [true, false]) {
  test(`a notice whose every turn fails without a word of it is written once for each turn of the owner (saved conversation ${readable ? 'without it' : 'unreadable'})`, async t => {
    const cwd = makeTempDir(t, 'agx-repeat-'), fake = fakeSdk({ auto: false }), marked = new Set(), sessions = new Map();
    const project = { id: 'p1', kind: 'local', path: cwd };
    const pane = { terminalId: 't1', projectId: 'p1', agent: 'claude', nativeStructured: true, sessionKey: 'sk-1', sessionId: 'sess-1', roleDeliveryId: 'conv-1' };
    sessions.set('t1', pane);
    let router;
    const host = createNativeHost({
      sessions, directory: cwd, store: { findTerminal: () => ({ project, record: {} }) }, routing: { seatsInfo: () => ({ conductor: true }) }, randomUUID, report: assert.ifError,
      hasRoleNotice: (_id, key) => marked.has(key.id), markRoleNotice: (_id, key) => { marked.add(key.id); return true; },
      get nativeSessions() { return router; },
    });
    const claude = { facts: () => [], usage: { summary: () => ({}) }, create: (spec, emit) => createClaudeSession(spec, emit, {
      loadSdk: async () => ({ ...fake.sdk, getSessionMessages: async () => { if (!readable) throw new Error('unreadable'); return []; } }),
      resolveExecutable: async () => process.execPath, credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }) };
    let idles = 0;
    router = createRouter({ claude, settings: { get: () => ({}) }, settleLeadSwitch: id => host.flushRoleEnds(id),
      resolveSpec: id => ({ projectId: 'p1', terminalId: id, cwd, agent: 'claude', owner: 'gui', kind: 'local', env: { PATH: '', HOME: cwd, CLAUDE_CONFIG_DIR: path.join(cwd, 'claude') } }),
      emit: e => { if (e.type === 'session.state' && e.payload.state === 'idle') idles++; host.roleInputEvent(pane, e); } });
    t.after(() => router.close());
    const { runtimeSessionId } = await router.start('t1', { agent: 'claude' });
    pane.nativeRuntimeSessionId = runtimeSessionId;
    const answer = async more => { const before = idles; fake.emit({ type: 'result', uuid: randomUUID(), queued_turn_count: 0, total_cost_usd: 0, modelUsage: {}, ...more }); await waitFor(() => idles > before, 'the turn is over', SOON); await flushTicks(); };
    const say = async (id, count) => {
      await router.send('t1', runtimeSessionId, { clientMessageId: id, text: 'go on' }, 'owner');
      await waitFor(() => fake.inputs.length >= count, `${id} is written`, SOON);
      await answer({ user_message_uuid: id, user_message_uuids: [id], subtype: 'success', terminal_reason: 'completed' });
    };
    const notices = () => fake.inputs.filter(({ message }) => JSON.stringify(message).includes('CI watch')).length;
    await say('m1', 1);
    await host.deliverSystemNotice(pane, project, { key: 'ci:9', text: '[Agentrix] CI watch 1234567 completed.', lasts: true });
    await waitFor(() => notices() === 1, 'the notice is written', SOON);
    const fails = () => answer({ is_error: true, subtype: 'error_during_execution' });
    for (let step = 0; step < 4; step++) await fails();
    await host.flushRoleEnds('t1');
    assert.deepEqual([notices(), marked.has('ci:9')], [1, false], 'a failure alone writes nothing');
    await say('m2', 2);
    await waitFor(() => notices() === 2, 'it goes with the owner', SOON);
    for (let step = 0; step < 4; step++) await fails();
    await host.flushRoleEnds('t1');
    assert.deepEqual([notices(), marked.has('ci:9')], [2, !readable], 'told only where nobody can look');
    await say('m3', 3);
    if (!readable) { await host.flushRoleEnds('t1'); assert.equal(notices(), 2); return; }
    await waitFor(() => notices() === 3, 'it goes with the owner again', SOON);
    const { uuid } = fake.inputs.findLast(({ message }) => JSON.stringify(message).includes('CI watch'));
    await answer({ user_message_uuid: uuid, user_message_uuids: [uuid], subtype: 'success', terminal_reason: 'completed' });
    assert.equal(marked.has('ci:9'), true, 'a completed turn is the proof');
  });
}

for (const mode of ['provider_limit', 'path_changed', 'provider_limit_uncertain']) {
  test(`role notice on ${mode}: provably unread is resent once when ready, uncertain stays consumed`, async t => {
    const fake = fakeSdk({ auto: false, interruptResult: false });
    let ready = false, allowed = true, session;
    const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
    const claude = makeClaudeHarness(t, {
      fake,
      onEvent: e => h.host.roleInputEvent(h.pane, e),
      deps: { providerReady: () => ready, canContinue: () => allowed },
    });
    session = claude.session;
    await session.start();
    await session.send({ clientMessageId: 'm1', text: 'working' });
    await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
    fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'busy' }] } });

    const roleId = randomUUID();
    await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
    await waitFor(() => fake.inputs.length === 2, 'role notice delivered', SOON);

    if (mode === 'path_changed') {
      allowed = false;
      fake.emit({
        type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
        subtype: 'success', terminal_reason: 'completed', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
      });
    } else {
      fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
      fake.emit({
        type: 'result', uuid: 'res-limit',
        ...(mode === 'provider_limit' ? { user_message_uuid: 'm1', user_message_uuids: ['m1'] } : {}),
        is_error: true, subtype: 'error_during_execution', terminal_reason: 'blocking_limit',
        queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
      });
    }
    await waitFor(() => session.snapshot().state === 'idle', 'idle after refusal', SOON);
    const receipts = claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === roleId).map(e => e.payload.status);
    assert.deepEqual(h.reports, [], 'no error reports on refusal');
    assert.equal(fake.calls.length, 1, 'must not open a new query while unable to send');

    if (mode === 'provider_limit_uncertain') {
      assert.deepEqual(receipts, ['queued', 'delivered', 'unknown']);
      assert.equal(h.notices.has(`finished:${roleId}`), true, 'uncertain notice settles consumed on idle');
      ready = true;
      await h.host.flushRoleEnds('t1');
      assert.equal(fake.inputs.length, 2, 'uncertain notice is never resent');
      return;
    }

    assert.deepEqual(receipts, ['queued', 'delivered', 'rejected']);
    assert.equal(h.notices.has(`finished:${roleId}`), false, 'provably unread notice must remain unsent until ready');
    ready = true;
    allowed = true;
    await h.host.flushRoleEnds('t1');
    await waitFor(() => fake.inputs.length === 3, 'unread notice resent once when ready', SOON);
    const retryId = fake.inputs[2].uuid;
    assert.notEqual(retryId, roleId);
    fake.emit({
      type: 'result', uuid: 'res-2', user_message_uuid: retryId, user_message_uuids: [retryId],
      subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
    });
    await waitFor(() => h.notices.has(`finished:${roleId}`), 'retried notice consumed', SOON);
    assert.equal(fake.inputs.length, 3);
    assert.deepEqual(h.reports, []);
  });
}

test('stop with dropQueue hitting quota limit rejects post-stop message without opening a new query', async t => {
  const fake = fakeSdk({ auto: false, interruptResult: false });
  let session;
  const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
  const claude = makeClaudeHarness(t, { fake, onEvent: e => h.host.roleInputEvent(h.pane, e) });
  session = claude.session;
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'working' });
  await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'asst-1', content: [{ type: 'text', text: 'hi' }] } });

  const roleId = randomUUID();
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  await waitFor(() => fake.inputs.length === 2, 'role delivered', SOON);

  const intP = session.interrupt({ keepQueue: false });
  await waitFor(() => fake.interrupts.length === 1, 'interrupt', SOON);
  const r2 = await session.send({ clientMessageId: 'm2', text: 'owner after stop' });
  assert.equal(r2.status, 'queued');

  fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  fake.emit({
    type: 'result', uuid: 'res-limit', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', terminal_reason: 'blocking_limit',
    queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await intP;
  await waitFor(() => session.snapshot().state === 'idle', 'session idle after limit', SOON);

  const receiptsOf = id => claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === id).map(e => e.payload.status);
  assert.deepEqual(receiptsOf('m2'), ['queued', 'rejected'], 'post-stop owner message must be rejected');
  assert.deepEqual(receiptsOf(roleId), ['queued', 'delivered', 'rejected'], 'unread role notice must be kept for retry');
  assert.equal(h.notices.has(`finished:${roleId}`), false);
  assert.equal(fake.calls.length, 1, 'must not open a new query on exhausted account');
  assert.deepEqual(fake.inputs.map(i => i.uuid), ['m1', roleId]);
  assert.equal(claude.events.some(e => e.type === 'error' && e.payload.code === 'rate_limited'), true);
  assert.deepEqual(h.reports, []);
  await assert.rejects(() => session.send({ clientMessageId: 'm3', text: 'blocked' }), { code: 'rate_limited' });
});

test('post-stop deferred message stays ahead of a later send when applyRouting runs in between', async t => {
  const fake = fakeSdk({ auto: false, interruptResult: false });
  const origQuery = fake.sdk.query;
  fake.sdk.query = spec => ({ ...origQuery(spec), setModel: async () => {}, applyFlagSettings: async () => {} });
  const claude = makeClaudeHarness(t, { fake });
  await claude.session.start();
  await claude.session.send({ clientMessageId: 'm1', text: 'turn 1' });
  await waitFor(() => fake.inputs.length === 1, 'm1 delivered', SOON);
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'a1', content: [{ type: 'text', text: 'hi' }] } });
  await claude.session.send({ clientMessageId: 'q1', text: 'pre-stop' });
  await waitFor(() => fake.inputs.length === 2, 'q1 delivered', SOON);

  const intP = claude.session.interrupt({ keepQueue: false });
  await waitFor(() => fake.interrupts.length === 1, 'stop interrupt', SOON);
  await claude.session.send({ clientMessageId: 'm2', text: 'post-stop first' });
  const sw = claude.session.applyRouting({ model: 'model-b', effort: 'low', fast: false });
  await waitFor(() => fake.interrupts.length === 2, 'routing interrupt', SOON);

  fake.emit({
    type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  const s3 = claude.session.send({ clientMessageId: 'm3', text: 'post-stop second' });
  await Promise.all([intP, sw, s3]);
  await waitFor(() => fake.inputs.length === 4, 'm2 and m3 delivered', SOON);
  assert.deepEqual(fake.inputs.map(i => i.uuid), ['m1', 'q1', 'm2', 'm3']);
  assert.equal(fake.calls.at(-1).options.model, 'model-b');
});

test('reconnect switching cross-CLI then back to same agent still flushes held notices', async t => {
  const reopenGate = Promise.withResolvers(), codexEntered = Promise.withResolvers(), codexGate = Promise.withResolvers();
  let attempt = 0, desired = { agent: 'codex', path: 'native', model: 'gpt-5', effort: 'high', fast: false };
  const h = makeRouterHarness(t, {
    kind: 'ssh',
    chooseSwitchTarget: () => desired,
    onStart: async (rt, spec, stream) => {
      attempt++;
      if (attempt === 2) await reopenGate.promise;
      if (spec.agent === 'codex') { codexEntered.resolve(); await codexGate.promise; }
      rt.setState('idle'); stream.provider('prov-1');
      return { providerSessionId: 'prov-1' };
    },
  });
  t.after(() => { reopenGate.resolve(); codexGate.resolve(); });

  await h.router.start('t1', { agent: 'claude' });
  h.created[0].setState('disconnected');
  await waitFor(() => attempt === 2, 'reconnect attempt 2', SOON);
  await h.router.reconcileLead('p1', new Set(['t1']));
  reopenGate.resolve();
  await codexEntered.promise;
  desired = null;
  const swC = h.router.applyRouting('t1', { model: 'model-c', effort: 'low', fast: false });
  codexGate.resolve();
  await swC;
  await h.router.settled();
  await waitFor(() => !h.router.awaitingLeadInput('t1'), 'reconnect finished', SOON);

  const snap = h.router.snapshot('t1');
  const activeRt = h.created.find(r => r.spec.runtimeSessionId === snap?.runtimeSessionId);
  assert.equal(activeRt?.spec.agent, 'claude');
  assert.equal(activeRt?.spec.model, 'model-c');
  assert.equal(h.router.awaitingLeadInput('t1'), false);
  assert.equal(h.flushes.length, 1, 'held notices must flush once after switching back during reconnect');
});

test('SSH notice that fails to save on disk keeps its arrival order ahead of later disk notices', async t => {
  const dir = makeTempDir(t, 'agx-ssh-unsaved-');
  const roleDir = path.join(dir, 'native-session', 'role-inputs', createHash('sha256').update('t1').digest('hex'));
  fs.mkdirSync(path.dirname(roleDir), { recursive: true });
  fs.writeFileSync(roleDir, 'blocker');
  const h = makeHostFixture({ kind: 'ssh', directory: dir });
  h.setOwnerStopped(true);
  const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: idA, reason: 'exit', exitCode: 0 });
  // Reading the folder fails as well where a file in its place is told apart from no folder (not on Windows).
  assert.ok(h.reports.length, 'the save that failed is reported');

  fs.rmSync(roleDir);
  fs.mkdirSync(roleDir, { recursive: true });
  const scope = createHash('sha256').update(JSON.stringify(['p1', 't1', 'scope-1'])).digest('hex');
  const fileB = path.join(roleDir, `${idB}.json`);
  fs.writeFileSync(fileB, JSON.stringify({ projectId: 'p1', scope, answered: false, event: { id: idB, reason: 'exit', exitCode: 0 } }), { mode: 0o600 });
  const laterSec = Math.floor(Date.now() / 1000) + 5;
  fs.utimesSync(fileB, laterSec, laterSec);

  h.setOwnerStopped(false);
  await h.host.flushRoleEnds('t1');
  assert.deepEqual(h.sent.map(x => x.id), [idA, idB], 'earlier unsaved notice must precede later disk notice');
});

test('shell command after startup interrupt keeps pause guard armed on Codex until an owner message is sent', async t => {
  const startGate = Promise.withResolvers();
  const h = makeRouterHarness(t, {
    kind: 'ssh',
    onStart: async (rt, _spec, stream) => {
      stream.publish('session.state', { state: 'starting', reason: null });
      await startGate.promise;
      rt.setState('idle'); stream.provider('prov-1');
      return { providerSessionId: 'prov-1' };
    },
  });
  t.after(() => startGate.resolve());

  const opening = h.router.start('t1', { agent: 'codex' });
  await waitFor(() => h.created.length === 1, 'codex runtime created', SOON);
  await h.router.interrupt('t1', h.created[0].spec.runtimeSessionId);
  startGate.resolve();
  const { runtimeSessionId } = await opening;
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), true);

  await h.router.shell('t1', runtimeSessionId, 'sh-1', 'ls');
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), true, 'shell command alone must not clear pause guard');
  assert.equal(h.router.awaitingLeadInput('t1', runtimeSessionId), true);
  assert.equal(h.flushes.length, 0);

  await h.router.send('t1', runtimeSessionId, { clientMessageId: 'u1', text: 'continue' }, 'owner');
  assert.equal(h.router.isOwnerStopped('t1', runtimeSessionId), false);
  assert.equal(h.router.awaitingLeadInput('t1', runtimeSessionId), false);
  await waitFor(() => h.flushes.length === 1, 'owner message releases held notices', SOON);
});

async function flushTicks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test('a late rejection from an earlier Claude interrupt does not mark the next turn timed out or drop its unread role notice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fake = fakeSdk({ auto: false, interruptResult: false });
  const origQuery = fake.sdk.query;
  const int1Entered = Promise.withResolvers(), int1Gate = Promise.withResolvers(), int2Entered = Promise.withResolvers();
  let calls = 0;
  fake.sdk.query = spec => {
    const query = origQuery(spec);
    return {
      ...query,
      async interrupt() {
        await query.interrupt();
        if (++calls === 1) { int1Entered.resolve(); return int1Gate.promise; }
        int2Entered.resolve();
      },
    };
  };
  let session;
  const ready = Promise.withResolvers(), delivered = new Map();
  const waitDelivered = id => delivered.get(id) ?? (delivered.set(id, Promise.withResolvers()), delivered.get(id));
  const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
  const claude = makeClaudeHarness(t, {
    fake,
    onCleanup: () => int1Gate.resolve(),
    onEvent: e => {
      if (e.type === 'routing.updated' && e.payload.observed?.model) ready.resolve();
      if (e.type === 'input.receipt' && e.payload.status === 'delivered') waitDelivered(e.payload.clientMessageId).resolve();
      h.host.roleInputEvent(h.pane, e);
    },
  });
  session = claude.session;
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'turn 1' });
  await withinReal(ready.promise, 'turn 1 ready');
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'a1', content: [{ type: 'text', text: 'busy 1' }] } });
  await flushTicks();

  const stop1 = session.interrupt({ keepQueue: false }).catch(error => error);
  await withinReal(int1Entered.promise, 'interrupt 1');
  fake.emit({
    type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
  });
  await flushTicks();
  assert.equal(session.snapshot().state, 'idle');

  await session.send({ clientMessageId: 'm2', text: 'turn 2' });
  await withinReal(waitDelivered('m2').promise, 'm2 delivered');
  fake.emit({ type: 'assistant', uuid: 'a2', user_message_uuid: 'm2', message: { id: 'a2', content: [{ type: 'text', text: 'busy 2' }] } });
  const role2 = randomUUID();
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: role2, reason: 'exit', exitCode: 0 });
  await withinReal(waitDelivered(role2).promise, 'role2 delivered');

  const stop2 = session.interrupt({ keepQueue: false });
  await withinReal(int2Entered.promise, 'interrupt 2');
  int1Gate.reject(new Error('late interrupt failure'));
  assert.match((await withinReal(stop1, 'stop1'))?.message || '', /late interrupt failure/);

  const closing = session.close();
  await flushTicks();
  t.mock.timers.tick(150);
  await flushTicks();
  assert.equal(fake.closes.length, 0, 'close() still waits for turn 2 stop result instead of treating turn 1 error as turn 2 timeout');
  fake.emit({
    type: 'result', uuid: 'res-2', user_message_uuid: 'm2', user_message_uuids: ['m2'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await withinReal(Promise.all([stop2, closing]), 'stop2 and close');
  const receipts = claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === role2).map(e => e.payload.status);
  assert.deepEqual(receipts, ['queued', 'delivered', 'rejected']);
  assert.equal(h.notices.has(`finished:${role2}`), false, 'unread role notice is retained instead of marked consumed');
});

test('a late Claude result during close() with an active background task settles unread input without interrupting stopBackground', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fake = fakeSdk({ auto: false, interruptResult: false });
  const origQuery = fake.sdk.query;
  const interrupted = Promise.withResolvers(), stopTaskCalled = Promise.withResolvers();
  const stoppedTasks = [];
  fake.sdk.query = spec => {
    const query = origQuery(spec);
    return {
      ...query,
      async interrupt() { await query.interrupt(); interrupted.resolve(); },
      async stopTask(taskId) { stoppedTasks.push(taskId); stopTaskCalled.resolve(); },
    };
  };
  let session;
  const ready = Promise.withResolvers(), delivered = new Map();
  const waitDelivered = id => delivered.get(id) ?? (delivered.set(id, Promise.withResolvers()), delivered.get(id));
  const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
  const claude = makeClaudeHarness(t, {
    fake,
    onEvent: e => {
      if (e.type === 'routing.updated' && e.payload.observed?.model) ready.resolve();
      if (e.type === 'input.receipt' && e.payload.status === 'delivered') waitDelivered(e.payload.clientMessageId).resolve();
      h.host.roleInputEvent(h.pane, e);
    },
  });
  session = claude.session;
  await session.start();
  await session.send({ clientMessageId: 'm1', text: 'working' });
  await withinReal(ready.promise, 'm1 ready');
  fake.emit({ type: 'assistant', uuid: 'a1', user_message_uuid: 'm1', message: { id: 'a1', content: [{ type: 'text', text: 'busy' }] } });
  fake.emit({ type: 'system', subtype: 'task_started', task_id: 'bg-1', run_id: 1, is_backgrounded: true });
  await flushTicks();
  const roleId = randomUUID();
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  await withinReal(waitDelivered(roleId).promise, 'roleId delivered');
  assert.equal(session.activity().count, 1);

  const stopP = session.interrupt({ keepQueue: false });
  await withinReal(interrupted.promise, 'interrupt');
  const closeP = session.close();
  await flushTicks();
  t.mock.timers.tick(750);
  await withinReal(stopTaskCalled.promise, 'stopTask');
  await flushTicks();
  assert.deepEqual(stoppedTasks, ['bg-1']);

  // Late result arrives while stopBackground() is waiting for task_notification.
  fake.emit({
    type: 'result', uuid: 'res-1', user_message_uuid: 'm1', user_message_uuids: ['m1'],
    is_error: true, subtype: 'error_during_execution', queued_turn_count: 1, total_cost_usd: 0, modelUsage: {},
  });
  await flushTicks();
  t.mock.timers.tick(25);
  await flushTicks();
  assert.equal(fake.closes.length, 0, 'late result during close() must not cancelQuery before stopBackground() confirms');

  fake.emit({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', run_id: 2, status: 'stopped' });
  await flushTicks();
  t.mock.timers.tick(25);
  await withinReal(Promise.all([stopP, closeP]), 'stopP and closeP');
  assert.equal(fake.closes.length, 1);
  const receipts = claude.events.filter(e => e.type === 'input.receipt' && e.payload.clientMessageId === roleId).map(e => e.payload.status);
  assert.deepEqual(receipts, ['queued', 'delivered', 'rejected']);
  assert.equal(h.notices.has(`finished:${roleId}`), false, 'unread role notice is preserved during close');
});

for (const status of ['interrupted', 'failed']) {
  for (const delivered of [false, true]) {
    test(`host keeps a started role notice retryable when turn.completed (${status}, delivered=${delivered}) precedes rejected`, async () => {
      const h = makeHostFixture({ onSend: async msg => ({ clientMessageId: msg.clientMessageId, status: 'queued' }) });
      const roleId = randomUUID();
      await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
      h.host.roleInputEvent(h.pane, { type: 'turn.started', transport: 'claude-sdk', turnId: 't-1', payload: { origin: 'automatic', clientMessageId: roleId } });
      h.host.roleInputEvent(h.pane, { type: 'input.receipt', payload: { clientMessageId: roleId, status: 'queued' } });
      if (delivered) h.host.roleInputEvent(h.pane, { type: 'input.receipt', payload: { clientMessageId: roleId, status: 'delivered' } });
      h.host.roleInputEvent(h.pane, { type: 'turn.completed', turnId: 't-1', payload: { status } });
      assert.equal(h.notices.has(`finished:${roleId}`), false, 'non-completed turn end must not mark notice consumed before receipt');
      h.host.roleInputEvent(h.pane, { type: 'input.receipt', payload: { clientMessageId: roleId, status: 'rejected' } });
      h.host.roleInputEvent(h.pane, { type: 'session.state', payload: { state: 'idle', reason: null } });
      await h.host.flushRoleEnds('t1');
      assert.equal(h.sent.length, 2, 'notice resent once after late rejected receipt');
      assert.notEqual(h.sent[1].id, roleId);
      h.host.roleInputEvent(h.pane, { type: 'input.receipt', payload: { clientMessageId: h.sent[1].id, status: 'consumed' } });
      assert.equal(h.notices.has(`finished:${roleId}`), true);
    });
  }
}

for (const flag of ['isMeta', 'is_meta', 'isCompactSummary', 'local_command_run']) {
  test(`streamed words marked ${flag} are no reply to a notice`, async t => {
    const fake = fakeSdk({ auto: false, interruptResult: false }), delivered = Promise.withResolvers();
    let session;
    const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
    ({ session } = makeClaudeHarness(t, { fake, onEvent: e => {
      if (e.type === 'input.receipt' && e.payload.status === 'delivered') delivered.resolve();
      h.host.roleInputEvent(h.pane, e);
    } }));
    await session.start();
    const roleId = randomUUID(), stream = (event, extra) => fake.emit({ type: 'stream_event', event, ...extra });
    await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
    await withinReal(delivered.promise, 'roleId delivered');
    const read = async extra => {
      stream({ type: 'message_start', message: { id: `m-${!!extra}`, content: [] } }, extra);
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'words' } }, extra);
      await flushTicks();
      return h.notices.has(`finished:${roleId}`);
    };
    assert.deepEqual([await read({ [flag]: true }), await read()], [false, true]);
  });
}

test('host settles an interrupted delivered started notice on idle when no rejected receipt arrives', async () => {
  const h = makeHostFixture({ onSend: async msg => ({ clientMessageId: msg.clientMessageId, status: 'queued' }) });
  const roleId = randomUUID();
  await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
  h.host.roleInputEvent(h.pane, { type: 'turn.started', transport: 'claude-sdk', turnId: 't-1', payload: { origin: 'automatic', clientMessageId: roleId } });
  h.host.roleInputEvent(h.pane, { type: 'input.receipt', payload: { clientMessageId: roleId, status: 'delivered' } });
  h.host.roleInputEvent(h.pane, { type: 'turn.completed', turnId: 't-1', payload: { status: 'interrupted' } });
  h.host.roleInputEvent(h.pane, { type: 'session.state', payload: { state: 'idle', reason: null } });
  await h.host.flushRoleEnds('t1');
  assert.equal(h.sent.length, 1, 'never resends without a rejection receipt');
  assert.equal(h.notices.has(`finished:${roleId}`), true, 'settles on idle without leaking');
});

for (const outcome of ['consumed', 'uncertain']) {
  test(`lone delivered role notice at 1500ms (${outcome}) never duplicates after interrupt`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const fake = fakeSdk({ auto: false, interruptResult: false });
    const origQuery = fake.sdk.query;
    const interrupted = Promise.withResolvers(), delivered = Promise.withResolvers();
    fake.sdk.query = spec => {
      const q = origQuery(spec);
      return { ...q, async interrupt() { await q.interrupt(); interrupted.resolve(); } };
    };
    let session;
    const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
    const claude = makeClaudeHarness(t, {
      fake,
      onEvent: e => {
        if (e.type === 'input.receipt' && e.payload.status === 'delivered') delivered.resolve();
        h.host.roleInputEvent(h.pane, e);
      },
    });
    session = claude.session;
    await session.start();
    const roleId = randomUUID();
    await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
    await withinReal(delivered.promise, 'roleId delivered');
    await flushTicks();

    let stopped = false;
    const stopP = session.interrupt({ keepQueue: false }).finally(() => { stopped = true; });
    await withinReal(interrupted.promise, 'interrupt');
    t.mock.timers.tick(1500);
    await flushTicks();
    assert.equal(stopped, false, 'interrupt waits past 750ms while lone delivered notice is unconsumed');
    assert.equal(fake.closes.length, 0, 'waits past 750ms while lone delivered notice is unconsumed');
    fake.emit({
      type: 'result', uuid: 'res-1',
      ...(outcome === 'consumed' ? { user_message_uuid: roleId, user_message_uuids: [roleId] } : {}),
      is_error: true, subtype: 'error_during_execution', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {},
    });
    await withinReal(stopP, 'stopP');
    await flushTicks();
    await h.host.flushRoleEnds('t1');
    assert.equal(h.sent.length, 1, `${outcome}: never duplicates`);
    assert.equal(h.notices.has(`finished:${roleId}`), true, `${outcome}: settles consumed`);
  });
}

for (const [label, rpcTimeoutMs, expectedMs] of [['default 8000ms', undefined, 8000], ['custom rpcTimeoutMs', 500, 500]]) {
  test(`direct interrupt({ keepQueue: false }) with lone unread notice bounds wait to ${label} and close() does not wait again`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const fake = fakeSdk({ auto: false, interruptResult: false });
    const origQuery = fake.sdk.query;
    const interrupted = Promise.withResolvers(), delivered = Promise.withResolvers();
    fake.sdk.query = spec => {
      const q = origQuery(spec);
      return { ...q, async interrupt() { await q.interrupt(); interrupted.resolve(); } };
    };
    let session;
    const h = makeHostFixture({ onSend: (msg, source) => session.send({ ...msg, internal: source === 'system' }) });
    const claude = makeClaudeHarness(t, {
      fake,
      spec: rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs },
      onEvent: e => {
        if (e.type === 'input.receipt' && e.payload.status === 'delivered') delivered.resolve();
        h.host.roleInputEvent(h.pane, e);
      },
    });
    session = claude.session;
    await session.start();
    const roleId = randomUUID();
    await h.host.roleEnded(h.pane, h.project, { type: 'dispatch-end', id: roleId, reason: 'exit', exitCode: 0 });
    await withinReal(delivered.promise, 'roleId delivered');
    await flushTicks();

    let stopped = false;
    const stopP = session.interrupt({ keepQueue: false }).finally(() => { stopped = true; });
    await withinReal(interrupted.promise, 'interrupt');
    t.mock.timers.tick(expectedMs - 1);
    await flushTicks();
    assert.equal(stopped, false, `still waiting before ${expectedMs}ms bound`);
    t.mock.timers.tick(1);
    await withinReal(stopP, 'bounded interrupt');
    assert.equal(stopped, true, `interrupt resolved at ${expectedMs}ms`);

    await withinReal(session.close(), 'session.close() without extra 750ms wait');
    assert.equal(fake.closes.length, 1, 'close() retired immediately after interrupt timeout');
  });
}

test('forwardRetiringReceipt forwards matching-provider retiring receipts to observeNativeMemory and ignores foreign providers', async t => {
  const memoryEvents = [];
  const h = makeRouterHarness(t, {
    inPlaceRouting: true,
    onApplyRouting: async () => { throw new Error('routing_failed'); },
    onClose: async (rt, stream) => {
      if (rt !== h.created[0]) return;
      // Another CLI's receipt is dropped whole: numbered ahead, it would else hide the CLI's own that follows.
      const raw = stream.historyEvent('input.receipt', { clientMessageId: 'owner-foreign', status: 'rejected' });
      const foreign = { ...raw, provider: 'codex', transport: 'codex-app-server', sequence: stream.snapshot().lastSequence + 100, replay: false };
      assert.ok(foreign.connectionEpoch && foreign.sequence > 100, 'the receipt gets as far as the check of its CLI');
      rt.emitRaw(foreign);
      for (const clientMessageId of ['owner-q', 'notice-q']) stream.publish('input.receipt', { clientMessageId, status: 'rejected' });
    },
    observeNativeMemory: (_spec, event) => {
      if (event.type === 'input.receipt') memoryEvents.push({ id: event.payload.clientMessageId, status: event.payload.status });
    },
    onSend: async (_rt, input, stream) => {
      stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status: 'queued' });
      return { clientMessageId: input.clientMessageId, status: 'queued' };
    },
  });
  const { runtimeSessionId } = await h.router.start('t1', { agent: 'claude' });
  const rt0 = h.created[0];
  await h.router.send('t1', runtimeSessionId, { clientMessageId: 'owner-q', text: 'keep me clean' }, 'owner');
  await h.router.send('t1', runtimeSessionId, { clientMessageId: 'notice-q', text: 'a role has finished' }, 'system');
  await h.router.applyRouting('t1', { model: 'model-b', effort: 'low', fast: false });
  await h.router.settled();
  await waitFor(() => h.created[1].sends.length, 'the owner message goes out again', SOON);
  assert.ok(rt0.closes >= 1);
  assert.deepEqual(
    memoryEvents.filter(e => e.id === 'notice-q').map(e => e.status), ['queued', 'rejected'],
    'retiring rejected receipt must reach observeNativeMemory so input memory clears it',
  );
  assert.deepEqual([memoryEvents.filter(e => e.id === 'owner-q').map(e => e.status), h.created[1].sends.map(({ text }) => text)],
    [['queued', 'queued'], ['keep me clean']], 'an owner message given back by the change is no refusal: it goes once to the reopened session');
  assert.equal(memoryEvents.some(e => e.id === 'owner-foreign'), false, 'foreign provider receipt must not reach observeNativeMemory');
});
