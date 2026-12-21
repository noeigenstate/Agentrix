const { test } = require('node:test'), assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle, restoreTerminals } = require('../electron/app/terminal-lifecycle.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');
const { createSshView } = require('../electron/features/ssh/view.cjs');

test('R5 restoreTerminal continues crashes once, but never an owner stop, including late provider events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const kind of ['local', 'ssh']) for (const cause of ['crash', 'owner']) for (const status of ['inProgress', 'interrupted', 'completed']) {
    const saved = { terminal: true, agent: 'codex', threadId: 'thread', codex: true }, calls = [];
    const record = { id: 't', restore: saved }, project = { id: 'p', kind, terminals: [record] };
    let stream, runtimeId, opened, shells = 0;
    const host = { nativeStructured: true, nativeMessages: new Map(), completionWork: { begin() {} }, terminalId: 't', terminal: { notice() {} } };
    const context = { sessions: new Map(), nativeSpecs: new Map(), quitting: false, t: text => text, report: assert.fail,
      ...require('../electron/features/cli-adapters/registry.cjs'),
      InputGate, findProject: () => project, randomUUID: () => 'key', createTerminalEnvironment() {}, withoutAppImage() {}, captureBranch() {}, prepareAskpass() {},
      RemoteConnection: class {
        constructor() { shells++; }
        onData() {} onExit() {} holdLink() { return opened.resolve; }
        async request() { return { reachable: true }; }
      },
      createNativeUsage: () => ({ apply() {} }), scheduleState() {}, applyActivity() {}, restorePlans: new Map(), startupErrors: new Map(), broadcast() {},
      store: { settings: { restoreSessions: true }, projects: [project], findTerminal: () => ({ project, record }),
        expectCompletion() {}, setRestore(_id, patch) { Object.assign(saved, patch); } } };
    context.structuredEvent = createShellEvents(context).structuredEvent;
    const { saveInterrupted } = createNativeHost(context).nativeRouterOptions();
    const make = () => createRouter({ settings: { get: () => ({}) }, claude: { facts: () => [{ name: 'key', reason: { code: 'claude.no_key' } }] },
      resolveSpec: () => ({ kind, projectId: 'p', terminalId: 't', providerSessionId: saved.threadId }), emit() {},
      changed(id, event) { if (event) context.structuredEvent(id, event); },
      saveInterrupted,
      codex: { create(spec, receive) {
        context.sessions.set('t', host);
        host.nativeRuntimeSessionId = spec.runtimeSessionId; context.nativeSpecs.set('t', spec);
        runtimeId = spec.runtimeSessionId; stream = createEventStream(spec, receive); stream.provider('thread'); stream.turn('turn');
        return { async start() {}, async resume() {}, snapshot: () => ({ state: 'idle' }), async close() {},
          async canContinueInterrupted() { calls.push('verify:' + status); return status !== 'completed'; },
          async send() { assert.equal(saved.interrupted, false, 'clear persisted before delivery'); calls.push('continue'); return { status: 'delivered' }; },
          async interrupt() {
            assert.equal(saved.interrupted, false, 'owner intent persists before the provider RPC');
            stream.publish('turn.started', { origin: 'user', clientMessageId: null });
            stream.publish('turn.completed', { status: 'interrupted', terminalReason: null });
          } };
      } } });
    let router = make(); await router.start('t', { agent: 'codex', resume: true });
    if (kind === 'ssh') {
      await router.continueInterrupted('t', runtimeId, assert.fail);
      assert.deepEqual(calls, [], 'a manual SSH resume has no permission to check or continue');
    }
    stream.publish('turn.started', { origin: 'user', clientMessageId: null });
    assert.equal(saved.interrupted, true, 'the live Codex event creates the marker');
    if (cause === 'owner') { await router.interrupt('t', runtimeId); assert.equal(saved.interrupted, false); }
    Object.assign(context, createTerminalLifecycle(context), createSshView(context));
    const restore = async () => {
      await router.close();
      context.sessions.clear();
      context.nativeSessions = router = make();
      // A local start settles directly. An SSH one finishes when the view releases its login after the network check.
      opened = Promise.withResolvers();
      let restored;
      restoreTerminals({ ...context, isQuitting: () => false, startTerminal: id => { restored = context.restoreTerminal(id); } });
      t.mock.timers.tick(0);
      await (kind === 'ssh' ? opened.promise : restored);
      assert.equal(context.sshViewOpening('t'), false);
    };
    await restore();
    assert.equal(shells, kind === 'ssh' ? 1 : 0);
    assert.deepEqual(calls, cause === 'owner' ? [] : status === 'completed' ? ['verify:completed'] : ['verify:' + status, 'continue']);
    calls.length = 0; await restore();
    assert.ok(!calls.includes('continue'), 'a second open cannot repeat the continuation'); await router.close();
  }
});
