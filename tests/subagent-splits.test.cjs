const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// The card store, transpiled on its own with react stubbed (it only uses useSyncExternalStore).
const splits = rendererLoader({ react: { useSyncExternalStore: (_, snapshot) => snapshot() } })('src/features/agents/subagent-splits.ts');

test('再等等 redraws the cards at once', () => {
  let redraws = 0;
  const stop = splits.subscribeUi(() => { redraws++; });
  const before = splits.useUiVersion();
  splits.waitMore('t1', 'dispatch:a', 1000);
  stop();
  assert.equal(redraws, 1);
  assert.notEqual(splits.useUiVersion(), before);
});

test('pruning drops a gone terminal\'s card state without parsing keys', () => {
  splits.waitMore('gone', 'dispatch:a', 1000);
  splits.waitMore('kept', 'dispatch:b', 1000);
  splits.setStopState('gone', 'dispatch:c', { pending: true });
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (...args) => { parsed++; return parse(...args); };
  try { splits.pruneSplits(new Set(['kept', 't1'])); } finally { JSON.parse = parse; }
  assert.equal(parsed, 0);
  assert.equal(splits.stopState('gone', 'dispatch:c'), undefined);
  const starting = { id: 'dispatch:a', state: 'starting', notice: 'unconfirmed' };
  assert.equal(splits.noticeShown('gone', starting, 2000), true, 'the gone terminal\'s wait is forgotten');
  assert.equal(splits.noticeShown('kept', { ...starting, id: 'dispatch:b' }, 2000), false, 'a live terminal keeps its wait');
});

test('only a run at work counts as running: not one that is stuck, waits for the owner or is held for room', () => {
  const item = more => ({ id: 'x', state: 'running', startedAt: 1, endedAt: null, ...more });
  const items = [item(), item({ state: 'starting' }), item({ stuck: { since: 1, reason: 'silent', runId: 'r' } }), item({ awaiting: 'owner' }), item({ waitingFor: { kind: 'resources' } }), item({ state: 'done' })];
  assert.equal(splits.countRunning([{ id: 't', number: 1, calls: [{ items }] }]), 2);
});
