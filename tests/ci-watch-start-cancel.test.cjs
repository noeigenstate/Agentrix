const test = require('node:test');
const assert = require('node:assert/strict');
const { createCiWatch } = require('../electron/features/ci-watch/index.cjs');

const running = { available: true, checksAdded: 0, total: 1, running: 1, passed: 0, failed: 0, skipped: 0, runs: [] };

// A watch whose first CI read the test answers by hand, with timers that never fire on their own.
function held() {
  const timers = new Set(), answers = [];
  const watch = createCiWatch({
    syncCi: () => new Promise(resolve => answers.push(resolve)),
    wakeLead: () => assert.fail('a cancelled watch never wakes the lead'),
    setTimeout: () => { const timer = { unref() {} }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer),
  });
  return { watch, timers, answer: () => answers.shift()(running) };
}

for (const [closed, cancel] of [['pane', watch => watch.cancelTerminal('t1')], ['project', watch => watch.cancelProject('p1')]]) {
  test(`a ${closed} closed while the first CI read runs leaves no watch and no timer`, async () => {
    const { watch, timers, answer } = held();
    const reply = watch.watch({ project: { id: 'p1' }, terminalId: 't1', cwd: '/repo', commitSha: 'a'.repeat(40) });
    cancel(watch);
    answer();
    assert.deepEqual(await reply, { available: false, reason: 'ci_watch_cancelled' });
    assert.deepEqual([watch.list(), timers.size], [[], 0]);
  });
}

test('closing another pane or project while the first read runs keeps the watch', async () => {
  const { watch, timers, answer } = held();
  const reply = watch.watch({ project: { id: 'p1' }, terminalId: 't1', cwd: '/repo', commitSha: 'b'.repeat(40) });
  watch.cancelTerminal('t2');
  watch.cancelProject('p2');
  answer();
  assert.equal((await reply).state, 'watching');
  assert.deepEqual([watch.list().length, timers.size], [1, 1]);
  watch.dispose();
});
