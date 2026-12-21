const test = require('node:test');
const assert = require('node:assert/strict');
const { createCiWatch } = require('../electron/features/ci-watch/index.cjs');

const running = { available: true, checksAdded: 0, total: 1, running: 1, passed: 0, failed: 0, skipped: 0, runs: [] };
const done = { ...running, running: 0, passed: 1 };

// A watch whose first CI read the test answers by hand, with timers that never fire on their own.
function held(wakeLead = () => assert.fail('a cancelled watch never wakes the lead')) {
  const timers = new Set(), answers = [];
  const watch = createCiWatch({
    syncCi: () => new Promise(resolve => answers.push(resolve)),
    wakeLead,
    setTimeout: timer => { timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer),
  });
  return { watch, timers, answer: (index = 0, result = running) => answers.splice(index, 1)[0](result) };
}

const request = { terminalId: 't1', cwd: '/repo', commitSha: 'a'.repeat(40) };

test('cancel all or a matching commit prefix cancels pending reads only in the target pane', async () => {
  for (const commitSha of [undefined, 'AAAAAAA']) {
    const { watch, timers, answer } = held();
    const first = watch.watch(request);
    const other = watch.watch({ ...request, terminalId: 't2' });
    watch.cancel({ terminalId: 't1', commitSha });
    answer();
    answer();
    assert.deepEqual(await first, { available: false, reason: 'ci_watch_cancelled' });
    assert.deepEqual([(await other).state, timers.size], ['watching', 1]);
    watch.dispose();
  }
});

test('a pending HEAD read respects commit cancellation once its commit is known', async () => {
  const { watch, timers, answer } = held();
  const reply = watch.watch({ ...request, commitSha: undefined });
  watch.cancel({ terminalId: 't1', commitSha: 'aaaaaaa' });
  answer(0, { ...running, commit: request.commitSha });
  assert.deepEqual([(await reply).reason, timers.size], ['ci_watch_cancelled', 0]);
});

test('a late first read cannot replace a newer watch in the same pane and directory', async () => {
  const { watch, timers, answer } = held();
  const old = watch.watch(request);
  const other = watch.watch({ ...request, cwd: '/other', commitSha: 'c'.repeat(40) });
  const newer = watch.watch({ ...request, cwd: '/repo/', commitSha: 'b'.repeat(40) });
  answer(2);
  const current = await newer;
  answer();
  answer();
  assert.equal((await old).reason, 'ci_watch_cancelled');
  assert.deepEqual([watch.list().map(item => item.watchId), timers.size], [[current.watchId, (await other).watchId], 2]);
  watch.dispose();
});

test('a late superseded read cannot remove a newer watch or a watch in another repository for the same commit', async () => {
  const { watch, timers, answer } = held();
  const old = watch.watch(request);
  const other = watch.watch({ ...request, cwd: '/other' });
  const newer = watch.watch({ ...request, cwd: '/repo/' });
  answer(2);
  const current = await newer;
  answer(0, { ...done, superseded: true });
  answer(0, { ...done, superseded: true });
  await Promise.all([old, other]);
  assert.deepEqual([watch.list().map(item => item.watchId), timers.size], [[current.watchId], 1]);

  const independent = watch.watch({ ...request, cwd: '/other' });
  answer();
  assert.deepEqual([(await independent).alreadyWatching, watch.list().length, timers.size], [false, 2, 2]);
  watch.dispose();
});

test('pending reads cannot restart a watch after cancellation by ID or a completion poll', async () => {
  for (const first of [1, 0]) {
    for (const cancel of [true, false]) {
      const wakes = [];
      const { watch, timers, answer } = held((_, __, notice) => wakes.push(notice.key));
      const reads = [watch.watch(request), watch.watch(request)];
      answer(first);
      const { watchId } = await reads[first];
      if (cancel) watch.cancel({ watchId });
      else {
        const [poll] = timers;
        timers.delete(poll);
        poll();
        await answer(1, done);
      }
      answer();
      const late = await reads[1 - first];
      assert.deepEqual([late.reason, watch.list(), timers.size, wakes], ['ci_watch_cancelled', [], 0, cancel ? [] : ['ci:' + watchId]]);
    }
  }
});

test('an already finished commit cancels older pending reads in the same pane and repository', async () => {
  const { watch, timers, answer } = held();
  const old = watch.watch(request);
  const newer = watch.watch({ ...request, commitSha: 'b'.repeat(40) });
  answer(1, done);
  assert.equal((await newer).state, 'completed');
  answer();
  assert.deepEqual([(await old).reason, watch.list(), timers.size], ['ci_watch_cancelled', [], 0]);
});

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
