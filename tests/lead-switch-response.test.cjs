const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');

async function pane(t, busy = true) {
  const seats = { conductor: true, roles: [], effective: {}, leadAgent: 'agy', leads: { agy: { model: 'gemini-3-flash' } } };
  const { leadSwitchTarget } = createHostInputs({ routing: { seatsInfo: () => seats } });
  const events = [], models = [], starts = [], closed = [], retired = Promise.withResolvers(), replacement = Promise.withResolvers();
  const restored = [];
  const provider = { create(spec) {
    const index = starts.length;
    return {
      start() { starts.push(seats.conductor); if (index === 2) replacement.resolve(); },
      resume() { events.push(spec.providerSessionId); restored.push([spec.model, spec.effort, spec.fast]); this.start(); },
      snapshot: () => ({ state: !index && busy ? 'running' : 'idle' }),
      interrupt() { busy = false; },
      applyRouting({ model }) { models.push(model); },
      close() { closed.push(index); if (index === 1) return retired.promise; },
    };
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) },
    resolveSpec: () => ({ projectId: 'p', terminalId: 't', owner: 'gui', kind: 'local', providerSessionId: 'original' }), chooseSwitchTarget: leadSwitchTarget,
    prepareHandoff: () => ({ handoffFile: require.resolve('../resources/routing/model-routing.md') }), switchOptions: { maxRetries: 1 },
    checkSwitchTarget: () => events.push('check'), settleLeadSwitch: () => events.push('flush'),
    emit(event) { if (event.type === 'switch.updated') events.push(event.payload.phase); } });
  t.after(() => { retired.resolve(); return router.close(); });
  await router.start('t', { agent: 'codex' });
  return { router, seats, events, models, starts, closed, retired, replacement, restored, move: () => router.reconcileLead('p', new Set(['t'])) };
}

test('a busy lead announces a switch before preflight and a new team replaces the staged CLI without waiting for its exit', async t => {
  const f = await pane(t);
  f.seats.effective.qa = { model: 'opus' };
  await f.move();
  assert.equal(f.events[0], 'waiting-turn');
  f.seats.conductor = false;
  const change = f.move();
  await f.replacement.promise;
  f.retired.resolve();
  await change;
  f.seats.leadAgent = 'codex';
  await f.move();
  assert.deepEqual([f.starts, f.closed, f.router.switchState('t').phase], [[true, true, false], [1, 2], 'stable']);
});

test('closing during a switch reaps both processes without flushing held notices to the old lead', async t => {
  const f = await pane(t);
  await f.move();
  f.retired.resolve();
  await f.router.forget('t');
  assert.deepEqual(f.closed.sort(), [0, 1]);
  assert.ok(!f.events.includes('flush'));
});

for (const warmed of [false, true]) test(`a disconnect ${warmed ? 'after' : 'before'} warmup resumes the previous thread with the latest seat`, async t => {
  const f = await pane(t, false);
  f.retired.resolve();
  const transfer = async () => {
    const { runtimeSessionId, switchState: { changeId } } = f.router.snapshot('t');
    f.router.answer('t', runtimeSessionId, 'draft', { handoff: { changeId, draft: { version: 0, undelivered: [] } } });
    await f.router.settled();
  };
  await f.move();
  await transfer();
  f.seats.leadAgent = 'codex';
  f.seats.leads.codex = { model: 'gpt-5.4', effort: 'high', fast: true };
  if (warmed) await f.move();
  assert.equal(f.router.failed('t', f.router.snapshot('t').runtimeSessionId), true);
  await transfer();
  assert.deepEqual([f.router.switchState('t').outcome, f.events.includes('original'), f.closed.includes(2)], ['restored', true, warmed]);
  assert.deepEqual(f.restored, [['gpt-5.4', 'high', true]]);
});

test('only the last outstanding model update reaches the provider', async t => {
  const f = await pane(t);
  await Promise.all(['first', 'second', 'first'].map(model => f.router.applyRouting('t', { model })));
  assert.deepEqual(f.models, ['first']);
});
