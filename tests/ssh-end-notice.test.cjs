const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
const { CodexAccountUsage, accountResult } = require('../electron/features/agents/codex-account-usage.cjs');

const UUID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HOUR_MS = 60 * 60 * 1000;
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const readyAccount = left => accountResult({
  rateLimitResetCredits: { availableCount: left },
  rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1792149600 }, secondary: null },
}, 1234);

function makeDispatchEvents(id, at, { cwd = '/srv/project', agent = 'codex', model = 'gpt-6.1-sol', reason = 'exit', exitCode = 0 } = {}) {
  const base = { id, agent, role: '执行', title: `Task ${id.slice(-4)}`, seat: 'backend', cwd };
  return {
    declared: { type: 'dispatch-declared', ...base, worktree: cwd, helperPid: 1001, source: 'dispatch',
      requested: { model, effort: 'high', fast: false }, at },
    start: { type: 'dispatch-start', ...base, helperPid: 1001, brief: `${cwd}/brief.md`, out: `${cwd}/answer.md`, log: `${cwd}/answer.md.log`,
      requestedModel: model, model, effort: 'high', fast: false, sessionId: `sess-${id.slice(-4)}`, startedAt: at + 1 },
    end: { type: 'dispatch-end', id, model, effort: 'high', fast: false, exitCode, reason,
      outputTokens: 10, activeMs: 100, inputTokens: 20, cachedTokens: 0, totalOutputTokens: 10, reportedCostUsd: null,
      verdict: 'ok', endedAt: at + 2 },
  };
}

function makeSshIntake(t) {
  const observed = [], ended = [], completions = [];
  const project = { id: 'proj-ssh', kind: 'ssh', path: '/srv/project' };
  const session = { terminalId: 'term-ssh', projectId: project.id, sessionKey: 'secret-key', status: 'running', nativeStructured: true };
  const sessions = new Map([[session.terminalId, session]]);
  const deps = {
    AgentCalls, sessions, scheduleState() {}, broadcast() {}, send() {}, os,
    claudeConfigDir: () => os.tmpdir(), sameDirectory: (a, b) => a === b,
    rememberClaudeSource() {}, report: err => { throw err; },
    replayCompletion: () => completions.push(Date.now()),
    store: { findTerminal: id => id === session.terminalId ? { project } : null },
    roomHost: {
      isOwnerRun: () => false,
      observe: async (_project, _s, call, event) => { observed.push({ type: event.type, id: event.id, hasCall: !!call }); return { available: true }; },
    },
    roleEnded: (_lead, _project, event, release) => { ended.push(event.id); release?.(true); },
  };
  const intake = createDispatchIntake(deps);
  deps.callsOf = intake.callsOf;
  t.after(() => intake.disposeDispatchInbox());
  const calls = intake.callsOf(session, project);
  const inbox = intake.bindDispatchInbox(session, project);
  const sign = (event, seq) => dispatchFrame(event, { projectId: session.terminalId, sessionKey: session.sessionKey, seq });
  return { intake, calls, inbox, sign, observed, ended, completions };
}

test('AgentCalls evicts retired runs past 1024 after one hour so SSH end notices arrive once without reviving evicted runs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { calls, inbox, sign, observed, ended, completions } = makeSshIntake(t);
  const firstEndedAt = Date.now();
  for (let i = 1; i <= 1024; i++) {
    const ev = makeDispatchEvents(UUID(i), Date.now());
    assert.equal(calls.dispatch(ev.declared), true, `declare ${i}`);
    assert.equal(calls.dispatch(ev.start), true, `start ${i}`);
    assert.equal(calls.dispatch(ev.end), true, `end ${i}`);
    t.mock.timers.tick(3001);
  }
  assert.equal(calls.calls.size, 1024);
  const completionsBefore = completions.length;

  // None of the 1024 retired runs has ended over an hour ago yet (oldest ~51 min), so #1025 is refused.
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1025), Date.now()).declared), false, 'refuses before 1 hour');
  t.mock.timers.tick(firstEndedAt + HOUR_MS - Date.now());
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1025), Date.now()).declared), false, 'refuses at exact 1 hour');
  assert.ok(calls.byId(`dispatch:${UUID(1)}`), 'run #1 stays at exact 1 hour');

  // Once run #1 has ended over 1 hour ago, run #1025 arrives through the real SSH signed dispatch intake.
  t.mock.timers.tick(1);
  const extraId = UUID(1025), ev = makeDispatchEvents(extraId, Date.now()), acks = [];
  for (const [index, raw] of [ev.declared, ev.start, ev.end].entries()) {
    const res = await inbox.accept(sign(raw, index + 1), ack => { acks.push(ack); });
    assert.equal(res.accepted, true, `frame ${raw.type} accepted`);
  }
  assert.deepEqual(ended, [extraId], 'run #1025 end notice reaches roleEnded once');
  assert.equal(completions.length, completionsBefore + 1, 'eviction does not re-trigger completion notifications');
  assert.deepEqual(observed.map(row => [row.type, row.id, row.hasCall]), [
    ['dispatch-declared', extraId, true], ['dispatch-start', extraId, true], ['dispatch-end', extraId, true],
  ]);
  assert.ok(calls.snapshot().flatMap(group => group.items).find(item => item.id === `dispatch:${extraId}`));
  assert.equal(acks.at(-1).seq, 3);
  assert.ok(calls.calls.size <= 1024);

  // Delayed duplicate declared/start for evicted run #1 must be rejected (no resurrection, no extra wake/completion).
  assert.equal(calls.byId(`dispatch:${UUID(1)}`), null, 'run #1 was evicted');
  const dup = makeDispatchEvents(UUID(1), Date.now());
  assert.equal(calls.dispatch(dup.declared), false, 'evicted run rejects delayed dispatch-declared');
  assert.equal(calls.dispatch(dup.start), false, 'evicted run rejects delayed dispatch-start');
  assert.equal(calls.byId(`dispatch:${UUID(1)}`), null);
  assert.equal(ended.length, 1);
  assert.equal(completions.length, completionsBefore + 1);
});

test('AgentCalls never evicts active, unreviewed-failure, pending-review, unhidden, or under-one-hour runs at 1024', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const cwd = os.tmpdir();
  const calls = new AgentCalls({ local: true, dispatchAlive: () => false, now: () => Date.now() });
  t.after(() => calls.dispose());
  for (let i = 1; i <= 1024; i++) {
    assert.equal(calls.dispatch(makeDispatchEvents(UUID(i), Date.now(), { cwd }).declared), true);
  }
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1025), Date.now(), { cwd }).declared), false);

  // #1 ends cleanly; #2 and #3 fail (unreviewed + pendingReview).
  const firstEndedAt = Date.now();
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1), Date.now(), { cwd }).end), true);
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(2), Date.now(), { cwd, reason: 'error', exitCode: 1 }).end), true);
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(3), Date.now(), { cwd, reason: 'error', exitCode: 1 }).end), true);
  await calls.work;
  t.mock.timers.tick(31 * 60 * 1000);
  // Past 30-minute recent/feed TTL, still under 1 hour: nothing is evicted.
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1025), Date.now(), { cwd }).declared), false);
  assert.ok(calls.byId(`dispatch:${UUID(1)}`), 'clean run under 1 hour is not evicted');

  // #4 ends cleanly 31 minutes later so it is still under 1 hour when #1 crosses 1 hour.
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(4), Date.now(), { cwd }).end), true);
  await calls.work;
  t.mock.timers.tick(firstEndedAt + HOUR_MS - Date.now());
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1025), Date.now(), { cwd }).declared), false, 'exact 1 hour still refused');

  // Clear pendingReview on #2 (stays unreviewed failure); keep #3 pendingReview. Advance past 1 hour for #1-#3.
  calls.byId(`dispatch:${UUID(2)}`).pendingReview = false;
  t.mock.timers.tick(1);
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1025), Date.now(), { cwd }).declared), true);
  assert.equal(calls.byId(`dispatch:${UUID(1)}`), null, 'oldest hidden clean run over 1 hour evicted');
  assert.ok(calls.byId(`dispatch:${UUID(2)}`), 'unreviewed failure over 1 hour is never evicted');
  assert.ok(calls.byId(`dispatch:${UUID(3)}`), 'pending-review failure over 1 hour is never evicted');
  assert.ok(calls.byId(`dispatch:${UUID(4)}`), 'clean run under 1 hour stays');
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1026), Date.now(), { cwd }).declared), false);

  // Reviewing without a prompt marks #2 reviewed while #3 stays pendingReview; #2 becomes evictable, #3 stays protected.
  assert.equal(calls.review(Date.now(), false), true);
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1026), Date.now(), { cwd }).declared), true);
  assert.equal(calls.byId(`dispatch:${UUID(2)}`), null, 'reviewed failure over 1 hour evicted');
  assert.ok(calls.byId(`dispatch:${UUID(3)}`), 'pending-review run stays protected');
  assert.equal(calls.dispatch(makeDispatchEvents(UUID(1027), Date.now(), { cwd }).declared), false);

  // An ended run that is neither hidden nor reviewed is not evicted even past 1 hour.
  let clock = 5_000_000;
  const unhidden = new AgentCalls({ local: false, now: () => clock });
  t.after(() => unhidden.dispose());
  for (let i = 1; i <= 1024; i++) {
    const ev = makeDispatchEvents(UUID(i), clock);
    assert.equal(unhidden.dispatch(ev.declared), true);
    assert.equal(unhidden.dispatch(ev.end), true);
  }
  clock += HOUR_MS + 1;
  assert.equal(unhidden.dispatch(makeDispatchEvents(UUID(1025), clock).declared), false, 'unhidden unreviewed runs stay');
});

test('a late declaration or start never revives an ended run, and only a full reset lets its id start again', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_000_000 });
  let finished = 0;
  const calls = new AgentCalls({ local: false, now: () => Date.now(), finished: () => finished++ });
  t.after(() => calls.dispose());
  const id = UUID(1), ev = makeDispatchEvents(id, Date.now());
  const run = () => ['declared', 'start', 'end'].map(name => calls.dispatch(ev[name]));
  assert.deepEqual(run(), [true, true, true]);
  calls.reset(false);
  assert.equal(calls.byId(`dispatch:${id}`), null);
  assert.deepEqual([calls.dispatch(ev.start), calls.dispatch(ev.end)], [false, false], 'ended, its row dropped');

  // Evicted, then pushed out of the finished ids by the sub-agents that ended since.
  calls.finishedIds.delete(id); calls.evictedIds.add(id);
  assert.deepEqual(run(), [false, false, false]);
  assert.equal(finished, 1);
  calls.reset();
  assert.deepEqual(run(), [true, true, true]);
  assert.equal(finished, 2);
});

test('CodexAccountUsage watcher dispose preserves throttled project-open timer without leaking queued watcher refreshes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const options = { cwd: os.tmpdir(), codexHome: path.join(os.tmpdir(), 'fake-codex-deadlock'), env: {}, provider: 'openai', accountLaunch: 'model-only-v1' };
  const pending = [];
  const service = new CodexAccountUsage({
    scope: async () => null,
    read: opts => new Promise(resolve => pending.push({ opts, resolve })),
  });
  t.after(() => service.dispose());

  // Watcher starts a read, triggers reset abort (arms 5s throttle) and queues a watcher refresh before disposing.
  const watcher = service.watch(options, () => {});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(pending.length, 1);
  watcher.output('Usage reset. You have 1 reset left.');
  pending[0].resolve(readyAccount(2));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

  const firstProject = service.openProject('p1', { cwd: options.cwd, codexHome: options.codexHome, env: {} });
  const secondProject = service.openProject('p2', { cwd: path.join(options.cwd, 'other'), codexHome: options.codexHome + '-2', env: {} });
  await Promise.resolve(); await Promise.resolve();

  // Watcher disposes before 5s timer fires: p1's throttle timer stays alive and p2 drains after p1 settles.
  watcher.dispose();
  t.mock.timers.tick(5000);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(pending.length, 2, 'throttled project read fires after watcher disposal');
  pending[1].resolve(readyAccount(1));
  assert.equal((await firstProject).resets.left, 1);

  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(pending.length, 3, 'second queued project is not deadlocked');
  pending[2].resolve(readyAccount(3));
  assert.equal((await secondProject).resets.left, 3);

  // Also prove a watcher that queued a forced refresh while pending does not cause a background poll after dispose.
  const opts2 = { cwd: path.join(options.cwd, 'queued'), codexHome: options.codexHome + '-3', env: {}, provider: 'openai', accountLaunch: 'model-only-v1' };
  const w2 = service.watch(opts2, () => {});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(pending.length, 4);
  w2.refresh();
  const thirdProject = service.openProject('p3', { cwd: opts2.cwd, codexHome: opts2.codexHome, env: {} });
  await Promise.resolve(); await Promise.resolve();
  w2.dispose();
  pending[3].resolve(readyAccount(4));
  assert.equal((await thirdProject).resets.left, 4);

  t.mock.timers.tick(120_000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(pending.length, 4, 'settled open projects never poll in the background');
});

test('a loading value left by a cut-short read is no answer: every waiting project gets a next read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  for (const retainCache of [false, true]) {
    const pending = [], service = new CodexAccountUsage({ scope: async () => null, read: () => new Promise(resolve => pending.push(resolve)) });
    t.after(() => service.dispose());
    const home = path.join(os.tmpdir(), 'fake-codex-loading'), options = { cwd: os.tmpdir(), codexHome: home, env: {} };
    const watcher = service.watch({ ...options, retainCache, provider: 'openai', accountLaunch: 'model-only-v1' }, () => {});
    await settle(); pending[0](readyAccount(5)); await settle();
    t.mock.timers.tick(5000);
    watcher.refresh(); await settle();
    assert.equal(pending.length, 2);
    // The retained reader leaves in the middle of the read; the other one stays until the projects wait.
    if (retainCache) watcher.dispose(); else watcher.output('Usage reset. You have 4 resets left.');
    pending[1](readyAccount(4)); await settle();
    const first = service.openProject('p1', options), second = service.openProject('p2', { ...options, codexHome: home + '-2' });
    await settle();
    watcher.dispose();
    t.mock.timers.tick(5000); await settle();
    assert.equal(pending.length, 3, 'the waiting project is read once the throttle allows it');
    pending[2](readyAccount(3));
    assert.equal((await first).resets.left, 3);
    await settle(); pending[3](readyAccount(2));
    assert.equal((await second).resets.left, 2);
    t.mock.timers.tick(120_000); await settle();
    assert.equal(pending.length, 4, 'nothing polls once every project has its answer');
  }
});
