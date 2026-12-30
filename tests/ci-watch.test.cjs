const test = require('node:test');
const assert = require('node:assert/strict');
const { createCiWatch } = require('../electron/features/ci-watch/index.cjs');
const { ciWatchEndText } = require('../electron/features/agents/lead-runs.cjs');

const sha = letter => letter.repeat(40);
const cwd = process.cwd();
const project = { id: 'project-1' };
const running = { available: true, checksAdded: 0, total: 1, running: 1, passed: 0, failed: 0, skipped: 0, runs: [] };
const done = { available: true, checksAdded: 1, total: 2, running: 0, passed: 1, failed: 1, skipped: 0,
  runs: [{ id: '1', workflow: 'CI', status: 'fail', conclusion: 'failure', url: null, failedJobs: ['unit'] },
    { id: '2', workflow: 'Lint', status: 'pass', conclusion: 'success', url: null, failedJobs: [] }] };
const empty = { ...running, total: 0, running: 0 };

// A fake clock: timers fire only when a test advances to them, so delays and unref are observable.
function harness(answer = () => running) {
  let at = 0, next = 0;
  const timers = new Map(), calls = [], wakes = [], activeBySha = new Map(), pending = new Set();
  // The latest poll's reply, and whether the test holds it open. The watch awaited the reply before settle does,
  // so settle resumes only after the watch has handled the answer.
  let held = false;
  const settle = () => Promise.allSettled([...pending]);
  const watch = createCiWatch({
    now: () => at,
    setTimeout(fn, ms) {
      const timer = { id: ++next, at: at + ms, ms, fn, unref() { timer.unrefed = true; } };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimeout: timer => timers.delete(timer?.id),
    syncCi(request) {
      calls.push(request);
      const key = request.sha ?? '';
      const count = (activeBySha.get(key) ?? 0) + 1;
      activeBySha.set(key, count);
      assert.equal(count, 1, 'polls never overlap for a commit');
      const value = answer(request, calls.length);
      held = typeof value?.then === 'function';
      const task = Promise.resolve(value).finally(() => {
        activeBySha.set(key, activeBySha.get(key) - 1);
        pending.delete(task);
      });
      pending.add(task);
      return task;
    },
    wakeLead: (terminalId, owner, notice) => { wakes.push({ terminalId, owner, notice }); },
  });
  async function advance() {
    const timer = [...timers.values()].sort((a, b) => a.at - b.at)[0];
    assert.ok(timer, 'a timer is scheduled');
    timers.delete(timer.id);
    at = timer.at;
    timer.fn();
    if (!held) await settle();
    return timer;
  }
  return { watch, timers, calls, wakes, advance, settle, start: (terminalId, commitSha, extra) => watch.watch({ project, terminalId, cwd, commitSha, ...extra }) };
}

test('deduplicates by terminal and commit, caps at three per pane, and skips timers for already-finished commits', async () => {
  const finished = sha('e');
  const h = harness(request => request.sha === finished ? done : { ...running, commit: request.sha });
  const first = await h.start('pane-1', sha('a'));
  assert.equal(first.state, 'watching');
  assert.equal(first.alreadyWatching, false);
  assert.match(first.advice, /End your turn/);
  const again = await h.start('pane-1', sha('A'));
  assert.equal(again.watchId, first.watchId);
  assert.equal(again.alreadyWatching, true);
  assert.equal(h.calls.length, 1, 'a known full commit answers without another gh call');
  assert.deepEqual(h.calls[0], { project, cwd, sha: sha('a'), limit: 10, details: true });

  await h.start('pane-1', sha('b'), { cwd: '/repo-2' });
  await h.start('pane-1', sha('c'), { cwd: '/repo-3' });
  const capped = await h.start('pane-1', sha('d'), { cwd: '/repo-4' });
  assert.equal(capped.reason, 'ci_watch_limit_reached');
  assert.equal(capped.active.length, 3);
  assert.equal((await h.start('pane-2', sha('d'))).state, 'watching', 'the cap is per pane');
  assert.equal(h.timers.size, 4);
  assert.ok([...h.timers.values()].every(timer => timer.unrefed), 'timers never keep the app alive');

  const complete = await h.start('pane-2', finished);
  assert.equal(complete.alreadyFinished, true);
  assert.equal(complete.state, 'completed');
  assert.equal(complete.failed, 1);
  assert.equal(h.timers.size, 4, 'a finished commit schedules nothing');
  assert.equal(h.watch.list('pane-2').length, 1);
  assert.deepEqual(h.wakes, []);
});

test('polls serially with stepped backoff and wakes the lead strictly once on completion, no_runs_found, error, and timeout', async () => {
  let release;
  const completion = harness((request, call) => call === 2 ? new Promise(resolve => { release = resolve; }) : call < 40 ? running : done);
  const { watchId } = await completion.start('pane-1', sha('a'));
  assert.equal((await completion.advance()).ms, 15_000);
  assert.equal(completion.timers.size, 0, 'no new poll while one is in flight');
  release(running);
  await completion.settle();
  const delays = [];
  while (completion.timers.size) delays.push((await completion.advance()).ms);
  assert.deepEqual([...new Set(delays)], [15_000, 30_000, 60_000]);
  assert.equal(completion.wakes.length, 1);
  const [{ terminalId, owner, notice }] = completion.wakes;
  assert.deepEqual([terminalId, owner, notice.key, notice.lasts], ['pane-1', project, 'ci:' + watchId, true]);
  assert.match(notice.text, /^\[Agentrix\] CI watch aaaaaaa completed: passed 1, failed 1, skipped 0; failed: CI \(unit\)/);
  assert.ok(!notice.text.includes('\n') && notice.text.length < 1000);
  assert.deepEqual(completion.watch.list(), []);

  const silent = harness(() => empty);
  await silent.start('pane-1', sha('b'));
  while (silent.timers.size) await silent.advance();
  assert.deepEqual(silent.wakes.map(wake => wake.notice.text.split(':')[0]), ['[Agentrix] CI watch bbbbbbb no_runs_found']);

  const broken = harness((request, call) => call === 1 ? running : { available: false, checksAdded: 0, reason: 'github_ci_unavailable' });
  await broken.start('pane-1', sha('c'));
  while (broken.timers.size) await broken.advance();
  assert.equal(broken.calls.length, 4, 'three consecutive failures end the watch');
  assert.equal(broken.wakes.length, 1);
  assert.match(broken.wakes[0].notice.text, /error: .*reason: github_ci_unavailable/);

  const slow = harness();
  await slow.start('pane-1', sha('d'), { timeoutSeconds: 60 });
  while (slow.timers.size) await slow.advance();
  assert.equal(slow.wakes.length, 1);
  assert.match(slow.wakes[0].notice.text, / timeout: .*running 1/);

  const long = ciWatchEndText({ commit: sha('f'), state: 'completed', failed: 200, runs: Array.from({ length: 200 },
    (_, i) => ({ workflow: `Workflow ${i}\nname`, status: 'fail', failedJobs: ['job'] })) });
  assert.ok(long.length < 1000 && !long.includes('\n') && long.endsWith('report to the owner.'));
});

test('an incomplete CI list keeps watching at startup and on polls until completion is confirmed', async () => {
  const h = harness((_, call) => call < 3 ? { ...done, incomplete: true } : done);
  const first = await h.start('pane', sha('a'));
  assert.deepEqual([first.state, first.incomplete], ['watching', true]);
  await h.advance();
  assert.deepEqual([h.wakes.length, h.watch.list()[0]?.incomplete], [0, true]);
  await h.advance();
  assert.deepEqual([h.wakes.length, h.timers.size], [1, 0]);
});

test('a failed GitHub read at the no-runs deadline waits for evidence or three failures', async () => {
  for (const recover of [true, false]) {
    const h = harness((_request, call) => call <= 8 ? empty : recover && call > 9 ? done : { available: false, reason: 'github_ci_unavailable' });
    await h.start('pane', sha('b'));
    while (h.timers.size) await h.advance();
    assert.equal(h.wakes.length, 1);
    assert.match(h.wakes[0].notice.text, recover ? / completed:/ : / error: .*reason: github_ci_unavailable/);
  }
});

test('cancel, terminal close, project close, and dispose clear timers and never wake the lead', async () => {
  let release;
  const h = harness((request, call) => call === 5 ? new Promise(resolve => { release = resolve; }) : running);
  const first = await h.start('pane-1', sha('a'));
  await h.start('pane-1', sha('b'), { cwd: '/repo-b' });
  await h.start('pane-2', sha('c'));
  assert.deepEqual(h.watch.cancel({ terminalId: 'pane-1', watchId: first.watchId }).cancelled, [{ watchId: first.watchId, commit: sha('a') }]);
  assert.equal(h.watch.cancel({ terminalId: 'pane-1', commitSha: 'bbbbbbb' }).count, 1, 'a short commit prefix cancels');
  assert.equal(h.watch.cancel({ terminalId: 'pane-1' }).count, 0, 'another pane keeps its watch');
  assert.equal(h.timers.size, 1);

  await h.start('pane-2', sha('d'), { cwd: '/repo-d' });
  await h.advance();
  assert.ok(release, 'one poll is in flight');
  assert.equal(h.watch.cancelTerminal('pane-2'), 2);
  release(done);
  await h.settle();
  assert.equal(h.timers.size, 0);

  await h.start('pane-3', sha('e'));
  assert.equal(h.watch.cancelProject('other-project'), 0);
  assert.equal(h.watch.cancelProject(project.id), 1);
  await h.start('pane-3', sha('f'));
  h.watch.dispose();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(await h.start('pane-3', sha('a')), { available: false, reason: 'ci_watch_disposed' });
  assert.deepEqual(h.wakes, []);
});

test('superseded commits clear silently without waking the lead and newer commits replace older watches in the same directory', async () => {
  const stale = harness((request, call) => {
    if (request.sha === sha('a')) return { ...done, commit: sha('a'), head: sha('b'), superseded: true };
    if (request.sha === sha('c') && call === 2) return { ...running, commit: sha('c'), superseded: false };
    if (request.sha === sha('c')) return { ...done, commit: sha('c'), head: sha('d'), superseded: true };
    return { ...running, commit: request.sha };
  });
  const initialStale = await stale.start('pane-1', sha('a'));
  assert.deepEqual(initialStale, { available: true, commit: sha('a'), state: 'superseded', alreadyFinished: true, head: sha('b') });
  assert.equal(stale.timers.size, 0);
  assert.deepEqual(stale.watch.list(), []);
  assert.deepEqual(stale.wakes, []);

  await stale.start('pane-1', sha('c'));
  assert.equal(stale.watch.list('pane-1').length, 1);
  await stale.advance();
  assert.equal(stale.timers.size, 0, 'superseded tick clears its timer and stops polling');
  assert.deepEqual(stale.watch.list('pane-1'), []);
  assert.deepEqual(stale.wakes, [], 'superseded finished/failed commit never wakes the lead');

  // When superseded is omitted (field absent) or false, normal completion still wakes the lead once.
  const current = harness((request, call) => call === 1 ? { ...running, commit: sha('e') } : { ...done, commit: sha('e'), superseded: false });
  await current.start('pane-1', sha('e'));
  await current.advance();
  assert.equal(current.wakes.length, 1);
  assert.match(current.wakes[0].notice.text, /^\[Agentrix\] CI watch eeeeeee completed:/);

  // Starting a new commit in the same terminal and directory cancels the older watch even with an in-flight poll or at the per-pane cap.
  let releaseOld;
  const replace = harness((request, call) => {
    if (request.sha === sha('1') && call === 5) return new Promise(resolve => { releaseOld = resolve; });
    return { ...running, commit: request.sha };
  });
  await replace.start('pane-1', sha('1'), { cwd: '/repo-1' });
  await replace.start('pane-1', sha('2'), { cwd: '/repo-2' });
  await replace.start('pane-1', sha('3'), { cwd: '/repo-3' });
  await replace.start('pane-2', sha('4'), { cwd: '/repo-1' });
  await replace.advance();
  assert.ok(releaseOld, 'old commit poll is in flight');

  const newer = await replace.start('pane-1', sha('5'), { cwd: '/repo-1/' });
  assert.equal(newer.state, 'watching');
  assert.deepEqual(replace.watch.list('pane-1').map(item => item.commit).sort(), [sha('2'), sha('3'), sha('5')]);
  assert.deepEqual(replace.watch.list('pane-2').map(item => item.commit), [sha('4')], 'other panes in the same directory stay active');

  releaseOld({ ...done, commit: sha('1') });
  await replace.settle();
  assert.deepEqual(replace.wakes, [], 'cancelled older watch never wakes the lead when its in-flight poll returns');

  // Re-checking an active commit without a full SHA also clears it silently when superseded.
  let turn = 0;
  const recheck = harness(() => (++turn === 1 ? { ...running, commit: sha('9') } : { ...done, commit: sha('9'), superseded: true }));
  await recheck.start('pane-1', sha('9'));
  const superseded = await recheck.start('pane-1', undefined);
  assert.deepEqual(superseded, { available: true, commit: sha('9'), state: 'superseded', alreadyFinished: true });
  assert.equal(recheck.timers.size, 0);
  assert.deepEqual(recheck.watch.list(), []);
  assert.deepEqual(recheck.wakes, []);
});
