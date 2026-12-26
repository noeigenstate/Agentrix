const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createProcessBudget } = require('../electron/features/resources/process-budget.cjs');
const { createPublicState, createStateBroadcaster } = require('../electron/app/public-state.cjs');

const GB = 1024 ** 3;
const hostOf = processBudget => ({ processBudget, store: { projects: [], settings: {} }, app: { getVersion: () => 'test' }, sessions: new Map(),
  t: text => text, localShell: () => ({ kind: 'bash', zsh: false }) });

test('the public state carries the load and is sent when it changes', async t => {
  const sent = [], waited = Promise.withResolvers(), control = new AbortController();
  let next = Promise.withResolvers();
  const processBudget = createProcessBudget({ readMemory: () => ({ total: 10 * GB, free: 0.6 * GB }), readCpu: () => ({ free: 0.9, cores: 8 }),
    onLoad: () => broadcaster.broadcast() });
  t.after(() => processBudget.close());
  const { publicState } = createPublicState(hostOf(processBudget));
  const broadcaster = createStateBroadcaster({ publicState, coalesceMs: 0, send: (_channel, state) => { sent.push(state.systemLoad); next.resolve(); } });
  t.after(() => broadcaster.dispose());
  assert.equal(publicState().systemLoad, null);
  const role = processBudget.acquire('claude', { signal: control.signal, onWait: waited.resolve });
  await Promise.all([waited.promise, next.promise]);
  const load = { reason: 'memory', freePercent: 6, waiting: { roles: 1, conversations: 0, lab: 0 } };
  assert.deepEqual(sent, [load]); assert.deepEqual(publicState().systemLoad, load);
  next = Promise.withResolvers(); control.abort();
  await assert.rejects(role, { code: 'interrupted' }); await next.promise; assert.deepEqual(sent, [load, null]);
});

test('a host without a budget has no load', () => {
  assert.equal(createPublicState(hostOf(undefined)).publicState().systemLoad, null);
});
