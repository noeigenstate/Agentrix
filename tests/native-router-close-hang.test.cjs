const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const BOUND_MS = 1000;
const SAVED_ID = 'saved-conversation';
const never = () => new Promise(() => {});
// 'settled' when the promise settles within the bound, else 'timeout'.
function within(promise, ms = BOUND_MS) {
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(resolve, ms, 'timeout'); });
  return Promise.race([promise.then(() => 'settled', () => 'settled'), limit]).finally(() => clearTimeout(timer));
}
// Resolves once check() holds, looked at again each time a step takes its gate; fails when the start never gets there.
async function until(f, check) {
  const reached = new Promise(resolve => {
    const look = () => { if (check()) { f.steps.delete(look); resolve(); } };
    f.steps.add(look); look();
  });
  assert.equal(await within(reached), 'settled', 'the start reached the step under test');
}
// Each gate is taken by the next call of its step: a step without a gate goes through at once.
function fixture(t, { kind = 'local', reconnectOptions = { delays: [0] } } = {}) {
  const created = [], events = [], gates = {}, hooks = {}, steps = new Set();
  const take = name => { const gate = gates[name]; gates[name] = null; for (const look of [...steps]) look(); return gate; };
  const provider = {
    facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({ saved: false }) },
    refreshAvailability: () => take('refresh'),
    create(spec, emit) {
      const stream = createEventStream(spec, emit);
      let state = 'starting';
      const open = async () => {
        stream.publish('session.state', { state, reason: null });
        const gate = take('open');
        if (gate) await gate;
        if (spec.providerSessionId) stream.provider(spec.providerSessionId);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: spec.providerSessionId ?? null };
      };
      const runtime = {
        spec, closes: 0, start: open, resume: open, async send() { return { status: 'delivered' }; },
        disconnect() { state = 'disconnected'; stream.publish('session.state', { state, reason: 'disconnected' }); },
        snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
        // A close that never makes a pending start or resume settle.
        async close() {
          runtime.closes++;
          if (state === 'stopped') return;
          state = 'stopped';
          stream.publish('session.state', { state, reason: null });
        },
      };
      created.push(runtime);
      return runtime;
    },
  };
  const router = createRouter({
    claude: provider, codex: provider, settings: { get: () => ({}) }, reconnectOptions, emit: event => events.push(event),
    resolveSpec: (terminalId, agent, resume) => {
      hooks.onResolve?.(terminalId);
      return { owner: 'gui', kind, projectId: 'p', terminalId, cwd: '/fake', agent, providerSessionId: resume ? SAVED_ID : null };
    },
    refreshHandoff: () => take('handoff'),
  });
  t.after(() => within(router.close()));
  return { router, created, events, gates, hooks, steps };
}

// The three steps a start cannot cancel: the runtime's own start, Claude's availability refresh and the lead handoff refresh.
const hangs = [
  { name: 'a runtime start that ignores close()', agent: 'codex', resume: true, gate: 'open' },
  { name: 'the local Claude availability refresh', agent: 'claude', resume: false, gate: 'refresh' },
  { name: 'the lead handoff refresh', agent: 'codex', resume: true, gate: 'handoff' },
];
for (const hang of hangs) {
  test(`closing a pane whose start waits on ${hang.name} frees the pane at once and the late start leaves nothing`, async t => {
    const f = fixture(t), late = Promise.withResolvers();
    const options = { agent: hang.agent, resume: hang.resume };
    f.gates[hang.gate] = late.promise;
    const stale = f.router.start('t', options);
    stale.catch(() => {});
    await until(f, () => f.gates[hang.gate] === null);
    assert.equal(await within(f.router.forget('t')), 'settled', 'forget() returns while the start step hangs');
    assert.equal(f.router.has('t'), false);

    const fresh = await f.router.start('t', options);
    assert.equal(f.router.snapshot('t').runtimeSessionId, fresh.runtimeSessionId, 'the pane starts again, with no busy or lock left over');
    late.resolve();
    await assert.rejects(stale, /session_closed/);
    assert.equal(f.router.snapshot('t').runtimeSessionId, fresh.runtimeSessionId, 'the late start does not replace the new session');
    const staleRuntimes = f.created.filter(runtime => runtime.spec.runtimeSessionId !== fresh.runtimeSessionId);
    assert.ok(staleRuntimes.every(runtime => runtime.closes === 1), 'what the late start made is closed, once');

    f.gates[hang.gate] = never();
    f.router.start('u', { ...options, resume: false }).catch(() => {});
    await until(f, () => f.gates[hang.gate] === null);
    assert.equal(await within(f.router.close()), 'settled', 'router.close() returns while another start step hangs');
  });
}

test('a stop while the runtime start ignores close() makes the late start fail and leaves no session without its lock', async t => {
  const f = fixture(t), late = Promise.withResolvers();
  f.gates.open = late.promise;
  const stale = f.router.start('t', { agent: 'codex', resume: true });
  stale.catch(() => {});
  await until(f, () => f.gates.open === null);
  const { runtimeSessionId } = f.created[0].spec;
  await f.router.stop('t', runtimeSessionId);
  late.resolve();
  await assert.rejects(stale, /session_closed/);
  assert.equal(f.created[0].closes, 1, 'the late runtime is closed by the stop, once');
  assert.ok(!f.events.some(event => event.runtimeSessionId === runtimeSessionId && event.type === 'path.changed'), 'the start is not reported');
});

function sshFixture(t) {
  return fixture(t, { kind: 'ssh', reconnectOptions: { delays: [0], stableMs: 0 } });
}
async function disconnectIntoHangingResume(f) {
  const live = f.created.at(-1), count = f.created.length;
  f.gates.open = never();
  live.disconnect();
  await until(f, () => f.created.length === count + 1 && f.gates.open === null);
  return f.created.at(-1);
}

test('an SSH reconnect whose resume ignores close() is cancelled by stop and router.close() within a bound', async t => {
  const f = sshFixture(t);
  const { runtimeSessionId } = await f.router.start('t', { agent: 'codex', resume: true });
  const attempt = await disconnectIntoHangingResume(f);
  assert.equal(await within(f.router.stop('t', runtimeSessionId)), 'settled', 'stop() does not wait for the hung resume');
  assert.equal(attempt.closes, 1);
  const again = await f.router.start('t', { agent: 'codex', resume: true });
  assert.equal(f.router.snapshot('t').runtimeSessionId, again.runtimeSessionId, 'the saved conversation is free again');

  await disconnectIntoHangingResume(f);
  assert.equal(await within(f.router.close()), 'settled', 'router.close() does not wait for the hung resume');
  assert.equal(f.router.has('t'), false);
});

test('a start whose spec resolution disposes the pane waits for that close before it takes the saved conversation', async t => {
  const f = fixture(t);
  await f.router.start('t', { agent: 'codex', resume: true });
  const old = f.created[0], closeGate = Promise.withResolvers(), close = old.close;
  old.close = async () => { await closeGate.promise; return close(); };
  f.hooks.onResolve = id => { f.hooks.onResolve = null; f.router.forget(id); };
  setTimeout(() => closeGate.resolve(), 20);
  const next = await f.router.start('t', { agent: 'codex', resume: true });
  assert.equal(f.router.snapshot('t').runtimeSessionId, next.runtimeSessionId);
  assert.equal(old.closes, 1);
});

test('router.close() closes a runtime already closing once, and stop() after a pane closed says nothing to the old instance', async t => {
  const f = sshFixture(t);
  const kept = await f.router.start('u', { agent: 'codex', resume: false });
  const keptRuntime = f.created[0];
  await f.router.stop('u', kept.runtimeSessionId);

  const second = await f.router.start('t', { agent: 'codex', resume: true });
  const attempt = await disconnectIntoHangingResume(f);
  const closeGate = Promise.withResolvers(), close = attempt.close;
  attempt.close = async () => { await closeGate.promise; return close(); };
  const stopped = () => f.events.filter(event => event.runtimeSessionId === second.runtimeSessionId
    && event.type === 'session.state' && event.payload.state === 'stopped').length;
  const before = stopped();
  const stopping = f.router.stop('t', second.runtimeSessionId);
  const forgetting = f.router.forget('t');
  closeGate.resolve();
  await stopping; await forgetting;
  assert.equal(stopped(), before, 'no stopped state reaches the instance the pane closed');

  await f.router.close();
  assert.equal(f.router.has('u'), false);
  assert.equal(keptRuntime.closes, 1, 'a stopped record is not closed again by router.close()');
});

for (const kind of ['reconnect', 'model change']) test(`router.close() shares the close a ${kind} already waits for, and does not ask the stuck process again`, async t => {
  const f = sshFixture(t), closeGate = Promise.withResolvers();
  await f.router.start('t', { agent: 'codex', resume: true });
  const [old] = f.created;
  let asked = 0;
  old.close = async () => { asked++; await closeGate.promise; throw new Error('process_stop_timeout'); };
  old.applyRouting = async () => { throw new Error('refused'); };
  if (kind === 'reconnect') old.disconnect();
  else f.router.applyRouting('t', { model: 'B' }).catch(() => {});
  await waitFor(() => asked, 'the old process is asked to stop');
  const closing = f.router.close();
  closeGate.resolve();
  assert.equal(await within(closing), 'settled');
  assert.deepEqual([asked, f.created.length], [1, 1]);
});
