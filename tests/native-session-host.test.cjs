const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { bindRoleConversation } = require('../electron/features/agents/lead-runs.cjs');

test('changed hot path skips repeated findTerminal/saveRemoteScope/bindRoleDelivery across item.delta until providerSessionId changes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-host-hot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = { id: 'p', kind: 'ssh', path: '/srv/app' };
  const spec = { projectId: 'p', terminalId: 't1', agent: 'claude', kind: 'ssh', sessionId: 's1', leadScope: '11111111-1111-4111-8111-111111111111' };
  const session = { terminalId: 't1', projectId: 'p', agent: 'claude', sessionKey: 'k1', nativeStructured: true, nativeRuntimeSessionId: 'r1', nativeSpec: spec };
  const sessions = new Map([['t1', session]]);
  let findCalls = 0, bindCalls = 0, structuredCalls = 0;
  const deps = {
    directory: dir, sessions, nativeSpecs: new Map([['t1', spec]]),
    store: { findTerminal(id) { findCalls++; return id === 't1' ? { project, record: {} } : null; }, setRestore() {} },
    structuredEvent() { structuredCalls++; },
    bindRoleDelivery() { bindCalls++; },
    report: assert.fail,
    send() {},
    routing: {},
    adapterOf: () => ({ nativePolicy: { transport: 'claude-sdk' } }),
  };
  const host = createNativeHost(deps);
  const { changed } = host.nativeRouterOptions(dir, {}, {});
  const emit = (type, providerSessionId, payload = {}) => changed('t1', {
    type, providerSessionId, runtimeSessionId: 'r1', provider: 'claude', replay: false, payload,
  });

  emit('session.state', 'thread-1', { state: 'running', reason: null });
  assert.deepEqual([findCalls, bindCalls], [1, 1], 'first event with providerSessionId binds once');

  for (let i = 0; i < 50; i++) emit('item.delta', 'thread-1', { channel: 'text', text: 'x' });
  assert.deepEqual([findCalls, bindCalls, structuredCalls], [1, 1, 51], 'unchanged providerSessionId skips re-binding on item.delta');

  emit('item.delta', 'thread-2', { channel: 'text', text: 'y' });
  assert.deepEqual([findCalls, bindCalls], [2, 2], 'changed providerSessionId re-binds immediately');

  // New session object on the same terminal binds afresh even for the same thread id.
  sessions.set('t1', { ...session, nativeRuntimeSessionId: 'r2' });
  changed('t1', { type: 'session.state', providerSessionId: 'thread-2', runtimeSessionId: 'r2', provider: 'claude', replay: false, payload: { state: 'idle' } });
  assert.deepEqual([findCalls, bindCalls], [3, 3]);
});

test('switchMode clears pending.stopped only after receipt.status is queued, delivered, or consumed', async () => {
  for (const accepted of ['queued', 'delivered', 'consumed']) {
    const notes = [], reported = [];
    let applyResult = true, sendHandler;
    const s = { nativeStructured: true, nativeRuntimeSessionId: 'r1', terminalId: 't1', sessionId: 's1', agent: 'codex' };
    const deps = {
      report: error => reported.push(error),
      randomUUID: () => 'id-' + (notes.length + 1),
      adapterOf: () => ({ notes: { message: text => ({ send: text }) } }),
      routing: { modeNote: (_p, _sid, _agent, stopped) => { notes.push(stopped); return stopped ? 'stopped-note' : 'idle-note'; } },
      nativeSessions: { applyMode: async () => applyResult, send: (...args) => sendHandler(...args) },
    };
    const { tellMode } = createNativeHost(deps);

    // Rejected receipt keeps pending.stopped = true for the next switchMode.
    applyResult = true;
    sendHandler = async () => ({ status: 'rejected' });
    await tellMode(s, { id: 'p' });
    assert.equal(s.routingMode.stopped, true);

    // Unknown receipt also keeps pending.stopped = true.
    applyResult = false;
    sendHandler = async () => ({ status: 'unknown' });
    await tellMode(s, { id: 'p' });
    assert.equal(s.routingMode.stopped, true);

    // Thrown send is caught as rejected and keeps pending.stopped = true.
    sendHandler = async () => { throw new Error('send_failed'); };
    await tellMode(s, { id: 'p' });
    assert.equal(s.routingMode.stopped, true);
    assert.equal(reported.length, 1);

    // Accepted status clears pending.stopped, so a subsequent idle switch carries stopped = false.
    sendHandler = async () => ({ status: accepted });
    await tellMode(s, { id: 'p' });
    assert.equal(s.routingMode.stopped, false);

    await tellMode(s, { id: 'p' });
    assert.deepEqual(notes, [true, true, true, true, false], `accepted status ${accepted} must clear stopped once`);
  }
});

test('overlapping switchMode that stops a newer turn is not cleared by an earlier in-flight send resolving', async () => {
  const firstSent = Promise.withResolvers(), firstSend = Promise.withResolvers(), notes = [];
  let calls = 0;
  const s = { nativeStructured: true, nativeRuntimeSessionId: 'r1', terminalId: 't1', sessionId: 's1', agent: 'codex' };
  const deps = {
    report: assert.fail,
    randomUUID: () => 'msg-' + (++calls),
    adapterOf: () => ({ notes: { message: text => ({ send: text }) } }),
    routing: { modeNote: (_p, _sid, _agent, stopped) => { notes.push(stopped); return String(stopped); } },
    nativeSessions: {
      applyMode: async () => true,
      send: async () => {
        if (calls === 1) { firstSent.resolve(); return firstSend.promise; }
        return { status: 'rejected' };
      },
    },
  };
  const { tellMode } = createNativeHost(deps);
  const first = tellMode(s, { id: 'p' });
  await firstSent.promise;
  const second = tellMode(s, { id: 'p' });
  await second;
  firstSend.resolve({ status: 'delivered' });
  await first;
  assert.equal(s.routingMode.stopped, true, 'newer rejected turn stop survives earlier accepted send');
  assert.deepEqual(notes, [true, true]);
});

test('bindSessionThread retries only on non-item.delta until landed, binds on first event or thread change, and caches once landed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-host-bind-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const localProject = { id: 'p', kind: 'local', path: dir };
  let currentProject = null, conversationResult = null;
  let findCalls = 0, bindCalls = 0;

  const spec = { projectId: 'p', terminalId: 't1', agent: 'claude', kind: 'local', sessionId: 's1', bootstrapFile: path.join(dir, 't1.json') };
  const session = {
    terminalId: 't1', projectId: 'p', agent: 'claude', sessionKey: 'k1',
    bootstrapFile: spec.bootstrapFile, nativeStructured: true, nativeRuntimeSessionId: 'r1', nativeSpec: spec,
  };
  const sessions = new Map([['t1', session]]);
  const deps = {
    directory: dir, sessions, nativeSpecs: new Map([['t1', spec]]),
    store: { findTerminal(id) { findCalls++; return id === 't1' && currentProject ? { project: currentProject, record: {} } : null; }, setRestore() {} },
    structuredEvent() {},
    bindRoleDelivery(s, project, thread) {
      bindCalls++;
      if (!project || project.kind === 'ssh' || !s.bootstrapFile || !thread) return;
      const channel = typeof conversationResult === 'function' ? conversationResult(thread) : conversationResult;
      if (!channel) return;
      if (channel.leadScopePending) {
        if (s.nativeSpec) s.nativeSpec.leadScopePending = true;
        return;
      }
      if (s.nativeSpec) delete s.nativeSpec.leadScopePending;
      s.roleDeliveryId = channel.id;
    },
    report: assert.fail,
    send() {},
    routing: {},
    adapterOf: () => ({ nativePolicy: { transport: 'claude-sdk' } }),
  };
  const { changed } = createNativeHost(deps).nativeRouterOptions(dir, {}, {});
  const emit = (type, providerSessionId) => changed('t1', {
    type, providerSessionId, runtimeSessionId: 'r1', provider: 'claude', replay: false, payload: {},
  });

  // 1) Missing project: binds once on first event, skips retries on item.delta, retries on non-delta.
  emit('session.state', 'thread-1');
  assert.deepEqual([findCalls, bindCalls, session.roleDeliveryId], [1, 1, undefined]);

  currentProject = localProject;
  conversationResult = null;
  for (let i = 0; i < 20; i++) emit('item.delta', 'thread-1');
  assert.deepEqual([findCalls, bindCalls, session.roleDeliveryId], [1, 1, undefined], 'unlanded session skips item.delta retries');

  // 2) Non-delta retries when project present, bindRoleConversation returns null -> still unlanded.
  emit('turn.started', 'thread-1');
  assert.deepEqual([findCalls, bindCalls, session.roleDeliveryId], [2, 2, undefined]);

  // 3) bindRoleConversation returns leadScopePending on non-delta -> skips item.delta, retries on non-delta.
  conversationResult = { leadScopePending: true };
  emit('item.upsert', 'thread-1');
  assert.deepEqual([findCalls, bindCalls, spec.leadScopePending, session.roleDeliveryId], [3, 3, true, undefined]);
  for (let i = 0; i < 20; i++) emit('item.delta', 'thread-1');
  assert.deepEqual([findCalls, bindCalls], [3, 3]);

  // 4) Binding lands on non-delta: caches; subsequent delta and non-delta events skip re-binding.
  conversationResult = { id: 'conv-1' };
  emit('turn.completed', 'thread-1');
  assert.deepEqual([findCalls, bindCalls, spec.leadScopePending, session.roleDeliveryId], [4, 4, undefined, 'conv-1']);

  for (let i = 0; i < 10; i++) emit('item.delta', 'thread-1');
  emit('turn.completed', 'thread-1');
  assert.deepEqual([findCalls, bindCalls], [4, 4], 'landed binding must not repeat on delta or non-delta');

  // 5) Thread changes to thread-2 on item.delta: attempts immediately, skips further deltas until non-delta lands it.
  conversationResult = null;
  emit('item.delta', 'thread-2');
  assert.deepEqual([findCalls, bindCalls, session.roleDeliveryId], [5, 5, 'conv-1']);
  for (let i = 0; i < 10; i++) emit('item.delta', 'thread-2');
  assert.deepEqual([findCalls, bindCalls], [5, 5]);

  conversationResult = { id: 'conv-2' };
  emit('turn.completed', 'thread-2');
  assert.deepEqual([findCalls, bindCalls, session.roleDeliveryId], [6, 6, 'conv-2']);

  for (let i = 0; i < 10; i++) emit('item.delta', 'thread-2');
  emit('session.state', 'thread-2');
  assert.deepEqual([findCalls, bindCalls], [6, 6], 'landed new thread binding must cache');
});

test('bindSessionThread skips item.delta retries on pending SSH scope and lands on next non-delta event', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-host-ssh-pending-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = { id: 'p', kind: 'ssh', path: '/srv/app' };
  const spec = {
    projectId: 'p', terminalId: 't1', agent: 'claude', kind: 'ssh', sessionId: 's1',
    leadScope: '11111111-1111-4111-8111-111111111111', leadScopePending: true,
  };
  const session = {
    terminalId: 't1', projectId: 'p', agent: 'claude', sessionKey: 'k1',
    nativeStructured: true, nativeRuntimeSessionId: 'r1', nativeSpec: spec,
  };
  let findCalls = 0, bindCalls = 0;
  const deps = {
    directory: dir, sessions: new Map([['t1', session]]), nativeSpecs: new Map([['t1', spec]]),
    store: { findTerminal() { findCalls++; return { project, record: {} }; }, setRestore() {} },
    structuredEvent() {},
    bindRoleDelivery() { bindCalls++; },
    report: assert.fail,
    send() {},
    routing: {},
    adapterOf: () => ({ nativePolicy: { transport: 'claude-sdk' } }),
  };
  const { changed } = createNativeHost(deps).nativeRouterOptions(dir, {}, {});
  const emit = type => changed('t1', {
    type, providerSessionId: 'thread-1', runtimeSessionId: 'r1', provider: 'claude', replay: false, payload: {},
  });

  // First event binds immediately even when it is item.delta; subsequent deltas do not retry while pending.
  emit('item.delta');
  for (let i = 0; i < 50; i++) emit('item.delta');
  assert.deepEqual([findCalls, bindCalls], [1, 1], 'first item.delta binds once and does not retry across subsequent deltas');

  emit('turn.started');
  assert.deepEqual([findCalls, bindCalls], [2, 2], 'non-delta event retries pending SSH scope');

  delete spec.leadScopePending;
  emit('turn.completed');
  emit('turn.completed');
  emit('item.delta');
  assert.deepEqual([findCalls, bindCalls], [3, 3], 'cleared SSH scope lands on non-delta and caches');
});

test('bindSessionThread does not repeat disk reads across 1000 item.delta events when bootstrapFile is invalid', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-host-invalid-bs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtimeDir = path.join(dir, 'runtime-test');
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const bootstrapFile = path.join(runtimeDir, 't1.json');
  fs.writeFileSync(bootstrapFile, '{not-valid-json', { mode: 0o600 });

  const project = { id: 'p', kind: 'local', path: dir };
  const spec = { projectId: 'p', terminalId: 't1', agent: 'claude', kind: 'local', sessionId: 's1', bootstrapFile };
  const session = {
    terminalId: 't1', projectId: 'p', agent: 'claude', sessionKey: 'k1',
    bootstrapFile, nativeStructured: true, nativeRuntimeSessionId: 'r1', nativeSpec: spec,
  };
  let findCalls = 0, bindCalls = 0, openCalls = 0;
  const origOpenSync = fs.openSync;
  t.after(() => { fs.openSync = origOpenSync; });
  fs.openSync = (...args) => {
    if (args[0] === bootstrapFile) openCalls++;
    return origOpenSync(...args);
  };

  const deps = {
    directory: dir, sessions: new Map([['t1', session]]), nativeSpecs: new Map([['t1', spec]]),
    store: { findTerminal() { findCalls++; return { project, record: {} }; }, setRestore() {} },
    structuredEvent() {},
    bindRoleDelivery(s, proj, thread) {
      bindCalls++;
      if (!proj || proj.kind === 'ssh' || !s.bootstrapFile || !thread) return;
      const channel = bindRoleConversation(s.bootstrapFile, s.agent, thread, s.inheritedRoleDelivery);
      if (channel?.id) s.roleDeliveryId = channel.id;
    },
    report: assert.fail,
    send() {},
    routing: {},
    adapterOf: () => ({ nativePolicy: { transport: 'claude-sdk' } }),
  };
  const { changed } = createNativeHost(deps).nativeRouterOptions(dir, {}, {});
  const emit = (type, thread) => changed('t1', {
    type, providerSessionId: thread, runtimeSessionId: 'r1', provider: 'claude', replay: false, payload: {},
  });

  for (let i = 0; i < 1000; i++) emit('item.delta', 'thread-1');
  assert.deepEqual([findCalls, bindCalls, openCalls], [1, 1, 1], '1000 deltas with invalid bootstrap read disk only once');

  // Thread change on item.delta still attempts promptly, then stays quiet across subsequent deltas.
  for (let i = 0; i < 50; i++) emit('item.delta', 'thread-2');
  assert.deepEqual([findCalls, bindCalls, openCalls], [2, 2, 2], 'thread change triggers one immediate bind attempt');

  // Non-delta event still retries once.
  emit('turn.completed', 'thread-2');
  assert.deepEqual([findCalls, bindCalls, openCalls], [3, 3, 3], 'non-delta event retries unlanded binding');
});
