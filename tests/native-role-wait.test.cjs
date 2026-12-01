const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { leadRunRegistry, roleEndText, roleWaitText, ciWatchEndText } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

function fixture(t, agent) {
  const project = { id: 'project', kind: 'local' }, sent = [];
  const s = { agent, terminalId: 'pane', nativeRuntimeSessionId: agent + '-runtime', nativeStructured: true, sessionKey: randomUUID() };
  const sessions = new Map([[s.terminalId, s]]);
  let change = { phase: 'stable' };
  const deps = { sessions, randomUUID, AgentCalls, sameDirectory: (a, b) => a === b, scheduleState() {}, broadcast() {}, report: assert.ifError,
    claudeConfigDir: () => path.join(os.tmpdir(), 'agentrix-unused-' + s.sessionKey),
    routing: { seatsInfo: () => ({ conductor: true }) },
    nativeSessions: { switchState: () => change,
      async send(_id, runtime, message, source) { sent.push({ runtime, text: message.text, source }); return { status: 'delivered' }; } } };
  Object.assign(deps, createNativeHost(deps), createDispatchIntake(deps));
  const calls = deps.callsOf(s, project);
  t.after(() => { calls.dispose(); deps.discardRoleEnds(s.terminalId); });
  return { s, project, deps, sent, calls, switching: value => { change = value; } };
}

test('worker waits wake Claude SDK, Codex, and Antigravity once per waiting episode', t => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const h = fixture(t, agent), id = randomUUID();
    h.calls.setAwaiting(id, 'owner');
    h.deps.acceptDispatchEvent(h.s, h.project, { type: 'dispatch-declared', id, projectId: h.s.terminalId, sessionKey: h.s.sessionKey,
      agent: 'claude', role: '\u6267\u884c', title: 'Synthetic worker', cwd: '/synthetic', worktree: '/synthetic',
      requested: { model: 'opus', effort: 'high', fast: false },
      helperPid: 12345, source: 'dispatch', at: Date.now() });
    assert.deepEqual(h.sent, [{ runtime: agent + '-runtime', text: roleWaitText({ id }), source: 'system' }]);
    h.calls.setAwaiting(id, 'owner');
    assert.equal(h.sent.length, 1);
    h.calls.setAwaiting(id, null);
    h.calls.setAwaiting(id, 'owner');
    assert.equal(h.sent.length, 2);
  }
});

test('a CLI switch holds the current signed wait and drops resolved or duplicate waits', async t => {
  const h = fixture(t, 'codex'), id = randomUUID(), resolved = randomUUID();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-native-wait-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const projectPath = fs.mkdtempSync(path.join(folder, 'project-'));
  const runtime = fs.mkdtempSync(path.join(folder, 'runtime-'));
  h.s.bootstrapFile = path.join(runtime, 'pane.json');
  fs.writeFileSync(h.s.bootstrapFile, JSON.stringify({ projectId: h.s.terminalId, projectPath, sessionKey: h.s.sessionKey }), { mode: 0o600 });
  const registry = leadRunRegistry(h.s.bootstrapFile, folder, new Map(), Date.now, async () => {});
  await registry.save([id, resolved].map(id => ({ id, cwd: projectPath, calledAt: Date.now() })));
  h.switching({ phase: 'waiting-turn', fromAgent: 'codex' });
  const wait = (id, ownerWait, ownerWaitSequence) => h.deps.roleWaiting(h.s, h.project, { id, ownerWait, ownerWaitSequence });
  await wait(id, true, 1); await wait(id, true, 1); await wait(id, true, 2);
  await wait(resolved, true, 1); await wait(resolved, false, 1);
  assert.deepEqual(h.sent, []);
  assert.equal(h.deps.pendingRoleEnds(h.s.terminalId)?.size ?? 0, 0);
  h.switching({ phase: 'stable' });
  const target = { ...h.s, agent: 'agy', nativeRuntimeSessionId: 'agy-runtime' };
  h.deps.sessions.set(h.s.terminalId, target);
  h.deps.nativeSessions.awaitingLeadInput = () => true;
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.deepEqual(h.sent, []);
  h.deps.nativeSessions.awaitingLeadInput = () => false;
  const { promise, resolve } = Promise.withResolvers(), send = h.deps.nativeSessions.send;
  h.deps.nativeSessions.send = (...args) => { const result = send(...args); resolve(); return result; };
  h.deps.roleInputEvent(target, { type: 'turn.started', payload: { origin: 'user', clientMessageId: randomUUID() } });
  await promise;
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.deepEqual(h.sent, [{ runtime: 'agy-runtime', text: roleWaitText({ id }), source: 'system' }]);
});

test('a CI notice wakes Claude SDK, Codex and Antigravity leads once, waits out a switch and goes to a terminal lead by its queue', async t => {
  const notice = { key: 'ci:watch-1', text: '[Agentrix] CI watch abc1234 completed: passed 3, failed 0.' };
  for (const agent of ['claude', 'codex', 'agy']) {
    const h = fixture(t, agent), marked = new Set(), ids = [], send = h.deps.nativeSessions.send;
    Object.assign(h.deps, { hasRoleNotice: (id, key) => marked.has(`${id}:${key.id}:${key.kind}`),
      markRoleNotice: (id, key) => marked.add(`${id}:${key.id}:${key.kind}`) });
    h.deps.nativeSessions.send = (id, runtime, message, source) => { ids.push(message.clientMessageId); return send(id, runtime, message, source); };
    h.switching({ phase: 'waiting-turn', fromAgent: 'codex' });
    await h.deps.deliverSystemNotice(h.s, h.project, notice);
    assert.deepEqual(h.sent, [], agent);
    h.switching({ phase: 'stable' });
    await h.deps.flushRoleEnds(h.s.terminalId);
    assert.deepEqual(h.sent, [{ runtime: agent + '-runtime', text: notice.text, source: 'system' }], agent);
    assert.equal(h.deps.isRoleInput(h.s, ids[0]), true);
    h.deps.roleInputEvent(h.s, { type: 'turn.started', payload: { origin: 'system', clientMessageId: ids[0] } });
    await h.deps.deliverSystemNotice(h.s, h.project, notice);
    assert.equal(h.sent.length, 1, 'a delivered notice is not sent again');
  }
  const h = fixture(t, 'claude'), queued = [];
  Object.assign(h.s, { nativeStructured: false, nativeRuntimeSessionId: null });
  h.deps.enqueueTerminalNotice = (s, project, system) => queued.push({ s, project, system });
  await h.deps.deliverSystemNotice(h.s, h.project, notice);
  assert.deepEqual(queued, [{ s: h.s, project: h.project, system: notice }]);
  assert.deepEqual(h.sent, []);
});

test('live deliverSystemNotice and roleEnded through router always mark user-message internal even without provider clientMessageId', async t => {
  const published = [], project = { id: 'p', kind: 'local' };
  const agy = { create(spec, emit) {
    const stream = createEventStream(spec, emit, () => 100);
    let state = 'stopped', index = 0;
    return {
      async start() { state = 'idle'; stream.provider('agy-session'); stream.publish('session.state', { state, reason: null }); return { providerSessionId: 'agy-session' }; },
      resume() { return this.start(); },
      send(input) {
        const turnId = `turn-${++index}`;
        stream.turn(turnId);
        stream.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId });
        // Simulate a provider that omits clientMessageId and uses its own itemId.
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: input.text } }, { itemId: `provider-item-${index}` });
        stream.publish('turn.completed', { status: 'completed', terminalReason: 'end_turn', error: null });
        return { clientMessageId: input.clientMessageId, status: 'consumed' };
      },
      snapshot: () => ({ ...stream.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const router = createRouter({ agy, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) },
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', projectId: project.id, terminalId, cwd: '/fake', agent }),
    emit: event => published.push(event) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('pane', { agent: 'agy' });
  const s = { agent: 'agy', terminalId: 'pane', nativeRuntimeSessionId: runtimeSessionId, nativeStructured: true, sessionKey: randomUUID() };
  const host = createNativeHost({ sessions: new Map([['pane', s]]), randomUUID, report: assert.ifError,
    routing: { seatsInfo: () => ({ conductor: true }) }, nativeSessions: router });
  const ciText = ciWatchEndText({ commit: '2a8b84f9999', state: 'completed', passed: 1, failed: 0, skipped: 0 });
  const roleId = randomUUID();
  await host.deliverSystemNotice(s, project, { key: 'ci:watch-live', text: ciText });
  await host.roleEnded(s, project, { id: roleId, reason: 'exit', exitCode: 0 });
  const users = published.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
  assert.equal(users.length, 2);
  assert.deepEqual(users.map(event => [event.payload.content.text, event.payload.content.internal]), [
    [ciText, true],
    [roleEndText({ id: roleId, reason: 'exit', exitCode: 0 }), true],
  ]);
  assert.ok(users.every(event => typeof event.payload.content.clientMessageId === 'string' && host.isRoleInput(s, event.payload.content.clientMessageId)));
  const starts = published.filter(event => event.type === 'turn.started');
  assert.deepEqual(starts.map(event => event.payload.origin), ['automatic', 'automatic']);
});
