const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { roleEndText, ciWatchEndText } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');

test('the pane reads owner waits only for an active local dispatch and an unavailable record clears the wait', async () => {
  class AgentCalls {
    static forTerminal(_sessions, _id, create) { return create(); }
    constructor({ readDispatchWaiting }) { this.read = readDispatchWaiting; }
  }
  const project = { id: 'project', kind: 'local' }, call = { key: randomUUID(), cwd: '/repo' }, reads = [];
  const intake = createDispatchIntake({ AgentCalls, sessions: new Map(), async readRunState(...args) {
    reads.push(args);
    if (reads.length === 3) throw new Error('unavailable');
    return { view: { state: reads.length === 1 ? 'waiting' : 'running' } };
  } });
  const { read } = intake.callsOf({ terminalId: 'pane' }, project);
  assert.deepEqual([await read(call), await read(call), await read(call), await read({ ...call, done: true })], ['owner', null, null, null]);
  assert.deepEqual(reads, Array(3).fill([project, call.key, call.cwd]));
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

test('an older journal’s role-wait notice never counts as that run’s end being told', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-wait-')), id = randomUUID();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'terminal-role-notices'));
  const journal = { version: 1, runs: [], notices: [{ hook: true, roles: [{ id, kind: 'waiting', sequence: 1 }] }], nativeNotices: [`${id}:wait:2`] };
  fs.writeFileSync(path.join(directory, 'terminal-role-notices', 'pane.json'), JSON.stringify(journal));
  const notices = createRoleNotices({ directory, report: assert.ifError });
  assert.equal(notices.hasRoleNotice('pane', { id, kind: 'waiting', sequence: 1 }), true, 'the old wait still reads as told');
  assert.equal(notices.hasRoleNotice('pane', { id, kind: 'finished' }), false, 'the run’s end is still to be told');
});
