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
  let at = 0, next = 0, active = 0;
  const timers = new Map(), calls = [], wakes = [];
  // The latest poll's reply, and whether the test holds it open. The watch awaited the reply before settle does,
  // so settle resumes only after the watch has handled the answer.
  let last = Promise.resolve(), held = false;
  const settle = () => last.then(() => {}, () => {});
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
      active++;
      assert.equal(active, 1, 'polls never overlap');
      const value = answer(request, calls.length);
      held = typeof value?.then === 'function';
      last = Promise.resolve(value).finally(() => { active--; });
      return last;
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

  await h.start('pane-1', sha('b'));
  await h.start('pane-1', sha('c'));
  const capped = await h.start('pane-1', sha('d'));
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
  assert.deepEqual([terminalId, owner, notice.key], ['pane-1', project, 'ci:' + watchId]);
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

test('cancel, terminal close, project close, and dispose clear timers and never wake the lead', async () => {
  let release;
  const h = harness((request, call) => call === 5 ? new Promise(resolve => { release = resolve; }) : running);
  const first = await h.start('pane-1', sha('a'));
  await h.start('pane-1', sha('b'));
  await h.start('pane-2', sha('c'));
  assert.deepEqual(h.watch.cancel({ terminalId: 'pane-1', watchId: first.watchId }).cancelled, [{ watchId: first.watchId, commit: sha('a') }]);
  assert.equal(h.watch.cancel({ terminalId: 'pane-1', commitSha: 'bbbbbbb' }).count, 1, 'a short commit prefix cancels');
  assert.equal(h.watch.cancel({ terminalId: 'pane-1' }).count, 0, 'another pane keeps its watch');
  assert.equal(h.timers.size, 1);

  await h.start('pane-2', sha('d'));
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
