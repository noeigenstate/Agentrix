const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

const tick = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)); };
const empty = { version: 1, text: '', images: [], undelivered: [] };
function fixture(t, agent = 'claude') {
  let config = { claudePath: 'api-then-terminal', codexView: 'native', monthlyBudgetUsd: 10 }, terminals = [], saved = true, fail = false, terminalFailure = false, attempts = 0;
  const created = [], events = [], paths = [];
  const provider = { usage: { summary: () => ({}) }, credentials: { clear() { saved = false; return { saved }; } },
    facts: () => saved ? [] : [{ name: 'key', reason: { code: 'claude.no_key' } }], create(spec, emit) {
      const stream = createEventStream(spec, emit); stream.provider('same-conversation');
      let state = 'idle';
      const value = { spec, stream, closed: false, prepared: false,
        start() { stream.publish('session.state', { state: 'starting', reason: null }); stream.publish('session.state', { state, reason: null }); },
        resume() { return this.start(); },
        prepareResume() { if (fail) throw new Error('Synthetic missing transcript'); value.prepared = true; },
        activity: () => ({ known: true, count: 0 }), snapshot: () => ({ ...stream.snapshot(), state }),
        send() { assert.fail('switching never submits an inference turn'); }, answer() {},
        working() { state = 'running'; stream.publish('session.state', { state, reason: null }); },
        disconnect() { state = 'disconnected'; stream.publish('session.state', { state, reason: 'synthetic_disconnect' }); },
        interrupt() { state = 'idle'; stream.publish('turn.completed', { status: 'interrupted', error: null }); stream.publish('session.state', { state, reason: null }); },
        close() { value.closed = true; state = 'stopped'; stream.publish('session.state', { state, reason: null }); } };
      created.push(value); return value;
    } };
  const router = createRouter({ claude: provider, codex: provider, settings: { get: () => config }, resolveSpec: id => ({ agent, owner: 'gui', projectId: 'p', terminalId: id }),
    terminalSessions: () => terminals, observeTerminal: () => ({ state: 'idle', background: { known: true, count: 0 } }),
    async prepareTerminal(spec) {
      attempts++;
      if (terminalFailure) throw new Error('Synthetic terminal exited before readiness');
      const session = { identity: {}, spec, path: 'terminal' };
      return { session, commit() { terminals = [session]; paths.push('terminal'); }, cancel() {} };
    }, activateNative() { terminals = []; paths.push(agent === 'claude' ? 'api' : 'native'); }, emit: event => events.push(event), terminal() {} });
  t.after(() => router.close());
  const handoff = () => {
    const snapshot = router.snapshot('t');
    return router.answer('t', snapshot.runtimeSessionId, 'handoff', { handoff: { changeId: snapshot.switchState.changeId, draft: empty } });
  };
  return { router, created, events, paths, handoff, config: patch => { config = { ...config, ...patch }; router.reconcile(true); }, fail: (value = true) => { fail = value; },
    failTerminal: () => { terminalFailure = true; }, attempts: () => attempts };
}

const until = async check => { for (let i = 0; i < 200; i++) { if (check()) return; await tick(); } throw new Error('switch did not settle'); };
test('once new input may have executed, a disconnect cannot trigger an automatic replay or transport rollback', async t => {
  const f = fixture(t); await f.router.start('t', { agent: 'claude' });
  f.config({ claudePath: 'terminal-only' }); await tick(); f.handoff(); await until(() => f.router.switchState('t').phase === 'stable');
  f.config({ claudePath: 'api-only' }); await tick(); f.handoff(); await until(() => f.router.switchState('t').phase === 'stable');
  f.router.input('t', f.router.snapshot('t').runtimeSessionId); f.created.at(-1).disconnect(); await tick();
  assert.equal(f.router.snapshot('t').state, 'disconnected'); assert.equal(f.router.switchState('t').phase, 'stable');
});
